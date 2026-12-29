/**
 * Ties every MCP session to the user who started it (doauth's review finding DA-05.3, 2026-12-15;
 * the owner's go-ahead, 2026-12-27).
 *
 * A session is one Durable Object of the MCP agent, named by its transport and session ID. Its tools
 * sign with the account of the user who started it, whoever sends the message, and the MCP library
 * (agents/mcp) finds the object by the session ID alone. So the ID alone would decide whose key
 * signs. MCP 2025-11-25, Security Best Practices, "Session Hijacking": servers "MUST NOT use sessions
 * for authentication" and "SHOULD bind session IDs to user-specific information".
 *
 * tieSessionsToUser stands in front of each transport's handler, before the library touches a
 * session:
 * - every request that names a session must carry a token of the user who started it;
 * - GET /sse may not choose the session's ID. The library would take one from the URL, so a link
 *   could plant an ID its author already knows. Only the server chooses IDs.
 *
 * This file is the master; algorand-remote-mcp-lite runs a byte-identical copy (doauth's
 * scripts/sync-oauth-provider.mjs).
 */

/** The user a token names: the props the OAuth provider decrypts from it (src/types.ts) */
export interface SessionUser {
	provider?: string;
	/** The provider's permanent user ID */
	id?: string;
}

/** Whose session it is: nobody's (no such session), the caller's, or another user's */
export type SessionOwner = "none" | "same" | "other";

/**
 * Compares a session's stored user with the caller. It runs inside the session's object, on the
 * props the library stored there when the session started. A user is a provider and that provider's
 * user ID: e-mail addresses and X usernames can change hands, and two providers can give two people
 * the same ID.
 */
export async function compareSessionOwner(
	storage: { get(key: string): Promise<unknown> },
	user: SessionUser,
): Promise<SessionOwner> {
	const owner = (await storage.get("props")) as SessionUser | undefined;
	if (!owner?.provider || !owner.id) return "none";
	if (!user.provider || !user.id) return "other";
	return owner.provider === user.provider && String(owner.id) === String(user.id)
		? "same"
		: "other";
}

interface TransportHandler {
	fetch(request: Request, env: any, ctx: any): Promise<Response>;
}

export interface SessionTransport {
	/** The Durable Object binding of the agent class, which must have a `sessionOwner(user)` method */
	binding: string;
	transport: "sse" | "streamable-http";
}

/** Puts the check in front of a transport's handler (McpAgent.mount or McpAgent.serve) */
export function tieSessionsToUser(
	handler: TransportHandler,
	{ binding, transport }: SessionTransport,
): TransportHandler {
	return {
		async fetch(request, env, ctx) {
			// Where the library reads the ID, read the same way
			const sessionId =
				transport === "sse"
					? new URL(request.url).searchParams.get("sessionId")
					: request.headers.get("mcp-session-id");

			// A request that names no session starts one, or the library refuses it. An empty ID is a name
			// too: the library would send everyone who gives one to the same object.
			if (sessionId === null || request.method === "OPTIONS") {
				return handler.fetch(request, env, ctx);
			}
			if (transport === "sse" && request.method === "GET") {
				console.warn("[MCP_SESSIONS] Refused: the client chose the session ID");
				return new Response(
					"The server chooses the session ID: connect without a sessionId",
					{
						status: 400,
					},
				);
			}

			const user: SessionUser = { provider: ctx.props?.provider, id: ctx.props?.id };
			const namespace = env[binding];
			const session = namespace.get(namespace.idFromName(`${transport}:${sessionId}`));
			const owner: SessionOwner = await session.sessionOwner(user);
			if (owner !== "same") {
				// The same answer for both, so it doesn't tell which IDs exist. MCP 2025-11-25, "Session
				// Management": a client that gets a 404 MUST start a new session.
				console.warn(
					owner === "other"
						? "[MCP_SESSIONS] Refused: the session belongs to another user"
						: "[MCP_SESSIONS] Refused: no such session",
					{ transport, method: request.method, provider: user.provider },
				);
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						error: { code: -32001, message: "Session not found" },
						id: null,
					}),
					{ status: 404, headers: { "Content-Type": "application/json" } },
				);
			}
			return handler.fetch(request, env, ctx);
		},
	};
}
