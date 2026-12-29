// Part of the dOAuth login layer: master in doauth/client-worker/src, synced unchanged into
// algorand-remote-mcp and algorand-remote-mcp-lite by doauth's scripts/sync-oauth-provider.mjs.
// workers-oauth-utils.ts

import type { Context } from "hono";
import type { AuthRequest, ClientInfo, OAuthHelpers } from "./oauth-provider";
import { COOKIE_PREFIX, oauthServerInfo } from "./oauth-server-info";
import type { PendingLogins, SignInEnd } from "./pending-logins";

/** What each sign-in provider is asked to share (the upstream scopes), shown on the picker too */
export const UPSTREAM_SCOPES: Record<Provider, string> = {
	google: "email profile",
	github: "read:user user:email",
	twitter: "tweet.read users.read",
	linkedin: "openid profile email",
};

const PROVIDER_LABELS: Record<Provider, string> = {
	google: "Google",
	github: "GitHub",
	twitter: "X",
	linkedin: "LinkedIn",
};

// --- Pending logins ---
//
// A login request never travels through the browser. Each step stores it in a PendingLogins
// Durable Object named by a random value, sends only that value onward, and sets a cookie
// holding the same value:
//   GET /authorize   stores `authorize:<value>`; the dialog form posts the value back.
//   POST /authorize  takes that record and stores `login:<value>` (with the X PKCE verifier);
//                    the value is the `state` sent to the provider.
//   GET /callback    takes the `login:` record.
// Taking a record requires the matching cookie and deletes the record, so each value works
// once, only in the browser that started the login, and only for 10 minutes
// (RFC 6749 §10.12, RFC 9700 §4.7.1). Ported from doauth's client-worker.
//
// Each pending record has a cookie of its own, named after its value (pendingCookieName), so
// logins started at the same time in several tabs or apps of one browser each keep theirs and
// none replaces another's. Each cookie lasts 10 minutes at most and is cleared when its record is
// used. A SameSite=Lax cookie can be set only by a same-site request or a top-level navigation to
// this host (RFC 6265bis §5.7, step 18), so no page elsewhere can fill a browser with them.

export const PROVIDERS = ["google", "github", "twitter", "linkedin"] as const;
export type Provider = (typeof PROVIDERS)[number];

export function isProvider(value: unknown): value is Provider {
	return typeof value === "string" && (PROVIDERS as readonly string[]).includes(value);
}

/** A login on its way to the provider and back, stored under `login:<state>` */
export interface PendingLogin {
	provider: Provider;
	authReqInfo: AuthRequest;
	/** X only: the PKCE verifier this server uses toward X */
	codeVerifier?: string;
}

export const LOGIN_TTL_SECONDS = 600;
export const AUTHORIZE_KEY_PREFIX = "authorize:";
export const LOGIN_KEY_PREFIX = "login:";
// The bases of the cookie names, one cookie per pending record: `<base>-<tag of its value>`.
// __Host-: Secure, Path=/ and no Domain, so no other host can set or overwrite it (RFC 6265bis §4.1.3.2)
export const AUTHORIZE_COOKIE = `__Host-${COOKIE_PREFIX}-authorize`;
export const LOGIN_COOKIE = `__Host-${COOKIE_PREFIX}-login`;

/** Cookies of the remembered-approval shortcut, removed on 2026-11-20; cleared wherever we can */
export const LEGACY_COOKIES = [
	`${COOKIE_PREFIX}-approved-clients`,
	`${COOKIE_PREFIX}-provider-preference`,
] as const;

/** 32 random bytes, base64url: always 43 characters */
const PENDING_VALUE = /^[A-Za-z0-9_-]{43}$/;

export function generatePendingValue(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return _b64url(bytes);
}

/**
 * The name of the cookie that ties the pending record `value` to this browser: the base, then the
 * first 16 characters of the value's SHA-256 (base64url), so the name gives nothing of the value away
 */
export async function pendingCookieName(base: string, value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return `${base}-${_b64url(new Uint8Array(digest)).slice(0, 16)}`;
}

/** HttpOnly, Secure, SameSite=Lax: sent on the provider's top-level redirect back, never readable by scripts */
export async function pendingCookie(base: string, value: string): Promise<string> {
	return `${await pendingCookieName(base, value)}=${value}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${LOGIN_TTL_SECONDS}`;
}

/** Clears the cookie of the pending record `value` only, leaving the other logins' cookies alone */
export async function clearPendingCookie(base: string, value: string): Promise<string> {
	return `${await pendingCookieName(base, value)}=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0`;
}

function readCookie(cookieHeader: string | null, name: string): string | null {
	if (!cookieHeader) return null;
	for (const part of cookieHeader.split(";")) {
		const cookie = part.trim();
		if (cookie.startsWith(`${name}=`)) return cookie.slice(name.length + 1);
	}
	return null;
}

function timingSafeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

function pendingObject(namespace: DurableObjectNamespace<PendingLogins>, name: string) {
	return namespace.get(namespace.idFromName(name));
}

/** Stores a pending record under `<keyPrefix><value>` for LOGIN_TTL_SECONDS */
export async function storePendingRecord(
	namespace: DurableObjectNamespace<PendingLogins>,
	keyPrefix: string,
	value: string,
	record: unknown,
): Promise<void> {
	await pendingObject(namespace, `${keyPrefix}${value}`).put(record, LOGIN_TTL_SECONDS);
}

/**
 * Takes the pending record that `value` names, if this browser holds the matching cookie,
 * and deletes it so the value can't be used again.
 * @param cookieBase - AUTHORIZE_COOKIE or LOGIN_COOKIE; the cookie's name is derived from `value`
 * @returns The record, or null if the value is malformed, the cookie is missing or different,
 *   or the record has expired or was already used.
 */
export async function takePendingRecord<T>(
	namespace: DurableObjectNamespace<PendingLogins>,
	request: Request,
	cookieBase: string,
	keyPrefix: string,
	value: unknown,
): Promise<T | null> {
	if (typeof value !== "string" || !PENDING_VALUE.test(value)) return null;
	const cookie = readCookie(
		request.headers.get("Cookie"),
		await pendingCookieName(cookieBase, value),
	);
	if (!cookie || !timingSafeEqual(cookie, value)) return null;

	return ((await pendingObject(namespace, `${keyPrefix}${value}`).take()) as T | null) ?? null;
}

/**
 * Providers whose access token outlives an unused sign-in: GitHub ends one only after a year without
 * use, LinkedIn after 60 days. Google's lasts an hour and X's two (no offline.access scope), so nothing
 * is left of those to revoke.
 */
const LONG_LIVED_UPSTREAM_TOKENS: readonly Provider[] = ["github", "linkedin"];

