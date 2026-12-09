/**
 * Comix API signing and encrypted-response decoding — the central interface for
 * ComixTo. Signing and decryption are delegated to the native, generated modules
 * (ComixFastSigner / ComixFastDecrypt). Retired signing keys or a stale XOR
 * table trigger one verified in-app refresh; confirmed numeric keys persist
 * across restarts. ComixKeyManager owns discovery/cache policy.
 *
 * Regenerate those modules when comix.to rotates secure-*.js:
 *   npm run crypto:pipeline        (offline, from the embedded bundle)
 *   npm run crypto:pipeline -- --refresh   (fetch live secure.js first;
 *     requires CF_CLEARANCE / SESSION / USER_AGENT — see
 *     experiment/crypto-pipeline/README.md)
 */

import { Cookie, Request, RequestManager, Response } from "@paperback/types";
import { fastGenerateHash, SignerKeys } from "./ComixFastSigner";
import { ComixKeyManager, KeyRecord } from "./ComixKeyManager";
import { fastDecryptComixPayload } from "./ComixFastDecrypt";
import { emit } from "./Telemetry";
import { solveWafCaptcha } from "./WafSolver";
import { CANT_READ_DATA, CHECK_FOR_UPDATE, GOT_WEB_PAGE, SOLVE_SECURITY_CHECK, UserFacingError, diag, httpErrorMessage, keysChangedMessage } from "./UserErrors";
import { API_BASE, DOMAIN, HOST } from "./Common";

// Paths the live bundle's request interceptor signs — verified by probing the
// booted bundle (experiment/crypto-pipeline). As of bundle 6ffb/625d… (2026-06)
// comix widened token enforcement to EVERY /manga endpoint (details, browse
// lists, /top, /{slug}/chapters, /{slug}/chapter-indexes) plus individual
// /chapters/{id}. Unsigned /manga* now returns 403 "Missing token.". Only
// /tags/search (and non-/manga, non-/chapters paths) stay unsigned — the bundle
// does not sign those. Patterns are segment-exact (so /mangas is NOT matched),
// and tokens include the canonical query string (see generateHash below).
const SIGNED_PATTERNS: RegExp[] = [
    /^\/manga(?:\/|$)/,
    /^\/chapters\/[^/]+/,
];

function isSignedPath(path: string): boolean {
    return SIGNED_PATTERNS.some(re => re.test(path));
}

/**
 * Generate the comix.to /api/v1 `_=` token for a request. Since bundle 625d…
 * the signature covers the path AND its query params; `fastGenerateHash`
 * canonicalizes the query internally, so pass the full URL (or path+query).
 */
export function generateHash(rawPath: string, keys?: SignerKeys): string {
    return fastGenerateHash(rawPath, keys);
}

/**
 * Append `_=<token>` to a comix.to /api/v1 URL when the path is on the
 * signed list. Pass-through for everything else. The token signs the path +
 * canonicalized query (handled in fastGenerateHash); the wire URL is unchanged
 * because the server re-canonicalizes whatever we send.
 */
