/**
 * @vitest-environment jsdom
 *
 * RUFU-1192 Step 1: the budgeted probe. Proves the redirect: "manual" wire shape,
 * the keepalive-control target for /api/events and WS URLs, the probe budget (no
 * second fetch inside the interval, in-flight dedupe, quieted lane after the
 * consecutive-failure threshold), and that unknown answers stay silent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTraces, getTraces } from "../dashboardTraceBuffer";
import { clearResumeEvents } from "../resumeInstrumentation";
import {
  LIVE_TRANSPORT_PROBE_FAILURE_THRESHOLD,
  LIVE_TRANSPORT_PROBE_MIN_INTERVAL_MS,
  LIVE_TRANSPORT_PROBE_TIMEOUT_MS,
  __liveTransportProbeBudgetSizeForTests,
  __resetLiveTransportHealthForTests,
  getLiveTransportHealth,
  probeLiveTransportHealth,
  rearmLiveTransportProbeLanes,
} from "../live-transport-health";

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

let fetchCalls: FetchCall[] = [];
let fetchResponder: (call: FetchCall) => Response | Promise<Response>;

function stubFetch(responder?: (call: FetchCall) => Response | Promise<Response>): void {
  fetchCalls = [];
  fetchResponder = responder ?? (() => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", (url: string, init: RequestInit | undefined) => {
    const call = { url: String(url), init };
    fetchCalls.push(call);
    return Promise.resolve(fetchResponder(call));
  });
}

function keepaliveCalls(): FetchCall[] {
  return fetchCalls.filter((call) => call.url.includes("/api/events/keepalive"));
}

beforeEach(() => {
  __resetLiveTransportHealthForTests();
  clearTraces();
  clearResumeEvents();
  vi.useFakeTimers();
  stubFetch();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __resetLiveTransportHealthForTests();
});

describe("probeLiveTransportHealth target selection", () => {
  it("POSTs the keepalive control URL for the local /api/events channel", async () => {
    await probeLiveTransportHealth("/api/events?clientId=c1");

    expect(keepaliveCalls()).toHaveLength(1);
    const call = keepaliveCalls()[0]!;
    expect(call.url).toBe(`${window.location.origin}/api/events/keepalive`);
    expect(call.init?.method).toBe("POST");
    // The card's discriminator: a default-following fetch launders the proxy
    // redirect, so the probe must observe it manually and never cache.
    expect(call.init?.redirect).toBe("manual");
    expect(call.init?.cache).toBe("no-store");
  });

  it("routes WebSocket URLs to the keepalive control URL (same cookie/proxy gate)", async () => {
    await probeLiveTransportHealth("ws://localhost:3000/api/ws?projectId=p1");

    expect(keepaliveCalls()).toHaveLength(1);
    expect(keepaliveCalls()[0]!.init?.method).toBe("POST");
  });

  it("GETs any other stream URL and classifies a healthy event-stream answer", async () => {
    stubFetch(() => new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }));

    const classification = await probeLiveTransportHealth("/api/planning/s1/stream");

    expect(classification).toBe("transport-healthy");
    const gets = fetchCalls.filter((call) => call.url === "/api/planning/s1/stream");
    expect(gets).toHaveLength(1);
    expect(gets[0]!.init?.method).toBe("GET");
    expect(gets[0]!.init?.redirect).toBe("manual");
  });

  it("classifies an opaqueredirect answer as proxy-session-lost and latches it", async () => {
    stubFetch(() => {
      // redirect: "manual" surfaces a proxy 302 as this filtered response.
      return { status: 0, type: "opaqueredirect", headers: new Headers(), redirected: false } as Response;
    });

    const classification = await probeLiveTransportHealth("/api/events");

    expect(classification).toBe("proxy-session-lost");
    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
  });

  it("classifies the daemon 401 JSON as fusion-session-lost", async () => {
    stubFetch(() => new Response(null, { status: 401, headers: { "content-type": "application/json" } }));

    const classification = await probeLiveTransportHealth("/api/events");

    expect(classification).toBe("fusion-session-lost");
    expect(getLiveTransportHealth()?.classification).toBe("fusion-session-lost");
  });
});

describe("probe budget", () => {
  it("does not fire a second probe inside the minimum interval", async () => {
    await probeLiveTransportHealth("/api/events");
    expect(keepaliveCalls()).toHaveLength(1);

    vi.advanceTimersByTime(LIVE_TRANSPORT_PROBE_MIN_INTERVAL_MS - 1_000);
    const second = await probeLiveTransportHealth("/api/events");

    expect(keepaliveCalls()).toHaveLength(1);
    expect(second).toBe("transport-healthy");
  });

  it("fires again once the interval elapsed", async () => {
    await probeLiveTransportHealth("/api/events");
    vi.advanceTimersByTime(LIVE_TRANSPORT_PROBE_MIN_INTERVAL_MS);
    await probeLiveTransportHealth("/api/events");

    expect(keepaliveCalls()).toHaveLength(2);
  });

  it("dedupes concurrent probes for the same target into one fetch", async () => {
    const [a, b] = await Promise.all([
      probeLiveTransportHealth("/api/events"),
      probeLiveTransportHealth("/api/events"),
    ]);

    expect(keepaliveCalls()).toHaveLength(1);
    expect(a).toBe("transport-healthy");
    expect(b).toBe("transport-healthy");
  });

  it("quiets a target after the consecutive-failure threshold and re-arms on demand", async () => {
    stubFetch(() => {
      throw new TypeError("network down");
    });

    for (let i = 0; i < LIVE_TRANSPORT_PROBE_FAILURE_THRESHOLD; i += 1) {
      const classification = await probeLiveTransportHealth("/api/events");
      expect(classification).toBe("unknown");
      vi.advanceTimersByTime(LIVE_TRANSPORT_PROBE_MIN_INTERVAL_MS);
    }
    expect(keepaliveCalls()).toHaveLength(LIVE_TRANSPORT_PROBE_FAILURE_THRESHOLD);

    // The lane is quieted: no further fetch, still unknown.
    vi.advanceTimersByTime(LIVE_TRANSPORT_PROBE_MIN_INTERVAL_MS);
    const quieted = await probeLiveTransportHealth("/api/events");
    expect(quieted).toBe("unknown");
    expect(keepaliveCalls()).toHaveLength(LIVE_TRANSPORT_PROBE_FAILURE_THRESHOLD);

    // A successful open elsewhere re-arms every lane. (Re-stubbing resets the call
    // log, so assert the re-armed probe fetches exactly once on the fresh log.)
    rearmLiveTransportProbeLanes();
    stubFetch(() => new Response(null, { status: 204 }));
    const rearmed = await probeLiveTransportHealth("/api/events");
    expect(rearmed).toBe("transport-healthy");
    expect(keepaliveCalls()).toHaveLength(1);
  });

  it("bounds the probe budget map (bounded retention)", async () => {
    // 33 distinct stream targets, each probed once: the budget map must stay capped.
    for (let i = 0; i < 33; i += 1) {
      await probeLiveTransportHealth(`/api/planning/stream-${i}`);
    }
    expect(__liveTransportProbeBudgetSizeForTests()).toBeLessThanOrEqual(32);
    // The evicted oldest target re-probes (fresh budget entry) instead of failing.
    const classification = await probeLiveTransportHealth("/api/planning/stream-0");
    expect(classification).toBe("transport-healthy");
  });
});

describe("probe silence guarantees", () => {
  it("AbortError timeout answers unknown and never latches", async () => {
    stubFetch((call) =>
      new Promise<Response>((_resolve, reject) => {
        // Honor the abort signal like a real fetch so the probe's own timeout
        // controller drives the rejection (fake timers fire it below).
        call.init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      }),
    );

    const pending = probeLiveTransportHealth("/api/events");
    vi.advanceTimersByTime(LIVE_TRANSPORT_PROBE_TIMEOUT_MS + 100);

    await expect(pending).resolves.toBe("unknown");
    expect(getLiveTransportHealth()).toBeNull();
  });

  it("network rejection answers unknown and never latches", async () => {
    stubFetch(() => {
      throw new TypeError("Failed to fetch");
    });

    const classification = await probeLiveTransportHealth("/api/events");

    expect(classification).toBe("unknown");
    expect(getLiveTransportHealth()).toBeNull();
  });

  it("records the classification in the live-transport trace ring", async () => {
    stubFetch(() => new Response(null, { status: 204 }));

    await probeLiveTransportHealth("/api/events");

    const traces = getTraces().filter((trace) => trace.source === "live-transport");
    expect(traces).toHaveLength(1);
    expect(traces[0]!.detail).toMatchObject({ classification: "transport-healthy" });
  });
});