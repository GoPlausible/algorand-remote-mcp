// Part of the dOAuth login layer: master in doauth/client-worker/src, synced unchanged into
// algorand-remote-mcp and algorand-remote-mcp-lite by doauth's scripts/sync-oauth-provider.mjs.
import { DurableObject } from "cloudflare:workers";
import { endUnusedSignIn, UNUSED_SIGN_IN_TTL } from "./oauth-provider";
import { type Provider, revokeUpstreamToken } from "./workers-oauth-utils";

/** A finished sign-in whose provider token is to be revoked when the sign-in ends */
export interface SignInEnd {
	userId: string;
	grantId: string;
	provider: Provider;
	upstreamToken: string;
}

/** The provider's revocation is tried this many times, RETRY_MS apart */
const MAX_REVOCATIONS = 3;
const RETRY_MS = 60 * 60 * 1000;

/**
 * Holds one pending login step (an authorization request waiting for the provider picker, or a
 * login waiting for the provider's callback). One object per random value, named by
 * `<prefix><value>`, so each step has its own strongly consistent storage.
 *
 * `take` reads and deletes in one synchronous step, and an object runs one call at a time, so a
 * record is returned at most once: the strict single use RFC 6749 §10.12 and RFC 9700 §4.7.1 ask
 * of `state`. Workers KV can't give that, being eventually consistent across locations.
 *
 * An object named `signin:<userId>:<grantId>` has the class's second task (2026-12-29): it waits for
 * the end of a finished sign-in and then revokes the provider's token, as a logout does. It is in this
 * class because a new one would need a Durable Object migration on three servers, past which a deploy
 * can't be rolled back.
 */
export class PendingLogins extends DurableObject {
	/** Stores the record; it expires after `ttlSeconds` */
	async put(record: unknown, ttlSeconds: number): Promise<void> {
		const expiresAt = Date.now() + ttlSeconds * 1000;
		this.ctx.storage.kv.put("pending", { record, expiresAt });
		await this.ctx.storage.setAlarm(expiresAt);
	}

	/** Returns the record and deletes it, or null if there is none or it has expired */
	async take(): Promise<unknown | null> {
		// No await between reading and deleting: no other call can see the record in between
		const pending = this.ctx.storage.kv.get("pending") as
			| { record: unknown; expiresAt: number }
			| undefined;
		this.ctx.storage.kv.delete("pending");
		await this.ctx.storage.deleteAlarm();
		if (!pending || pending.expiresAt <= Date.now()) return null;
		return pending.record;
	}

	/** Keeps a finished sign-in's provider token until the sign-in ends, then revokes it */
	async revokeAtSignInEnd(signIn: SignInEnd): Promise<void> {
		this.ctx.storage.kv.put("signIn", { ...signIn, revocations: 0 });
		// The earliest end; the alarm asks the token store for the real one, which every use moves
		await this.ctx.storage.setAlarm(Date.now() + UNUSED_SIGN_IN_TTL * 1000);
	}

	/** Expiry of a record that was never taken, or the time to look at a sign-in */
	async alarm(): Promise<void> {
		this.ctx.storage.kv.delete("pending");
		const signIn = this.ctx.storage.kv.get("signIn") as
			| (SignInEnd & { revocations: number })
			| undefined;
		if (!signIn) return;

		let endsAt: number | null;
		try {
			endsAt = await endUnusedSignIn(this.env, signIn.userId, signIn.grantId);
		} catch (error) {
			console.error("[PENDING_LOGINS] A sign-in's end can't be read, trying again later:", error);
			await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
			return;
		}
		if (endsAt !== null) {
			await this.ctx.storage.setAlarm(endsAt * 1000);
			return;
		}

		// Over: unused for too long, or logged out or revoked before (then the provider may know already)
		const revoked = await revokeUpstreamToken(signIn.provider, signIn.upstreamToken, this.env);
		const revocations = signIn.revocations + 1;
		console.log("[PENDING_LOGINS] A sign-in is over:", {
			provider: signIn.provider,
			grantId: signIn.grantId,
			providerTokenRevoked: revoked,
			revocations,
		});
		if (!revoked && revocations < MAX_REVOCATIONS) {
			this.ctx.storage.kv.put("signIn", { ...signIn, revocations });
			await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
			return;
		}
		this.ctx.storage.kv.delete("signIn");
	}
}
