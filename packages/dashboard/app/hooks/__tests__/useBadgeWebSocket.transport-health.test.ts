/**
 * @vitest-environment jsdom
 *
 * RUFU-1192 Step 3: the badge WS had an empty onerror body and an onclose that rescheduled
 * forever, so a proxy-redirected upgrade loop was observably identical to a healthy idle
 * socket. Both failure paths now consult the shared classification authority; a healthy
 * answer raises nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { __resetBadgeWebSocketStoreForTests, useBadgeWebSocket } from "../useBadgeWebSocket";
import {
  __resetLiveTransportHealthForTests,
  getLiveTransportHealth,
} from "../../utils/live-transport-health";

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  close = vi.fn(() => {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: 1000 } as CloseEvent);
  });
  send = vi.fn((payload: string) => {
    this.sent.push(payload);
  });

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  emitClose(code: number = 1006): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }

  emitError(): void {
    this.onerror?.(new Event("error"));
  }
}

const opaqueredirectResponse = () =>
  ({ status: 0, type: "opaqueredirect", headers: new Headers(), redirected: false }) as Response;

describe("useBadgeWebSocket transport-health consultation", () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    __resetBadgeWebSocketStoreForTests();
    __resetLiveTransportHealthForTests();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      MockWebSocket as unknown as typeof WebSocket;
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(opaqueredirectResponse())));
  });

  afterEach(() => {
    __resetBadgeWebSocketStoreForTests();
    __resetLiveTransportHealthForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
  });

  it("an unintentional close whose probe answers opaqueredirect reaches the authority", async () => {
    const { result } = renderHook(() => useBadgeWebSocket());

    await act(async () => {
      result.current.subscribeToBadge("FN-063");
    });
    expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(1);
    const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;

    await act(async () => {
      socket.emitClose(1006);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
  });

  it("a WS error event is classified even though close follows it", async () => {
    const { result } = renderHook(() => useBadgeWebSocket());

    await act(async () => {
      result.current.subscribeToBadge("FN-063");
    });
    const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;

    await act(async () => {
      socket.emitError();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
  });

  it("a healthy control answer raises nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))));
    const { result } = renderHook(() => useBadgeWebSocket());

    await act(async () => {
      result.current.subscribeToBadge("FN-063");
    });
    const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;

    await act(async () => {
      socket.emitClose(1006);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(getLiveTransportHealth()).toBeNull();
  });
});