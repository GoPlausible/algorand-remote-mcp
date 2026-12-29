import { afterEach, beforeEach, expect, it, vi } from "vitest";
import OAuthProvider from "../src/oauth-provider";
import {
	type FetchCall,
	call,
	defaultWorld,
	installUpstream,
	loginForTokens,
	makeEnv,
	oauthRecords,
	providerOptions,
	registerClient,
} from "./oauthTestKit";

/**
 * A sign-in nobody uses for 48 hours ends, on this server as on every dOAuth server (the owner's
 * decision of 2026-12-29). The rule is in the synced files; doauth's client-worker tests it in full
 * (test/unused-sign-ins.test.js). These tests show that it holds with this server's setup.
 */

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2027-01-10T12:00:00Z");
const provider = new OAuthProvider(providerOptions());

let env: any;
let calls: FetchCall[];
let clientId: string;

beforeEach(async () => {
	vi.spyOn(Date, "now").mockReturnValue(START);
	env = makeEnv();
	calls = installUpstream(defaultWorld());
	clientId = await registerClient(provider, env);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const at = (hours: number) => vi.mocked(Date.now).mockReturnValue(START + hours * HOUR);
const refresh = (refreshToken: string) =>
	call(provider, env, "/token", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: clientId,
		}),
	});
const grants = () => [...oauthRecords(env).keys()].filter((key) => key.startsWith("grant:"));

it("goes on while it is used, and is refused 48 hours after its last access token", async () => {
	const first = await loginForTokens(provider, env, clientId);
	at(48);
	const used = await refresh(first.refresh_token);
	expect(used.status).toBe(200);
	const second = (await used.json()) as { refresh_token: string };
	at(48 + 49);
	const late = await refresh(second.refresh_token);
	expect(late.status).toBe(400);
	expect(await late.json()).toMatchObject({ error: "invalid_grant" });
});

it("has GitHub's token revoked with this server's GitHub app when it ends", async () => {
	await loginForTokens(provider, env, clientId, "github");
	const [name, timer] = [...env.PENDING_LOGINS.objects].find(([n]: [string]) =>
		n.startsWith("signin:"),
	);
	expect(name).toBe(grants()[0].replace("grant:", "signin:"));
	const revocations = () => calls.filter((c) => c.url.includes("/applications/github-id/"));

	at(48);
	await timer.alarm();
	expect(revocations()).toEqual([]);
	expect(grants()).toHaveLength(1);

	at(49);
	await timer.alarm();
	expect(revocations()[0].body).toContain("github-access-token");
	expect(grants()).toEqual([]);
});
