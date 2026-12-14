/*
FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
The operator's manual WIP-admission release operation. The confirmed promote response is a
point-in-time row that does NOT carry `releaseGate` (a GET-list enrichment), so these cases pin
two contracts: the operation reconciles through the shared seam (row replaced from the confirmed
response, rejection leaves state untouched), and the verdict retention in
`mergeTaskSnapshot`/`carryReleaseGate` keeps a fresh verdict on the row after the reconciliation
replaces it — the same reasoning that keeps `reviewBypass` alive across the stall anti-flicker
clear. An SSE payload that omits the field must not blink the control out.
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useTasks } from "../useTasks";
import * as api from "../../api";
import type { Task, TaskReleaseGateVerdict, Column } from "@fusion/core";

vi.mock("../../api", async (importOriginal) => {
  const { createDashboardApiMock } = await import("../../test/mockApi");
  const fetchTasks = vi.fn().mockResolvedValue([]);
  return createDashboardApiMock(() => importOriginal<typeof import("../../api")>(), {
    fetchTasks,
    fetchTaskPage: vi.fn(async (projectId?: string, options?: { query?: string }) => {
      const tasks = await fetchTasks(undefined, undefined, projectId, options?.query, options?.query ? false : true);
      return { tasks, total: tasks.length, hasMore: false, nextCursor: null };
    }),
    fetchCompletedTasks: vi.fn(async () => ({ tasks: [], total: 0, hasMore: false })),
    promoteTask: vi.fn(),
  });
});

const mockFetchTasks = vi.mocked(api.fetchTasks);
const mockPromoteTask = vi.mocked(api.promoteTask);

function createMockTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-001",
    description: "Test task",
    column: "todo" as Column,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    columnMovedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  } as Task;
}

function createReleaseVerdict(evaluatedAt: string, evaluatedForUpdatedAt: string): TaskReleaseGateVerdict {
  return {
    promoteBlocked: false,
    unplannedForExecution: false,
    blockedOnApproval: false,
    reason: null,
    readyAtCapacityBoundary: false,
    releaseTargetColumn: "in-progress",
    targetCountsTowardWip: true,
    evaluatedAt,
    evaluatedForUpdatedAt,
  };
}

/*
FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
Same MockEventSource shape as useTasks.test.ts — the SSE channel is how a lifecycle event reaches
the hook, and sse.ts strips `releaseGate` from every payload, so this is the wire the retention
rule has to survive.
*/
class MockEventSource {
  static instances: MockEventSource[] = [];
  static CLOSED = 2;
  listeners: Record<string, ((e: { data: string }) => void)[]> = {};
  readyState = 0;
  close = vi.fn(() => { this.readyState = MockEventSource.CLOSED; });
  constructor() {
    this.readyState = 1;
    MockEventSource.instances.push(this);
  }
  addEventListener(event: string, fn: (e: { data: string }) => void) {
    (this.listeners[event] ??= []).push(fn);
  }
  removeEventListener(event: string, fn: (e: { data: string }) => void) {
    this.listeners[event] = (this.listeners[event] || []).filter((listener) => listener !== fn);
  }
  _emit(event: string, data?: unknown) {
    for (const fn of this.listeners[event] || []) {
      fn(data === undefined ? {} : { data: JSON.stringify(data) });
    }
  }
}

const originalEventSource = globalThis.EventSource;