/**
 * Has the provider's token revoked when the new sign-in ends without a logout (48 hours without use,
 * UNUSED_SIGN_IN_TTL in oauth-provider.ts): the one part of a logout the store's own end can't do,
 * because only the app's token opens the grant's props. A failure here is logged and never stops the
 * login: the sign-in itself ends all the same.
 */
export async function revokeUpstreamAtSignInEnd(
	namespace: DurableObjectNamespace<PendingLogins>,
	signIn: SignInEnd,
): Promise<void> {
	if (!LONG_LIVED_UPSTREAM_TOKENS.includes(signIn.provider)) return;
	try {
		await pendingObject(namespace, `signin:${signIn.userId}:${signIn.grantId}`).revokeAtSignInEnd(signIn);
	} catch (error) {
		console.error("[WORKER_OAUTH_UTILS] The provider token's revocation could not be scheduled:", error);
	}
}

// --- Rate limit of the login steps (run-1 audit lead 10) ---
//
// Every GET /authorize stores a pending record before the user does anything, and so does every
// POST /authorize that names one: one Durable Object each. Nobody needs to be signed in to send
// them, so one address could fill the account with them. The AUTHORIZE_RATE_LIMITER binding (the
// Workers rate limiter, `ratelimits` in wrangler.jsonc) caps the two steps together per address
// (CF-Connecting-IP). A real sign-in uses two (the picker, then the provider choice); the limit is
// set far above what a person, or many people behind one address, can reach. The limiter counts
// per Cloudflare location and only roughly (its counts are eventually consistent), so it stops a
// flood from one address, not an attack spread over many. Without the binding there is no limit.

