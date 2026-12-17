import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { MockEventSource } from "../../vitest.setup";
import { subscribeSse, __resetSseBus, __sseBusChannelCount } from "../sse-bus";
import { clearTraces, getTraces } from "../utils/dashboardTraceBuffer";
import {
  __resetLiveTransportHealthForTests,
  getLiveTransportHealth,
  subscribeLiveTransportHealth,
} from "../utils/live-transport-health";

function expectEventsUrl(url: string, projectId?: string): void {
  const parsed = new URL(url, "http://localhost");
  expect(parsed.pathname).toBe("/api/events");
  expect(parsed.searchParams.get("projectId")).toBe(projectId ?? null);
  expect(parsed.searchParams.get("clientId")).toBeTruthy();
}

beforeEach(() => {
  window.sessionStorage.clear();
  clearTraces();
});

afterEach(() => {
  __resetSseBus();
});

describe("sse-bus", () => {
  it("opens one EventSource per URL regardless of subscriber count", () => {
    const url = "/api/events?projectId=p1";
    const unsubA = subscribeSse(url, { events: { "task:created": () => {} } });
    const unsubB = subscribeSse(url, { events: { "task:updated": () => {} } });
    const unsubC = subscribeSse(url, { events: { "task:deleted": () => {} } });

    const sources = MockEventSource.instances.filter((es) => {
      expectEventsUrl(es.url, "p1");
      return true;
    });
    expect(sources).toHaveLength(1);

    unsubA();
    unsubB();
    unsubC();
  });

  it("opens separate EventSources for different URLs", () => {
    const unsubA = subscribeSse("/api/events", {});
    const unsubB = subscribeSse("/api/events?projectId=p1", {});
    expect(MockEventSource.instances).toHaveLength(2);
    expectEventsUrl(MockEventSource.instances[0]!.url);
    expectEventsUrl(MockEventSource.instances[1]!.url, "p1");
    unsubA();
    unsubB();
  });

  it("dispatches events to every subscriber of the same URL", () => {
    const url = "/api/events";
    const receivedA: unknown[] = [];
    const receivedB: unknown[] = [];
    const unsubA = subscribeSse(url, {
      events: { "task:created": (e) => receivedA.push(JSON.parse(e.data)) },
    });
    const unsubB = subscribeSse(url, {
      events: { "task:created": (e) => receivedB.push(JSON.parse(e.data)) },
    });

    const es = MockEventSource.instances[0];
    es._emit("task:created", { id: "t-1" });

    expect(receivedA).toEqual([{ id: "t-1" }]);
    expect(receivedB).toEqual([{ id: "t-1" }]);

    unsubA();
    unsubB();
  });

  it("closes the EventSource when the last subscriber unsubscribes", () => {
    const url = "/api/events";
    const unsubA = subscribeSse(url, {});
    const unsubB = subscribeSse(url, {});
    expect(__sseBusChannelCount()).toBe(1);

    const es = MockEventSource.instances[0];
    unsubA();
    expect(es.close).not.toHaveBeenCalled();

    unsubB();
    expect(es.close).toHaveBeenCalledTimes(1);
    expect(__sseBusChannelCount()).toBe(0);
  });

  it("stops dispatching to a subscriber after it unsubscribes", () => {
    const url = "/api/events";
    const received: unknown[] = [];
    const unsub = subscribeSse(url, {
      events: { "task:created": (e) => received.push(JSON.parse(e.data)) },
    });

    const es = MockEventSource.instances[0];
    es._emit("task:created", { id: "t-1" });
    expect(received).toEqual([{ id: "t-1" }]);

    unsub();
    // Another subscriber keeps the channel alive so we can assert the old handler is gone.
    const unsub2 = subscribeSse(url, {});
    es._emit("task:created", { id: "t-2" });
    expect(received).toEqual([{ id: "t-1" }]);
    unsub2();
  });

  it("attaches native listeners lazily as new event types are subscribed", () => {
    const url = "/api/events";
    const unsubA = subscribeSse(url, { events: { "task:created": () => {} } });
    const es = MockEventSource.instances[0];
    expect(Object.keys(es.listeners)).toEqual(
      expect.arrayContaining(["task:created"])
    );
    expect(es.listeners["task:updated"]).toBeUndefined();

    const unsubB = subscribeSse(url, { events: { "task:updated": () => {} } });
    expect(es.listeners["task:updated"]).toBeDefined();

    unsubA();
    unsubB();
  });

  it("fires onOpen for every subscriber on initial connect", () => {
    const url = "/api/events";
    let opensA = 0;
    let opensB = 0;
    const unsubA = subscribeSse(url, { onOpen: () => opensA++ });
    const unsubB = subscribeSse(url, { onOpen: () => opensB++ });

    const es = MockEventSource.instances[0];
    es._emit("open");

    expect(opensA).toBe(1);
    expect(opensB).toBe(1);

    unsubA();
    unsubB();
  });

  /*
  FNXC:DashboardSSE 2026-07-26-11:20:
  onReconnect now fires when the REBUILT stream actually opens, not at the moment the old one errored.
  A failed reconnect attempt must not claim to have resynced, and the old synchronous signal fired
  BEFORE the replacement EventSource had a connection slot, so the resync burst competed with the
  reconnect it was meant to follow. The test therefore has to drive the reconnect timer and emit `open`
  on the replacement stream — vitest.setup's MockEventSource marks itself OPEN in its constructor but
  never dispatches `open`, unlike a real EventSource.
  */
  it("fires onReconnect once the rebuilt channel actually opens, not when it fails", () => {
    vi.useFakeTimers();
    try {
      const url = "/api/events";
      let reconnects = 0;
      const unsub = subscribeSse(url, {
        onReconnect: () => reconnects++,
      });
      const es = MockEventSource.instances[0];
      // The channel must have genuinely connected once before a later `open` counts as a RE-connect.
      es._emit("open");
      expect(reconnects).toBe(0);
      // A transport error alone is not proof of a resync.
      es._emit("error");
      expect(reconnects).toBe(0);

      // The scheduled reconnect builds a replacement stream; only its `open` is authoritative.
      vi.advanceTimersByTime(3_000);
      expect(MockEventSource.instances.length).toBeGreaterThan(1);
      MockEventSource.instances[MockEventSource.instances.length - 1]._emit("open");
      expect(reconnects).toBe(1);
      unsub();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not set a reconnect timer after closeChannel is called", () => {
    vi.useFakeTimers();
    const url = "/api/events";
    const unsub = subscribeSse(url, { events: { "task:created": () => {} } });
    const es = MockEventSource.instances[0];

    // Simulate an error which triggers forceReconnect (and schedules reconnect timer)
    es._emit("error");

    // Immediately unsubscribe (triggers closeChannel which sets closed=true)
    unsub();

    // Advance timers past RECONNECT_DELAY_MS (3 seconds)
    vi.advanceTimersByTime(4_000);

    // No new EventSource should be created — the closed flag prevented reconnect
    expect(MockEventSource.instances).toHaveLength(1);
    vi.useRealTimers();
  });

  it("does not leak channels on rapid subscribe/unsubscribe cycles", () => {
    const url = "/api/events";
    for (let i = 0; i < 5; i++) {
      const unsub = subscribeSse(url, { events: { "task:created": () => {} } });
      unsub();
    }
    expect(__sseBusChannelCount()).toBe(0);
    const countBeforeTimers = MockEventSource.instances.length;
    vi.useFakeTimers();
    vi.advanceTimersByTime(4_000);
    vi.useRealTimers();
    expect(MockEventSource.instances.length).toBe(countBeforeTimers);
  });

  it("does not storm keepalive control requests for active local event streams", () => {
    vi.useFakeTimers();
    const originalFetch = window.fetch;
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    Object.defineProperty(window, "fetch", {
      configurable: true,
      writable: true,
      value: fetchMock,
    });
    try {
      const unsub = subscribeSse("/api/events", {});

      expect(fetchMock).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(29_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      unsub();
    } finally {
      Object.defineProperty(window, "fetch", {
        configurable: true,
        writable: true,
        value: originalFetch,
      });
      vi.useRealTimers();
    }
  });

  it("reopens subscribed channel on pageshow even when event.persisted is false", () => {
    subscribeSse("/api/events?projectId=p1", {});
    expect(MockEventSource.instances).toHaveLength(1);

    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));

    expect(MockEventSource.instances).toHaveLength(2);
  });

  it("does not reopen on pageshow when there are no subscribers", () => {
    const unsub = subscribeSse("/api/events", {});
    unsub();
    const count = MockEventSource.instances.length;

    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));

    expect(MockEventSource.instances).toHaveLength(count);
  });

  it("reopens null channels on visibilitychange visible", () => {
    subscribeSse("/api/events", {});
    window.dispatchEvent(new Event("pagehide"));

    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));

    expect(MockEventSource.instances).toHaveLength(2);
  });

  it("reopens CLOSED channels on visibilitychange visible", () => {
    subscribeSse("/api/events", {});
    const first = MockEventSource.instances[0]!;
    first.readyState = MockEventSource.CLOSED;

    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));

    expect(MockEventSource.instances).toHaveLength(2);
  });

  it("does not reopen on visibilitychange hidden", () => {
    subscribeSse("/api/events", {});
    const count = MockEventSource.instances.length;

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));

    expect(MockEventSource.instances).toHaveLength(count);
  });

  it("pushes traces for pageshow, visibilitychange, and forceReconnect", () => {
    subscribeSse("/api/events", {});
    const first = MockEventSource.instances[0]!;

    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    first._emit("error");

    const events = getTraces().map((entry) => entry.event);
    expect(events).toContain("pageshow");
    expect(events).toContain("visibilitychange");
    expect(events).toContain("forceReconnect");
  });
});