export function signUrl(url: string, keys?: SignerKeys): string {
    const path = url.replace(API_BASE, "").split("?")[0]!;
    if (!isSignedPath(path)) return url;
    const q = url.indexOf("?");
    if (q >= 0) {
        const params = url.slice(q + 1).split("&").filter(part => {
            try { return decodeURIComponent(part.split("=")[0]!.replace(/\+/g, " ")) !== "_"; }
            catch { return true; }
        }).filter(Boolean).join("&");
        url = url.slice(0, q) + (params ? "?" + params : "");
    }
    const token = generateHash(url, keys);
    if (!token) return url;
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}_=${token}`;
}

// comix blocks clients that hit its API too hard: since 2026-10 its own WAF
// answers every request with 403 {"error":"captcha_required"} and redirects the
// site to a "Verify you're human" check at /@waf/challenge (Mihon throttles to
// 2 req/s for the same reason). Paperback 0.8 has no timers, so requests can't
// be spaced in time; instead every comix.to API call goes through this
// single-flight queue — one request in flight at a time, which at typical
// latency (~250–400 ms) keeps it around 2–4 req/s instead of bursts of 10–20.
// Images are on other hosts and don't go through here.
let comixQueue: Promise<unknown> = Promise.resolve();

function enqueueComix<T>(task: () => Promise<T>): Promise<T> {
    const run = comixQueue.then(task);
    comixQueue = run.catch(() => undefined);
    return run;
}

// Settings > Network > "Auto-solve security check". ComixTo registers the getter
// so this module needn't import Settings (which imports this one).
let wafAutoSolveEnabled: () => Promise<boolean> = async () => false;
export function setWafAutoSolve(isEnabled: () => Promise<boolean>): void {
    wafAutoSolveEnabled = isEnabled;
}

// Last solver outcome, for error messages and the settings status row. After a
// failure (e.g. comix is showing Turnstile, which only the web view can pass)
// auto-solve stands down for a minute instead of re-trying on every request.
const SOLVE_RETRY_MS = 60 * 1000;
let lastWafSolve: { at: number; ok: boolean; reason: string } | null = null;

export function wafSolveStatus(): string {
    if (!lastWafSolve) return "Not needed yet";
    const mins = Math.round((Date.now() - lastWafSolve.at) / 60000);
    const when = mins < 1 ? "just now" : `${mins} min ago`;
    return lastWafSolve.ok ? `Solved ${when}` : `Failed ${when}: ${lastWafSolve.reason}`;
}

function isSecurityCheck(response: Response): boolean {
    const data = response.data ?? "";
    return response.status === 403 && (data.includes("captcha_required") || data.includes("/@waf/challenge"));
}

function challengePathOf(response: Response): string | undefined {
    try {
        const path = JSON.parse(response.data ?? "{}")?.challenge;
        return typeof path === "string" ? path : undefined;
    } catch {
        return undefined;
    }
}

async function solveWaf(requestManager: RequestManager, challengePath?: string): Promise<void> {
    try {
        await solveWafCaptcha(requestManager, challengePath);
        lastWafSolve = { at: Date.now(), ok: true, reason: "" };
    } catch (error: any) {
        // WafSolveError carries a short `reason`; anything else is a raw failure.
        lastWafSolve = { at: Date.now(), ok: false, reason: typeof error?.reason === "string" ? error.reason : (error?.message ?? String(error)) };
        throw error;
    }
}

async function performComix(requestManager: RequestManager, request: Request): Promise<Response> {
    const response = await requestManager.schedule(request, 1);
    if (!isSecurityCheck(response) || !(await wafAutoSolveEnabled())) return response;
    if (lastWafSolve && !lastWafSolve.ok && Date.now() - lastWafSolve.at < SOLVE_RETRY_MS) return response;
    try {
        await solveWaf(requestManager, challengePathOf(response));
    } catch {
        return response; // throwIfSecurityCheck reports why
    }
    return requestManager.schedule(request, 1);
}

export function scheduleComix(requestManager: RequestManager, request: Request): Promise<Response> {
    return enqueueComix(() => performComix(requestManager, request));
}

/** Settings button: solve the security check now, queued behind any in-flight comix call. */
export function solveSecurityCheckNow(requestManager: RequestManager): Promise<void> {
    return enqueueComix(() => solveWaf(requestManager));
}

// Passing the check (POST /@waf/verify) sets an HttpOnly `waf_pass` cookie that
// clears the wall for ~5 minutes, and only for the User-Agent it was issued to.
// Its value starts with its own unix expiry ("1791779685.<sig>").
function wafPassExpiry(cookie: Cookie): number | null {
    const fromValue = /^(\d{10})\./.exec(cookie.value);
    if (fromValue) return Number(fromValue[1]) * 1000;
    const expires = cookie.expires ? new Date(cookie.expires).getTime() : NaN;
    return isNaN(expires) ? null : expires;
}

// Turn the WAF's captcha wall into a plain-words instruction instead of a bare
// 403. The state of the reader's waf_pass (from Paperback's cookie store) picks
// the opening sentence; the technical detail goes to the log, not the alert.
export function throwIfSecurityCheck(response: Response, requestManager?: RequestManager): void {
    if (!isSecurityCheck(response)) return;

    let cookies: Cookie[] | null = null;
    try { cookies = requestManager?.cookieStore?.getAllCookies() ?? null; } catch { cookies = null; }
    const pass = cookies?.find((c) => c.name === "waf_pass" && c.domain.replace(/^\./, "").endsWith(HOST));
    const expiry = pass ? wafPassExpiry(pass) : null;
    const now = Date.now();
    const autoSolveFailure = lastWafSolve && !lastWafSolve.ok && now - lastWafSolve.at < SOLVE_RETRY_MS ? lastWafSolve.reason : null;

    let what: string;
    if (autoSolveFailure) {
        what = `Comix wants to check that you're human, and auto-solve couldn't pass it (${autoSolveFailure}).`;
    } else if (!pass) {
        what = "Comix wants to check that you're human.";
    } else if (expiry !== null && expiry <= now) {
        what = "Your Comix security pass expired (they last about 5 minutes).";
    } else {
        what = "Comix rejected your security pass, usually because the User-Agent setting changed after you passed the check.";
    }

    const passState = !cookies ? "cookie store unavailable"
        : !pass ? "no waf_pass cookie"
        : expiry === null ? "waf_pass without expiry"
        : expiry <= now ? `waf_pass expired ${Math.max(1, Math.round((now - expiry) / 60000))} min ago`
        : `waf_pass valid ${Math.max(0, Math.round((expiry - now) / 1000))}s more`;
    const request = (response as any).request;
    diag(`security check: ${passState}; auto-solve=${autoSolveFailure ?? "not attempted"}; ua=${request?.headers?.["User-Agent"] ?? "?"}; url=${request?.url ?? "?"}`);
    throw new UserFacingError(`${what} ${SOLVE_SECURITY_CHECK}`);
}

async function requestSignedUrl(requestManager: RequestManager, url: string): Promise<Response> {
    return performComix(requestManager, App.createRequest({
        url,
        method: "GET",
        headers: {
            "Accept": "application/json",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": DOMAIN + "/",
        },
    }));
}

/**
 * Reject a comix response that isn't usable JSON — the security-check wall, a
 * non-2xx status, or an HTML page — with a message that says what to do. The
 * status line, headers and body preview go to the log for bug reports.
 */
export function checkComixResponse(response: Response, requestManager?: RequestManager): void {
    throwIfSecurityCheck(response, requestManager);
    const data = response.data ?? "";
    const badStatus = response.status < 200 || response.status >= 300;
    const html = data.trimStart().startsWith("<");
    if (!badStatus && !html) return;

    const headers = response.headers ?? {};
    const ct = (headers["Content-Type"] ?? headers["content-type"] ?? "?") as string;
    const cfRay = (headers["Cf-Ray"] ?? headers["cf-ray"] ?? "?") as string;
    const reqUrl = (response as any).request?.url ?? "?";
    diag(`bad response: status=${response.status} ct=${ct} cf-ray=${cfRay} url=${reqUrl} preview="${data.substring(0, 200).replace(/\s+/g, " ")}"`);
    if (badStatus) throw new UserFacingError(isRetiredKey(response) ? keysChangedMessage(`HTTP ${response.status}`) : httpErrorMessage(response.status));
    throw new UserFacingError(GOT_WEB_PAGE);
}

/**
 * Decode a comix /api/v1 response body into its `result`.
 *
 * comix enables `x-enc` encryption per-endpoint rather than site-wide, so an
 * endpoint that returns plaintext `{status,result}` today can start returning
 * `{e}` at any time (as /manga/{slug} did in 2026-08 — it surfaced as
 * "API undefined: no message" because `{e}` has no `status`). Every endpoint
 * therefore goes through here, which handles both shapes.
 *
 * `timing`, if supplied, receives the parse/decrypt split for telemetry.
 */
class ComixDecryptError extends Error {}

/** comix's own `{status:"error", message}` reply, in the reader's words. */
function apiError(status: unknown, message: unknown): UserFacingError {
    diag(`comix API status=${String(status)} message=${typeof message === "string" ? message : "none"}`);
    const text = typeof message === "string" ? message.trim() : "";
    if (text) return new UserFacingError(`Comix reported an error: ${/[.!?]$/.test(text) ? text : text + "."}`);
    return new UserFacingError("Comix reported an error without details. Try again in a moment; if it keeps happening, check for an update to the ComixTo extension.");
}

/** A response we recognised as encrypted but could not decrypt, even with fresh keys. */
function unreadable(error: Error): UserFacingError {
    diag(`decrypt failed: ${error.message}`);
    return new UserFacingError(CANT_READ_DATA);
}

export function decodeComixResponse<T>(
    apiPath: string,
    response: Response,
    timing?: { parseMs: number; decryptMs: number },
    table?: number[],
): T {
    const parseStart = Date.now();
    const json = JSON.parse(response.data ?? "{}");
    if (timing) timing.parseMs = Date.now() - parseStart;

    if (json && typeof json === "object" && "e" in json) {
        if (typeof json.e !== "string" || !json.e) throw new UserFacingError(`Comix sent data this version can't read (bad encrypted envelope). ${CHECK_FOR_UPDATE}`);
        const decryptStart = Date.now();
        let decrypted: any;
        try { decrypted = fastDecryptComixPayload(apiPath, json, response.headers ?? {}, table); }
        catch (error: any) { throw new ComixDecryptError(error?.message ?? String(error)); }
        if (decrypted && typeof decrypted === "object" && (decrypted.status === "error" || decrypted.status === "fail" || decrypted.status === "failed")) {
            throw apiError(decrypted.status, decrypted.message);
        }
        if (timing) timing.decryptMs = Date.now() - decryptStart;
        // The interceptor unwraps `{ status: "ok", result: ... }` for us and
        // returns `result` directly; some payloads may not be wrapped.
        return (decrypted && typeof decrypted === "object" && "result" in decrypted && decrypted.status === "ok"
            ? decrypted.result
            : decrypted) as T;
    }

    if (json.status !== "ok") {
        throw apiError(json.status, json.message);
    }
    return json.result as T;
}