/** The Workers rate limiting binding, as far as this file uses it */
export interface RateLimiter {
	limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Seconds a refused sign-in step is told to wait: the limiter's period */
export const AUTHORIZE_RETRY_AFTER_SECONDS = 60;

/**
 * Counts one sign-in step for the request's address.
 * @returns null when the step may go on (or there is no limiter); else the 429 page to answer with
 */
export async function authorizeRateLimited(
	limiter: RateLimiter | undefined,
	request: Request,
): Promise<Response | null> {
	if (!limiter) return null;
	const key = request.headers.get("CF-Connecting-IP") || "unknown";
	const { success } = await limiter.limit({ key });
	if (success) return null;
	console.warn("[WORKER_OAUTH_UTILS] Sign-in rate limit reached");
	// RFC 6585 §4: 429 Too Many Requests, with Retry-After
	return renderLoginErrorPage(
		{
			status: 429,
			eyebrow: "Too many sign-ins",
			title: "Too many sign-in attempts from your network",
			message:
				"This server has received an unusual number of sign-in requests from your network address in the last minute, so it has paused new ones for a moment.",
			steps: [
				"Wait a minute, then go back to the application and start the sign-in again.",
				"If this keeps happening, something on your network may be sending sign-in requests automatically.",
			],
		},
		{ "Retry-After": String(AUTHORIZE_RETRY_AFTER_SECONDS) },
	);
}

// --- Helper Functions ---

function _b64url(u8: Uint8Array) {
	return btoa(String.fromCharCode(...u8))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}
export function generateCodeVerifier(): string {
	const bytes = new Uint8Array(64);
	crypto.getRandomValues(bytes);
	// 43..128 chars allowed; 64 is fine
	return _b64url(bytes).slice(0, 64);
}
export async function computeS256CodeChallenge(verifier: string): Promise<string> {
	const enc = new TextEncoder().encode(verifier);
	const hash = await crypto.subtle.digest("SHA-256", enc);
	return _b64url(new Uint8Array(hash));
}

/**
 * Configuration for the approval dialog
 */
export interface ApprovalDialogOptions {
	/**
	 * Client information to display in the approval dialog
	 */
	client: ClientInfo | null;
	/**
	 * The redirect URI this request will return to, already validated against the client's
	 * registration. Shown prominently: it is the one fact about the client this server can vouch for.
	 */
	redirectUri: string;
	/**
	 * The scopes the client asked for, shown to the user
	 */
	scope?: string[];
	/**
	 * Server information to display in the approval dialog
	 */
	server: {
		name: string;
		logo?: string;
		description?: string;
		/** The page icon: a URL or a data: URL */
		favicon?: string;
		/** What the client can do once the user continues, completing "If you continue, ..." */
		accessSummary: string;
		/** The name in the "Powered by" footer */
		poweredBy?: string;
	};
	/**
	 * Opaque value naming the pending authorization request on the server.
	 * The form posts it back; the request itself never goes to the browser.
	 */
	state: string;
}

// --- Pages ---
//
// Every page the login layer shows (the provider picker and the error pages) is built here, in the
// design of the GoPlausible app (goplausible-worker/dapp: src/theme/tokens.css, the intro and home
// views): its colour tokens for the dark and light themes, its type, radii, shadows and motion. The
// theme follows the device's setting (prefers-color-scheme). Branding comes from each server's
// oauth-server-info.ts; nothing here is specific to one server.
//
// Each page has a strict Content-Security-Policy: no source by default, the one inline style and
// script allowed by a per-response nonce, images only from this origin, data: URLs and the origin of
// the server's own logo and icon, no framing (RFC 9700 §4.16), no caching. No page loads anything
// from a third party: the provider marks are inline SVG and the fonts are system fallbacks unless the
// visitor has the brand fonts installed. The picker sets no form-action: browsers apply it to the
// redirects that follow the form too, and the form's POST ends in a redirect to the provider.

/** The look of every login-layer page: the GoPlausible app's tokens, dark first, light by device setting */
const LOGIN_PAGE_CSS = `
:root{color-scheme:dark;--bg:#060b07;--ink:#eef6ea;--dim:#9db39a;--green:#62d02c;--lime:#8ff05a;--deep:#3d9e1e;--ice:#8fe3ff;--line:rgba(120,220,80,.3);--glass:rgba(12,24,14,.78);--glass2:rgba(20,38,22,.62);--glass-hi:rgba(20,38,22,.9);--well:rgba(8,16,10,.55);--shadow:rgba(0,0,0,.5);--glow:rgba(98,208,44,.14);--danger:#ff8a8a;--font:'Space Grotesk',system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;--mono:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--ease:cubic-bezier(.2,.7,.2,1)}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f3f7f1;--ink:#0f1c10;--dim:#4a5d4b;--green:#2a7411;--lime:#236b0c;--deep:#1d5a09;--ice:#0a6d90;--line:rgba(47,125,18,.26);--glass:rgba(255,255,255,.84);--glass2:rgba(233,243,228,.92);--glass-hi:rgba(222,238,212,.98);--well:rgba(228,238,222,.75);--shadow:rgba(34,60,24,.14);--glow:rgba(98,208,44,.18);--danger:#b3261e}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;background:radial-gradient(900px 700px at 30% 10%,var(--glow),transparent 70%),var(--bg);color:var(--ink);font:400 15px/1.5 var(--font);-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
body::before{content:"";position:fixed;inset:0;background-image:linear-gradient(var(--line) 1px,transparent 1px),linear-gradient(90deg,var(--line) 1px,transparent 1px);background-size:120px 120px;opacity:.18;-webkit-mask-image:radial-gradient(70% 70% at 50% 50%,#000,transparent);mask-image:radial-gradient(70% 70% at 50% 50%,#000,transparent);pointer-events:none}
a{color:var(--lime)}a:hover{color:var(--green)}
:focus-visible{outline:2px solid var(--green);outline-offset:3px}
h1{margin:0;font-size:clamp(26px,4.2vw,38px);line-height:1.08;font-weight:700;letter-spacing:-.6px;text-wrap:pretty}
h2{margin:0;font-size:19px;line-height:1.2;font-weight:700;letter-spacing:-.3px}
p{margin:0}
.gp-page{position:relative;width:min(600px,100% - 32px);margin:0 auto;padding:clamp(20px,6vh,64px) 0 40px;display:flex;flex-direction:column;gap:18px}
.gp-page.gp-wide{width:min(1040px,100% - 32px)}
.gp-brand{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.gp-brand img{height:44px;width:auto;max-width:200px;object-fit:contain;display:block}
.gp-brand-desc{color:var(--dim);font-size:14px;max-width:760px;text-wrap:pretty}
.gp-eyebrow{font-family:var(--mono);font-size:12px;letter-spacing:2.5px;text-transform:uppercase;color:var(--green)}
.gp-glass{position:relative;border-radius:22px;background:var(--glass);border:1px solid var(--line);box-shadow:0 40px 100px var(--shadow);padding:clamp(22px,3.5vw,36px);display:flex;flex-direction:column;gap:16px;min-width:0}
.gp-lead{font-size:clamp(16px,1.4vw,18px);color:var(--dim);text-wrap:pretty;overflow-wrap:anywhere}
.gp-label{font-family:var(--mono);font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:var(--dim)}
.gp-status{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.gp-badge{width:34px;height:34px;border-radius:50%;display:grid;place-items:center;flex:none;font:700 16px/1 var(--mono);color:var(--danger);border:1px solid color-mix(in srgb,var(--danger) 55%,transparent);background:color-mix(in srgb,var(--danger) 12%,transparent)}
.gp-code{margin-left:auto;font-family:var(--mono);font-size:12px;color:var(--dim);padding:4px 10px;border-radius:999px;border:1px solid var(--line)}
.gp-detail{margin:0;max-height:260px;overflow:auto;padding:14px 16px;border-radius:14px;background:var(--well);border:1px solid var(--line);font:400 13px/1.55 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere}
.gp-next{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:8px;counter-reset:gp}
.gp-next li{position:relative;padding:12px 14px 12px 48px;border-radius:14px;background:var(--glass2);border:1px solid var(--line);counter-increment:gp;text-wrap:pretty}
.gp-next li::before{content:counter(gp);position:absolute;left:12px;top:11px;width:24px;height:24px;border-radius:50%;display:grid;place-items:center;font:600 12px/1 var(--mono);color:var(--lime);border:1px solid var(--green)}
.gp-picker{display:grid;gap:clamp(22px,3vw,34px);grid-template-columns:minmax(0,1fr)}
@media (min-width:880px){.gp-picker{grid-template-columns:minmax(0,1.2fr) minmax(0,.8fr)}.gp-aside{border-left:1px solid var(--line);padding-left:clamp(22px,3vw,34px)}}
.gp-main,.gp-aside{display:flex;flex-direction:column;gap:14px;min-width:0}
.gp-client{color:var(--lime);overflow-wrap:anywhere}
.gp-notice{font-size:14px;color:var(--dim)}
.gp-destination{padding:12px 14px;border-radius:14px;background:var(--well);border:1px solid var(--line);overflow-wrap:anywhere}
.gp-destination strong{font-family:var(--mono);font-weight:500;color:var(--lime)}
.gp-callout{padding:14px 16px;border-radius:14px;border:1px solid color-mix(in srgb,var(--green) 55%,transparent);background:color-mix(in srgb,var(--green) 9%,transparent);text-wrap:pretty}
.gp-scopes{display:flex;flex-direction:column;gap:8px}
.gp-chips{display:flex;flex-wrap:wrap;gap:6px}
.gp-chips>div{font:400 12px/1.3 var(--mono);padding:6px 12px;border-radius:999px;border:1px solid var(--line);background:var(--glass2);color:var(--lime);overflow-wrap:anywhere}
.gp-trust{font-weight:500;overflow-wrap:anywhere}
.gp-trust strong{font-family:var(--mono);font-weight:500;color:var(--lime)}
.gp-providers{display:grid;gap:10px;grid-template-columns:minmax(0,1fr)}
@media (min-width:520px){.gp-providers{grid-template-columns:repeat(2,minmax(0,1fr))}}
.gp-provider{display:flex;align-items:center;gap:12px;width:100%;min-height:58px;padding:12px 16px;border-radius:16px;border:1px solid var(--line);background:var(--glass2);color:var(--ink);font:600 16px/1.2 var(--font);text-align:left;cursor:pointer;transition:border-color .15s,background .15s,transform .15s}
.gp-provider:hover{border-color:var(--green);background:var(--glass-hi);transform:translateY(-2px)}
.gp-provider svg{width:30px;height:30px;flex:none;display:block}
.gp-go{margin-left:auto;color:var(--green);font-size:20px;line-height:1}
.gp-busy .gp-provider{pointer-events:none;opacity:.55}
.gp-busy .gp-provider.gp-chosen{opacity:1;border-color:var(--green)}
.gp-chosen .gp-go{animation:gpSpin .9s linear infinite}
.gp-actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px}
.gp-btn{display:inline-flex;align-items:center;gap:10px;padding:11px 20px;border-radius:14px;border:1.5px solid var(--line);background:transparent;color:var(--ink);font:600 15px/1.2 var(--font);cursor:pointer;transition:border-color .15s,color .15s}
.gp-btn:hover{border-color:var(--green);color:var(--lime)}
.gp-quiet{font-size:14px;color:var(--dim)}
.gp-facts{margin:0;display:flex;flex-direction:column}
.gp-facts>div{display:grid;gap:3px;padding:10px 0;border-top:1px solid var(--line)}
.gp-facts dt{font-family:var(--mono);font-size:12px;color:var(--dim)}
.gp-facts dd{margin:0;font:400 13px/1.5 var(--mono);overflow-wrap:anywhere}
.gp-shares{display:flex;flex-direction:column}
.gp-shares>div{font:400 13px/1.5 var(--mono);padding:8px 0;border-top:1px solid var(--line)}
.gp-foot{display:flex;flex-wrap:wrap;justify-content:center;gap:6px 14px;font-family:var(--mono);font-size:12px;color:var(--dim)}
.gp-foot a{color:var(--dim)}.gp-foot a:hover{color:var(--lime)}
@keyframes gpIn{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}
@keyframes gpSpin{to{transform:rotate(360deg)}}
.gp-in{animation:gpIn .7s var(--ease) both}
.gp-d1{animation-delay:.08s}.gp-d2{animation-delay:.16s}.gp-d3{animation-delay:.24s}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

/**
 * The provider marks: the GoPlausible app's OAuth glyphs (dapp src/components/intro/BrandMarks.jsx,
 * OAuthIcon), inline so the page loads nothing from the providers' sites
 */
const PROVIDER_MARKS: Record<Provider, string> = {
	google:
		'<path d="M12 6.5a5.5 5.5 0 1 0 5.3 7h-5.3v-2.2h7.6c.1.4.1.8.1 1.2a7.7 7.7 0 1 1-2.3-5.5l-1.6 1.6A5.4 5.4 0 0 0 12 6.5z"/>',
	github:
		'<path d="M12 5.5a6.5 6.5 0 0 0-2.1 12.7c.3 0 .4-.1.4-.3v-1.2c-1.8.4-2.2-.8-2.2-.8-.3-.7-.7-.9-.7-.9-.6-.4 0-.4 0-.4.7 0 1 .7 1 .7.6 1 1.6.7 2 .5 0-.4.2-.7.4-.9-1.4-.2-2.9-.7-2.9-3.2 0-.7.2-1.3.7-1.7-.1-.2-.3-.9.1-1.8 0 0 .5-.2 1.8.7a6 6 0 0 1 3.2 0c1.2-.8 1.8-.7 1.8-.7.4.9.1 1.6.1 1.8.4.5.7 1 .7 1.7 0 2.5-1.5 3-2.9 3.2.2.2.4.6.4 1.2v1.8c0 .2.1.4.4.3A6.5 6.5 0 0 0 12 5.5z"/>',
	linkedin:
		'<rect x="6.5" y="10" width="2.4" height="7.5"/><circle cx="7.7" cy="7.3" r="1.4"/><path d="M10.6 10h2.3v1c.4-.7 1.3-1.2 2.4-1.2 2.1 0 2.7 1.3 2.7 3.2v4.5h-2.4v-4c0-1-.2-1.8-1.2-1.8s-1.4.7-1.4 1.8v4h-2.4z"/>',
	twitter:
		'<path d="M6.5 6.5h3.4l2.7 3.7 3.3-3.7h1.6l-4.2 4.7 4.7 6.3h-3.4l-2.9-3.9-3.5 3.9H6.6l4.4-4.9z"/>',
};

/** The provider order on the picker */
const PICKER_ORDER: readonly Provider[] = ["google", "github", "linkedin", "twitter"];

/** A provider's display name ("X" for twitter); an unknown value is returned as it is */
export function providerLabel(provider: string): string {
	return isProvider(provider) ? PROVIDER_LABELS[provider] : provider;
}

function providerMark(provider: Provider): string {
	return `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="11.5" fill="#0b1810" stroke="rgba(120,220,80,.3)"/><g fill="#8ff05a">${PROVIDER_MARKS[provider]}</g></svg>`;
}

/** A fresh nonce for one response's inline style and script */
function pageNonce(): string {
	const bytes = new Uint8Array(18);
	crypto.getRandomValues(bytes);
	return _b64url(bytes);
}

/** The origin of an http(s) URL, or "" */
function webOrigin(value: string | undefined): string {
	if (!value) return "";
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:" ? url.origin : "";
	} catch {
		return "";
	}
}

/**
 * The headers of every login-layer page. Images: this origin, data: URLs, and the origin of the
 * server's logo and icon when they are web URLs (doauth.org's own; the MCP servers use data: URLs).
 */
function pageHeaders(
	server: { logo?: string; favicon?: string },
	nonce: string,
	{ script = false, forms = false }: { script?: boolean; forms?: boolean } = {},
): Headers {
	const images = new Set(["'self'", "data:"]);
	for (const origin of [webOrigin(server.logo), webOrigin(server.favicon)]) if (origin) images.add(origin);
	const csp = [
		"default-src 'none'",
		`style-src 'nonce-${nonce}'`,
		...(script ? [`script-src 'nonce-${nonce}'`] : []),
		`img-src ${[...images].join(" ")}`,
		"base-uri 'none'",
		// A page without a form allows none; the picker's form ends in a redirect to the provider,
		// which form-action would also have to allow (see the section comment)
		...(forms ? [] : ["form-action 'none'"]),
		// No framing, so the provider buttons can't be clickjacked (RFC 9700 §4.16)
		"frame-ancestors 'none'",
	].join("; ");
	return new Headers({
		"Content-Type": "text/html; charset=utf-8",
		// A page names one pending login or tells of one: never cache it
		"Cache-Control": "no-store",
		"Content-Security-Policy": csp,
		"X-Frame-Options": "DENY",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
	});
}

/** The page frame shared by the picker and the error pages; every argument is HTML already escaped */
function pageDocument({
	title,
	favicon,
	nonce,
	body,
	script = "",
}: {
	title: string;
	favicon: string;
	nonce: string;
	body: string;
	script?: string;
}): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>${title}</title>
${favicon ? `<link rel="icon" href="${favicon}">` : ""}
<style nonce="${nonce}">${LOGIN_PAGE_CSS}</style>
</head>
<body>
${body}
${script ? `<script nonce="${nonce}">${script}</script>` : ""}
</body>
</html>`;
}

