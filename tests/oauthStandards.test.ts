import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OAuthProvider from "../src/oauth-provider";
import {
	BASE,
	VERIFIER,
	authorizeQuery,
	call,
	ctx,
	defaultWorld,
	dialogState,
	installUpstream,
	type Jar,
	loginForTokens,
	makeEnv,
	oauthRecords,
	providerOptions,
	rateLimiter,
	register,
	registerClient,
	s256,
} from "./oauthTestKit";

/**
 * The dOAuth protocol fixes of 2026-12-12, through the real OAuthProvider and OauthHandler (synced
 * from doauth/client-worker/src): Protected Resource Metadata (RFC 9728) with the two MCP endpoints
 * /sse and /mcp, the /authorize rate limit (doauth's run-1 audit lead 10), refresh token rotation for
 * public clients (OAuth 2.1 §4.3.1), no-store on token answers (RFC 6749 §5.1), and the registration
 * answer (RFC 7591 §3.2.1). Round 2: token binding with Resource Indicators (RFC 8707), so that tokens
 * of doauth.org and of the other MCP server on the shared store are refused here and this server's
 * there; invalid_client without HTTP Basic is a 400 (RFC 6749 §5.2); this server stays open to every
 * client host (doauth.org alone limits them). The same file runs in algorand-remote-mcp and
 * algorand-remote-mcp-lite.
 */

/** What reached each MCP endpoint, with the props the provider decrypted for it */
const reached: { path: string; method: string; props: any }[] = [];
const endpoint = (path: string) => ({
	async fetch(request: Request, _env: unknown, ctx: { props: unknown }) {
		reached.push({ path, method: request.method, props: structuredClone(ctx.props) });
		return Response.json({ jsonrpc: "2.0", id: 1, result: { endpoint: path } });
	},
});

/**
 * The provider as src/index.ts sets it up: the two MCP endpoints, Protected Resource Metadata, and
 * its resources for token binding
 */
const provider = new OAuthProvider(
	providerOptions({
		apiRoute: undefined,
		apiHandler: undefined,
		apiHandlers: { "/sse": endpoint("/sse") as any, "/mcp": endpoint("/mcp") as any },
		protectedResourceMetadata: { resourceName: "Test MCP" },
		resourceIndicators: { resources: ["/", "/mcp", "/sse"], defaultResource: "/" },
	}),
);

/** doauth.org as its src/index.ts sets it up, on the same token store: its Vault API and its own hosts */
const DOAUTH = "https://doauth.org";
const doauth = new OAuthProvider(
	providerOptions({
		apiRoute: "/vault",
		apiHandler: { fetch: async () => new Response("vault ok") } as any,
		resourceIndicators: { resources: ["/vault"], defaultResource: "/vault" },
		allowedRedirectHosts: ["doauth.org", "goplausible.xyz", "*.goplausible.xyz", "thisdid.com"],
	}),
);

let env: any;

