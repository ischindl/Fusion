import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NotificationService } from "../notification-service.js";
import { schedulerLog } from "../../logger.js";
import type { Task } from "@fusion/core";

/*
FNXC:WedgeNotificationRouting 2026-12-11-00:52 (RUFU-720):
Structural code-construct guards for the project-scoped notification routing. The runtime
CLI-agent awaiting-input dispatch has no cheap InProcessRuntime test harness, so the spec's
sanctioned seam is a source-construct assertion: the dispatch body must resolve through
`getNotificationServiceForProject(this.config.projectId)` and must no longer call the
process-global `getActiveNotificationService()`. These assert CODE CONSTRUCTS, never comments
(docs/testing.md: prose, comments, and date stamps are never a test subject).
*/

const RUNTIME_SOURCE = readFileSync(
  fileURLToPath(new URL("../../runtimes/in-process-runtime.ts", import.meta.url)),
  "utf8",
);

/** Extract a method body by locating its signature and brace-matching from the first `{`. */
function extractMethodBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start, `signature not found: ${signature}`).toBeGreaterThanOrEqual(0);
  const braceStart = source.indexOf("{", start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  throw new Error(`unbalanced braces after: ${signature}`);
}

describe("RUFU-720: project-scoped notification routing (structural guards)", () => {
  it("dispatchCliAgentAwaitingInputNotification resolves the service by this runtime's project id", () => {
    const body = extractMethodBody(RUNTIME_SOURCE, "private async dispatchCliAgentAwaitingInputNotification(");
    expect(body).toContain("getNotificationServiceForProject(this.config.projectId)");
    expect(body).not.toContain("getActiveNotificationService()");
  });

  it("no wedge/stall dispatch site in the runtime is left on the legacy global", () => {
    // The only remaining `getActiveNotificationService` references in the runtime file must be
    // none: the CLI-agent dispatch was the runtime's sole consumer of the module-global pointer.
    expect(RUNTIME_SOURCE).not.toContain("getActiveNotificationService");
  });
});