/** The server's logo and name, at the top of every page */
function brandHeader(server: { name: string; logo?: string }, delayClass = ""): string {
	const name = sanitizeHtml(server.name);
	const logo = server.logo ? sanitizeHtml(server.logo) : "";
	return `<header class="gp-brand gp-in ${delayClass}">
${logo ? `<img src="${logo}" alt="${name} Logo">` : ""}
<span class="gp-eyebrow">${name}</span>
</header>`;
}

/** The footer of every page: GoPlausible's terms and privacy policy, and the "Powered by" name */
function pageFooter(poweredBy: string | undefined): string {
	return `<footer class="gp-foot gp-in gp-d3">
<a href="https://goplausible.xyz/terms" target="_blank" rel="noopener noreferrer">Terms of Service</a>
<span aria-hidden="true">·</span>
<a href="https://goplausible.xyz/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>
<span aria-hidden="true">·</span>
<span>Powered by <a href="https://algorand.co" target="_blank" rel="noopener noreferrer">${sanitizeHtml(poweredBy || "Algorand")}</a></span>
</footer>`;
}

// The picker's script: Cancel goes back (or says the window can be closed), and a second click
// while the browser is already on its way to a provider is ignored (the dialog's record works once)
const PICKER_SCRIPT = `(function(){
var form=document.getElementById("gp-form");
var cancel=document.getElementById("gp-cancel");
var note=document.getElementById("gp-cancel-note");
if(cancel){cancel.addEventListener("click",function(){if(history.length>1){history.back()}else if(note){note.hidden=false}})}
if(form){
form.addEventListener("submit",function(e){if(form.getAttribute("data-sent")){e.preventDefault();return}form.setAttribute("data-sent","1");form.classList.add("gp-busy");if(e.submitter){e.submitter.classList.add("gp-chosen")}});
window.addEventListener("pageshow",function(){form.removeAttribute("data-sent");form.classList.remove("gp-busy");var b=form.querySelector(".gp-chosen");if(b){b.classList.remove("gp-chosen")}});
}
})();`;

