import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerWalletTools } from "../src/tools/walletManager";
import {
	checkSubjectBinding,
	createNewEntity,
	ensureUserAccount,
	getPublicKey,
	readAccount,
} from "../src/utils/vaultManager";
import {
	type FakeD1,
	type FetchCall,
	defaultWorld,
	installUpstream,
	makeAccountsD1,
	makeD1,
	oauthRecords,
} from "./oauthTestKit";

/**
 * M2 in .claude/notes/doauth-protocol-fixes.md: each Vault account is bound to the provider's
 * permanent user ID, so a recycled email or X handle can't inherit a wallet. Since the D1 cutover
 * the account store is the D1 database `doauth-accounts` (binding ACCOUNTS_DB), which this server
 * only reads: vault-worker binds subjects (POST <provider>/v1/identity/subject), creates accounts
 * with their subject, and deletes them (the owner's decision, 2026-12-01). Also the wallet tools
 * that read the store, and wallet_logout, which revokes the session itself by the same rules as
 * /logout (C4), on the token store (OAUTH_DB).
 */

const EMAIL = "alice@example.com";
const SUBJECT = "google-user-1";
const OTHER = "google-user-2";

type Rows = FakeD1["db"];

/** The account as vault-worker's store resolves it */
function resolve(db: Rows, provider: string, name: string) {
	const row = db
		.prepare(
			`SELECT a.entity_id, e.uuid FROM vault_accounts a
			 LEFT JOIN vault_entities e ON e.provider = a.provider AND e.entity_id = a.entity_id
			 WHERE a.provider = ? AND a.name = ?`,
		)
		.get(provider, name) as { entity_id: string | null; uuid: string | null } | undefined;
	if (!row) return { state: "none" as const };
	if (row.entity_id === null) return { state: "provisioning" as const };
	return { state: "ready" as const, entityId: row.entity_id, uuid: row.uuid };
}

/** Writes a ready account straight into the store, as client-worker or vault-worker would have */
function plantAccount(
	db: Rows,
	options: { provider?: string; name?: string; entityId?: string; subject?: string } = {},
) {
	const { provider = "google", name = EMAIL, entityId = "ent-old", subject } = options;
	const uuid = `role-${entityId}`;
	db.prepare(
		"INSERT INTO vault_accounts (provider, name, entity_id, uuid, created_at) VALUES (?, ?, ?, ?, 1)",
	).run(provider, name, entityId, uuid);
	db.prepare("INSERT INTO vault_entities (provider, entity_id, uuid) VALUES (?, ?, ?)").run(
		provider,
		entityId,
		uuid,
	);
	if (subject) {
		db.prepare(
			"INSERT INTO vault_subjects (provider, entity_id, subject_id) VALUES (?, ?, ?)",
		).run(provider, entityId, subject);
	}
}

/** A claim another request holds on the name: the account is being created */
function plantClaim(db: Rows, provider = "google", name = EMAIL) {
	const now = Math.floor(Date.now() / 1000);
	db.prepare(
		`INSERT INTO vault_accounts (provider, name, uuid, claim_token, claimed_at, created_at)
		 VALUES (?, ?, 'uuid-claimed', 'claim', ?, ?)`,
	).run(provider, name, now, now);
}

const subjectOf = (db: Rows, entityId: string, provider = "google") =>
	(
		db
			.prepare("SELECT subject_id FROM vault_subjects WHERE provider = ? AND entity_id = ?")
			.get(provider, entityId) as { subject_id: string } | undefined
	)?.subject_id;