/*
FNXC:TaskWedgeNotifications 2026-12-11-00:52 (RUFU-720):
Symptom-verification cases 1, 4 and 5 for the live-read classification. The fail-quiet
contract must survive: a typed absent-row miss keeps the `not found` wording and stays
quiet; any OTHER read failure is worded as a read failure, never as absence. Neither call
rejects (enqueueWedgeHandling's never-reject contract) and neither delivers.
*/
vi.mock("../../logger.js", () => ({
  schedulerLog: { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function liveTaskStub(id: string): Task {
  return {
    id,
    title: "Task title",
    description: "Task desc",
    column: "in-review",
    status: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
  } as unknown as Task;
}

function throwingStore(getTask: (id: string) => Promise<Task>) {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  return {
    on(event: string, listener: (...args: any[]) => void) {
      const bucket = listeners.get(event) ?? new Set();
      bucket.add(listener);
      listeners.set(event, bucket);
    },
    off(event: string, listener: (...args: any[]) => void) {
      listeners.get(event)?.delete(listener);
    },
    getSettings: vi.fn(async () => ({}) as never),
    getTask,
    recordRunAuditEvent: vi.fn(async () => undefined),
  };
}

describe("RUFU-720: live-read failure classification (notify seam)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function serviceWith(store: object) {
    const sendNotification = vi.fn(async () => ({ success: true, providerId: "mock" }));
    const service = new NotificationService(store as never, {
      messageStore: { on: () => undefined, sendMessageOnce: vi.fn(async () => ({ message: {} as never, inserted: true })) } as never,
      wedgeNotificationSettleMs: 0,
    });
    service.registerProvider({ getProviderId: () => "mock", isEventSupported: () => true, sendNotification });
    await service.start();
    return { service, sendNotification };
  }

  it("a typed absent-row miss keeps the `not found` wording, suppresses, and never rejects", async () => {
    const { TaskNotFoundError } = await import("@fusion/core");
    const store = throwingStore(async () => { throw new TaskNotFoundError("FN-ABSENT"); });
    const { service, sendNotification } = await serviceWith(store);

    const outcome = await service.notifyTaskWedge(liveTaskStub("FN-ABSENT"), {
      reasonKey: "stall:merge-blocker",
      reason: "blocked",
      action: "open the card",
    });

    expect(outcome).toBe("unavailable");
    expect(sendNotification).not.toHaveBeenCalledWith("task-wedged", expect.anything());
    expect(vi.mocked(schedulerLog.warn)).toHaveBeenCalledWith(
      expect.stringContaining("FN-ABSENT wedge live-read failed (not found)"),
    );
    await service.stop();
  });

  it("a non-typed read failure is worded as a read failure, never as absence, and never delivers", async () => {
    const store = throwingStore(async () => { throw new Error("connection reset"); });
    const { service, sendNotification } = await serviceWith(store);

    const outcome = await service.notifyTaskStallWedge(liveTaskStub("FN-TRANSIENT"));

    expect(outcome).toBe("unavailable");
    expect(sendNotification).not.toHaveBeenCalledWith("task-wedged", expect.anything());
    expect(vi.mocked(schedulerLog.warn)).toHaveBeenCalledWith(
      expect.stringContaining("FN-TRANSIENT wedge live-read failed (read failure"),
    );
    const warned = vi.mocked(schedulerLog.warn).mock.calls.flat().join("\n");
    expect(warned).not.toContain("not found");
    await service.stop();
  });
});

/*
FNXC:TaskWedgeNotifications 2026-12-11-00:52 (RUFU-720):
Symptom-verification cases 3 and 4 for the durable pending evidence. The pre-fix
`runPendingWedgeCompletion` called `clearPendingWedgeNotification` on ANY getTask throw,
so a transient read failure destroyed the pending episode the next sweep was supposed to
retry. Only a typed absent-row miss may clear. (The settle window must be non-zero: a
zero window exits through the `cleared` branch before the live read ever runs.)
*/
describe("RUFU-720: pending wedge evidence survives a failed live read", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function pendingHarness(getTask: (id: string) => Promise<Task>) {
    const clearTaskWedgeNotificationPending = vi.fn(async () => true);
    const store = {
      ...throwingStore(getTask),
      clearTaskWedgeNotificationPending,
    };
    const service = new NotificationService(store as never, {
      messageStore: { on: () => undefined, sendMessageOnce: vi.fn(async () => ({ message: {} as never, inserted: true })) } as never,
      wedgeNotificationSettleMs: 60_000,
    });
    await service.start();
    return { service, clearTaskWedgeNotificationPending };
  }

  it("a non-typed read failure leaves the durable pending evidence intact and reports unreadable", async () => {
    const { service, clearTaskWedgeNotificationPending } = await pendingHarness(
      async () => { throw new Error("connection reset"); },
    );

    const result = await service.completePendingWedgeNotification("FN-PENDING-TRANSIENT");

    expect(result.outcome).toBe("unreadable");
    expect(clearTaskWedgeNotificationPending).not.toHaveBeenCalled();
    await service.stop();
  });

  it("a typed absent-row miss still clears the evidence and reports unreadable (unchanged)", async () => {
    const { TaskNotFoundError } = await import("@fusion/core");
    const { service, clearTaskWedgeNotificationPending } = await pendingHarness(
      async (id) => { throw new TaskNotFoundError(id); },
    );

    const result = await service.completePendingWedgeNotification("FN-PENDING-ABSENT");

    expect(result.outcome).toBe("unreadable");
    expect(clearTaskWedgeNotificationPending).toHaveBeenCalledWith("FN-PENDING-ABSENT");
    await service.stop();
  });

  it("a live row that genuinely progressed still clears via the existing cleared path", async () => {
    // The completion path requires durable pending evidence (or an in-memory hold) before it can
    // clear: a bare progressed row with no pending marker answers `absent`, which is a different
    // branch. Arm the pending marker the way production's markTaskWedgeNotificationPending writes it.
    const progressed = {
      ...liveTaskStub("FN-PENDING-PROGRESSED"),
      column: "done",
      status: "merged",
      wedgeNotification: {
        reasonKey: "stall:merge-blocker",
        episodeId: "",
        status: "resolved" as const,
        transitionedAt: new Date().toISOString(),
        pending: {
          since: new Date().toISOString(),
          reasonKey: "stall:merge-blocker",
          reason: "blocked",
          action: "open the card",
          source: "auto" as const,
        },
      },
    };
    const { service, clearTaskWedgeNotificationPending } = await pendingHarness(
      async () => progressed,
    );

    const result = await service.completePendingWedgeNotification("FN-PENDING-PROGRESSED");

    expect(result.outcome).toBe("cleared");
    expect(clearTaskWedgeNotificationPending).toHaveBeenCalledWith("FN-PENDING-PROGRESSED");
    await service.stop();
  });
});