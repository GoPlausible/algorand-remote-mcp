import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OAuthProvider from "../src/oauth-provider";
import {
	BASE,
	authorizeQuery,
	call,
	defaultWorld,
	installUpstream,
	loginForTokens,
	makeEnv,
	oauthRecords,
	providerOptions,
	rateLimiter,
	register,
	registerClient,
} from "./oauthTestKit";

/**
 * The dOAuth protocol fixes of 2026-12-12, through the real OAuthProvider and OauthHandler (synced
 * from doauth/client-worker/src): Protected Resource Metadata (RFC 9728) with the two MCP endpoints
 * /sse and /mcp, the /authorize rate limit (doauth's run-1 audit lead 10), refresh token rotation for
 * public clients (OAuth 2.1 §4.3.1), no-store on token answers (RFC 6749 §5.1), and the registration
 * answer (RFC 7591 §3.2.1). The same file runs in algorand-remote-mcp and algorand-remote-mcp-lite.
 */

/** What reached each MCP endpoint, with the props the provider decrypted for it */
const reached: { path: string; method: string; props: any }[] = [];
const endpoint = (path: string) => ({
	async fetch(request: Request, _env: unknown, ctx: { props: unknown }) {
		reached.push({ path, method: request.method, props: structuredClone(ctx.props) });
		return Response.json({ jsonrpc: "2.0", id: 1, result: { endpoint: path } });
	},
});

/** The provider as src/index.ts sets it up: the two MCP endpoints, and Protected Resource Metadata */
const provider = new OAuthProvider(
	providerOptions({
		apiRoute: undefined,
		apiHandler: undefined,
		apiHandlers: { "/sse": endpoint("/sse") as any, "/mcp": endpoint("/mcp") as any },
		protectedResourceMetadata: { resourceName: "Test MCP" },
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
