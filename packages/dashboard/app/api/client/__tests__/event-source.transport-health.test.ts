/**
 * @vitest-environment jsdom
 *
 * RUFU-1192 Step 3: the resilient streams (all six census call sites inherit this shared
 * helper) had two silent shapes — the CONNECTING early return that trusts a browser retry
 * which can loop forever against a proxy redirect, and the fatal "Connection lost" some
 * consumers never render. Both now consult the shared classification authority. The
 * deliberate "not hidden-suspended" contract and lastEventId replay are untouched here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockEventSource } from "../../../../vitest.setup";
import { createResilientEventSource } from "../event-source";
import {
  __resetLiveTransportHealthForTests,
  getLiveTransportHealth,
} from "../../../utils/live-transport-health";

interface FailableEventSource {
  readyState: number;
  onerror: (() => void) | null;
  close: () => void;
}

function failableLatest(): FailableEventSource {
  return MockEventSource.instances[MockEventSource.instances.length - 1] as unknown as FailableEventSource;
}

function stubFetchWith(responder: () => Response): void {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(responder())));
}

const opaqueredirectResponse = () =>
  ({ status: 0, type: "opaqueredirect", headers: new Headers(), redirected: false }) as Response;

beforeEach(() => {
  __resetLiveTransportHealthForTests();
  vi.useFakeTimers();
  stubFetchWith(opaqueredirectResponse);
});

afterEach(() => {
  __resetLiveTransportHealthForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("createResilientEventSource transport-health consultation", () => {
  it("a stream error whose probe answers opaqueredirect reaches the shared authority", () => {
    const handle = createResilientEventSource("/api/planning/s1/stream", {});
    const es = failableLatest();

    es.onerror?.();
    return vi.advanceTimersByTimeAsync(0).then(() => {
      expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
      handle.close();
    });
  });

  it("the CONNECTING browser-retry shape is classified instead of silently looping", () => {
    const handle = createResilientEventSource("/api/missions/m1/interview", {});
    const es = failableLatest();
    es.readyState = MockEventSource.CONNECTING;

    es.onerror?.();
    return vi.advanceTimersByTimeAsync(0).then(() => {
      // The retry loop stays intact (no takeover), but the loss is no longer silent.
      expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
      handle.close();
    });
  });

  it("the daemon 401 JSON shape reaches the authority as fusion-session-lost", () => {
    stubFetchWith(() => new Response(null, { status: 401, headers: { "content-type": "application/json" } }));
    const handle = createResilientEventSource("/api/routines/run", {});
    const es = failableLatest();

    es.onerror?.();
    return vi.advanceTimersByTimeAsync(0).then(() => {
      expect(getLiveTransportHealth()?.classification).toBe("fusion-session-lost");
      handle.close();
    });
  });

  it("a healthy stream answer raises nothing", () => {
    stubFetchWith(() => new Response(null, { status: 204 }));
    const handle = createResilientEventSource("/api/planning/s1/stream", {});
    const es = failableLatest();

    es.onerror?.();
    return vi.advanceTimersByTimeAsync(0).then(() => {
      expect(getLiveTransportHealth()).toBeNull();
      handle.close();
    });
  });

  it("the fatal path consults the authority before reporting the connection loss", async () => {
    const fatalMessages: string[] = [];
    const handle = createResilientEventSource("/api/planning/s1/stream", {}, {
      maxReconnectAttempts: 1,
      onFatalError: (message) => fatalMessages.push(message),
    });

    // First error schedules the single permitted retry; the retry's error is the fatal one.
    failableLatest().onerror?.();
    await vi.advanceTimersByTimeAsync(1_000);
    failableLatest().onerror?.();
    await vi.advanceTimersByTimeAsync(0);

    // The consumer-facing fatal still fires (callers render it), AND the authority
    // carries the classified loss so the page shows the cause.
    expect(fatalMessages).toEqual(["Connection lost"]);
    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
    handle.close();
  });

  it("budgets the probe across reconnect cycles: one classified probe, not one per retry", async () => {
    // Parameters are declared so mock.calls is a typed tuple the filter can destructure
    // (a zero-arg vi.fn yields `[]` and TS2493 refuses element access).
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(opaqueredirectResponse()),
    );
    vi.stubGlobal("fetch", fetchMock);
    const handle = createResilientEventSource("/api/planning/s1/stream", {}, { maxReconnectAttempts: 10 });

    // Five error cycles spanning the 30s bound: exactly one probe reaches the stream URL.
    for (let i = 0; i < 5; i += 1) {
      failableLatest().onerror?.();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    // The resume-instrumentation batch may POST its own URL; count only stream probes.
    const streamCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes("/api/planning/s1/stream"),
    );
    expect(streamCalls).toHaveLength(1);
    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
    handle.close();
  });
});