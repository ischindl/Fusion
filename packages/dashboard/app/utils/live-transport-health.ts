/*
FNXC:DashboardLiveTransport 2026-12-17-14:45:
The dashboard's live transport had three distinct failure modes with one observable outcome:
nothing. Behind Traefik + oauth2-proxy a long-open tab silently stopped receiving events — no
error, no login prompt, no banner — because every consumer treated "no answer" and "answered
unauthorized" as the same dead socket. This module is the single classification authority for
every live transport (SSE board channel, resilient streams, badge/terminal WebSockets):

  - classifyLiveTransportProbe is a PURE function over the response shape ({ status, type,
    contentType, redirected, payloadError? }) with a CLOSED four-value enum. No DOM, no fetch,
    no browser needed to prove it — the unit tests drive it with fabricated shapes.
  - The latch + subscribe surface deliberately mirrors auth.ts's token-recovery latch so the
    banner layer has one familiar contract. It must NOT reuse AUTH_TOKEN_RECOVERY_REQUIRED_EVENT:
    a proxy session loss has no in-app token affordance (the operator's login lives in front of
    the server), so conflating the two events would offer a reload-free recovery that cannot
    exist on the proxy deployment.
  - The probe uses redirect: "manual" because a default-following fetch LAUNDRY: a proxy 302 to
    the IdP either becomes a CORS rejection (indistinguishable from a blip) or a followed 200
    HTML login shell. redirect: "manual" makes the redirect itself observable as an
    opaqueredirect (status 0) answer — the discriminator the card names "proxy-session-lost".
  - unknown stays silent by contract: a single error event, an AbortError timeout, or a network
    rejection must never raise the banner. Only a classified loss latches.
*/

import { pushTrace } from "./dashboardTraceBuffer";
import { recordResumeEvent } from "./resumeInstrumentation";

/**
 * Window event dispatched on every latch transition (raise or clear), mirroring
 * auth.ts's AUTH_TOKEN_RECOVERY_REQUIRED_EVENT contract. Deliberately a DIFFERENT
 * constant: proxy session loss has no in-app token-recovery affordance.
 */
export const LIVE_TRANSPORT_LOSS_EVENT = "fn:live-transport-loss";

/** Closed classifier enum — the only four values the page may ever conclude. */
export type LiveTransportClassification =
  | "proxy-session-lost"
  | "fusion-session-lost"
  | "transport-healthy"
  | "unknown";

/** The subset that is a definitive loss and may latch the banner. */
export type LiveTransportLossClass = "proxy-session-lost" | "fusion-session-lost";

/**
 * The latched banner kinds. "delivery-stalled" is a producer-side kind (the transport
 * answered healthy but delivered no events) — it is NOT a classifier output; the
 * classifier enum above stays closed at four values.
 */
export type LiveTransportLatchedClass = LiveTransportLossClass | "delivery-stalled";

export interface LiveTransportHealthState {
  classification: LiveTransportLatchedClass;
  discriminator: string;
  sinceMs: number;
}

/**
 * The response shape the pure classifier consumes. Kept DOM-free so the enum is
 * provable without a browser (RUFU-1192 Step 1 acceptance).
 */
export interface LiveTransportProbeShape {
  status: number;
  /** Response.type — "opaqueredirect" is the redirect: "manual" discriminator. */
  type: string;
  /** content-type header value, "" when absent. */
  contentType: string;
  redirected: boolean;
  /** True when the probe could not parse/verify the body payload. */
  payloadError?: boolean;
}

/*
FNXC:DashboardLiveTransport 2026-12-17-14:45:
Closed classification rules, in order. The empty-state census from the card:
  opaqueredirect / status 0        -> proxy redirected to the IdP  -> proxy-session-lost
  redirected (followed)            -> a login chain was walked     -> proxy-session-lost
  401 + application/json           -> the daemon's own 401        -> fusion-session-lost
  401 + anything else              -> not the daemon's JSON       -> proxy-session-lost
  2xx + text/html                  -> login shell served inline   -> proxy-session-lost
  2xx otherwise (204, event-stream)-> authorized transport        -> transport-healthy
  everything else (404, 5xx, ...)  -> cannot prove a cause        -> unknown (silent)
A 404 maps to unknown on purpose: unmatched /api/* routes answer JSON 404 on healthy local
servers, so a WS-URL probe must never read that as a loss.
*/
export function classifyLiveTransportProbe(shape: LiveTransportProbeShape): LiveTransportClassification {
  if (shape.type === "opaqueredirect" || shape.status === 0) {
    return "proxy-session-lost";
  }
  if (shape.redirected) {
    return "proxy-session-lost";
  }
  if (shape.status === 401) {
    return shape.contentType.toLowerCase().includes("application/json")
      ? "fusion-session-lost"
      : "proxy-session-lost";
  }
  if (shape.status >= 200 && shape.status < 300) {
    return shape.contentType.toLowerCase().includes("text/html") ? "proxy-session-lost" : "transport-healthy";
  }
  return "unknown";
}