beforeEach(() => {
	env = makeEnv();
	installUpstream(defaultWorld());
	reached.length = 0;
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const form = (fields: Record<string, string>) => ({
	method: "POST",
	headers: { "Content-Type": "application/x-www-form-urlencoded" },
	body: new URLSearchParams(fields),
});
const initialize = (token?: string) => ({
	method: "POST",
	headers: {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		...(token ? { Authorization: `Bearer ${token}` } : {}),
	},
	body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
});

describe("the two MCP endpoints behind one login", () => {
	it("refuses /mcp and /sse without a token, naming each one's Protected Resource Metadata", async () => {
		for (const [path, init] of [
			["/mcp", initialize()],
			["/sse", {}],
		] as const) {
			const res = await call(provider, env, path, init);
			expect(res.status, path).toBe(401);
			expect(res.headers.get("WWW-Authenticate")).toBe(
				`Bearer realm="OAuth", resource_metadata="${BASE}/.well-known/oauth-protected-resource${path}"`,
			);
		}
		expect(reached).toEqual([]);
	});

	it("passes a signed-in request to /mcp, and one to /sse, with the user's props", async () => {
		const clientId = await registerClient(provider, env);
		const tokens = await loginForTokens(provider, env, clientId);

		const mcp = await call(provider, env, "/mcp", initialize(tokens.access_token));
		expect(mcp.status).toBe(200);
		expect(await mcp.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { endpoint: "/mcp" } });
		const sse = await call(provider, env, "/sse", {
			headers: { Authorization: `Bearer ${tokens.access_token}` },
		});
		expect(sse.status).toBe(200);

		expect(reached.map((r) => [r.path, r.method])).toEqual([
			["/mcp", "POST"],
			["/sse", "GET"],
		]);
		for (const r of reached) expect(r.props).toMatchObject({ provider: "google", clientId });
	});

	it("refuses a bad token at /mcp with error=\"invalid_token\"", async () => {
		const res = await call(provider, env, "/mcp", initialize("1:2:3"));
		expect(res.status).toBe(401);
		expect(res.headers.get("WWW-Authenticate")).toBe(
			`Bearer realm="OAuth", error="invalid_token", resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
		);
	});
});

describe("Protected Resource Metadata (RFC 9728)", () => {
	it.each([
		["/mcp", `${BASE}/mcp`],
		["/sse", `${BASE}/sse`],
		["", BASE],
	])("serves the metadata of %j at RFC 9728 §3.1's well-known URL", async (path, resource) => {
		const res = await call(provider, env, `/.well-known/oauth-protected-resource${path}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("application/json");
		const metadata = (await res.json()) as Record<string, unknown>;
		expect(metadata).toEqual({
			resource,
			authorization_servers: [BASE],
			bearer_methods_supported: ["header"],
			resource_name: "Test MCP",
		});
		const as = (await (await call(provider, env, "/.well-known/oauth-authorization-server")).json()) as {
			issuer: string;
		};
		expect(metadata.authorization_servers).toEqual([as.issuer]);
	});
});

describe("the /authorize rate limit (doauth's run-1 audit lead 10)", () => {
	it("answers 429 with Retry-After once an address is over the limit, and stores nothing", async () => {
		env.AUTHORIZE_RATE_LIMITER = rateLimiter(2);
		const clientId = await registerClient(provider, env);
		const query = await authorizeQuery(clientId);
		const from = (ip: string) => call(provider, env, `/authorize?${query}`, { headers: { "CF-Connecting-IP": ip } });
		expect((await from("203.0.113.7")).status).toBe(200);
		expect((await from("203.0.113.7")).status).toBe(200);
		const stored = env.PENDING_LOGINS.objects.size;

		const res = await from("203.0.113.7");
		expect(res.status).toBe(429);
		expect(res.headers.get("Retry-After")).toBe("60");
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.text()).toContain("Too many sign-in attempts from your network");
		expect(env.PENDING_LOGINS.objects.size).toBe(stored);

		expect((await from("198.51.100.2")).status).toBe(200);
	});
});

describe("refresh token rotation for public clients (OAuth 2.1 §4.3.1)", () => {
	it("revokes the grant when a rotated-out refresh token comes back", async () => {
		const clientId = await registerClient(provider, env);
		const tokens = await loginForTokens(provider, env, clientId);
		const refresh = (token: string) =>
			call(provider, env, "/token", form({ grant_type: "refresh_token", refresh_token: token, client_id: clientId }));

		const first = await refresh(tokens.refresh_token);
		expect(first.status).toBe(200);
		const rotated = (await first.json()) as { access_token: string; refresh_token: string };

		const replay = await refresh(tokens.refresh_token);
		expect(replay.status).toBe(400);
		expect(await replay.json()).toEqual({
			error: "invalid_grant",
			error_description: "Refresh token already used; the grant is revoked",
		});
		expect([...oauthRecords(env).keys()].filter((k) => k.startsWith("grant:"))).toEqual([]);
		expect((await refresh(rotated.refresh_token)).status).toBe(400);
		expect((await call(provider, env, "/mcp", initialize(rotated.access_token))).status).toBe(401);
	});
});

describe("token and registration answers", () => {
	it("marks /token answers no-store (RFC 6749 §5.1)", async () => {
		const clientId = await registerClient(provider, env);
		const tokens = await loginForTokens(provider, env, clientId);
		const res = await call(
			provider,
			env,
			"/token",
			form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId }),
		);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(res.headers.get("Pragma")).toBe("no-cache");
	});

	it("registers without registration_client_uri, and gives a secret its client_secret_expires_at (RFC 7591 §3.2.1)", async () => {
		const res = await register(provider, env, undefined, { token_endpoint_auth_method: "client_secret_post" });
		expect(res.status).toBe(201);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = (await res.json()) as Record<string, unknown>;
		expect(body).not.toHaveProperty("registration_client_uri");
		expect(typeof body.client_secret).toBe("string");
		expect(body.client_secret_expires_at).toBe(0);
	});
});

