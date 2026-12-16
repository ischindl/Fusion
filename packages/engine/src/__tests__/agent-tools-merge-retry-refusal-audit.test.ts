import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { createTaskRetryTool } from "../agent-tools.js";

/*
FNXC:MergeRetryAdmissionRefusal 2026-12-16-03:00 (RUFU-1102):
The symptom test for the false-authority refusal class. RUFU-718 and RUFU-805 were refused with
`authoritative merge ownership is unavailable` — a sentence that measured only the HOST's missing callback
while reading as an engine verdict about merge authority — and the refusal left no History line, no audit
row, and no error, so no recovery sweep could see the card. These cases prove the original condition is
gone: the wiring deficit answers a named class with an actionable alternative, every refusal writes one
deduplicated History line and one bounded audit row with exactly six metadata keys, no refusal moves the
card, and the false sentence exists in NO production source.
*/

function reviewTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-718",
    description: "Delivered card stuck in review",
    dependencies: [],
    column: "in-review",
    steps: [{ id: "step-1", title: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
    status: null,
    mergeRetries: 0,
    ...overrides,
  } as Task;
}

function refusalStore(task: Task) {
  const logEntry = vi.fn(async () => {});
  const recordRunAuditEvent = vi.fn(async () => {});
  const store = {
    getTask: vi.fn(async () => task),
    getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
    getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
    logEntry,
    updateTask: vi.fn(),
    updateTaskAtomic: vi.fn(),
    moveTask: vi.fn(),
    recordRunAuditEvent,
  };
  return { store: store as unknown as TaskStore, logEntry, recordRunAuditEvent, updateTask: store.updateTask, updateTaskAtomic: store.updateTaskAtomic, moveTask: store.moveTask };
}

async function executeRetry(store: TaskStore, options: Parameters<typeof createTaskRetryTool>[1] = {}, id = "RUFU-718") {
  return createTaskRetryTool(store, options).execute("run", { id }, undefined as never, undefined as never, undefined as never);
}