/**
 * Renders the provider picker: who is asking, where the user will be sent, what continuing allows,
 * the requested scopes, what each provider shares, and one button per provider
 *
 * @param request - The HTTP request
 * @param options - Configuration for the approval dialog
 * @returns A Response containing the HTML approval dialog
 */
export function renderApprovalDialog(request: Request, options: ApprovalDialogOptions): Response {
	const { client, server, state, redirectUri, scope = [] } = options;
	console.log("[WORKER_OAUTH_UTILS] Rendering approval dialog for client:", client?.clientId);

	const encodedState = sanitizeHtml(state);

	// Sanitize any untrusted content
	const serverName = sanitizeHtml(server.name);
	const clientName = client?.clientName
		? sanitizeHtml(client.clientName)
		: "An unnamed application";
	const serverDescription = server.description ? sanitizeHtml(server.description) : "";
	const favicon = server.favicon ? sanitizeHtml(server.favicon) : "";
	const accessSummary = sanitizeHtml(server.accessSummary);

	// Where the user will be sent: the origin for web addresses, the whole URI for app schemes
	const returnTo = sanitizeHtml(displayDestination(redirectUri));

	// The client's own pages, as it registered them, and only as http(s) links: a registered
	// `javascript:` URL would otherwise run script on this origin when clicked
	const clientUri = webUrl(client?.clientUri);
	const policyUri = webUrl(client?.policyUri);
	const tosUri = webUrl(client?.tosUri);

	const contacts =
		client?.contacts && client.contacts.length > 0
			? sanitizeHtml(client.contacts.join(", "))
			: "";
	const redirectUris =
		client?.redirectUris && client.redirectUris.length > 0
			? client.redirectUris.map((uri) => sanitizeHtml(uri))
			: [];

	const fact = (label: string, value: string) =>
		value ? `<div><dt>${label}</dt><dd>${value}</dd></div>` : "";
	const link = (url: string) =>
		url ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>` : "";

	const nonce = pageNonce();
	const body = `<main class="gp-page gp-wide">
${brandHeader(server)}
${serverDescription ? `<p class="gp-brand-desc gp-in gp-d1">${serverDescription}</p>` : ""}
<section class="gp-glass gp-picker gp-in gp-d1" aria-labelledby="gp-title">
<div class="gp-main">
<div class="gp-eyebrow">Authorization request</div>
<h1 id="gp-title"><span class="gp-client">${clientName}</span> is requesting access</h1>
<p class="gp-notice">The application chose this name itself; ${serverName} has not verified it.</p>
<p class="gp-destination">After you log in, you will be sent to <strong>${returnTo}</strong></p>
<p class="gp-callout">If you continue, ${accessSummary}</p>
<div class="gp-scopes">
<div class="gp-label">Requested scopes:</div>
<div class="gp-chips">${scope.length > 0 ? scope.map((s) => `<div>${sanitizeHtml(s)}</div>`).join("") : "<div>None specified</div>"}</div>
</div>
<p class="gp-trust">Continue only if you trust <strong>${returnTo}</strong>. Choose a provider to log in:</p>
<form method="post" action="${sanitizeHtml(new URL(request.url).pathname)}" id="gp-form">
<input type="hidden" name="state" value="${encodedState}">
<div class="gp-providers">
${PICKER_ORDER.map(
	(p) =>
		`<button type="submit" class="gp-provider" name="provider" value="${p}">${providerMark(p)}<span>Continue with ${PROVIDER_LABELS[p]}</span><span class="gp-go" aria-hidden="true">→</span></button>`,
).join("\n")}
</div>
</form>
<div class="gp-actions">
<button type="button" class="gp-btn" id="gp-cancel">Cancel</button>
<p class="gp-quiet" id="gp-cancel-note" hidden>Nothing has been shared. You can close this window.</p>
</div>
</div>
<aside class="gp-aside" aria-label="About this application">
<div class="gp-eyebrow">About the application</div>
<dl class="gp-facts">
${fact("Name:", clientName)}
${fact("Website:", link(clientUri))}
${fact("Privacy Policy:", link(policyUri))}
${fact("Terms of Service:", link(tosUri))}
${fact("Redirect URIs:", redirectUris.map((uri) => `<div>${uri}</div>`).join(""))}
${fact("Contact:", contacts)}
</dl>
<div class="gp-label">Your sign-in provider shares:</div>
<div class="gp-shares">
${PICKER_ORDER.map((p) => `<div>${PROVIDER_LABELS[p]}: ${sanitizeHtml(UPSTREAM_SCOPES[p])}</div>`).join("\n")}
</div>
</aside>
</section>
${pageFooter(server.poweredBy)}
</main>`;

	return new Response(
		pageDocument({
			title: `${clientName} is requesting access | ${serverName}`,
			favicon,
			nonce,
			body,
			script: PICKER_SCRIPT,
		}),
		{ headers: pageHeaders(server, nonce, { script: true, forms: true }) },
	);
}

/** An error page of the login layer: what happened, and what to do next */
export interface LoginErrorPage {
	status: number;
	/** A short label above the title, such as "Sign-in expired" */
	eyebrow: string;
	title: string;
	/** What happened, as plain text */
	message: string;
	/** Text shown word for word in its own box, such as a provider's answer, as plain text */
	detail?: string;
	/** What to do next, one plain-text item each */
	steps: string[];
}

/**
 * Renders an error page of the login layer, in the server's own branding (oauth-server-info.ts).
 * Every value is escaped here, so text from the request or a provider can be passed as it is.
 * @param headers - Extra headers, such as a cookie to clear
 */
export function renderLoginErrorPage(page: LoginErrorPage, headers?: HeadersInit): Response {
	const server = oauthServerInfo();
	const nonce = pageNonce();
	const title = sanitizeHtml(page.title);
	const body = `<main class="gp-page">
${brandHeader(server)}
<section class="gp-glass gp-in gp-d1" aria-labelledby="gp-title">
<div class="gp-status"><span class="gp-badge" aria-hidden="true">!</span><span class="gp-eyebrow">${sanitizeHtml(page.eyebrow)}</span><span class="gp-code">${page.status}</span></div>
<h1 id="gp-title">${title}</h1>
<p class="gp-lead">${sanitizeHtml(page.message)}</p>
${page.detail !== undefined ? `<pre class="gp-detail">${sanitizeHtml(page.detail)}</pre>` : ""}
<h2>What to do now</h2>
<ol class="gp-next">${page.steps.map((step) => `<li>${sanitizeHtml(step)}</li>`).join("")}</ol>
</section>
${pageFooter(server.poweredBy)}
</main>`;
	const responseHeaders = pageHeaders(server, nonce);
	new Headers(headers).forEach((value, name) => responseHeaders.append(name, value));
	return new Response(
		pageDocument({
			title: `${title} | ${sanitizeHtml(server.name)}`,
			favicon: server.favicon ? sanitizeHtml(server.favicon) : "",
			nonce,
			body,
		}),
		{ status: page.status, headers: responseHeaders },
	);
}

export async function revokeUpstreamToken(
	provider: string,
	token: string,
	env: any,
): Promise<boolean> {
	try {
		console.log(
			`[WORKER_OAUTH_UTILS] Attempting to revoke token for provider: ${provider}, token length: ${token.length}`,
		);

		switch (provider) {
			case "google": {
				console.log("[WORKER_OAUTH_UTILS] Using Google revocation endpoint");
				try {
					const params = new URLSearchParams({ token });

					const resp = await fetch("https://oauth2.googleapis.com/revoke", {
						method: "POST",
						headers: {
							"Content-Type": "application/x-www-form-urlencoded",
						},
						body: params,
					});

					const responseText = await resp.text();
					console.log(
						`[WORKER_OAUTH_UTILS] Google revocation response: status=${resp.status}`,
					);

					return resp.ok || resp.status === 200;
				} catch (error) {
					console.error("[WORKER_OAUTH_UTILS] Error in Google token revocation:", error);
					return false;
				}
			}
			case "github": {
				// GitHub token revocation - use the correct endpoint for token revocation
				console.log("[WORKER_OAUTH_UTILS] Using GitHub revocation endpoint");
				const basic = btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`);

				// Use the token endpoint directly instead of the grant endpoint
				const endpoint = `https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/token`;
				const endpointGrant = `https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/grant`;

				console.log(`[WORKER_OAUTH_UTILS] GitHub endpoint: ${endpoint}`);

				try {
					const resp = await fetch(endpoint, {
						method: "DELETE",
						headers: {
							Authorization: `Basic ${basic}`,
							Accept: "application/vnd.github+json",
							"User-Agent": "goplausible-remote-mcp",
						},
						body: JSON.stringify({ access_token: token }),
					});

					const responseText = await resp.text();
					console.log(
						`[WORKER_OAUTH_UTILS] GitHub token revocation response: status=${resp.status}`,
					);

					///////////

					const respGrant = await fetch(endpointGrant, {
						method: "DELETE",
						headers: {
							Authorization: `Basic ${basic}`,
							Accept: "application/vnd.github+json",
							"User-Agent": "goplausible-remote-mcp",
						},
						body: JSON.stringify({ access_token: token }),
					});

					const responseTextGrant = await respGrant.text();
					console.log(
						`[WORKER_OAUTH_UTILS] GitHub grant revocation response: status=${respGrant.status}`,
					);

					// GitHub returns 204 No Content for successful revocation
					return (
						(resp.status === 204 || resp.status === 200 || resp.status === 404) &&
						(respGrant.status === 204 ||
							respGrant.status === 200 ||
							respGrant.status === 404)
					);
				} catch (error) {
					console.error("[WORKER_OAUTH_UTILS] Error in GitHub token revocation:", error);
					return false;
				}
			}
			case "twitter": {
				// OAuth 2.0 token revocation (X)
				console.log("[WORKER_OAUTH_UTILS] Using Twitter revocation endpoint");
				const basic = btoa(`${env.TWITTER_CLIENT_ID}:${env.TWITTER_CLIENT_SECRET}`);
				const body = new URLSearchParams({
					token,
					token_type_hint: "access_token",
					client_id: env.TWITTER_CLIENT_ID, // harmless extra for some implementations
				});

				const resp = await fetch("https://api.x.com/2/oauth2/revoke", {
					method: "POST",
					headers: {
						"Content-Type": "application/x-www-form-urlencoded",
						Authorization: `Basic ${basic}`,
					},
					body,
				});

				const responseText = await resp.text();
				console.log(
					`[WORKER_OAUTH_UTILS] Twitter revocation response: status=${resp.status}`,
				);

				return resp.ok;
			}
			case "linkedin": {
				// LinkedIn OAuth 2.0 token revocation
				console.log("[WORKER_OAUTH_UTILS] Using LinkedIn revocation endpoint");
				const params = new URLSearchParams({
					token,
					client_id: env.LINKEDIN_CLIENT_ID,
					client_secret: env.LINKEDIN_CLIENT_SECRET,
				});

				const resp = await fetch("https://www.linkedin.com/oauth/v2/revoke", {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: params,
				});

				const responseText = await resp.text();
				console.log(
					`[WORKER_OAUTH_UTILS] LinkedIn revocation response: status=${resp.status}`,
				);

				return resp.ok || resp.status === 200;
			}
			default:
				console.log(`[WORKER_OAUTH_UTILS] Unknown provider: ${provider}`);
				return false;
		}
	} catch (e) {
		console.error("[WORKER_OAUTH_UTILS] Token revocation error:", e);
		return false;
	}
}
/** The session to end: whose it is and which client it was issued to, from a validated token */
export interface OwnSession {
	userId: string;
	clientId: string;
	provider?: string;
	/** The upstream provider's access token, kept in the grant's props */
	upstreamToken?: string;
}

