import { McpAgent } from "agents/mcp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { compareSessionOwner, tieSessionsToUser } from "../src/utils/mcpSessions";

/**
 * An MCP session acts with the account of the user who started it, so only that user's token may use
 * it (doauth's review finding DA-05.3, 2026-12-15). These tests run the check in front of the MCP
 * library this repo has installed (agents/mcp), with stand-ins for the session objects: each records
 * who started it and what reached it.
 */

const ALICE = { provider: "google", id: "alice-sub", email: "alice@example.com" };
const MALLORY = { provider: "google", id: "mallory-sub", email: "mallory@example.com" };

const CALL = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } };
const INITIALIZE = {
	jsonrpc: "2.0",
	id: 0,
	method: "initialize",
	params: {
		protocolVersion: "2025-11-25",
		capabilities: {},
		clientInfo: { name: "test", version: "1" },
	},
};

/** One session's Durable Object, with the methods both library versions call on it */
class FakeSession {
	storage = new Map<string, unknown>();
	/** Everything the library did to this object: empty means the request never reached it */
	reached: string[] = [];
	messages: unknown[] = [];
	/** The requests the library sent to this object */
	requests: Request[] = [];

	private start(props: unknown) {
		if (props !== undefined && !this.storage.has("props")) this.storage.set("props", props);
	}
	// What src/index.ts's agent class adds
	async sessionOwner(user: { provider?: string; id?: string }) {
		return compareSessionOwner({ get: async (key: string) => this.storage.get(key) }, user);
	}
	// agents 0.0.95
	async _init(props: unknown) {
		this.reached.push("_init");
		this.start(props);
	}
	async isInitialized() {
		this.reached.push("isInitialized");
		return this.storage.has("initialized");
	}
	async setInitialized() {
		this.storage.set("initialized", true);
	}
	// agents 0.8.7
	async setName(_name: string, props?: unknown) {
		this.reached.push("setName");
		this.start(props);
	}
	async setInitializeRequest(request: unknown) {
		this.storage.set("initialized", request);
	}
	async getInitializeRequest() {
		return this.storage.get("initialized");
	}
	async destroy() {
		this.reached.push("destroy");
		this.storage.clear();
	}
	// Both
	async fetch(request: Request) {
		this.reached.push("fetch");
		this.requests.push(request);
		return { webSocket: { accept() {}, addEventListener() {}, send() {}, close() {} } };
	}
	async onSSEMcpMessage(_id: string, message: any) {
		this.reached.push("onSSEMcpMessage");
		this.messages.push(message instanceof Request ? await message.json() : message);
		return null;
	}
}

function fakeNamespace() {
	const objects = new Map<string, FakeSession>();
	let created = 0;
	return {
		objects,
		newUniqueId: () => ({ toString: () => `server-chosen-${++created}` }),
		idFromName: (name: string) => name,
		get(name: string) {
			if (!objects.has(name)) objects.set(name, new FakeSession());
			return objects.get(name) as FakeSession;
		},
	};
}

let ns: ReturnType<typeof fakeNamespace>;
let env: Record<string, unknown>;
const options = { binding: "SESSIONS" };
const sse = tieSessionsToUser(McpAgent.mount("/sse", options) as any, {
	...options,
	transport: "sse",
});
const mcp = tieSessionsToUser(McpAgent.serve("/mcp", options) as any, {
	...options,
	transport: "streamable-http",
});

const as = (props: unknown) => ({ props, waitUntil() {}, passThroughOnException() {} }) as any;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
	new Request(`https://mcp.example${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...headers,
		},
		body: JSON.stringify(body),
	});
/** The answer, or null when the library keeps the request open for the session's reply */
const settled = (response: Promise<Response>) =>
	Promise.race([response, new Promise<null>((resolve) => setTimeout(() => resolve(null), 100))]);

beforeEach(() => {
	ns = fakeNamespace();
	env = { SESSIONS: ns };
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("/sse (HTTP+SSE)", () => {
	/** Opens a session as `user` and returns its ID, from the endpoint event */
	async function open(user: unknown) {
		const response = await sse.fetch(new Request("https://mcp.example/sse"), env, as(user));
		expect(response.status).toBe(200);
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		const { value } = await reader.read();
		return /sessionId=([^&\s]+)/.exec(new TextDecoder().decode(value))?.[1] as string;
	}

	it("opens a session under an ID the server chooses, and its user can send messages to it", async () => {
		const id = await open(ALICE);
		expect(id).toBe("server-chosen-1");
		const response = await sse.fetch(
			post(`/sse/message?sessionId=${id}`, CALL),
			env,
			as(ALICE),
		);
		expect(response.status).toBe(202);
		expect(ns.get(`sse:${id}`).messages).toEqual([CALL]);
	});

	it.each(["planted", ""])(
		"refuses a session ID chosen by the client (%j), so a link can't plant one",
		async (planted) => {
			const response = await sse.fetch(
				new Request(`https://mcp.example/sse?sessionId=${planted}`),
				env,
				as(ALICE),
			);
			expect(response.status).toBe(400);
			expect(ns.objects.size).toBe(0);
		},
	);

	it("refuses another user's message, and the session never sees it", async () => {
		const id = await open(ALICE);
		const session = ns.get(`sse:${id}`);
		session.reached = [];
		const response = await sse.fetch(
			post(`/sse/message?sessionId=${id}`, CALL),
			env,
			as(MALLORY),
		);
		expect(response.status).toBe(404);
		expect(session.reached).toEqual([]);
		expect(session.messages).toEqual([]);
		expect(session.storage.get("props")).toEqual(ALICE);
	});

	it("answers an unknown session exactly as another user's", async () => {
		const id = await open(ALICE);
		const other = await sse.fetch(post(`/sse/message?sessionId=${id}`, CALL), env, as(MALLORY));
		const unknown = await sse.fetch(
			post("/sse/message?sessionId=nothing", CALL),
			env,
			as(MALLORY),
		);
		expect(unknown.status).toBe(other.status);
		expect(await unknown.text()).toBe(await other.text());
		expect(ns.get("sse:nothing").reached).toEqual([]);
	});
});