describe("useTasks promoteTask (RUFU-999 release operation)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    MockEventSource.instances = [];
    (globalThis as { EventSource: unknown }).EventSource = MockEventSource;
  });

  afterEach(() => {
    for (const instance of MockEventSource.instances) instance.close();
    MockEventSource.instances = [];
    (globalThis as { EventSource: unknown }).EventSource = originalEventSource;
    vi.useRealTimers();
  });

  it("calls the promote API with the project scope and replaces the row from the confirmed response", async () => {
    const now = new Date().toISOString();
    const held = createMockTask({ id: "FN-HOLD", column: "todo" as Column, updatedAt: now });
    const keep = createMockTask({ id: "FN-KEEP", column: "in-progress" as Column });
    const released = createMockTask({ id: "FN-HOLD", column: "in-progress" as Column, updatedAt: now });
    mockFetchTasks.mockResolvedValueOnce([held, keep]);
    mockPromoteTask.mockResolvedValueOnce(released);

    const { result } = renderHook(() => useTasks({ projectId: "proj-1", sseEnabled: false }));
    await waitFor(() => expect(result.current.tasks).toHaveLength(2));

    let returned: Task | undefined;
    await act(async () => {
      returned = await result.current.promoteTask("FN-HOLD");
    });

    expect(mockPromoteTask).toHaveBeenCalledWith("FN-HOLD", "proj-1");
    expect(returned).toEqual(expect.objectContaining({ id: "FN-HOLD", column: "in-progress" }));
    expect(result.current.tasks).toEqual([released, keep]);
  });

  it("keeps local state untouched when the promote call rejects", async () => {
    const now = new Date().toISOString();
    const held = createMockTask({ id: "FN-HOLD", column: "todo" as Column, updatedAt: now });
    mockFetchTasks.mockResolvedValueOnce([held]);
    mockPromoteTask.mockRejectedValueOnce(new Error("Downstream column is at capacity"));

    const { result } = renderHook(() => useTasks({ projectId: "proj-1", sseEnabled: false }));
    await waitFor(() => expect(result.current.tasks).toHaveLength(1));

    await expect(
      act(async () => {
        await result.current.promoteTask("FN-HOLD");
      }),
    ).rejects.toThrow("Downstream column is at capacity");

    expect(result.current.tasks).toEqual([held]);
  });

  it("retains a fresh release verdict across an SSE update that omits the field", async () => {
    /*
    FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
    sse.ts:247 strips `releaseGate` from every task payload. A row merge from such an event must
    keep the previously hydrated verdict while the visible evidence is unchanged, so the release
    control does not blink out after a move event — the same retention reasoning that keeps
    `reviewBypass` alive across the stall anti-flicker clear.
    */
    const now = new Date().toISOString();
    const held = createMockTask({
      id: "FN-HOLD",
      column: "todo" as Column,
      updatedAt: now,
      releaseGate: createReleaseVerdict(now, now),
    });
    mockFetchTasks.mockResolvedValueOnce([held]);

    const { result } = renderHook(() => useTasks({ projectId: "proj-1" }));
    await waitFor(() => expect(result.current.tasks[0]?.releaseGate).toBeDefined());

    // A sparse task:updated payload, exactly as the SSE channel delivers it: no releaseGate key,
    // equal clocks, one filled field. The row merge keeps the verdict because the visible
    // evidence (and the server row clock) is unchanged.
    act(() => {
      MockEventSource.instances[0]._emit("task:updated", {
        ...held,
        title: "Renamed while held",
      });
    });

    expect(result.current.tasks[0]?.releaseGate).toMatchObject({ releaseTargetColumn: "in-progress" });
  });

  it("drops the verdict when the confirmed promote moves the card (conservative fallback by design)", async () => {
    /*
    FNXC:PromoteVisibility 2026-08-11-20:38 contract, pinned here so RUFU-999 does not mistake it
    for a blink defect: retention requires IDENTICAL visible evidence. A successful promote moves
    the card out of the hold lane, so the verdict is evidence for a shape that no longer exists
    and the conservative fallback is the correct disposition — the control's absence after a
    successful release is the card no longer being held.
    */
    const now = new Date().toISOString();
    const held = createMockTask({
      id: "FN-HOLD",
      column: "todo" as Column,
      updatedAt: now,
      releaseGate: createReleaseVerdict(now, now),
    });
    const released = createMockTask({ id: "FN-HOLD", column: "in-progress" as Column, updatedAt: now });
    mockFetchTasks.mockResolvedValueOnce([held]);
    mockPromoteTask.mockResolvedValueOnce(released);

    const { result } = renderHook(() => useTasks({ projectId: "proj-1", sseEnabled: false }));
    await waitFor(() => expect(result.current.tasks[0]?.releaseGate).toBeDefined());

    await act(async () => {
      await result.current.promoteTask("FN-HOLD");
    });

    expect(result.current.tasks[0]?.column).toBe("in-progress");
    expect(result.current.tasks[0]?.releaseGate).toBeUndefined();
  });
});