/**
 * Ends one user's session with one client, for /logout and the wallet_logout tool: a best-effort
 * revocation of the upstream provider token, then every grant (with its tokens) this user holds
 * for this client. Client registrations are never touched: all users of a client share them, on
 * every dOAuth server.
 * @param helpers - Grant listing and revocation (env.OAUTH_PROVIDER, or grantHelpers(env))
 * @returns How many grants were revoked
 */
export async function revokeOwnSession(
	helpers: Pick<OAuthHelpers, "listUserGrants" | "revokeGrant">,
	env: any,
	session: OwnSession,
): Promise<number> {
	const { userId, clientId, provider, upstreamToken } = session;

	// Upstream first: the provider token lives in the grant's props, which are gone once the grant is revoked
	if (provider && upstreamToken) {
		try {
			const ok = await revokeUpstreamToken(provider, upstreamToken, env);
			console.log("[WORKER_OAUTH_UTILS] Upstream revocation result:", ok ? "ok" : "failed");
		} catch (error) {
			console.error("[WORKER_OAUTH_UTILS] Upstream token revocation error:", error);
		}
	}

	// listUserGrants lists `grant:<userId>:`, with the colon, so a shorter ID matches no other user
	let revoked = 0;
	let cursor: string | undefined;
	do {
		const page = await helpers.listUserGrants(userId, { cursor });
		for (const grant of page.items) {
			// The grant key's userId is the bare provider ID, so a GitHub user and an X user with the
			// same numeric ID share the prefix. Revoke only grants from the caller's own provider
			// (a grant with no recorded provider is revoked).
			const grantProvider: string | undefined = grant.metadata?.provider;
			const sameProvider = !grantProvider || !provider || grantProvider === provider;
			if (grant.clientId === clientId && sameProvider) {
				await helpers.revokeGrant(grant.id, userId);
				revoked++;
			}
		}
		cursor = page.cursor;
	} while (cursor);
	return revoked;
}