/** Derive the classifier shape from a real Response without consuming the body. */
export function liveTransportShapeFromResponse(response: Response): LiveTransportProbeShape {
  return {
    status: response.status,
    type: response.type,
    contentType: response.headers.get("content-type") ?? "",
    redirected: response.redirected,
  };
}

/* ------------------------------------------------------------------ */
/* Latch + subscribe surface (mirrors auth.ts, distinct event name)   */
/* ------------------------------------------------------------------ */

const LIVE_TRANSPORT_MAX_SUBSCRIBERS = 64;

type LiveTransportListener = (state: LiveTransportHealthState | null) => void;

let latchedState: LiveTransportHealthState | null = null;
const listeners = new Set<LiveTransportListener>();

function notifyLatched(): void {
  for (const listener of [...listeners]) {
    try {
      listener(latchedState);
    } catch {
      // A throwing listener must never break the authority for the others.
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(LIVE_TRANSPORT_LOSS_EVENT, {
        detail: { classification: latchedState?.classification ?? null },
      }),
    );
  }
}

/**
 * Synchronous snapshot for useSyncExternalStore. Returns the SAME object reference
 * while unchanged (the latch creates the object once) so React's referential
 * equality contract holds.
 */
export function getLiveTransportHealth(): LiveTransportHealthState | null {
  return latchedState;
}

/** Bounded subscription: the oldest listener is evicted past the cap so a leaky
 *  consumer set can never grow the authority without bound. */