// FNXC:DashboardLiveTransport 2026-12-17-14:45:
// RUFU-1192 Step 2 acceptance: the bus acts on the keepalive answer it used to discard, and its
// error/heartbeat paths route through the shared classification authority. Shape 1 (proxy redirect)
// and shape 2 (daemon 401 JSON) must reach a visible state via subscribeSse + _emit("error");
// transport-healthy and AbortError must raise nothing; ten rapid reconnect cycles must produce at
// most one probe per interval bound and one latched state, never one probe per 3s cycle; and
// multiple channels failing at once must produce ONE latched state (one banner), not one per channel.
describe("sse-bus live-transport classification (RUFU-1192)", () => {
  const originalFetch = window.fetch;

  function stubFetch(responder: () => Response | Promise<Response>): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(() => Promise.resolve(responder()));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function keepaliveCalls(fetchMock: ReturnType<typeof vi.fn>): number {
    // The bus's own liveness keepalives carry clientId=; the classification probe
    // posted by the shared authority does not. Count only the latter.
    return fetchMock.mock.calls.filter(
      ([url]) => String(url).includes("/api/events/keepalive") && !String(url).includes("clientId="),
    ).length;
  }

  const opaqueredirectResponse = () =>
    ({ status: 0, type: "opaqueredirect", headers: new Headers(), redirected: false }) as Response;

  beforeEach(() => {
    __resetLiveTransportHealthForTests();
  });

  afterEach(() => {
    __resetLiveTransportHealthForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    Object.defineProperty(window, "fetch", { value: originalFetch, configurable: true });
  });

  it("reconnects when the interval keepalive answers definite-dead", async () => {
    vi.useFakeTimers();
    stubFetch(() =>
      new Response(null, { status: 401, headers: { "content-type": "application/json" } }),
    );

    const unsub = subscribeSse("/api/events", {});
    // First keepalive probe (at subscribe) answers definite-dead -> reconnect.
    await vi.advanceTimersByTimeAsync(3_200);
    expect(MockEventSource.instances.length).toBeGreaterThanOrEqual(2);

    // The interval keepalive now drives the same reconnect instead of discarding.
    const beforeInterval = MockEventSource.instances.length;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(3_200);
    expect(MockEventSource.instances.length).toBeGreaterThan(beforeInterval);
    expect(getLiveTransportHealth()?.classification).toBe("fusion-session-lost");
    unsub();
  });

  it("shape 1: an error event whose probe answers opaqueredirect latches proxy-session-lost", async () => {
    vi.useFakeTimers();
    stubFetch(opaqueredirectResponse);

    const unsub = subscribeSse("/api/events", {});
    MockEventSource.instances[0]!._emit("error");
    await vi.advanceTimersByTimeAsync(0);

    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
    unsub();
  });

  it("shape 2: an error event whose probe answers the daemon 401 JSON latches fusion-session-lost", async () => {
    vi.useFakeTimers();
    stubFetch(() => new Response(null, { status: 401, headers: { "content-type": "application/json" } }));

    const unsub = subscribeSse("/api/events", {});
    MockEventSource.instances[0]!._emit("error");
    await vi.advanceTimersByTimeAsync(0);

    expect(getLiveTransportHealth()?.classification).toBe("fusion-session-lost");
    unsub();
  });

  it("transport-healthy and AbortError answers raise nothing", async () => {
    vi.useFakeTimers();

    // Healthy control answer: the error was a blip, the session is fine.
    stubFetch(() => new Response(null, { status: 204 }));
    const unsubA = subscribeSse("/api/events", {});
    MockEventSource.instances[0]!._emit("error");
    await vi.advanceTimersByTimeAsync(0);
    expect(getLiveTransportHealth()).toBeNull();
    unsubA();

    // AbortError timeout: unanswerable, therefore silent.
    vi.resetAllMocks();
    stubFetch(() => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    const unsubB = subscribeSse("/api/events?projectId=p2", {});
    MockEventSource.instances[MockEventSource.instances.length - 1]!._emit("error");
    await vi.advanceTimersByTimeAsync(0);
    expect(getLiveTransportHealth()).toBeNull();
    unsubB();
  });

  it("budgets the probe under ten rapid error cycles: at most one probe per interval, one latched state", async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetch(opaqueredirectResponse);
    const notifications: unknown[] = [];
    const unsubscribeAuthority = subscribeLiveTransportHealth((state) => notifications.push(state));

    const unsub = subscribeSse("/api/events", {});
    // Ten error cycles without letting the 30s interval elapse: every consult is
    // budget-cached except the first, so exactly ONE keepalive probe fires.
    for (let i = 0; i < 10; i += 1) {
      const es = MockEventSource.instances[MockEventSource.instances.length - 1]!;
      es._emit("error");
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(keepaliveCalls(fetchMock)).toBe(1);
    // One banner: a single state transition, never one notification per cycle.
    expect(notifications).toHaveLength(1);
    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
    unsubscribeAuthority();
    unsub();
  });

  it("produces one latched state (one banner) when multiple channels fail at once", async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetch(opaqueredirectResponse);
    const notifications: unknown[] = [];
    const unsubscribeAuthority = subscribeLiveTransportHealth((state) => notifications.push(state));

    const unsubA = subscribeSse("/api/events?projectId=pA", {});
    const unsubB = subscribeSse("/api/events?projectId=pB", {});
    for (const es of MockEventSource.instances) {
      es._emit("error");
    }
    await vi.advanceTimersByTimeAsync(0);

    // Both channels resolve to the same keepalive control target: one probe, one latch.
    expect(keepaliveCalls(fetchMock)).toBe(1);
    expect(notifications).toHaveLength(1);
    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
    unsubscribeAuthority();
    unsubA();
    unsubB();
  });
});