/**
 * Sends the user to the chosen provider.
 *
 * Stores the validated request under a fresh random value (`login:<value>`, 10 minutes, in a
 * PendingLogins Durable Object), sends only that value to the provider as `state`, and sets the
 * matching browser-binding cookie.
 *
 * @param provider - The provider the user picked
 * @param authReqInfo - The authorization request, already validated by parseAuthRequest
 * @param headers - Extra response headers, such as a cookie to clear
 */
export async function redirectToProvider(
	c: Context,
	provider: Provider,
	authReqInfo: AuthRequest,
	headers: Headers = new Headers(),
) {
	// Configure provider-specific OAuth parameters
	let upstreamClientId = "";
	let scope = "";
	let upstreamUrl = "";
	let hostedDomain = undefined;
	let redirectUri = "";
	let codeVerifier: string | undefined;
	let codeChallengeParam: string | undefined;
	let codeChallengeMethod: string | undefined;
	let redirectUriOverride: string | undefined;
	switch (provider) {
		case "github":
			console.log("[WORKER_OAUTH_UTILS] Redirecting to GitHub for OAuth authorization");
			upstreamClientId = c.env.GITHUB_CLIENT_ID || "";
			scope = UPSTREAM_SCOPES.github;
			upstreamUrl = "https://github.com/login/oauth/authorize";
			redirectUri = new URL("/callback", c.req.raw.url).href;
			break;
		case "twitter":
			console.log("[WORKER_OAUTH_UTILS] Redirecting to Twitter for OAuth authorization");
			upstreamClientId = c.env.TWITTER_CLIENT_ID || "";
			scope = UPSTREAM_SCOPES.twitter;
			upstreamUrl = "https://x.com/i/oauth2/authorize";
			redirectUri = new URL("/callback", c.req.raw.url).href;
			redirectUriOverride = c.env.BASE_URL
				? new URL("/callback", c.env.BASE_URL).href
				: undefined;
			// One verifier per login, kept in that login's record
			codeVerifier = generateCodeVerifier();
			codeChallengeParam = await computeS256CodeChallenge(codeVerifier);
			codeChallengeMethod = "S256";
			break;
		case "linkedin":
			console.log("[WORKER_OAUTH_UTILS] Redirecting to LinkedIn for OAuth authorization");
			upstreamClientId = c.env.LINKEDIN_CLIENT_ID || "";
			scope = UPSTREAM_SCOPES.linkedin;
			upstreamUrl = "https://www.linkedin.com/oauth/v2/authorization";
			redirectUri = new URL("/callback", c.req.raw.url).href;
			break;
		case "google":
			console.log("[WORKER_OAUTH_UTILS] Redirecting to Google for OAuth authorization");
			upstreamClientId = c.env.GOOGLE_CLIENT_ID || "";
			scope = UPSTREAM_SCOPES.google;
			upstreamUrl = "https://accounts.google.com/o/oauth2/v2/auth";
			hostedDomain = c.env.HOSTED_DOMAIN;
			redirectUri = new URL("/callback", c.req.raw.url).href;
			break;
		default:
			throw new Error(`Unknown provider: ${provider}`);
	}

	// The request stays on the server; the provider only sees a random value
	const state = generatePendingValue();
	const login: PendingLogin = {
		provider,
		authReqInfo,
		...(codeVerifier ? { codeVerifier } : {}),
	};
	await storePendingRecord(c.env.PENDING_LOGINS, LOGIN_KEY_PREFIX, state, login);

	// Copy into a Headers object, which keeps each Set-Cookie header separate
	const responseHeaders = new Headers(headers);
	responseHeaders.append("Set-Cookie", await pendingCookie(LOGIN_COOKIE, state));
	responseHeaders.set(
		"location",
		getUpstreamAuthorizeUrl({
			provider,
			codeChallenge: provider === "twitter" ? codeChallengeParam : authReqInfo.codeChallenge,
			codeChallengeMethod:
				provider === "twitter" ? codeChallengeMethod : authReqInfo.codeChallengeMethod,
			clientId: upstreamClientId,
			hostedDomain,
			redirectUri: redirectUriOverride || redirectUri,
			scope,
			grantType: "authorization_code",
			state,
			upstreamUrl,
		}),
	);

	return new Response(null, { headers: responseHeaders, status: 302 });
}

/** An http(s) URL, HTML-escaped for an attribute or text; anything else (javascript:, data:, ...) gives "" */
function webUrl(value: string | undefined): string {
	if (!value) return "";
	try {
		const { protocol } = new URL(value);
		return protocol === "https:" || protocol === "http:" ? sanitizeHtml(value) : "";
	} catch {
		return "";
	}
}

/** What to show as the destination: a web address's origin, or the whole URI for an app scheme */
function displayDestination(redirectUri: string): string {
	try {
		const url = new URL(redirectUri);
		return url.protocol === "https:" || url.protocol === "http:" ? url.origin : redirectUri;
	} catch {
		return redirectUri;
	}
}

/**
 * Sanitizes HTML content to prevent XSS attacks
 * @param unsafe - The unsafe string that might contain HTML
 * @returns A safe string with HTML special characters escaped
 */
function sanitizeHtml(unsafe: string): string {
	return unsafe
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");
}