export function subscribeLiveTransportHealth(listener: LiveTransportListener): () => void {
  if (listeners.has(listener)) {
    return () => listeners.delete(listener);
  }
  if (listeners.size >= LIVE_TRANSPORT_MAX_SUBSCRIBERS) {
    const oldest = listeners.values().next().value;
    if (oldest !== undefined) listeners.delete(oldest);
  }
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The single reporting choke point every probe and every fetch-level detector
 * routes through. Losses latch; a transport-healthy answer SELF-CLEARS a latched
 * loss (the card's "a later authorized probe clears the state by itself");
 * unknown never touches the latch. Every classification is recorded in the trace
 * and resume rings with the discriminator and the consecutive-unknown count.
 */
export function reportLiveTransportProbeOutcome(
  classification: LiveTransportClassification,
  discriminator: string,
  consecutiveUnknowns = 0,
): void {
  recordProbeTrace(discriminator, classification, consecutiveUnknowns);
  if (classification === "proxy-session-lost" || classification === "fusion-session-lost") {
    if (
      latchedState !== null &&
      latchedState.classification === classification
    ) {
      // Already latched with this exact loss class: keep the original object (and its
      // discriminator/sinceMs) so an equal answer never re-notifies. One banner, not one
      // per failing channel/cycle/source; a class CHANGE (proxy -> fusion) re-latches.
      return;
    }
    latchedState = {
      classification,
      discriminator,
      sinceMs: latchedState?.sinceMs ?? Date.now(),
    };
    notifyLatched();
    return;
  }
  if (classification === "transport-healthy") {
    if (latchedState !== null) {
      latchedState = null;
      notifyLatched();
    }
    return;
  }
  // unknown: silent by contract. The trace ring still records it (recordProbeTrace).
}

/**
 * Latches the third banner wording: the transport answered healthy but delivered
 * nothing. A session-loss latch wins — a stall beneath a proven session loss would
 * name a cause the page cannot prove.
 */
export function reportLiveTransportDeliveryStall(discriminator: string): void {
  if (latchedState !== null && latchedState.classification !== "delivery-stalled") {
    return;
  }
  recordProbeTrace(discriminator, "delivery-stalled", 0);
  latchedState = {
    classification: "delivery-stalled",
    discriminator,
    sinceMs: latchedState?.sinceMs ?? Date.now(),
  };
  notifyLatched();
}

/** Explicit clear (liveness resumed: open/message/heartbeat on a live channel). */
export function clearLiveTransportHealth(): void {
  if (latchedState === null) return;
  latchedState = null;
  notifyLatched();
}

/* ------------------------------------------------------------------ */
/* Trace recording — window.__fusionDebug answers the card's Step-1   */
/* question from the page itself (dashboardTraces + resumeEvents).    */
/* ------------------------------------------------------------------ */

/*
FNXC:DashboardLiveTransport 2026-12-17-14:45:
Ring recording lives at the ONE reporting choke point (reportLiveTransportProbeOutcome) so
probe-driven and fetch-detector-driven classifications (sse-bus keepalive, auth.ts) are all
recorded the same way. Healthy keepalive answers repeat every 30 s forever; recording every
one would flood the 200-entry dashboardTraces ring and evict the failure records an operator
actually reads. So: losses, unknowns, and stall latches are always recorded;
transport-healthy is recorded only when it TRANSITIONS for its discriminator. The
discriminator and the consecutive-unknown count ride every record.
*/
const lastRecordedClassification = new Map<string, LiveTransportClassification | "delivery-stalled">();

function recordProbeTrace(
  discriminator: string,
  classification: LiveTransportClassification | "delivery-stalled",
  consecutiveUnknowns: number,
): void {
  const previous = lastRecordedClassification.get(discriminator);
  if (classification === "transport-healthy" && previous === "transport-healthy") {
    return;
  }
  lastRecordedClassification.set(discriminator, classification);
  pushTrace("live-transport", "classification", {
    discriminator,
    classification,
    consecutiveUnknowns,
  });
  recordResumeEvent({
    view: "live-transport",
    trigger: "live-transport",
    replayAttempted: false,
    reason: `classification:${classification}`,
    detail: { discriminator, consecutiveUnknowns },
  });
}

/* ------------------------------------------------------------------ */
/* The budgeted probe                                                 */
/* ------------------------------------------------------------------ */

/*
FNXC:DashboardLiveTransport 2026-12-17-14:45:
Probe budget constants. The minimum interval is at least as wide as sse-bus's
CLIENT_KEEPALIVE_INTERVAL_MS (30 s) so ten rapid forceReconnect cycles produce at most one
probe per interval — never one probe per 3 s reconnect cycle against the rate-limited
/api/events routes (RATE_LIMITS.sse is 60/min). The failure threshold quiets a target's
probe lane after three consecutive UNANSWERABLE (unknown) probes so a dead network is not
hammered; any decisive answer, or rearmLiveTransportProbeLanes() on channel open, resets it.
*/
export const LIVE_TRANSPORT_PROBE_MIN_INTERVAL_MS = 30_000;
export const LIVE_TRANSPORT_PROBE_TIMEOUT_MS = 5_000;
export const LIVE_TRANSPORT_PROBE_FAILURE_THRESHOLD = 3;

const LIVE_TRANSPORT_PROBE_BUDGET_CAP = 32;

interface ProbeBudgetEntry {
  lastProbeAtMs: number;
  lastClassification: LiveTransportClassification;
  consecutiveUnknowns: number;
}

const probeBudget = new Map<string, ProbeBudgetEntry>();
const inFlightProbes = new Map<string, Promise<LiveTransportClassification>>();

/*
FNXC:DashboardLiveTransport 2026-12-17-14:45:
The keepalive control URL intentionally carries NO clientId: marking a real SSE client
alive from a classification probe would mask a genuine heartbeat timeout. The probe is an
observer, not a liveness authority. The clientId key is duplicated from sse-bus only in
this comment — the module must never import sse-bus (sse-bus imports this module; the
cycle would make the authority depend on one of its consumers).
*/
function buildKeepaliveControlUrl(): string {
  return `${window.location.origin}/api/events/keepalive`;
}

interface ProbeTarget {
  method: "GET" | "POST";
  url: string;
  label: string;
}

function resolveProbeTarget(streamUrl: string): ProbeTarget {
  let sameOrigin = false;
  let pathname = "";
  try {
    const parsed = new URL(streamUrl.replace(/^ws/i, "http"), window.location.origin);
    sameOrigin = parsed.origin === window.location.origin;
    pathname = parsed.pathname;
  } catch {
    // Unparseable URL: treat as a foreign GET target; the probe answers unknown.
  }
  if (sameOrigin && (pathname === "/api/events" || pathname.startsWith("/api/events/"))) {
    // The board SSE channel: probe its own keepalive control URL (POST, 204 when
    // authorized; the proxy redirect is observable with redirect: "manual").
    return { method: "POST", url: buildKeepaliveControlUrl(), label: "events-keepalive" };
  }
  if (sameOrigin && (pathname.startsWith("/api/ws") || pathname.startsWith("/api/terminal/ws"))) {
    // WebSocket upgrades have no meaningful plain-HTTP answer (the server 404s a
    // non-upgrade GET), but the session question is the SAME cookie/proxy gate
    // every /api/* call passes through, so probe the keepalive control URL.
    return { method: "POST", url: buildKeepaliveControlUrl(), label: "events-keepalive" };
  }
  // Any other stream URL (planning/mission/routine streams): GET it and abort as
  // soon as headers resolve. Healthy answers text/event-stream; a proxy redirect
  // is opaqueredirect; an inline login shell is 200 + text/html.
  return { method: "GET", url: streamUrl, label: "stream-get" };
}

/**
 * Probe one stream URL through the budget and report the classified outcome to
 * the authority. Never rejects: every failure mode resolves to "unknown", which
 * is silent by contract.
 */
export async function probeLiveTransportHealth(streamUrl: string): Promise<LiveTransportClassification> {
  if (typeof window === "undefined" || typeof window.fetch !== "function") {
    // No fetch surface at all (SSR, a test tab that never stubbed fetch): the probe
    // cannot answer, and "cannot answer" is unknown by contract. This guard also
    // keeps tests that do not stub fetch from ever reaching a real network.
    return "unknown";
  }

  const target = resolveProbeTarget(streamUrl);
  const budgetKey = `${target.method} ${target.url}`;
  const now = Date.now();

  const entry = probeBudget.get(budgetKey);
  if (entry) {
    if (now - entry.lastProbeAtMs < LIVE_TRANSPORT_PROBE_MIN_INTERVAL_MS) {
      // Inside the interval: answer from the budget, fire no fetch.
      return entry.lastClassification;
    }
    if (entry.consecutiveUnknowns >= LIVE_TRANSPORT_PROBE_FAILURE_THRESHOLD) {
      // The lane for this target is quieted; only a decisive answer elsewhere or
      // rearmLiveTransportProbeLanes() re-arms it.
      return "unknown";
    }
  }

  const inFlight = inFlightProbes.get(budgetKey);
  if (inFlight) return inFlight;

  const probe = (async (): Promise<LiveTransportClassification> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LIVE_TRANSPORT_PROBE_TIMEOUT_MS);
    try {
      const response = await fetch(target.url, {
        method: target.method,
        redirect: "manual",
        cache: "no-store",
        signal: controller.signal,
      });
      // Abandon the body as soon as headers resolved — a stream GET must not
      // pin a connection open just to be measured.
      void response.body?.cancel().catch(() => undefined);
      return classifyLiveTransportProbe(liveTransportShapeFromResponse(response));
    } catch (err) {
      // AbortError timeout AND network rejections are both "unknown": a blip
      // must never name a cause the page cannot prove.
      void err;
      return "unknown";
    } finally {
      clearTimeout(timer);
    }
  })();

  inFlightProbes.set(budgetKey, probe);
  let classification: LiveTransportClassification;
  try {
    classification = await probe;
  } finally {
    inFlightProbes.delete(budgetKey);
  }

  const prior = probeBudget.get(budgetKey);
  const consecutiveUnknowns =
    classification === "unknown" ? (prior?.consecutiveUnknowns ?? 0) + 1 : 0;
  if (probeBudget.size >= LIVE_TRANSPORT_PROBE_BUDGET_CAP && !probeBudget.has(budgetKey)) {
    const oldest = probeBudget.keys().next().value;
    if (oldest !== undefined) probeBudget.delete(oldest);
  }
  probeBudget.set(budgetKey, { lastProbeAtMs: Date.now(), lastClassification: classification, consecutiveUnknowns });

  reportLiveTransportProbeOutcome(classification, budgetKey, consecutiveUnknowns);
  return classification;
}

/** Fire-and-forget consumer entry point: consult the authority for a failing URL. */
export function consultLiveTransportHealth(streamUrl: string): void {
  void probeLiveTransportHealth(streamUrl).catch(() => undefined);
}

/** Re-arm every quieted probe lane (called when a channel successfully opens). */
export function rearmLiveTransportProbeLanes(): void {
  for (const entry of probeBudget.values()) {
    entry.consecutiveUnknowns = 0;
  }
}

/**
 * Test reset — clears the latch, subscribers, probe budget, and trace dedupe so
 * suites stay isolated (vitest.setup only resets sse-bus automatically).
 */
export function __resetLiveTransportHealthForTests(): void {
  latchedState = null;
  listeners.clear();
  probeBudget.clear();
  inFlightProbes.clear();
  lastRecordedClassification.clear();
}

/** Test hook: the probe budget map size (bounded-retention proof). */
export function __liveTransportProbeBudgetSizeForTests(): number {
  return probeBudget.size;
}