describe("token binding (RFC 8707): this server's tokens are for its own resources only", () => {
	/** doauth.org's Worker: its own env (each server injects its own helpers), the same database */
	let doauthEnv: any;
	beforeEach(() => {
		doauthEnv = { ...makeEnv(), OAUTH_DB: env.OAUTH_DB };
	});
	const atDoauth = (path: string, init: RequestInit = {}) =>
		doauth.fetch(new Request(`${DOAUTH}${path}`, init), doauthEnv, ctx);
	const bearer = (token: string, init: RequestInit = {}) => ({ ...init, headers: { Authorization: `Bearer ${token}` } });
	const tokenRecord = (accessToken: string) =>
		JSON.parse(
			[...oauthRecords(env)].find(([key]) => key.startsWith(`token:${accessToken.split(":").slice(0, 2).join(":")}:`))![1],
		);
	const refresh = (server: (path: string, init: RequestInit) => Promise<Response>, clientId: string, token: string, resource?: string) => {
		const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: clientId });
		if (resource) body.set("resource", resource);
		return server("/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
	};
	const here = (path: string, init: RequestInit) => call(provider, env, path, init);

	/** A whole login here, with `resource` at /authorize and /token as an MCP client sends it */
	async function loginWithResource(clientId: string, resource: string) {
		const jar: Jar = new Map();
		const page = await call(provider, env, `/authorize?${await authorizeQuery(clientId, { resource })}`, {}, jar);
		expect(page.status).toBe(200);
		const choice = await call(provider, env, "/authorize", {
			method: "POST",
			body: new URLSearchParams({ provider: "google", state: dialogState(await page.text()) }),
		}, jar);
		const state = new URL(choice.headers.get("location") ?? "").searchParams.get("state") ?? "";
		const back = await call(provider, env, `/callback?code=upstream-code&state=${state}`, {}, jar);
		const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
		const res = await here("/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, code_verifier: VERIFIER, resource }),
		});
		expect(res.status).toBe(200);
		return (await res.json()) as { access_token: string; refresh_token: string };
	}

	it("lists its resources in its authorization server metadata (RFC 9728 §4)", async () => {
		const as = (await (await call(provider, env, "/.well-known/oauth-authorization-server")).json()) as any;
		expect(as.protected_resources).toEqual([BASE, `${BASE}/mcp`, `${BASE}/sse`]);
	});

	it("binds a login to the resource the client names, and accepts the token at /mcp and /sse", async () => {
		const clientId = await registerClient(provider, env);
		const tokens = await loginWithResource(clientId, `${BASE}/mcp`);
		expect(tokenRecord(tokens.access_token).audience).toEqual([`${BASE}/mcp`]);
		expect((await call(provider, env, "/mcp", initialize(tokens.access_token))).status).toBe(200);
		expect((await call(provider, env, "/sse", bearer(tokens.access_token))).status).toBe(200);
	});

	it("binds a login without a resource to the whole server", async () => {
		const clientId = await registerClient(provider, env);
		const tokens = await loginForTokens(provider, env, clientId);
		expect(tokenRecord(tokens.access_token).audience).toEqual([BASE]);
	});

	it("refuses another server's resource at /authorize, on the page, as invalid_target", async () => {
		const clientId = await registerClient(provider, env);
		const page = await call(provider, env, `/authorize?${await authorizeQuery(clientId, { resource: `${DOAUTH}/vault` })}`);
		expect(page.status).toBe(400);
		expect(page.headers.get("Location")).toBeNull();
		expect(await page.text()).toContain("not one of this server");
	});

	it("refuses doauth.org's tokens, and doauth.org refuses this server's", async () => {
		const clientId = await registerClient(provider, env);
		const mine = await loginForTokens(provider, env, clientId);
		const atVault = await atDoauth("/vault/wallet", bearer(mine.access_token));
		expect(atVault.status).toBe(401);
		expect(atVault.headers.get("WWW-Authenticate")).toBe('Bearer realm="OAuth", error="invalid_token"');
		expect((await atDoauth("/logout", bearer(mine.access_token, { method: "POST" }))).status).toBe(401);
		// nor does doauth.org's token endpoint serve this server's grant
		const other = await refresh(atDoauth, clientId, mine.refresh_token);
		expect(other.status).toBe(400);
		expect(((await other.json()) as any).error).toBe("invalid_target");

		// a doauth.org token, for its Vault API (a grant made there; the client registered on its hosts)
		const reg = await atDoauth("/register", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ redirect_uris: ["https://app.goplausible.xyz/cb"], token_endpoint_auth_method: "none" }),
		});
		const { client_id } = (await reg.json()) as { client_id: string };
		await atDoauth("/nothing");
		const { redirectTo } = await doauthEnv.OAUTH_PROVIDER.completeAuthorization({
			request: {
				responseType: "code", clientId: client_id, redirectUri: "https://app.goplausible.xyz/cb", scope: [], state: "s",
				codeChallenge: await s256(VERIFIER), codeChallengeMethod: "S256", resource: [`${DOAUTH}/vault`],
			},
			userId: "g-1", metadata: {}, scope: [], props: { email: "alice@example.com", provider: "google", id: "g-1", clientId: client_id },
		});
		const code = new URL(redirectTo).searchParams.get("code") ?? "";
		const theirs = (await (await atDoauth("/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, code_verifier: VERIFIER }),
		})).json()) as { access_token: string };
		expect(await (await atDoauth("/vault/wallet", bearer(theirs.access_token))).text()).toBe("vault ok");
		for (const [path, init] of [["/mcp", initialize(theirs.access_token)], ["/sse", bearer(theirs.access_token)]] as const) {
			const res = await call(provider, env, path, init);
			expect(res.status, path).toBe(401);
			expect(((await res.json()) as any).error_description).toBe("The access token was not issued for this resource");
		}
		expect(reached).toEqual([]);
	});

	it("narrows at refresh, never widens (RFC 8707 §2.2)", async () => {
		const clientId = await registerClient(provider, env);
		const tokens = await loginWithResource(clientId, `${BASE}/mcp`);
		const wider = await refresh(here, clientId, tokens.refresh_token, BASE);
		expect(wider.status).toBe(400);
		expect(((await wider.json()) as any).error).toBe("invalid_target");
		const same = await refresh(here, clientId, tokens.refresh_token, `${BASE}/mcp`);
		expect(same.status).toBe(200);
	});

	it("refuses a token from before binding; its refresh binds the grant here", async () => {
		const clientId = await registerClient(provider, env);
		const tokens = await loginForTokens(provider, env, clientId);
		for (const [key, value] of [...oauthRecords(env)]) {
			if (key.startsWith("grant:") || key.startsWith("token:")) {
				const record = JSON.parse(value);
				delete record.audience;
				oauthRecords(env).set(key, JSON.stringify(record));
			}
		}
		expect((await call(provider, env, "/mcp", initialize(tokens.access_token))).status).toBe(401);
		const res = await refresh(here, clientId, tokens.refresh_token, `${BASE}/mcp`);
		expect(res.status).toBe(200);
		const fresh = (await res.json()) as { access_token: string };
		expect((await call(provider, env, "/mcp", initialize(fresh.access_token))).status).toBe(200);
	});

	it("stays open to MCP clients on any host, which doauth.org refuses", async () => {
		const uris = ["https://claude.ai/api/mcp/auth_callback", "http://localhost:6274/oauth/callback"];
		const res = await register(provider, env, uris);
		expect(res.status).toBe(201);
		const { client_id } = (await res.json()) as { client_id: string };
		const page = await call(provider, env, `/authorize?${await authorizeQuery(client_id, { redirect_uri: uris[0] })}`);
		expect(page.status).toBe(200);
		const there = await doauth.fetch(new Request(`${DOAUTH}/authorize?${await authorizeQuery(client_id, { redirect_uri: uris[0] })}`), doauthEnv, ctx);
		expect(there.status).toBe(400);
	});
});

describe("invalid_client (RFC 6749 §5.2)", () => {
	it("is a 400 without a challenge when the client did not use HTTP Basic, and a 401 with one when it did", async () => {
		const grant = { grant_type: "refresh_token", refresh_token: "a:b:c" };
		const posted = await call(provider, env, "/token", form({ ...grant, client_id: "unknown-client" }));
		expect(posted.status).toBe(400);
		expect(posted.headers.get("WWW-Authenticate")).toBeNull();
		expect(((await posted.json()) as any).error).toBe("invalid_client");
		const basic = await call(provider, env, "/token", {
			...form(grant),
			headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${btoa("unknown-client:secret")}` },
		});
		expect(basic.status).toBe(401);
		expect(basic.headers.get("WWW-Authenticate")).toBe('Basic realm="OAuth"');
	});
});
