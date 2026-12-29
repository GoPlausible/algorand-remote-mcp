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
	async fetch() {
		this.reached.push("fetch");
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
