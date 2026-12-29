/**
 * Test kit for the OAuth flow: in-memory D1 databases for the dOAuth stores (Node's built-in
 * node:sqlite with the real schemas), a PENDING_LOGINS namespace backed by the real PendingLogins
 * class, a fake rate limiter, a fake upstream world (Google, GitHub, LinkedIn, X), and a request
 * helper with a per-browser cookie jar. Nothing here touches the network: an unexpected fetch throws.
 */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { OauthHandler } from "../src/oauth-handler";
import type OAuthProvider from "../src/oauth-provider";
import type { OAuthProviderOptions } from "../src/oauth-provider";
import { PendingLogins, type SignInEnd } from "../src/pending-logins";

export const BASE = "https://algorandmcp.goplausible.xyz";
export const REDIRECT = "https://client.example/cb";
export const VERIFIER = `${"v".repeat(43)}-verifier-for-pkce-tests-0123456789`;

/**
 * The schemas of the shared stores, synced from doauth (scripts/sync-oauth-provider.mjs) with a
 * .sha256 beside each: the token store's (client-worker/migrations/) and the account store's
 * (vault-worker/migrations/)
 */
export const OAUTH_SCHEMA = new URL("./fixtures/0001_oauth_store.sql", import.meta.url);
export const ACCOUNTS_SCHEMA = new URL("./fixtures/0001_accounts_store.sql", import.meta.url);

/** One statement as a D1 binding returns it from prepare(), with its bound values */
export interface FakeStatement {
	sql: string;
	params: unknown[];
	bind(...values: unknown[]): FakeStatement;
	first(column?: string): Promise<any>;
	all(): Promise<{ success: true; results: any[]; meta: Record<string, number> }>;
	run(): Promise<{ success: true; results: any[]; meta: Record<string, number> }>;
	raw(): Promise<unknown[][]>;
}

/**
 * An in-memory D1 database on node:sqlite, loaded with a real schema. The binding's API as the code
 * uses it: prepare().bind().first()/all()/run()/raw(), and batch(), which runs its statements in one
 * transaction and rolls all of them back if one fails, as D1 does. Binding undefined throws, as D1
 * does; foreign keys are enforced, as in D1. `db` is the database itself, for tests to inspect or
 * change directly, and `statements` lists the SQL of every statement prepared through the binding.
 */