describe("merge-retry admission refusal — symptom verification (RUFU-1102)", () => {
  it("reproduces the original condition and proves the false-authority sentence is gone", async () => {
    const task = reviewTask();
    const { store, logEntry, recordRunAuditEvent, updateTask, updateTaskAtomic, moveTask } = refusalStore(task);

    // The exact reproduction: no provider at all over an in-review, status-none, all-steps-done card
    // with effective auto-merge on — the shape that opened the isInReviewMergeRetryStall branch and
    // answered the false verdict for RUFU-718 and RUFU-805.
    const result = await executeRetry(store, {});

    const text = (result.content[0] as { text: string }).text;
    expect(result.isError).toBe(true);
    // (a) the answer is not the merge-authority verdict, and not its prefix.
    expect(text.toLowerCase()).not.toContain("authoritative");
    expect(text).not.toContain("cannot be retried because authoritative merge ownership");
    // The wiring class is named, with the actionable alternative.
    expect(text).toContain("RUFU-718");
    expect(text).toContain("wiring gap");
    expect(text).toContain("not a judgement about the card");
    expect(text).toContain("dashboard");
    expect(text).toContain("ProjectEngine");
    // (b) durable traces exist without reading an agent log.
    expect(logEntry).toHaveBeenCalledTimes(1);
    const [loggedId, action] = logEntry.mock.calls[0];
    expect(loggedId).toBe("RUFU-718");
    expect(String(action)).toContain("Retry refused (chat-tool):");
    expect(String(action)).toContain(text);
    expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
    // (c) no refusal moves the card.
    expect(updateTask).not.toHaveBeenCalled();
    expect(updateTaskAtomic).not.toHaveBeenCalled();
    expect(moveTask).not.toHaveBeenCalled();
  });

  it("emits exactly one audit row with the six declared metadata keys and no prose", async () => {
    const task = reviewTask();
    const { store, recordRunAuditEvent } = refusalStore(task);

    await executeRetry(store, {});

    expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
    const event = recordRunAuditEvent.mock.calls[0][0] as Record<string, unknown>;
    expect(event.mutationType).toBe("task:merge-retry-admission-refused");
    expect(event.domain).toBe("database");
    expect(event.agentId).toBe("agent-tools");
    expect(event.taskId).toBe("RUFU-718");
    expect(event.target).toBe("task:RUFU-718");
    // run_audit_events.run_id is NOT NULL (schema project.ts); the loose RunAuditEvent type will not tell
    // you, so the synthetic id is asserted here explicitly.
    expect(String(event.runId)).toMatch(/^merge-retry-refusal-RUFU-718-\d+-[a-z0-9]+$/);
    expect(event.metadata).toEqual({
      taskId: "RUFU-718",
      reasonCode: "reset-provider-unwired",
      source: "chat-tool",
      column: "in-review",
      resetProviderWired: false,
      noVerdictProviderWired: false,
    });
    // No sentence, no reason prose, no findings, no diff: exactly the six declared keys.
    expect(Object.keys(event.metadata as object).sort()).toEqual([
      "column", "noVerdictProviderWired", "reasonCode", "resetProviderWired", "source", "taskId",
    ]);
  });

  it("gives the three refusal classes three distinguishable answers", async () => {
    // Class 1: host wiring deficit.
    const unwired = await executeRetry(refusalStore(reviewTask()).store, {});
    // Class 2: the merge queue owns the card.
    const pendingStore = refusalStore(reviewTask());
    const pending = await executeRetry(pendingStore.store, { resetInReviewMergeRetry: vi.fn(async () => "pending") });
    // Class 3: the ownership probe is unreadable.
    const unavailableStore = refusalStore(reviewTask());
    const unavailable = await executeRetry(unavailableStore.store, { resetInReviewMergeRetry: vi.fn(async () => "unavailable") });

    const texts = [unwired, pending, unavailable].map((r) => (r.content[0] as { text: string }).text);
    expect(new Set(texts).size).toBe(3);
    // The two merge-protection refusals keep their exact pre-RUFU-1102 wording — they must keep
    // protecting a live merge handoff.
    expect(texts[1]).toBe("Task RUFU-718 cannot be retried while a merge is queued or active");
    expect(texts[2]).toBe("Task RUFU-718 cannot be retried because merge ownership is unavailable");
    // And their reason codes are distinct in the audit rows too.
    const pendingEvent = pendingStore.recordRunAuditEvent.mock.calls[0][0] as Record<string, unknown>;
    const unavailableEvent = unavailableStore.recordRunAuditEvent.mock.calls[0][0] as Record<string, unknown>;
    expect((pendingEvent.metadata as Record<string, unknown>).reasonCode).toBe("merge-queue-pending");
    expect((unavailableEvent.metadata as Record<string, unknown>).reasonCode).toBe("owner-probe-unavailable");
  });

  it("keeps the no-verdict fence sentence and gives its three outcomes three codes", async () => {
    const fence = async (outcome: "pending" | "unavailable" | "changed") => {
      const s = refusalStore(reviewTask());
      const result = await executeRetry(s.store, {
        resetInReviewMergeRetry: vi.fn(async () => "reset"),
        rerouteFailedNoVerdictPreMergeReview: vi.fn(async () => outcome),
      });
      const event = s.recordRunAuditEvent.mock.calls[0][0] as Record<string, unknown>;
      return { text: (result.content[0] as { text: string }).text, code: (event.metadata as Record<string, unknown>).reasonCode };
    };
    const pending = await fence("pending");
    const unavailable = await fence("unavailable");
    const changed = await fence("changed");
    // One unchanged sentence behind three reason codes.
    const shared = "Task RUFU-718 cannot be retried because review recovery ownership is unavailable, active, or changed";
    expect(pending.text).toBe(shared);
    expect(unavailable.text).toBe(shared);
    expect(changed.text).toBe(shared);
    expect(pending.code).toBe("no-verdict-fence-pending");
    expect(unavailable.code).toBe("no-verdict-fence-unavailable");
    expect(changed.code).toBe("no-verdict-fence-changed");
  });

  it("records the History line once per code inside the refresh window via the shared dedupe key", async () => {
    const task = reviewTask();
    const logEntryOnce = vi.fn(async () => true);
    const store = {
      getTask: vi.fn(async () => task),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      logEntryOnce,
      recordRunAuditEvent: vi.fn(async () => {}),
    } as unknown as TaskStore;

    await executeRetry(store, {});
    await executeRetry(store, {});

    expect(logEntryOnce).toHaveBeenCalledTimes(2);
    const keys = logEntryOnce.mock.calls.map(([, input]) => input.dedupeKey);
    expect(keys).toEqual(["merge-retry-admission:RUFU-718:reset-provider-unwired", "merge-retry-admission:RUFU-718:reset-provider-unwired"]);
    // The store dedupes inside the window; the writer must keep passing the SAME identity, never a
    // per-attempt one that would make every retry a new line.
    for (const [, input] of logEntryOnce.mock.calls) {
      expect(input.windowMs).toBeGreaterThan(0);
    }
  });

  it("leaves the refusal text identical and the answer un-delayed on hostile log and audit sinks", async () => {
    const task = reviewTask();
    const hostileLog: Record<string, unknown> = {
      getTask: vi.fn(async () => task),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      recordRunAuditEvent: vi.fn(async () => {}),
    };
    const base = refusalStore(task);
    const expected = (await executeRetry(base.store, {})).content[0] as { text: string };

    // Absent, throwing, and rejecting log sinks: the refusal is unchanged, the write is swallowed.
    for (const log of [undefined, { logEntry: () => { throw new Error("sink down"); } }, { logEntry: () => Promise.reject(new Error("sink down")) }]) {
      const store = { ...hostileLog, ...(log ?? {}) } as unknown as TaskStore;
      const result = await executeRetry(store, {});
      expect(result.content[0]).toEqual(expected);
    }
    // A throwing and a rejecting audit sink: telemetry cannot alter the refusal.
    for (const recordRunAuditEvent of [() => { throw new Error("audit down"); }, () => Promise.reject(new Error("audit down"))]) {
      const store = { ...hostileLog, logEntry: vi.fn(async () => {}), recordRunAuditEvent } as unknown as TaskStore;
      const result = await executeRetry(store, {});
      expect(result.content[0]).toEqual(expected);
    }
  });

  it("does not wait on a never-settling log sink beyond the shared write bound", async () => {
    vi.useFakeTimers();
    try {
      const task = reviewTask();
      const store = {
        getTask: vi.fn(async () => task),
        getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
        getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
        logEntryOnce: () => new Promise<boolean>(() => {}),
        recordRunAuditEvent: vi.fn(async () => {}),
      } as unknown as TaskStore;

      const executing = executeRetry(store, {});
      let settled = false;
      let result: { content: Array<{ text: string }> } | undefined;
      void executing.then((r) => { settled = true; result = r as { content: Array<{ text: string }> }; });
      // The shared writer bounds the write at 2 s; the refusal must answer at that bound, not hang.
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      expect(settled).toBe(true);
      expect(result?.content[0].text).toContain("wiring gap");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pins the false sentence out of every production source file", () => {
    /*
    FNXC:MergeRetryAdmissionRefusal 2026-12-16-03:00 (RUFU-1102):
    Code-construct scan over the production sources: the string `authoritative merge ownership` exists in
    NO file under any packages/<pkg>/src tree outside __tests__ (test assertions that encode removed
    behavior are owned by the behavior change and are updated with it). A restored sentence fails here,
    not only in review.
    */
    const repoRoot = join(__dirname, "..", "..", "..", "..");
    const packagesDir = join(repoRoot, "packages");
    const offenders: string[] = [];
    const scanDir = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          scanDir(full);
        } else if (/\.(ts|tsx|js|mjs)$/.test(entry)) {
          if (readFileSync(full, "utf8").includes("authoritative merge ownership")) {
            offenders.push(full.slice(repoRoot.length + 1));
          }
        }
      }
    };
    scanDir(packagesDir);
    expect(offenders).toEqual([]);
  });
});