/*
FNXC:DashboardLiveTransport 2026-12-17-14:45:
RUFU-1192 Step 4 acceptance: the resume path's two silent shapes. (1) The visibility-reopen
dedupe used to DROP the second flip of a double-flip, which could leave a channel dead until
the next visibility event; it now DEFERS, and the deferred reopen must end with exactly one
live EventSource, never a duplicate. (2) An inconclusive keepalive answer (abort/timeout)
proves nothing alone, but SSE_INCONCLUSIVE_KEEPALIVE_LIMIT consecutive answers drive exactly
ONE bounded reconnect; a healthy answer clears the bound and answers below the bound never
reconnect.
*/
describe("sse-bus resume path (RUFU-1192 Step 4)", () => {
  const DEDUPE_WINDOW_MS = 1_000; // VISIBILITY_REOPEN_DEDUPE_MS (module-private)
  const RECONNECT_DELAY_MS = 3_000; // RECONNECT_DELAY_MS (module-private)

  function setVisible(state: "visible" | "hidden"): void {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  function stubHealthy(): void {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))));
  }

  function stubInconclusive(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new DOMException("The operation was aborted.", "AbortError"))),
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("a double-flip resume ends with exactly one live EventSource", async () => {
    vi.useFakeTimers();
    stubHealthy();
    subscribeSse("/api/events", {});
    expect(MockEventSource.instances).toHaveLength(1);

    // First visible flip: the immediate reopen runs (the channel is live, so it probes).
    setVisible("visible");
    await vi.advanceTimersByTimeAsync(0);

    // Second flip: hidden, then visible again INSIDE the dedupe window.
    setVisible("hidden");
    setVisible("visible");

    // The windowed flip is no longer dropped: the deferred reopen lands at the window end.
    await vi.advanceTimersByTimeAsync(DEDUPE_WINDOW_MS);
    await vi.advanceTimersByTimeAsync(0);

    // The deferred reopen found a live channel: exactly one EventSource, never a duplicate.
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it("a deferred reopen still repairs a channel that died during the hidden interval", async () => {
    vi.useFakeTimers();
    stubHealthy();
    subscribeSse("/api/events", {});
    const first = MockEventSource.instances[0]!;

    // First visible flip stamps the dedupe window while the channel is still live.
    setVisible("visible");
    await vi.advanceTimersByTimeAsync(0);

    // The stream dies (server close, no browser retry) and the tab flips hidden->visible
    // inside the window: the old dedupe DROPPED this reopen, leaving the dead stream dead.
    first.readyState = MockEventSource.CLOSED;
    setVisible("hidden");
    setVisible("visible");
    await vi.advanceTimersByTimeAsync(DEDUPE_WINDOW_MS);
    await vi.advanceTimersByTimeAsync(0);

    // The deferred reopen replaced the dead stream: exactly one more EventSource.
    expect(MockEventSource.instances).toHaveLength(2);
  });

  it("three consecutive inconclusive keepalive answers reconnect exactly once", async () => {
    vi.useFakeTimers();
    stubInconclusive();
    subscribeSse("/api/events", {}); // probe #1 (streak 1)
    await vi.advanceTimersByTimeAsync(0);

    // Resume probe #2 via an immediate visible flip (streak 2, below the bound).
    await vi.advanceTimersByTimeAsync(DEDUPE_WINDOW_MS);
    setVisible("visible");
    await vi.advanceTimersByTimeAsync(0);

    // Resume probe #3 via the next flip: the bound fires here.
    await vi.advanceTimersByTimeAsync(DEDUPE_WINDOW_MS);
    setVisible("visible");
    await vi.advanceTimersByTimeAsync(0);

    // The bounded reconnect lands exactly one replacement stream.
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
    expect(MockEventSource.instances).toHaveLength(2);

    // A healthy answer clears the bound...
    stubHealthy();
    await vi.advanceTimersByTimeAsync(DEDUPE_WINDOW_MS);
    setVisible("visible");
    await vi.advanceTimersByTimeAsync(0);

    // ...and two inconclusive answers below the bound never reconnect again.
    stubInconclusive();
    await vi.advanceTimersByTimeAsync(DEDUPE_WINDOW_MS);
    setVisible("visible");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(DEDUPE_WINDOW_MS);
    setVisible("visible");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
    expect(MockEventSource.instances).toHaveLength(2);
  });

  it("liveness events reset the inconclusive bound", async () => {
    vi.useFakeTimers();
    stubInconclusive();
    subscribeSse("/api/events", {}); // probe #1 (streak 1)
    await vi.advanceTimersByTimeAsync(DEDUPE_WINDOW_MS);
    setVisible("visible"); // probe #2 (streak 2)
    await vi.advanceTimersByTimeAsync(0);

    // A stream event is liveness: resetHeartbeat clears the streak before the bound can fire.
    MockEventSource.instances[0]!._emit("heartbeat");
    await vi.advanceTimersByTimeAsync(DEDUPE_WINDOW_MS);
    setVisible("visible"); // probe #3 after reset: streak 1, below the bound
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);

    expect(MockEventSource.instances).toHaveLength(1);
  });
});