export function makeD1(schema: URL = OAUTH_SCHEMA) {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(readFileSync(schema, "utf8"));
	const statements: string[] = [];

	function execute(sql: string, params: unknown[]) {
		if (params.some((p) => p === undefined)) {
			throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
		}
		const prepared = db.prepare(sql);
		const values = params as any[];
		if (prepared.columns().length > 0) {
			const rows = prepared.all(...values).map((row) => ({ ...row }));
			return {
				success: true as const,
				results: rows,
				meta: { changes: 0, rows_read: rows.length },
			};
		}
		const info = prepared.run(...values);
		return {
			success: true as const,
			results: [] as any[],
			meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
		};
	}

	function statement(sql: string, params: unknown[] = []): FakeStatement {
		return {
			sql,
			params,
			bind: (...values: unknown[]) => statement(sql, values),
			async first(column?: string) {
				const row = execute(sql, params).results[0];
				if (row === undefined) return null;
				return column ? row[column] : row;
			},
			all: async () => execute(sql, params),
			run: async () => execute(sql, params),
			raw: async () => execute(sql, params).results.map((row) => Object.values(row)),
		};
	}

	return {
		db,
		statements,
		prepare(sql: string) {
			statements.push(sql);
			return statement(sql);
		},
		async batch(list: FakeStatement[]) {
			db.exec("BEGIN");
			try {
				const results = list.map((s) => execute(s.sql, s.params));
				db.exec("COMMIT");
				return results;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
		async exec(sql: string) {
			db.exec(sql);
			return { count: 0, duration: 0 };
		},
	};
}

export type FakeD1 = ReturnType<typeof makeD1>;

/** An in-memory `doauth-accounts` database, with the account store's schema */
export function makeAccountsD1() {
	return makeD1(ACCOUNTS_SCHEMA);
}

/**
 * The token store's records as KV-style entries (the retired namespace's key scheme, which tests
 * find handy): `client:<id>`, `grant:<userId>:<grantId>` and `token:<userId>:<grantId>:<tokenId>`,
 * each mapped to its JSON record. A Map-like view (keys, entries, get, has, set, delete, size,
 * iteration) of OAUTH_DB; set and delete write through.
 */
export function oauthRecords(env: { OAUTH_DB: FakeD1 }) {
	const { db } = env.OAUTH_DB;
	const all = (): [string, string][] => [
		...db
			.prepare("SELECT client_id, record FROM oauth_clients")
			.all()
			.map((r: any): [string, string] => [`client:${r.client_id}`, r.record]),
		...db
			.prepare("SELECT user_id, grant_id, record FROM oauth_grants")
			.all()
			.map((r: any): [string, string] => [`grant:${r.user_id}:${r.grant_id}`, r.record]),
		...db
			.prepare("SELECT user_id, grant_id, token_id, record FROM oauth_tokens")
			.all()
			.map((r: any): [string, string] => [
				`token:${r.user_id}:${r.grant_id}:${r.token_id}`,
				r.record,
			]),
	];
	const view = {
		keys: () =>
			all()
				.map(([key]) => key)
				[Symbol.iterator](),
		entries: () => all()[Symbol.iterator](),
		[Symbol.iterator]: () => all()[Symbol.iterator](),
		get: (key: string) => all().find(([k]) => k === key)?.[1],
		has: (key: string) => all().some(([k]) => k === key),
		get size() {
			return all().length;
		},
		set(key: string, value: string) {
			const [kind, a, b, c] = key.split(":");
			const r = JSON.parse(value);
			if (kind === "client") {
				db.prepare(
					`INSERT INTO oauth_clients (client_id, record, registered_at) VALUES (?, ?, ?)
					 ON CONFLICT (client_id) DO UPDATE SET record = excluded.record`,
				).run(a, value, r.registrationDate ?? Math.floor(Date.now() / 1000));
			} else if (kind === "grant") {
				db.prepare(
					`INSERT INTO oauth_grants (user_id, grant_id, client_id, record, auth_code_id,
					   refresh_token_id, previous_refresh_token_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT (user_id, grant_id) DO UPDATE SET client_id = excluded.client_id,
					   record = excluded.record, auth_code_id = excluded.auth_code_id,
					   refresh_token_id = excluded.refresh_token_id,
					   previous_refresh_token_id = excluded.previous_refresh_token_id,
					   created_at = excluded.created_at`,
				).run(
					a,
					b,
					r.clientId,
					value,
					r.authCodeId ?? null,
					r.refreshTokenId ?? null,
					r.previousRefreshTokenId ?? null,
					r.createdAt ?? 0,
				);
			} else if (kind === "token") {
				db.prepare(
					`INSERT INTO oauth_tokens (user_id, grant_id, token_id, record, expires_at) VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT (user_id, grant_id, token_id) DO UPDATE SET record = excluded.record,
					   expires_at = excluded.expires_at`,
				).run(a, b, c, value, r.expiresAt);
			} else {
				throw new Error(`not a token store key: ${key}`);
			}
			return view;
		},
		delete(key: string) {
			const [kind, a, b, c] = key.split(":");
			if (kind === "client") {
				return (
					db.prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(a).changes > 0
				);
			}
			if (kind === "grant") {
				return (
					db
						.prepare("DELETE FROM oauth_grants WHERE user_id = ? AND grant_id = ?")
						.run(a, b).changes > 0
				);
			}
			return (
				db
					.prepare(
						"DELETE FROM oauth_tokens WHERE user_id = ? AND grant_id = ? AND token_id = ?",
					)
					.run(a, b, c).changes > 0
			);
		},
	};
	return view;
}

/** One Durable Object's storage in memory: the synchronous KV API and the alarm */
export function objectStorage() {
	const data = new Map<string, unknown>();
	let alarm: number | null = null;
	return {
		data,
		get alarm() {
			return alarm;
		},
		kv: {
			get: (key: string) => (data.has(key) ? structuredClone(data.get(key)) : undefined),
			put: (key: string, value: unknown) => void data.set(key, structuredClone(value)),
			delete: (key: string) => data.delete(key),
		},
		async setAlarm(time: number | Date) {
			alarm = Number(time);
		},
		async deleteAlarm() {
			alarm = null;
		},
	};
}

/**
 * A PENDING_LOGINS namespace: one real PendingLogins object per name, called the way an RPC stub
 * is (arguments and results are structured clones). `env` is what the objects' own code sees.
 */
export function pendingLoginsNamespace(env: any = {}) {
	const objects = new Map<string, PendingLogins>();
	const objectFor = (name: string) => {
		let object = objects.get(name);
		if (!object) {
			object = new PendingLogins({ storage: objectStorage() } as any, env);
			objects.set(name, object);
		}
		return object;
	};
	return {
		objects,
		idFromName: (name: string) => name,
		get: (id: string) => ({
			put: (record: unknown, ttl: number) => objectFor(id).put(structuredClone(record), ttl),
			take: async () => structuredClone(await objectFor(id).take()),
			revokeAtSignInEnd: (signIn: SignInEnd) =>
				objectFor(id).revokeAtSignInEnd(structuredClone(signIn)),
		}),
	};
}

/** The Workers rate limiter: `limit` successes per key */
export function rateLimiter(limit = 10) {
	const counts = new Map<string, number>();
	return {
		counts,
		async limit({ key }: { key: string }) {
			const n = (counts.get(key) ?? 0) + 1;
			counts.set(key, n);
			return { success: n <= limit };
		},
	};
}

export function makeEnv() {
	const env = {
		OAUTH_DB: makeD1(),
		ACCOUNTS_DB: makeAccountsD1(),
		REGISTER_RATE_LIMITER: rateLimiter(),
		// GET and POST /authorize: 60 steps a minute per address, as in wrangler.jsonc
		AUTHORIZE_RATE_LIMITER: rateLimiter(60),
		GOOGLE_CLIENT_ID: "google-id",
		GOOGLE_CLIENT_SECRET: "google-secret",
		GITHUB_CLIENT_ID: "github-id",
		GITHUB_CLIENT_SECRET: "github-secret",
		TWITTER_CLIENT_ID: "x-id",
		TWITTER_CLIENT_SECRET: "x-secret",
		LINKEDIN_CLIENT_ID: "linkedin-id",
		LINKEDIN_CLIENT_SECRET: "linkedin-secret",
	} as any;
	env.PENDING_LOGINS = pendingLoginsNamespace(env);
	return env;
}

export const providerOptions = (
	extra: Partial<OAuthProviderOptions> = {},
): OAuthProviderOptions => ({
	apiRoute: "/sse",
	apiHandler: { fetch: async () => new Response("api ok") } as any,
	defaultHandler: OauthHandler as any,
	authorizeEndpoint: "/authorize",
	tokenEndpoint: "/token",
	clientRegistrationEndpoint: "/register",
	...extra,
});

export const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as any;

/** What the fake providers answer; tests change it before a login */
export interface UpstreamWorld {
	google: Record<string, unknown>;
	github: { user: Record<string, unknown>; emails: unknown };
	linkedin: Record<string, unknown>;
	x: { data: Record<string, unknown> };
	/** X: upstream code -> the code_challenge its token request must match */
	xChallenges: Map<string, string>;
}

export function defaultWorld(): UpstreamWorld {
	return {
		google: {
			id: "google-user-1",
			name: "Alice",
			email: "alice@example.com",
			verified_email: true,
		},
		github: {
			user: { id: 4242, login: "octo", name: "Octo", email: null },
			emails: [{ email: "octo@example.com", primary: true, verified: true }],
		},
		linkedin: {
			sub: "li-user-1",
			name: "Lin",
			email: "lin@example.com",
			email_verified: true,
		},
		x: { data: { id: "x-user-1", name: "Ex", username: "exuser" } },
		xChallenges: new Map(),
	};
}

export interface FetchCall {
	url: string;
	body: string;
}

/** Stubs global fetch with the fake providers; returns the list of calls made */
export function installUpstream(world: UpstreamWorld): FetchCall[] {
	const calls: FetchCall[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			const body = String(init?.body ?? "");
			calls.push({ url, body });
			if (url.startsWith("https://accounts.google.com/o/oauth2/token")) {
				return Response.json({ access_token: "google-access-token" });
			}
			if (url.startsWith("https://www.googleapis.com/oauth2/v2/userinfo")) {
				return Response.json(world.google);
			}
			if (url.startsWith("https://oauth2.googleapis.com/revoke")) {
				return new Response("", { status: 200 });
			}
			if (url.startsWith("https://github.com/login/oauth/access_token")) {
				return Response.json({ access_token: "github-access-token" });
			}
			if (url.startsWith("https://api.github.com/applications/")) {
				return new Response(null, { status: 204 });
			}
			if (url === "https://api.github.com/user") return Response.json(world.github.user);
			if (url === "https://api.github.com/user/emails") {
				return Response.json(world.github.emails);
			}
			if (url.startsWith("https://www.linkedin.com/oauth/v2/accessToken")) {
				return Response.json({ access_token: "linkedin-access-token" });
			}
			if (url.startsWith("https://api.linkedin.com/v2/userinfo")) {
				return Response.json(world.linkedin);
			}
			if (url.startsWith("https://api.x.com/2/oauth2/token")) {
				const params = new URLSearchParams(body);
				const expected = world.xChallenges.get(params.get("code") ?? "");
				const verifier = params.get("code_verifier") ?? "";
				if (!expected || (await s256(verifier)) !== expected) {
					return Response.json({ error: "invalid_request" }, { status: 400 });
				}
				return Response.json({ access_token: `x-access-token-${params.get("code")}` });
			}
			if (url.startsWith("https://api.x.com/2/users/me")) return Response.json(world.x);
			throw new Error(`unexpected fetch ${url}`);
		}),
	);
	return calls;
}