let keyManager: ComixKeyManager | undefined;
function getKeyManager(): ComixKeyManager {
    return keyManager ?? (keyManager = new ComixKeyManager(App.createSourceStateManager()));
}

function isRetiredKey(response: Response): boolean {
    if (response.status !== 403 || isSecurityCheck(response)) return false;
    try {
        const json = JSON.parse(response.data ?? "{}");
        return json.code === "key_retired" || json.error?.code === "key_retired";
    } catch { return false; }
}

export function fetchSigned<T>(
    requestManager: RequestManager,
    fullUrl: string,
    labelOverride?: string,
): Promise<T> {
    // Signing, fetching, rotation and decoding stay in one queue item. A queued
    // request uses the latest keys, and a response always uses its own snapshot.
    return enqueueComix(async () => {
        const totalStart = Date.now();
        const apiPath = fullUrl.replace(/^https?:\/\/[^/]+/, "").replace(/^\/api\/v1/, "");
        const path = apiPath.split("?")[0]!;
        const label = labelOverride ?? (/^\/manga\/[^/]+\/chapters/.test(path) ? "chapters"
            : /^\/chapters\//.test(path) ? "chapter_images" : "signed_fetch");
        const manager = getKeyManager();
        let record = await manager.current();
        let candidate: KeyRecord | undefined;
        let signMs = 0, fetchMs = 0, status = 0, bytes = 0;
        const timing = { parseMs: 0, decryptMs: 0 };
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                const signStart = Date.now();
                const signedUrl = signUrl(fullUrl, record?.keys);
                signMs += Date.now() - signStart;
                const fetchStart = Date.now();
                const response = await requestSignedUrl(requestManager, signedUrl);
                fetchMs += Date.now() - fetchStart;
                status = response.status;
                bytes = (response.data ?? "").length;
                if (!isRetiredKey(response) || attempt > 0) {
                    checkComixResponse(response, requestManager);
                    try {
                        const result = decodeComixResponse<T>(apiPath, response, timing, record?.keys.table);
                        if (candidate) await manager.activate(candidate);
                        return result;
                    } catch (error) {
                        if (!(error instanceof ComixDecryptError)) throw error;
                        // Refresh only the known encrypted envelope, not plain
                        // API errors or unsupported cipher families.
                        const headers = response.headers ?? {};
                        const enc = Object.keys(headers).find(k => k.toLowerCase() === "x-enc");
                        let encrypted = false;
                        try { encrypted = typeof JSON.parse(response.data ?? "{}").e === "string"; } catch { /* malformed JSON */ }
                        if (attempt > 0 || !encrypted || (enc && String(headers[enc]) !== "2")) throw unreadable(error);
                    }
                }
                try {
                    candidate = await manager.discover(async (url) => {
                        // Already inside the queue: don't recursively scheduleComix.
                        const response = await performComix(requestManager, App.createRequest({
                            url, method: "GET", headers: { "Referer": DOMAIN + "/", "Cache-Control": "no-cache" },
                        }));
                        throwIfSecurityCheck(response, requestManager);
                        if (response.status < 200 || response.status >= 300) throw new Error(`key discovery HTTP ${response.status} for ${url}`);
                        return response.data ?? "";
                    });
                } catch (error: any) {
                    // A security-check error already tells the reader what to do; any
                    // other failure (asset fetch, extraction, validation) needs a new build.
                    if (error instanceof UserFacingError) throw error;
                    diag(`key refresh failed: ${error?.message ?? String(error)}`);
                    throw new UserFacingError(keysChangedMessage());
                }
                record = candidate;
            }
            throw new UserFacingError(keysChangedMessage());
        } finally {
            emit({ label, path, status, bytes, signMs, fetchMs, ...timing, totalMs: Date.now() - totalStart });
        }
    });
}