describe("/mcp (Streamable HTTP)", () => {
	/** A session `user` started, as the library leaves it after initialization */
	function started(user: unknown, id = "session-1") {
		const session = ns.get(`streamable-http:${id}`);
		session.storage.set("props", user);
		session.storage.set("initialized", INITIALIZE);
		return session;
	}

	it("starts a session for the caller, under an ID the server chooses", async () => {
		await settled(mcp.fetch(post("/mcp", INITIALIZE), env, as(ALICE)));
		const session = ns.objects.get("streamable-http:server-chosen-1");
		expect(session?.storage.get("props")).toEqual(ALICE);
		expect(session?.reached).toContain("fetch");
	});

	it("lets the session's own user through", async () => {
		const session = started(ALICE);
		await settled(
			mcp.fetch(post("/mcp", CALL, { "mcp-session-id": "session-1" }), env, as(ALICE)),
		);
		expect(session.reached).toContain("fetch");
	});

	it.each(["POST", "GET", "DELETE"])(
		"refuses another user's %s, and the session never sees it",
		async (method) => {
			const session = started(ALICE);
			const headers = { "mcp-session-id": "session-1", accept: "text/event-stream" };
			const request =
				method === "POST"
					? post("/mcp", CALL, { "mcp-session-id": "session-1" })
					: new Request("https://mcp.example/mcp", { method, headers });
			const response = await settled(mcp.fetch(request, env, as(MALLORY)));
			// MCP 2025-11-25, Session Management: 404 makes the client start a new session
			expect(response?.status).toBe(404);
			expect(await response?.json()).toEqual({
				jsonrpc: "2.0",
				error: { code: -32001, message: "Session not found" },
				id: null,
			});
			expect(session.reached).toEqual([]);
			expect(session.storage.get("props")).toEqual(ALICE);
		},
	);

	it.each(["nothing", ""])("answers 404 for a session that doesn't exist (%j)", async (id) => {
		const response = await settled(
			mcp.fetch(post("/mcp", INITIALIZE, { "mcp-session-id": id }), env, as(ALICE)),
		);
		expect(response?.status).toBe(404);
		expect(ns.get(`streamable-http:${id}`).reached).toEqual([]);
	});
});