export async function s256(verifier: string) {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
	);
	return btoa(String.fromCharCode(...digest))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/** A browser's cookies */
export type Jar = Map<string, string>;

/** Sends a request through the provider, carrying and updating the browser's cookies */
export async function call(
	provider: OAuthProvider,
	env: any,
	path: string,
	init: RequestInit = {},
	jar?: Jar,
) {
	const headers = new Headers(init.headers);
	if (jar?.size) headers.set("Cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
	const res = await provider.fetch(new Request(`${BASE}${path}`, { ...init, headers }), env, ctx);
	if (jar) {
		for (const line of res.headers.getSetCookie()) {
			const [pair, ...attrs] = line.split(";").map((s) => s.trim());
			const eq = pair.indexOf("=");
			if (attrs.some((a) => a.toLowerCase() === "max-age=0")) jar.delete(pair.slice(0, eq));
			else jar.set(pair.slice(0, eq), pair.slice(eq + 1));
		}
	}
	return res;
}

export async function register(
	provider: OAuthProvider,
	env: any,
	redirectUris: unknown[] = [REDIRECT],
	extra: Record<string, unknown> = {},
	headers: Record<string, string> = {},
) {
	return call(provider, env, "/register", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify({
			redirect_uris: redirectUris,
			token_endpoint_auth_method: "none",
			client_name: "Test Client",
			...extra,
		}),
	});
}

