/**
 * Dashboard authentication: token capture, storage, and injection.
 *
 * Flow:
 *   1. On first load, if `?token=<value>` is present in the URL, capture it,
 *      store it in localStorage, and strip it from the visible URL so the
 *      secret doesn't end up in browser history or shared screenshots.
 *   2. `getAuthToken()` returns the stored token (or undefined if none).
 *   3. `installAuthFetch()` wraps `window.fetch` to inject
 *      `Authorization: Bearer <token>` on same-origin `/api/*` calls.
 *   4. `appendTokenQuery()` is for browser transports that cannot set headers
 *      (`EventSource`, `WebSocket`, popup navigation, `sendBeacon`, links/imgs).
 *
 * Safe token propagation rules:
 *   - Header-based requests should prefer `Authorization` (via fetch wrapper or
 *     `withTokenHeader`). `withTokenHeader` is idempotent and never overwrites
 *     an explicitly supplied `Authorization` value.
 *   - Query-token fallback (`fn_token`) is only appended for dashboard-owned
 *     URLs (same host/port and same protocol family, including http↔ws and
 *     https↔wss pairs). Cross-origin URLs are returned unchanged so daemon
 *     tokens are never leaked to third-party providers.
 *
 * If no token is configured (dashboard started with `--no-auth`), all helpers
 * become no-ops.
 */

import {
  classifyLiveTransportProbe,
  liveTransportShapeFromResponse,
  reportLiveTransportProbeOutcome,
} from "./utils/live-transport-health";

const STORAGE_KEY = "fn.authToken";
export const URL_TOKEN_PARAM = "token";
/** Query param name used when we can't set an Authorization header (EventSource, WebSocket). */
export const QUERY_TOKEN_PARAM = "fn_token";

let cachedToken: string | undefined;
let captureAttempted = false;
let daemonAuthFailureSignaled = false;

/**
 * Browser event fired when the dashboard API returns the daemon-auth 401 payload,
 * indicating the current browser token is missing/invalid and user recovery is required.
 */
export const AUTH_TOKEN_RECOVERY_REQUIRED_EVENT = "fn:auth-token-recovery-required";
/**
 * Browser event fired when a token-bearing authenticated success retires a
 * previously latched daemon-auth failure, so the recovery wall closes itself
 * instead of waiting for an operator action on the wall.
 */
export const AUTH_TOKEN_RECOVERY_RESOLVED_EVENT = "fn:auth-token-recovery-resolved";
export const OAUTH_RELOGIN_SUCCESS_EVENT = "fusion:oauth-relogin-success";

interface DaemonUnauthorizedPayload {
  error?: unknown;
  message?: unknown;
}

function readStoredToken(): string | undefined {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeStoredToken(token: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, token);
  } catch {
    // Private mode / storage disabled — fall through; token stays in memory.
  }
}

/**
 * Read the `?token=...` param off the current URL (if present) and stash it
 * into localStorage, then remove it from the visible URL so the secret is not
 * retained in browser history. Returns the token if one was captured.
 *
 * Safe to call multiple times — only the first call does work.
 */
function captureTokenFromUrl(): string | undefined {
  if (captureAttempted || typeof window === "undefined") {
    return undefined;
  }
  captureAttempted = true;

  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get(URL_TOKEN_PARAM);
    if (!token) {
      return undefined;
    }

    writeStoredToken(token);
    url.searchParams.delete(URL_TOKEN_PARAM);
    const cleaned = url.pathname + (url.search ? url.search : "") + url.hash;
    window.history.replaceState(window.history.state, "", cleaned);
    return token;
  } catch {
    return undefined;
  }
}

/** Return the bearer token in effect for this session, if any. */
export function getAuthToken(): string | undefined {
  if (cachedToken !== undefined) {
    return cachedToken;
  }
  const captured = captureTokenFromUrl();
  if (captured) {
    cachedToken = captured;
    return captured;
  }
  const stored = readStoredToken();
  if (stored) {
    cachedToken = stored;
    return stored;
  }
  return undefined;
}

/*
FNXC:AuthTokenRecovery 2026-07-14-00:00:
Cold PWA and bare-URL starts can receive the one-shot daemon-auth 401 recovery event before React mounts its listener. Keep the latched failure queryable so the recovery hook can open the token recovery page on mount instead of stranding the user on the backend error page.
*/
export function hasDaemonAuthFailure(): boolean {
  return daemonAuthFailureSignaled;
}

