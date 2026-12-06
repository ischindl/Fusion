import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { Request, Response, TaskStore } from "@fusion/core";
import { createSSE } from "../sse.js";

/**
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * The live Activity stream builds its frame from a field WHITELIST, so an omitted `lane` is not a cosmetic
 * gap: the persisted row would carry the attribution while the wire frame drops it, and the client's only
 * remaining signal is `agent` — the logger constructor's role, which is the field RUFU-215 stops treating as
 * attribution. A heartbeat row would then be rendered, counted, and used to clear a stall badge as though the
 * bound lane had spoken. `detail` deliberately stays off the wire; this asserts both halves.
 */

class MockSocket extends EventEmitter {
  destroyed = false;
  setKeepAlive = vi.fn();
  destroy = vi.fn(() => {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  });
}

class MockResponse extends EventEmitter {
  headers = new Map<string, string>();
  writableEnded = false;
  destroyed = false;
  write = vi.fn();
  flushHeaders = vi.fn();
  end = vi.fn(() => {
    if (this.writableEnded) return;
    this.writableEnded = true;
    this.emit("close");
  });

  constructor(readonly socket: MockSocket) {
    super();
  }

  setHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }
}

function openConnection() {
  const handlers = new Map<string, (payload: unknown) => void>();
  const store = {
    on: vi.fn((event: string, fn: (payload: unknown) => void) => {
      handlers.set(event, fn);
    }),
    off: vi.fn(),
    getResearchStore: vi.fn(() => ({ on: vi.fn(), off: vi.fn() })),
    getSettings: vi.fn(async () => ({})),
    getAsyncLayer: vi.fn(() => null),
  } as unknown as TaskStore;

  const socket = new MockSocket();
  const req = new EventEmitter() as Request & { query: Record<string, string>; socket: MockSocket };
  req.query = { clientId: "lane-test" };
  req.socket = socket;
  const res = new MockResponse(socket);

  createSSE(store)(req, res as unknown as Response);
  return { res, handlers };
}

function framesWritten(res: MockResponse): string {
  return res.write.mock.calls.map((call) => String(call[0])).join("");
}

describe("SSE agent-log lane forwarding (RUFU-215)", () => {
  it("carries a heartbeat lane on the live frame so the client can tell an idle poll from task work", () => {
    const { res, handlers } = openConnection();
    const onAgentLog = handlers.get("agent:log");
    expect(onAgentLog).toBeTypeOf("function");

    onAgentLog!({
      taskId: "FN-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "text",
      agent: "merger",
      lane: "heartbeat",
      detail: "tool output that must not ride the live frame",
    });

    const frames = framesWritten(res);
    expect(frames).toContain("event: agent:log");
    const data = frames.match(/data: (\{.*\})\n/)?.[1] ?? "";
    const payload = JSON.parse(data) as Record<string, unknown>;
    expect(payload.lane).toBe("heartbeat");
    expect(payload.agent).toBe("merger");
    // The whitelist's other half: a row's classification crosses, its tool payload does not.
    expect(payload.detail).toBeUndefined();
    expect(frames).not.toContain("must not ride the live frame");
  });

  it("keeps an unattributed row's frame byte-compatible with pre-attribution clients", () => {
    const { res, handlers } = openConnection();
    const onAgentLog = handlers.get("agent:log")!;

    onAgentLog({
      taskId: "FN-2",
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "text",
      agent: "executor",
    });

    const payload = JSON.parse(
      (framesWritten(res).match(/data: (\{.*\})\n/)?.[1] ?? "{}"),
    ) as Record<string, unknown>;
    // `lane: undefined` is dropped by JSON.stringify, so an old client sees exactly the frame it saw before.
    expect(Object.hasOwn(payload, "lane")).toBe(false);
    expect(payload.agent).toBe("executor");
  });

  it("forwards a task lane unchanged, so a real executor row is not flattened into unattributed", () => {
    const { res, handlers } = openConnection();
    const onAgentLog = handlers.get("agent:log")!;

    onAgentLog({
      taskId: "FN-3",
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "tool",
      agent: "executor",
      lane: "executor",
    });

    const payload = JSON.parse(
      (framesWritten(res).match(/data: (\{.*\})\n/)?.[1] ?? "{}"),
    ) as Record<string, unknown>;
    expect(payload.lane).toBe("executor");
  });
});