describe("what reaches the library", () => {
	const seen: Request[] = [];
	const recorder = {
		fetch: async (request: Request) => {
			seen.push(request);
			return new Response("ok");
		},
	};
	/** What a client could send to pass for another user in the library's own language */
	const FORGED = {
		"X-PartyKit-Props": JSON.stringify(ALICE),
		"x-partykit-room": "streamable-http:other",
		"cf-mcp-method": "SSE",
		"cf-mcp-message": "e30=",
	};
	const internal = (headers: Headers) =>
		[...headers.keys()].filter((name) => /^(x-partykit-|cf-mcp-)/.test(name));

	beforeEach(() => {
		seen.length = 0;
	});

	it.each(["sse", "streamable-http"] as const)(
		"never carries the library's internal headers from a client (%s), with or without a session",
		async (transport) => {
			const handler = tieSessionsToUser(recorder, { ...options, transport });
			ns.get(`${transport}:session-1`).storage.set("props", MALLORY);
			const requests =
				transport === "sse"
					? [
							new Request("https://mcp.example/sse", { headers: FORGED }),
							post("/sse/message?sessionId=session-1", CALL, FORGED),
						]
					: [
							post("/mcp", INITIALIZE, FORGED),
							post("/mcp", CALL, { ...FORGED, "mcp-session-id": "session-1" }),
						];
			for (const request of requests) {
				expect((await handler.fetch(request, env, as(MALLORY))).status).toBe(200);
			}
			expect(seen).toHaveLength(2);
			for (const request of seen) expect(internal(request.headers)).toEqual([]);
			// The rest of the request arrives unchanged
			expect(seen[1].method).toBe("POST");
			expect(seen[1].headers.get("content-type")).toBe("application/json");
			expect(await seen[1].json()).toEqual(CALL);
			// The log names the headers, never what they said
			expect(JSON.stringify((console.warn as any).mock.calls)).not.toMatch(/alice/);
		},
	);

	it("is the client's own request when it carries none of them", async () => {
		const handler = tieSessionsToUser(recorder, { ...options, transport: "streamable-http" });
		const request = post("/mcp", INITIALIZE);
		await handler.fetch(request, env, as(ALICE));
		expect(seen[0]).toBe(request);
	});

	it("reaches the session's object without them, through the installed library", async () => {
		const session = ns.get("streamable-http:session-1");
		session.storage.set("props", MALLORY);
		session.storage.set("initialized", INITIALIZE);
		await settled(
			mcp.fetch(
				post("/mcp", CALL, { ...FORGED, "mcp-session-id": "session-1" }),
				env,
				as(MALLORY),
			),
		);
		expect(session.requests).toHaveLength(1);
		expect(session.requests[0].headers.get("x-partykit-props")).toBeNull();
	});
});

describe("a session that can't start because of the account", () => {
	/** The library's handler, failing as it does when the agent's init() throws */
	const failing = (message: string) =>
		tieSessionsToUser(
			{
				fetch: async () => {
					throw new Error(message);
				},
			},
			{ ...options, transport: "streamable-http" },
		);

	it.each([
		[
			"Failed to ensure user account: This X account was created before dOAuth recorded which X user it belongs to. Ask GoPlausible to link it to you",
			403,
			/^This X account was created before .* link it to you$/,
		],
		[
			"Failed to ensure user account: This account belongs to a different twitter user",
			403,
			/^This account belongs to a different twitter user$/,
		],
		[
			"Failed to ensure user account: The wallet is being created; try again in 2 seconds",
			503,
			/^The wallet is being created; try again in 2 seconds$/,
		],
	])("tells the user why: %s", async (message, status, text) => {
		const response = await failing(message).fetch(post("/mcp", INITIALIZE), env, as(ALICE));
		expect(response.status).toBe(status);
		const body = (await response.json()) as any;
		expect(body).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 }, id: null });
		expect(body.error.message).toMatch(text);
	});

	it("says nothing about any other failure", async () => {
		await expect(
			failing("Failed to ensure user account: internal detail").fetch(
				post("/mcp", INITIALIZE),
				env,
				as(ALICE),
			),
		).rejects.toThrow("internal detail");
	});
});

describe("whose session it is", () => {
	const storageOf = (props: unknown) => ({ get: async () => props });

	it("is decided by the provider and the provider's user ID together", async () => {
		const storage = storageOf(ALICE);
		expect(await compareSessionOwner(storage, ALICE)).toBe("same");
		// The same person through another app, or after an e-mail change
		expect(await compareSessionOwner(storage, { ...ALICE, email: "new@example.com" })).toBe(
			"same",
		);
		expect(await compareSessionOwner(storage, MALLORY)).toBe("other");
		// A GitHub user and an X user can have the same number
		expect(await compareSessionOwner(storage, { ...ALICE, provider: "github" })).toBe("other");
		// The same e-mail address, another provider user (a recycled address)
		expect(await compareSessionOwner(storage, { ...ALICE, id: "new-holder" })).toBe("other");
	});

	it("is nobody's without a stored user, and a caller without an ID owns none", async () => {
		expect(await compareSessionOwner(storageOf(undefined), ALICE)).toBe("none");
		expect(await compareSessionOwner(storageOf({}), ALICE)).toBe("none");
		expect(await compareSessionOwner(storageOf({}), {})).toBe("none");
		expect(await compareSessionOwner(storageOf(ALICE), {})).toBe("other");
		expect(await compareSessionOwner(storageOf(ALICE), { provider: "google" })).toBe("other");
	});

	it("logs a refusal without the session ID or who the user is", async () => {
		const session = ns.get("streamable-http:secret-session");
		session.storage.set("props", ALICE);
		await mcp.fetch(
			post("/mcp", CALL, { "mcp-session-id": "secret-session" }),
			env,
			as(MALLORY),
		);
		const logged = JSON.stringify((console.warn as any).mock.calls);
		expect(logged).toMatch(/another user/);
		expect(logged).not.toMatch(/secret-session|alice|mallory/);
	});
});