/** Persist a token for future dashboard API requests in this browser session. */
export function setAuthToken(token: string): void {
  cachedToken = token;
  daemonAuthFailureSignaled = false;
  writeStoredToken(token);
}

/** Clear the stored token (e.g., on a 401 response). */
export function clearAuthToken(): void {
  cachedToken = undefined;
  daemonAuthFailureSignaled = false;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore — worst case, a stale token sits in memory until reload.
  }
}

function normalizeProtocol(protocol: string): string {
  if (protocol === "ws:") return "http:";
  if (protocol === "wss:") return "https:";
  return protocol;
}

function isSupportedTransportProtocol(protocol: string): boolean {
  return protocol === "http:" || protocol === "https:" || protocol === "ws:" || protocol === "wss:";
}

function isDashboardOwnedUrl(url: URL): boolean {
  if (typeof window === "undefined") return false;

  const current = new URL(window.location.origin);
  if (!isSupportedTransportProtocol(url.protocol)) {
    return false;
  }

  const sameHost = url.hostname === current.hostname;
  const samePort = url.port === current.port;
  const sameProtocolFamily = normalizeProtocol(url.protocol) === normalizeProtocol(current.protocol);

  return sameHost && samePort && sameProtocolFamily;
}

function parseTokenizableUrl(url: string): { parsed: URL; preserveRelativePath: boolean } | undefined {
  if (typeof window === "undefined") return undefined;

  try {
    const parsed = new URL(url, window.location.origin);
    const preserveRelativePath = url.startsWith("/");
    return { parsed, preserveRelativePath };
  } catch {
    return undefined;
  }
}

/**
 * Append `fn_token=<token>` for non-header browser transports.
 *
 * This is intentionally restricted to dashboard-owned URLs to prevent leaking
 * daemon auth secrets to third-party providers (for example OAuth hosts).
 */
export function appendTokenQuery(url: string): string {
  const token = getAuthToken();
  if (!token || typeof window === "undefined") {
    return url;
  }

  const parsed = parseTokenizableUrl(url);
  if (!parsed || !isDashboardOwnedUrl(parsed.parsed)) {
    return url;
  }

  parsed.parsed.searchParams.set(QUERY_TOKEN_PARAM, token);
  return parsed.preserveRelativePath
    ? `${parsed.parsed.pathname}${parsed.parsed.search}${parsed.parsed.hash}`
    : parsed.parsed.toString();
}

/** Merge an Authorization header onto an existing HeadersInit, if we have a token. */
export function withTokenHeader(init?: HeadersInit): HeadersInit | undefined {
  const token = getAuthToken();
  if (!token) {
    return init;
  }
  const headers = new Headers(init ?? {});
  if (!headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return headers;
}

function isDaemonAuthUnauthorizedPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") {
    return false;
  }

  const candidate = payload as DaemonUnauthorizedPayload;
  return candidate.error === "Unauthorized" && candidate.message === "Valid bearer token required";
}

function emitDaemonAuthRecoverySignal(): void {
  if (typeof window === "undefined" || daemonAuthFailureSignaled) {
    return;
  }

  daemonAuthFailureSignaled = true;
  window.dispatchEvent(new CustomEvent(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT));
}

/*
FNXC:AuthTokenRecovery 2026-12-11-23:24:
A latched recovery failure is only trustworthy until the session proves itself healthy.
Measured cold-start race (2026-12-11, headless Chrome on a fresh profile + a valid ?token=
URL): a boot probe 401s before (or without) the captured bearer attached, the one-shot latch
opens the blocking recovery wall, and every subsequent authenticated /api/* call returns 200
— yet nothing ever cleared the latch, so the wall outlived the failure it announced while the
session was fully authenticated (in-page fetches to /api/nodes and /api/settings/global: 200).
setAuthToken/clearAuthToken clear the latch, but both are operator actions ON the wall itself;
the automatic repair is this seam: a same-origin /api/* response that we attached the bearer to
and that came back ok is proof the session authenticates, so clear the latch and announce
resolution. The `token` leg is what keeps a bare start honest — with no token at all, a public
2xx (e.g. /api/health) cannot lift the wall — and a genuinely stale token re-latches on its next
protected 401, so a false close self-heals instead of persisting.
*/
function clearDaemonAuthFailure(): void {
  if (!daemonAuthFailureSignaled) {
    return;
  }

  daemonAuthFailureSignaled = false;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(AUTH_TOKEN_RECOVERY_RESOLVED_EVENT));
  }
}