/**
 * Constructs an authorization URL for an upstream service.
 *
 * @param {Object} options
 * @param {string} options.upstream_url - The base URL of the upstream service.
 * @param {string} options.client_id - The client ID of the application.
 * @param {string} options.redirect_uri - The redirect URI of the application.
 * @param {string} [options.state] - The state parameter.
 * @param {string} [options.hosted_domain] - The hosted domain parameter.
 *
 * @returns {string} The authorization URL.
 */
export function getUpstreamAuthorizeUrl({
	provider,
	upstreamUrl,
	clientId,
	scope,
	grantType,
	redirectUri,
	state,
	hostedDomain,
	codeChallenge,
	codeChallengeMethod,
}: {
	provider: string;
	upstreamUrl: string;
	clientId: string;
	scope: string;
	redirectUri: string;
	grantType: string;
	state?: string;
	hostedDomain?: string;
	codeChallenge?: string;
	codeChallengeMethod?: string;
}) {
	const upstream = new URL(upstreamUrl);
	upstream.searchParams.set("client_id", clientId);
	upstream.searchParams.set("redirect_uri", redirectUri);
	upstream.searchParams.set("scope", scope);

	if (provider === "twitter" && codeChallenge) {
		upstream.searchParams.set("code_challenge", codeChallenge);
		upstream.searchParams.set("code_challenge_method", "S256");
		upstream.searchParams.set("grant_type", grantType);
	}
	console.log(`[WORKER_OAUTH_UTILS] Using grant type: ${grantType}`);
	upstream.searchParams.set("response_type", "code");
	if (state) upstream.searchParams.set("state", state);
	if (hostedDomain) upstream.searchParams.set("hd", hostedDomain);
	return upstream.href;
}

/**
 * The page for a callback without a code: the user cancelled at the provider, or the provider
 * refused. Shows the provider's OAuth error code when it sent one (RFC 6749 §4.1.2.1), never its
 * description.
 * @param provider - The provider the login went to
 * @param error - The callback's `error` parameter, if any
 */
export function missingCodePage(provider?: string, error?: string | null): Response {
	const name = provider ? providerLabel(provider) : "The sign-in provider";
	if (error) {
		const code = /^[a-z_]{1,64}$/.test(error) ? error : "unknown_error";
		return renderLoginErrorPage({
			status: 400,
			eyebrow: "Sign-in not completed",
			title: `${name} didn't complete the sign-in`,
			message: `${name} sent you back with "${code}" instead of a sign-in code: the sign-in was cancelled there, or ${name} refused it.`,
			steps: [
				"Go back to the application and start the sign-in again.",
				`When ${name} asks, approve the request to continue.`,
			],
		});
	}
	return renderLoginErrorPage({
		status: 400,
		eyebrow: "Sign-in not completed",
		title: `${name} sent no sign-in code`,
		message: `Missing code: ${name} sent you back without a sign-in code.`,
		steps: ["Go back to the application and start the sign-in again."],
	});
}

/**
 * Fetches an authorization token from an upstream service.
 *
 * @param {Object} options
 * @param {string} options.client_id - The client ID of the application.
 * @param {string} options.client_secret - The client secret of the application.
 * @param {string} options.code - The authorization code.
 * @param {string} options.redirect_uri - The redirect URI of the application.
 * @param {string} options.upstream_url - The token endpoint URL of the upstream service.
 * @param {string} options.grant_type - The grant type.
 *
 * @returns {Promise<[string, null] | [null, Response]>} A promise that resolves to an array containing the access token or an error response.
 */
export async function fetchUpstreamAuthToken(
	env: any,
	{
		clientId,
		clientSecret,
		code,
		redirectUri,
		upstreamUrl,
		grantType,
		codeVerifier,
	}: {
		code: string | undefined;
		upstreamUrl: string;
		clientSecret: string;
		redirectUri: string;
		clientId: string;
		grantType: string;
		codeVerifier?: string;
	},
): Promise<[string, null] | [null, Response]> {
	if (!code) {
		return [null, missingCodePage()];
	}

	// Determine if this is a GitHub request based on the URL
	const isGitHub = upstreamUrl.includes("github.com");
	const isLinkedIn = upstreamUrl.includes("linkedin.com");
	const isX = upstreamUrl.includes("x.com") || upstreamUrl.includes("twitter.com");

	// Create appropriate parameters based on the provider
	const params: Record<string, string> = isGitHub
		? {
				// GitHub uses standard OAuth parameter names
				client_id: clientId,
				client_secret: clientSecret,
				code,
				redirect_uri: redirectUri,
			}
		: isLinkedIn
			? {
					// LinkedIn uses standard OAuth parameter names
					client_id: clientId,
					client_secret: clientSecret,
					code,
					redirect_uri: redirectUri,
					grant_type: grantType,
				}
			: isX
				? {
						// X (Twitter) uses standard OAuth parameter names
						client_id: clientId,
						client_secret: clientSecret,
						code,
						redirect_uri: redirectUri,
						grant_type: grantType,
						...(codeVerifier ? { code_verifier: codeVerifier } : {}),
					}
				: {
						// Google uses our custom parameter names
						clientId,
						clientSecret,
						code,
						grantType,
						redirectUri,
					};

	const headers: Record<string, string> = {
		"Content-Type": "application/x-www-form-urlencoded",
	};

	// GitHub requires Accept header for JSON response
	if (isGitHub) {
		headers.Accept = "application/json";
	}
	if (isX) {
		const basic = btoa(`${env.TWITTER_CLIENT_ID}:${env.TWITTER_CLIENT_SECRET}`);
		headers.Authorization = `Basic ${basic}`;
	}

	const resp = await fetch(upstreamUrl, {
		body: new URLSearchParams(params).toString(),
		headers,
		method: "POST",
	});

	if (!resp.ok) {
		await resp.text();
		console.error("[WORKER_OAUTH_UTILS] Failed to fetch access token");
		return [
			null,
			renderLoginErrorPage({
				status: 500,
				eyebrow: "Sign-in failed",
				title: "The sign-in provider didn't accept the sign-in code",
				message:
					"Failed to fetch access token: the provider refused to exchange the code it sent back for an access token. Each code works once and only for a short time.",
				steps: [
					"Go back to the application and start the sign-in again.",
					"If it fails again, choose another sign-in provider, or try again later.",
				],
			}),
		];
	}

	interface authTokenResponse {
		access_token: string;
	}

	const body = (await resp.json()) as authTokenResponse;
	if (!body.access_token) {
		return [
			null,
			renderLoginErrorPage({
				status: 400,
				eyebrow: "Sign-in failed",
				title: "The sign-in provider sent no access token",
				message: "Missing access token: the provider answered the code exchange without an access token.",
				steps: [
					"Go back to the application and start the sign-in again.",
					"If it fails again, choose another sign-in provider.",
				],
			}),
		];
	}
	return [body.access_token, null];
}
