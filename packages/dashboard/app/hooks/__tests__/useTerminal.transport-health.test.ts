/**
 * @vitest-environment jsdom
 *
 * RUFU-1192 Step 3: the terminal WS had an empty onerror body ("Errors are handled by
 * onclose") and a bounded-but-invisible reconnect loop. Both failure paths now consult the
 * shared classification authority; a healthy answer raises nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useTerminal } from "../useTerminal";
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
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send = vi.fn((payload: string) => {
    this.sent.push(payload);
  });

  close = vi.fn(() => {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: 1000 });
  });

  emitOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitClose(code: number): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  emitError(): void {
    this.onerror?.();
  }
}

const opaqueredirectResponse = () =>
  ({ status: 0, type: "opaqueredirect", headers: new Headers(), redirected: false }) as Response;

describe("useTerminal transport-health consultation", () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    __resetLiveTransportHealthForTests();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      MockWebSocket as unknown as typeof WebSocket;
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(opaqueredirectResponse())));
  });

  afterEach(() => {
    __resetLiveTransportHealthForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
  });

  function latestSocket(): MockWebSocket {
    return MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
  }

  it("an unintentional close whose probe answers opaqueredirect reaches the authority", async () => {
    renderHook(() => useTerminal("session-1"));

    await act(async () => {
      latestSocket().emitClose(1006);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
  });

  it("a WS error event is classified even though close follows it", async () => {
    renderHook(() => useTerminal("session-1"));

    await act(async () => {
      latestSocket().emitError();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
  });

  it("a healthy control answer raises nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))));
    renderHook(() => useTerminal("session-1"));

    await act(async () => {
      latestSocket().emitClose(1006);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(getLiveTransportHealth()).toBeNull();
  });

  it("a terminal close code stays terminal: no consultation, no latch", async () => {
    renderHook(() => useTerminal("session-1"));

    await act(async () => {
      latestSocket().emitClose(4004);
      await vi.advanceTimersByTimeAsync(0);
    });

    // 4004 is a permanently invalid session, not a transport failure: the
    // authority stays untouched and the session-invalid path owns the outcome.
    expect(getLiveTransportHealth()).toBeNull();
  });
});