/*
FNXC:DashboardLiveTransport 2026-12-17-16:20:
The fetch-level detector used to be silent for every shape it did not recognize: a non-401
status returned immediately, and a 401 whose content-type was not application/json returned
with no signal. Behind Traefik + oauth2-proxy that silence IS the defect — the proxy answers an
expired session with a redirect to the IdP (observable as opaqueredirect/status 0 under
redirect: "manual", or a followed chain via response.redirected) or with an inline login shell
(2xx + text/html), and a non-JSON 401 is the proxy's answer, not the daemon's. Those shapes now
route to the shared live-transport authority (the ONE classification authority), which latches
the banner for `proxy-session-lost`, self-clears on `transport-healthy`, and stays silent for
`unknown` (404/5xx/blips never accuse the session). The authority's own classifier decides which
shapes count — this seam adds no second re-interpretation. `unknown` is not even reported: a
report would record a trace row per failing fetch, and the authority's contract is that unknown
never speaks.
*/
function reportTransportShapeToAuthority(response: Response): void {
  const classification = classifyLiveTransportProbe(liveTransportShapeFromResponse(response));
  if (classification === "unknown") {
    return;
  }
  reportLiveTransportProbeOutcome(classification, `auth-fetch:${response.status}`);
}

/*
FNXC:DashboardLiveTransport 2026-12-17-16:20:
What stays here, and why: the EXACT daemon 401 JSON payload still opens the token-recovery page
(emitDaemonAuthRecoverySignal) — that path means "your bearer token is missing/invalid" and the
recovery wall is the right affordance. Everything else leaves the latch alone: a 401 with a
non-JSON body goes to the authority (a proxy/session answer; an SSO deployment has no token to
paste), and a JSON 401 whose message is NOT the daemon's stays silent by design — a JSON body
proves the request reached Fusion, and a mismatched message (e.g. endpoint-scoped "Project auth
required") is an endpoint decision, not proof of a session loss. The response is still returned
untouched to callers and the body is only read on a clone.
*/
async function detectDaemonAuthFailure(response: Response): Promise<void> {
  if (response.status === 401) {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("application/json")) {
      try {
        const responseClone = response.clone();
        const payload = await responseClone.json();
        if (isDaemonAuthUnauthorizedPayload(payload)) {
          emitDaemonAuthRecoverySignal();
        }
      } catch {
        // If body parsing fails, leave response untouched for callers.
      }
      return;
    }
  }

  reportTransportShapeToAuthority(response);
}

/**
 * Monkey-patch `window.fetch` once so every same-origin `/api/*` request gets
 * a bearer token. This covers direct `fetch()` callers that don't route
 * through the `api()` helper without requiring us to touch each one.
 */
export function installAuthFetch(): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- property sentinel on global window object, no better type exists
  if (typeof window === "undefined" || (window as any).__fnAuthFetchInstalled) {
    return;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- property sentinel on global window object, no better type exists
  (window as any).__fnAuthFetchInstalled = true;

  // Ensure token is captured-from-URL before the first fetch fires.
  getAuthToken();

  const originalFetch = window.fetch.bind(window);
  window.fetch = function patchedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const token = getAuthToken();

    const urlString = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

    // Only attach the token and watch for daemon auth failures on same-origin /api/* requests.
    const isApiCall = (() => {
      try {
        const resolved = new URL(urlString, window.location.origin);
        if (resolved.origin !== window.location.origin) return false;
        return resolved.pathname.startsWith("/api/") || resolved.pathname === "/api";
      } catch {
        return urlString.startsWith("/api/") || urlString === "/api";
      }
    })();

    if (!isApiCall) {
      return originalFetch(input, init);
    }

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${token}`);
    }

    return originalFetch(input, { ...init, headers }).then((response) => {
      if (token && response.ok) {
        // FNXC:AuthTokenRecovery 2026-12-11-23:24: an authenticated ok response
        // retires a stale recovery latch (cold-start race); see clearDaemonAuthFailure.
        clearDaemonAuthFailure();
      } else {
        void detectDaemonAuthFailure(response);
      }
      return response;
    });
  };
}
