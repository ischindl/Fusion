/**
 * @vitest-environment jsdom
 *
 * RUFU-1192 Step 1: the closed classifier enum and the latch/subscribe surface.
 * The classifier is a pure function over the response shape, so every empty-state
 * from the card is provable without a browser.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTraces, getTraces } from "../dashboardTraceBuffer";
import { clearResumeEvents, getResumeEvents, setResumeInstrumentationEnabled } from "../resumeInstrumentation";
import {
  LIVE_TRANSPORT_LOSS_EVENT,
  __resetLiveTransportHealthForTests,
  classifyLiveTransportProbe,
  clearLiveTransportHealth,
  getLiveTransportHealth,
  liveTransportShapeFromResponse,
  reportLiveTransportDeliveryStall,
  reportLiveTransportProbeOutcome,
  subscribeLiveTransportHealth,
  type LiveTransportProbeShape,
} from "../live-transport-health";

function shape(overrides: Partial<LiveTransportProbeShape> = {}): LiveTransportProbeShape {
  return { status: 200, type: "basic", contentType: "text/event-stream", redirected: false, ...overrides };
}

describe("classifyLiveTransportProbe (closed four-value enum)", () => {
  it("classifies opaqueredirect (status 0) as proxy-session-lost", () => {
    expect(classifyLiveTransportProbe(shape({ status: 0, type: "opaqueredirect", contentType: "" }))).toBe(
      "proxy-session-lost",
    );
  });

  it("classifies a followed redirect chain as proxy-session-lost", () => {
    expect(classifyLiveTransportProbe(shape({ status: 200, redirected: true, contentType: "text/html" }))).toBe(
      "proxy-session-lost",
    );
  });

  it("classifies the daemon 401 JSON payload as fusion-session-lost", () => {
    expect(
      classifyLiveTransportProbe(shape({ status: 401, contentType: "application/json; charset=utf-8" })),
    ).toBe("fusion-session-lost");
  });

  it("classifies a 401 that is not the daemon JSON as proxy-session-lost", () => {
    expect(classifyLiveTransportProbe(shape({ status: 401, contentType: "text/html" }))).toBe("proxy-session-lost");
  });

  it("classifies 200 + text/html (login shell served inline) as proxy-session-lost", () => {
    expect(classifyLiveTransportProbe(shape({ status: 200, contentType: "text/html" }))).toBe("proxy-session-lost");
  });

  it("classifies 200 + text/event-stream as transport-healthy", () => {
    expect(classifyLiveTransportProbe(shape({ status: 200, contentType: "text/event-stream" }))).toBe(
      "transport-healthy",
    );
  });

  it("classifies the keepalive 204 (no content-type) as transport-healthy", () => {
    expect(classifyLiveTransportProbe(shape({ status: 204, contentType: "" }))).toBe("transport-healthy");
  });

  it("classifies 404 JSON, 5xx, and unanswerable shapes as unknown", () => {
    expect(classifyLiveTransportProbe(shape({ status: 404, contentType: "application/json" }))).toBe("unknown");
    expect(classifyLiveTransportProbe(shape({ status: 500, contentType: "application/json" }))).toBe("unknown");
    expect(classifyLiveTransportProbe(shape({ status: 302, type: "basic", contentType: "" }))).toBe("unknown");
  });

  it("derives the shape from a Response without consuming the body", async () => {
    const response = new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
    const derived = liveTransportShapeFromResponse(response);
    expect(derived).toMatchObject({ status: 401, contentType: "application/json" });
    expect(classifyLiveTransportProbe(derived)).toBe("fusion-session-lost");
    // Body still readable: the derivation only read headers.
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
  });
});

describe("live-transport latch surface", () => {
  beforeEach(() => {
    __resetLiveTransportHealthForTests();
    clearTraces();
    clearResumeEvents();
    setResumeInstrumentationEnabled(true);
  });

  afterEach(() => {
    __resetLiveTransportHealthForTests();
    setResumeInstrumentationEnabled(true);
  });

  it("latches a proxy-session-lost loss and notifies subscribers + the window event", () => {
    const states: Array<unknown> = [];
    const unsubscribe = subscribeLiveTransportHealth((state) => states.push(state));
    const events: Array<unknown> = [];
    const onLoss = (event: Event) => events.push((event as CustomEvent).detail);
    window.addEventListener(LIVE_TRANSPORT_LOSS_EVENT, onLoss);

    reportLiveTransportProbeOutcome("proxy-session-lost", "events-keepalive");

    expect(getLiveTransportHealth()).toMatchObject({
      classification: "proxy-session-lost",
      discriminator: "events-keepalive",
    });
    expect(typeof getLiveTransportHealth()!.sinceMs).toBe("number");
    expect(states).toHaveLength(1);
    expect(events).toEqual([{ classification: "proxy-session-lost" }]);
    window.removeEventListener(LIVE_TRANSPORT_LOSS_EVENT, onLoss);
    unsubscribe();
  });

  it("latches fusion-session-lost with the same surface", () => {
    reportLiveTransportProbeOutcome("fusion-session-lost", "auth-fetch");
    expect(getLiveTransportHealth()?.classification).toBe("fusion-session-lost");
  });

  it("unknown never raises the latch (silent by contract)", () => {
    const listener = vi.fn();
    subscribeLiveTransportHealth(listener);
    reportLiveTransportProbeOutcome("unknown", "stream-get");
    expect(getLiveTransportHealth()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
  });

  it("a transport-healthy probe self-clears a classified loss", () => {
    reportLiveTransportProbeOutcome("proxy-session-lost", "events-keepalive");
    expect(getLiveTransportHealth()).not.toBeNull();
    reportLiveTransportProbeOutcome("transport-healthy", "events-keepalive");
    expect(getLiveTransportHealth()).toBeNull();
  });

  it("a transport-healthy probe without a prior loss changes nothing", () => {
    const listener = vi.fn();
    subscribeLiveTransportHealth(listener);
    reportLiveTransportProbeOutcome("transport-healthy", "events-keepalive");
    expect(getLiveTransportHealth()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
  });

  it("delivery-stall latches when nothing is latched and never overrides a session loss", () => {
    reportLiveTransportDeliveryStall("heartbeat-timeout");
    expect(getLiveTransportHealth()?.classification).toBe("delivery-stalled");

    reportLiveTransportProbeOutcome("proxy-session-lost", "events-keepalive");
    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");

    reportLiveTransportDeliveryStall("heartbeat-timeout");
    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
  });

  it("clearLiveTransportHealth clears the latch explicitly (liveness resumed)", () => {
    reportLiveTransportProbeOutcome("fusion-session-lost", "auth-fetch");
    clearLiveTransportHealth();
    expect(getLiveTransportHealth()).toBeNull();
  });

  it("getLiveTransportHealth is referentially stable while unchanged", () => {
    reportLiveTransportProbeOutcome("proxy-session-lost", "events-keepalive");
    const first = getLiveTransportHealth();
    reportLiveTransportProbeOutcome("unknown", "stream-get");
    expect(getLiveTransportHealth()).toBe(first);
  });

  it("bounds the subscriber set: the oldest listener is evicted past the cap", () => {
    const evicted = vi.fn();
    const kept = vi.fn();
    subscribeLiveTransportHealth(evicted);
    // Cap is 64: fill it, then one more evicts the oldest (the `evicted` listener).
    for (let i = 0; i < 64; i += 1) {
      subscribeLiveTransportHealth(() => undefined);
    }
    subscribeLiveTransportHealth(kept);

    reportLiveTransportProbeOutcome("proxy-session-lost", "events-keepalive");

    expect(evicted).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it("records every classification in the trace and resume rings with discriminator and count", () => {
    reportLiveTransportProbeOutcome("proxy-session-lost", "events-keepalive", 2);

    const traces = getTraces().filter((trace) => trace.source === "live-transport");
    expect(traces).toHaveLength(1);
    expect(traces[0]!.detail).toMatchObject({
      discriminator: "events-keepalive",
      classification: "proxy-session-lost",
      consecutiveUnknowns: 2,
    });

    const resumeEvents = getResumeEvents().filter((event) => event.view === "live-transport");
    expect(resumeEvents).toHaveLength(1);
    expect(resumeEvents[0]!.reason).toBe("classification:proxy-session-lost");
    expect(resumeEvents[0]!.trigger).toBe("live-transport");
  });

  it("records a repeated healthy classification only once per discriminator (ring flood guard)", () => {
    reportLiveTransportProbeOutcome("transport-healthy", "events-keepalive");
    reportLiveTransportProbeOutcome("transport-healthy", "events-keepalive");
    reportLiveTransportProbeOutcome("transport-healthy", "events-keepalive");

    const traces = getTraces().filter(
      (trace) => trace.source === "live-transport" && trace.detail.classification === "transport-healthy",
    );
    expect(traces).toHaveLength(1);
  });
});