export async function registerClient(provider: OAuthProvider, env: any) {
	const res = await register(provider, env);
	return ((await res.json()) as { client_id: string }).client_id;
}

export async function authorizeQuery(clientId: string, extra: Record<string, string> = {}) {
	return new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		state: "client-state",
		code_challenge: await s256(VERIFIER),
		code_challenge_method: "S256",
		...extra,
	}).toString();
}

/** The form value the dialog posts back */
export function dialogState(html: string): string {
	const match = html.match(/name="state" value="([^"]+)"/);
	if (!match) throw new Error("no state in the dialog");
	return match[1];
}

/** GET /authorize, then the provider choice; returns the provider redirect and its state */
export async function startLogin(
	provider: OAuthProvider,
	env: any,
	clientId: string,
	upstream: string,
	jar: Jar,
) {
	const page = await call(provider, env, `/authorize?${await authorizeQuery(clientId)}`, {}, jar);
	if (page.status !== 200) throw new Error(`authorize failed: ${page.status}`);
	const res = await call(
		provider,
		env,
		"/authorize",
		{
			method: "POST",
			body: new URLSearchParams({
				provider: upstream,
				state: dialogState(await page.text()),
			}),
		},
		jar,
	);
	if (res.status !== 302) throw new Error(`provider choice failed: ${res.status}`);
	const location = new URL(res.headers.get("location") ?? "");
	return { res, location, state: location.searchParams.get("state") ?? "" };
}

/** A whole login (through Google by default); returns the client's authorization code */
export async function loginForCode(
	provider: OAuthProvider,
	env: any,
	clientId: string,
	upstream = "google",
) {
	const jar: Jar = new Map();
	const { state } = await startLogin(provider, env, clientId, upstream, jar);
	const res = await call(provider, env, `/callback?code=upstream-code&state=${state}`, {}, jar);
	if (res.status !== 302) throw new Error(`callback failed: ${res.status} ${await res.text()}`);
	const back = new URL(res.headers.get("location") ?? "");
	return back.searchParams.get("code") ?? "";
}

/** A whole login and the token exchange */
export async function loginForTokens(
	provider: OAuthProvider,
	env: any,
	clientId: string,
	upstream = "google",
) {
	const code = await loginForCode(provider, env, clientId, upstream);
	const res = await exchangeCode(provider, env, clientId, code, VERIFIER);
	if (res.status !== 200) throw new Error(`token exchange failed: ${res.status}`);
	return (await res.json()) as { access_token: string; refresh_token: string };
}

export function exchangeCode(
	provider: OAuthProvider,
	env: any,
	clientId: string,
	code: string,
	verifier?: string,
) {
	const body = new URLSearchParams({
		grant_type: "authorization_code",
		code,
		client_id: clientId,
		redirect_uri: REDIRECT,
	});
	if (verifier) body.set("code_verifier", verifier);
	return call(provider, env, "/token", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body,
	});
}