const count = (db: Rows, table: string) =>
	(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/**
 * vault-worker (doauth's vault-worker/src/index.mjs), as far as these calls need it. It is the
 * account store's writer, so this fake writes the database directly, with vault-worker's answers:
 * 404 no account, 503 (with Retry-After) while one is being created, 409 when it exists or is bound
 * to another user.
 */
function vaultWorker(accounts: FakeD1) {
	const db = accounts.db;
	const keys = new Map<string, string>(); // account UUID -> public key
	const requests: { method: string; path: string; body: any }[] = [];
	const hooks: { beforeCreate?: () => void } = {};
	let entities = 0;
	const busy = (seconds: number) =>
		new Response("The account is being created; try again", {
			status: 503,
			headers: { "Retry-After": String(seconds) },
		});
	return {
		requests,
		keys,
		hooks,
		async fetch(url: string, init: RequestInit = {}) {
			const method = init.method ?? "GET";
			const [, provider, ...rest] = new URL(url).pathname.split("/");
			const op = rest.join("/");
			const body = init.body ? JSON.parse(String(init.body)) : undefined;
			requests.push({ method, path: `${provider}/${op}`, body });

			if (method === "POST" && op === "v1/identity/entity") {
				hooks.beforeCreate?.();
				const account = resolve(db, provider, body.name);
				if (account.state === "ready") return new Response("exists", { status: 409 });
				if (account.state === "provisioning") return busy(5);
				entities += 1;
				const entityId = `ent-${entities}`;
				plantAccount(db, { provider, name: body.name, entityId, subject: body.subject });
				return Response.json({ data: { id: entityId } });
			}
			if (method === "POST" && op === "v1/identity/subject") {
				const account = resolve(db, provider, body.name);
				if (account.state === "none") return new Response("none", { status: 404 });
				if (account.state === "provisioning") return busy(2);
				db.prepare(
					`INSERT INTO vault_subjects (provider, entity_id, subject_id) VALUES (?, ?, ?)
					 ON CONFLICT (provider, entity_id) DO NOTHING`,
				).run(provider, account.entityId, body.subject);
				return subjectOf(db, account.entityId, provider) === body.subject
					? Response.json({ bound: true })
					: new Response("This account belongs to a different user", { status: 409 });
			}
			if (method === "DELETE" && op === "v1/identity/entity/id") {
				const account = resolve(db, provider, body.email);
				if (account.state === "none") return new Response("none", { status: 404 });
				if (account.state === "provisioning") return busy(2);
				if (account.entityId !== body.id || account.uuid !== body.role) {
					return new Response("mismatch", { status: 409 });
				}
				db.prepare("DELETE FROM vault_accounts WHERE provider = ? AND name = ?").run(
					provider,
					body.email,
				);
				db.prepare("DELETE FROM vault_entities WHERE provider = ? AND entity_id = ?").run(
					provider,
					body.id,
				);
				db.prepare("DELETE FROM vault_subjects WHERE provider = ? AND entity_id = ?").run(
					provider,
					body.id,
				);
				return Response.json({ data: { id: body.id } });
			}

			// The per-account Transit routes: the account must be ready
			const name =
				op === "transit/keypair"
					? body.name
					: decodeURIComponent(op.split("/").pop() ?? "");
			const account = resolve(db, provider, name);
			if (account.state === "none") return new Response("No account", { status: 404 });
			if (account.state === "provisioning") return busy(2);
			const uuid = account.uuid as string;
			if (method === "POST" && op === "transit/keypair") {
				if (!keys.has(uuid)) {
					keys.set(uuid, Buffer.alloc(32, keys.size + 1).toString("base64"));
				}
				return Response.json({});
			}
			if (method === "GET" && op.startsWith("transit/publickey/")) {
				const publicKey = keys.get(uuid);
				return publicKey
					? Response.json({ public_key: publicKey })
					: new Response("Not found in Vault", { status: 404 });
			}
			if (method === "DELETE" && op.startsWith("transit/keys/")) {
				keys.delete(uuid);
				return Response.json({ role: uuid, success: true });
			}
			return new Response("Not found", { status: 404 });
		},
	};
}

function vaultEnv() {
	const accounts = makeAccountsD1();
	const worker = vaultWorker(accounts);
	return {
		accounts,
		db: accounts.db,
		worker,
		env: {
			ACCOUNTS_DB: accounts,
			HCV_WORKER: worker,
			HCV_WORKER_URL: "https://vault.test",
		} as any,
	};
}

/** Every statement this server prepared on the account store was a read (decision 7) */
function expectReadOnly(accounts: FakeD1) {
	for (const sql of accounts.statements) expect(sql.trim()).toMatch(/^SELECT\b/i);
}

describe("readAccount", () => {
	it("reads a ready account's entity ID and UUID", async () => {
		const { env, db, accounts } = vaultEnv();
		plantAccount(db);
		expect(await readAccount(env, "google", EMAIL)).toEqual({
			entityId: "ent-old",
			uuid: "role-ent-old",
		});
		expect(await readAccount(env, "github", EMAIL)).toBeNull();
		expectReadOnly(accounts);
	});

	it("finds no account while one is being created, and no UUID for a half-created one", async () => {
		const { env, db } = vaultEnv();
		plantClaim(db);
		expect(await readAccount(env, "google", EMAIL)).toBeNull();
		db.prepare(
			"INSERT INTO vault_accounts (provider, name, entity_id, created_at) VALUES ('google', 'half@example.com', 'ent-half', 1)",
		).run();
		expect(await readAccount(env, "google", "half@example.com")).toEqual({
			entityId: "ent-half",
			uuid: null,
		});
	});

	it("needs the ACCOUNTS_DB binding", async () => {
		await expect(readAccount({} as any, "google", EMAIL)).rejects.toThrow(/ACCOUNTS_DB/);
	});
});

describe("checkSubjectBinding (through vault-worker's subject route)", () => {
	it("lets a new user through without writing anything: the account doesn't exist yet", async () => {
		const { env, db, worker, accounts } = vaultEnv();
		expect(await checkSubjectBinding(env, "google", EMAIL, SUBJECT)).toBeNull();
		expect(worker.requests).toEqual([
			{
				method: "POST",
				path: "google/v1/identity/subject",
				body: { name: EMAIL, subject: SUBJECT },
			},
		]);
		expect(count(db, "vault_accounts") + count(db, "vault_subjects")).toBe(0);
		expect(accounts.statements).toHaveLength(0);
	});

	it("binds an older account to its first user (vault-worker writes the binding)", async () => {
		const { env, db, accounts } = vaultEnv();
		plantAccount(db);
		expect(await checkSubjectBinding(env, "google", EMAIL, SUBJECT)).toBeNull();
		expect(subjectOf(db, "ent-old")).toBe(SUBJECT);
		expect(accounts.statements).toHaveLength(0);
	});

	it("lets the bound user through", async () => {
		const { env, db } = vaultEnv();
		plantAccount(db, { subject: SUBJECT });
		expect(await checkSubjectBinding(env, "google", EMAIL, SUBJECT)).toBeNull();
	});

	it("refuses another provider user with the same email: a recycled address", async () => {
		const { env, db } = vaultEnv();
		plantAccount(db, { subject: SUBJECT });
		expect(await checkSubjectBinding(env, "google", EMAIL, OTHER)).toMatch(
			/different google user/,
		);
		expect(subjectOf(db, "ent-old")).toBe(SUBJECT);
	});

	it("says to try again while the account is being created (503)", async () => {
		const { env, db } = vaultEnv();
		plantClaim(db);
		expect(await checkSubjectBinding(env, "google", EMAIL, SUBJECT)).toMatch(/try again/);
	});

	it("refuses on any other answer from vault-worker, and when it can't be reached", async () => {
		const { env } = vaultEnv();
		env.HCV_WORKER = { fetch: async () => new Response("bad", { status: 400 }) };
		expect(await checkSubjectBinding(env, "google", EMAIL, SUBJECT)).toMatch(/status 400/);
		env.HCV_WORKER = {
			fetch: async () => {
				throw new TypeError("network");
			},
		};
		expect(await checkSubjectBinding(env, "google", EMAIL, SUBJECT)).toMatch(/try again/);
	});

	it("refuses a session without a user ID, or without the Vault worker, asking nothing", async () => {
		const { env, worker } = vaultEnv();
		expect(await checkSubjectBinding(env, "google", EMAIL, "")).toMatch(/user ID/);
		expect(await checkSubjectBinding({} as any, "google", EMAIL, SUBJECT)).toMatch(
			/not configured/,
		);
		expect(worker.requests).toHaveLength(0);
	});
});

describe("createNewEntity", () => {
	it("sends the subject, and reports an existing account (409) and a busy one (503)", async () => {
		const { env, db, worker } = vaultEnv();
		expect(await createNewEntity(env, EMAIL, "google", SUBJECT)).toEqual({
			success: true,
			entityId: "ent-1",
		});
		expect(worker.requests[0].body).toEqual({
			name: EMAIL,
			provider: "google",
			subject: SUBJECT,
		});
		expect(subjectOf(db, "ent-1")).toBe(SUBJECT);

		const again = await createNewEntity(env, EMAIL, "google", SUBJECT);
		expect(again).toMatchObject({ success: false, exists: true });

		plantClaim(db, "github", "octo@example.com");
		const busy = await createNewEntity(env, "octo@example.com", "github");
		expect(busy).toMatchObject({ success: false, busy: true });
		expect(busy.error).toMatch(/try again in 5 seconds/);
		expect(worker.requests[2].body).toEqual({ name: "octo@example.com", provider: "github" });
	});
});

describe("ensureUserAccount", () => {
	it("creates a new account bound to the provider user, writing nothing itself", async () => {
		const { env, db, worker, accounts } = vaultEnv();
		expect(await ensureUserAccount(env, EMAIL, "google", SUBJECT)).toBe("vault");
		expect(resolve(db, "google", EMAIL)).toMatchObject({ state: "ready", entityId: "ent-1" });
		expect(subjectOf(db, "ent-1")).toBe(SUBJECT);
		expect(worker.keys.has("role-ent-1")).toBe(true);
		// Created here and bound by vault-worker: no extra subject check
		expect(worker.requests.map((r) => r.path)).toEqual([
			"google/v1/identity/entity",
			`google/transit/publickey/${EMAIL}`,
			"google/transit/keypair",
		]);
		expectReadOnly(accounts);
		// and the same user passes the check from then on, another doesn't
		expect(await checkSubjectBinding(env, "google", EMAIL, SUBJECT)).toBeNull();
		expect(await checkSubjectBinding(env, "google", EMAIL, OTHER)).not.toBeNull();
	});

	it("uses an existing account of this user, creating no entity and keeping its key", async () => {
		const { env, db, worker, accounts } = vaultEnv();
		plantAccount(db, { subject: SUBJECT });
		const key = Buffer.alloc(32, 9).toString("base64");
		worker.keys.set("role-ent-old", key);
		await ensureUserAccount(env, EMAIL, "google", SUBJECT);
		const paths = worker.requests.map((r) => r.path);
		expect(paths).not.toContain("google/v1/identity/entity");
		expect(paths).not.toContain("google/transit/keypair");
		expect(worker.keys.get("role-ent-old")).toBe(key);
		expectReadOnly(accounts);
	});

	it("creates the key of an existing account that has none", async () => {
		const { env, db, worker } = vaultEnv();
		plantAccount(db, { subject: SUBJECT });
		await ensureUserAccount(env, EMAIL, "google", SUBJECT);
		expect(worker.keys.has("role-ent-old")).toBe(true);
	});

	it("refuses an existing account bound to another provider user (the only check init() relies on)", async () => {
		const { env, db, worker } = vaultEnv();
		// a recycled address: its other owner logged in first and holds the account
		plantAccount(db, { entityId: "ent-theirs", subject: OTHER });
		await expect(ensureUserAccount(env, EMAIL, "google", SUBJECT)).rejects.toThrow(
			/different google user/,
		);
		expect(worker.requests.some((r) => r.path.startsWith("google/transit/"))).toBe(false);
	});

	it("re-checks the subject when entity create finds the account already made (409)", async () => {
		const theirs = vaultEnv();
		theirs.worker.hooks.beforeCreate = () =>
			plantAccount(theirs.db, { entityId: "ent-race", subject: OTHER });
		await expect(ensureUserAccount(theirs.env, EMAIL, "google", SUBJECT)).rejects.toThrow(
			/different google user/,
		);
		expect(theirs.worker.requests.some((r) => r.path.startsWith("google/transit/"))).toBe(
			false,
		);

		const ours = vaultEnv();
		ours.worker.hooks.beforeCreate = () =>
			plantAccount(ours.db, { entityId: "ent-race", subject: SUBJECT });
		await expect(ensureUserAccount(ours.env, EMAIL, "google", SUBJECT)).resolves.toBe("vault");
		expect(ours.worker.keys.has("role-ent-race")).toBe(true);
	});

	it("says to try again while another request is creating the account (503)", async () => {
		const { env, db, worker } = vaultEnv();
		plantClaim(db);
		await expect(ensureUserAccount(env, EMAIL, "google", SUBJECT)).rejects.toThrow(
			/being created; try again/,
		);
		expect(worker.requests.some((r) => r.path.startsWith("google/transit/"))).toBe(false);
	});

	it("fails when the account can't be created", async () => {
		const { env } = vaultEnv();
		env.HCV_WORKER = {
			fetch: async () => new Response("Vault request failed (500)", { status: 502 }),
		};
		await expect(ensureUserAccount(env, EMAIL, "google", SUBJECT)).rejects.toThrow(
			/Failed to create entity/,
		);
	});

	it("binds an older account without a binding to its first user", async () => {
		const { env, db, accounts } = vaultEnv();
		plantAccount(db); // imported from KV, no subject binding yet
		await expect(ensureUserAccount(env, EMAIL, "google", SUBJECT)).resolves.toBe("vault");
		expect(subjectOf(db, "ent-old")).toBe(SUBJECT); // written by vault-worker's subject route
		expectReadOnly(accounts);
		await expect(ensureUserAccount(env, EMAIL, "google", OTHER)).rejects.toThrow(
			/different google user/,
		);
	});

	it("refuses a session without the provider's user ID, asking vault-worker nothing", async () => {
		const { env, worker } = vaultEnv();
		await expect(ensureUserAccount(env, EMAIL, "google", undefined)).rejects.toThrow(/user ID/);
		await expect(ensureUserAccount(env, EMAIL, "google", "")).rejects.toThrow(/user ID/);
		expect(worker.requests).toEqual([]);
	});

	it("needs the account store", async () => {
		const { env } = vaultEnv();
		env.ACCOUNTS_DB = undefined;
		await expect(ensureUserAccount(env, EMAIL, "google", SUBJECT)).rejects.toThrow(
			/ACCOUNTS_DB/,
		);
	});
});

describe("per-account vault-worker routes while the account is being created", () => {
	it("report the 503 as try again", async () => {
		const { env, db } = vaultEnv();
		plantClaim(db);
		const result = await getPublicKey(env, EMAIL, "google");
		expect(result.success).toBe(false);
		expect(result.error).toMatch(/being created; try again in 2 seconds/);
	});
});

/** Registers the wallet tools on a stand-in server and returns their handlers */
async function walletTools(env: any, props: Record<string, unknown>) {
	const tools = new Map<string, (...args: unknown[]) => Promise<any>>();
	const server = {
		tool: (name: string, ...rest: unknown[]) => {
			tools.set(name, rest[rest.length - 1] as (...args: unknown[]) => Promise<any>);
		},
	};
	await registerWalletTools(server as any, env, props as any);
	return tools;
}

const props = {
	email: EMAIL,
	provider: "google",
	id: SUBJECT,
	clientId: "client-1",
	name: "Alice",
	accessToken: "google-access-token",
};

describe("wallet_reset_account", () => {
	it("replaces the account through vault-worker, bound to the same user, writing nothing itself", async () => {
		const { env, db, worker, accounts } = vaultEnv();
		plantAccount(db, { subject: SUBJECT });
		worker.keys.set("role-ent-old", Buffer.alloc(32, 9).toString("base64"));

		const tools = await walletTools(env, props);
		const text = JSON.stringify(await tools.get("wallet_reset_account")?.({}));
		expect(text).not.toContain("Failed to reset");
		expect(text).toContain("role-ent-1");

		const deleted = worker.requests.find((r) => r.path === "google/v1/identity/entity/id");
		expect(deleted?.body).toEqual({
			id: "ent-old",
			role: "role-ent-old",
			email: EMAIL,
			provider: "google",
		});
		const created = worker.requests.find((r) => r.path === "google/v1/identity/entity");
		expect(created?.body).toEqual({ name: EMAIL, provider: "google", subject: SUBJECT });
		expect(subjectOf(db, "ent-old")).toBeUndefined();
		expect(subjectOf(db, "ent-1")).toBe(SUBJECT);
		expect(worker.keys.has("role-ent-old")).toBe(false);
		expect(worker.keys.has("role-ent-1")).toBe(true);
		expectReadOnly(accounts);
	});

	it("refuses when the store has no complete account", async () => {
		const { env, db, worker } = vaultEnv();
		db.prepare(
			"INSERT INTO vault_accounts (provider, name, entity_id, created_at) VALUES ('google', ?, 'ent-half', 1)",
		).run(EMAIL);
		const tools = await walletTools(env, props);
		const text = JSON.stringify(await tools.get("wallet_reset_account")?.({}));
		expect(text).toContain("not found in the account store");
		expect(worker.requests.some((r) => r.method === "DELETE")).toBe(false);
	});

	it("does not take over an account another provider user created after the delete", async () => {
		const { env, db, worker } = vaultEnv();
		plantAccount(db, { subject: SUBJECT });
		worker.keys.set("role-ent-old", Buffer.alloc(32, 9).toString("base64"));
		worker.hooks.beforeCreate = () =>
			plantAccount(db, { entityId: "ent-theirs", subject: OTHER });
		const tools = await walletTools(env, props);
		const text = JSON.stringify(await tools.get("wallet_reset_account")?.({}));
		expect(text).toContain("different google user");
		expect(worker.keys.has("role-ent-theirs")).toBe(false);
	});
});

describe("wallet_get_role", () => {
	it("returns the account's UUID from the store, or no wallet", async () => {
		const { env, db } = vaultEnv();
		const tools = await walletTools(env, props);
		expect(JSON.stringify(await tools.get("wallet_get_role")?.({}))).toContain(
			"No active agent wallet configured",
		);
		plantAccount(db, { subject: SUBJECT });
		expect(JSON.stringify(await tools.get("wallet_get_role")?.({}))).toContain("role-ent-old");
	});
});

describe("wallet_logout", () => {
	let calls: FetchCall[];

	beforeEach(() => {
		calls = installUpstream(defaultWorld());
	});

	afterEach(() => vi.unstubAllGlobals());

	it("revokes this user's grants for this client and the upstream token, without calling /logout", async () => {
		const env = { OAUTH_DB: makeD1() } as any;
		const records = oauthRecords(env);
		const grant = (id: string, clientId: string, userId = SUBJECT, provider = "google") =>
			records.set(
				`grant:${userId}:${id}`,
				JSON.stringify({
					id,
					clientId,
					userId,
					scope: [],
					metadata: { provider },
					createdAt: 1,
				}),
			);
		grant("g1", "client-1");
		grant("g2", "client-1");
		records.set(
			`token:${SUBJECT}:g1:t1`,
			JSON.stringify({
				id: "t1",
				grantId: "g1",
				userId: SUBJECT,
				expiresAt: Math.floor(Date.now() / 1000) + 3600,
			}),
		);
		grant("g3", "client-2");
		grant("g4", "client-1", SUBJECT, "github");
		grant("g5", "client-1", `${SUBJECT}0`);

		const tools = await walletTools(env, props);
		const result = await tools.get("wallet_logout")?.({});
		expect(JSON.stringify(result)).toContain("Successfully logged out");

		const keys = [...records.keys()];
		expect(keys).not.toContain(`grant:${SUBJECT}:g1`);
		expect(keys).not.toContain(`grant:${SUBJECT}:g2`);
		expect(keys).not.toContain(`token:${SUBJECT}:g1:t1`);
		expect(keys).toContain(`grant:${SUBJECT}:g3`);
		expect(keys).toContain(`grant:${SUBJECT}:g4`);
		expect(keys).toContain(`grant:${SUBJECT}0:g5`);

		expect(calls.some((c) => c.url.startsWith("https://oauth2.googleapis.com/revoke"))).toBe(
			true,
		);
		expect(calls.some((c) => c.url.includes("/logout"))).toBe(false);
	});
});
