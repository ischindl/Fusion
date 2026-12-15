/*
FNXC:PostMergeRefusalEscalation 2026-12-14-13:20 (RUFU-1442):
SYMPTOM VERIFICATION for the STAS-552 half of the trace. The transient-defer arm could repeat the SAME
non-terminal reseed refusal (`task-state-changed` is not in TERMINAL_POST_MERGE_RESEED_REFUSALS and
refusals charge no dispatch budget) forever with no operator artifact. The fix is a read of the durable
episode's own record count: at POST_MERGE_EVIDENCE_REFUSAL_ESCALATION_COUNT records of one unchanged
signature the arm routes to the SAME bounded operator handoff the terminal arm uses, plus one loud History
line - while below the count today's transient-defer result stays byte-identical.

Harness rules honoured here:
- the fake store applies patches FOR REAL: `sourceMetadataPatch` is a key-level merge exactly like the
  production store (RUFU-1391's measured lesson - a recording-only fixture hides the defect);
- the reseed seam's fenced clear is made to lose its CAS on purpose (updateTaskAtomic refuses the
  expected-UpdatedAt write), which is the production shape that answers `task-state-changed`;
- fake timers advance the 15-minute refresh floor between passes - no real waits.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageStore, Task, TaskStore } from "@fusion/core";
import { POST_MERGE_EVIDENCE_REFUSAL_METADATA_KEY, POST_MERGE_EVIDENCE_REFUSAL_REFRESH_FLOOR_MS } from "@fusion/core";

import { resetFinalizationNoticeState } from "../merge/finalization-refusal-notice.js";
import {
  finalizeProvenAutoMergeTask,
  POST_MERGE_EVIDENCE_REFUSAL_ESCALATION_COUNT,
} from "../merge/auto-merge-finalization.js";

const GATE_ID = "post-merge-verification";
const LEGACY_ERROR = "Post-merge verification needs remediation: pre-fix exhaustion park";

interface HistoryCall { taskId: string; action: string; dedupeKey: string; windowMs: number }

function makeEscalationStore(task: Task) {
  const historyCalls: HistoryCall[] = [];
  const historyOnce = new Map<string, number>();
  const auditEvents: Array<{ mutationType: string; metadata?: Record<string, unknown> }> = [];
  const store = {
    getTask: vi.fn(async () => task),
    // The production store interprets `sourceMetadataPatch` as a key-level merge; the fake must too.
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      const { sourceMetadataPatch, ...rest } = patch as Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> | null };
      if (sourceMetadataPatch === null) task.sourceMetadata = undefined;
      else if (sourceMetadataPatch !== undefined) task.sourceMetadata = { ...(task.sourceMetadata ?? {}), ...sourceMetadataPatch };
      return Object.assign(task, rest);
    }),
    /*
    The reseed seam's fenced clear writes with `expectedUpdatedAt` options; a concurrent writer that moved
    the row makes that CAS lose and the seam answers `task-state-changed` - the exact refusal measured on
    STAS-552. Only the seam's fenced write loses; every other atomic write applies for real.
    */
    updateTaskAtomic: vi.fn(async (_id: string, update: (current: Task) => Partial<Task> | Promise<Partial<Task>>, _tx?: unknown, _isOrphaned?: unknown, options?: { expectedUpdatedAt?: unknown }) => {
      if (options && options.expectedUpdatedAt !== undefined) return null;
      return Object.assign(task, await update(task));
    }),
    moveTask: vi.fn(async (_id: string, column: string) => Object.assign(task, { column })),
    logEntry: vi.fn(),
    logEntryOnce: vi.fn(async (taskId: string, input: { action: string; dedupeKey: string; windowMs: number }) => {
      historyCalls.push({ taskId, action: input.action, dedupeKey: input.dedupeKey, windowMs: input.windowMs });
      const key = `${taskId}:${input.dedupeKey}`;
      const last = historyOnce.get(key);
      const now = Date.now();
      if (last !== undefined && now - last < input.windowMs) return false;
      historyOnce.set(key, now);
      return true;
    }),
    recordRunAuditEvent: vi.fn((event: { mutationType: string; metadata?: Record<string, unknown> }) => {
      auditEvents.push(event);
    }),
    getSettings: vi.fn(async () => ({})),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: task.enabledWorkflowSteps ?? [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: task.enabledWorkflowSteps ?? [] })),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    // The seam requires both of these to exist before it will even consider seeding.
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    seedWorkspaceCodeReviewContinuationIfIdle: vi.fn(async () => null),
  } as unknown as TaskStore;
  store.moveTaskIf = vi.fn(async (_id, column, predicate, options) => {
    if (!await predicate(task)) return { task, moved: false };
    return { task: await store.moveTask(task.id, column, options), moved: true };
  });
  return { store, historyCalls, auditEvents };
}

function fakeMailbox() {
  const seen = new Map<string, number>();
  const calls: Array<{ content: string; metadata: Record<string, unknown> }> = [];
  const counts = { insertions: 0 };
  const wrapped = {
    sendMessageOnce: vi.fn(async (input: { content: string; metadata: Record<string, unknown> }, key: string) => {
      calls.push({ content: input.content, metadata: input.metadata });
      const hit = (seen.get(key) ?? 0) + 1;
      seen.set(key, hit);
      if (hit === 1) counts.insertions += 1;
      return { message: {} as never, inserted: hit === 1 };
    }),
  } as unknown as Pick<MessageStore, "sendMessageOnce">;
  return { wrapped, calls, seen, counts };
}

function escalationTask(): Task {
  return {
    id: "STAS-552",
    column: "in-review",
    // The legacy recovery failure shape that makes the seam's fenced clear run at all.
    status: "failed",
    error: LEGACY_ERROR,
    steps: [{ name: "implementation", status: "done" }],
    enabledWorkflowSteps: [GATE_ID],
    workflowStepResults: [],
    mergeDetails: { mergeConfirmed: true, commitSha: "223b705e9" },
    updatedAt: "2026-12-11T00:00:00.000Z",
  } as unknown as Task;
}

async function runPass(store: TaskStore, mailbox: Pick<MessageStore, "sendMessageOnce">) {
  return finalizeProvenAutoMergeTask({
    store,
    taskId: "STAS-552",
    source: "self-healing",
    messageStore: mailbox,
  });
}

function episodeOf(task: Task): { refusalCount: number; signature: string } | undefined {
  const raw = task.sourceMetadata?.[POST_MERGE_EVIDENCE_REFUSAL_METADATA_KEY] as
    | { refusalCount?: number; signature?: string } | undefined;
  return raw ? { refusalCount: raw.refusalCount ?? 0, signature: raw.signature ?? "" } : undefined;
}

describe("finalize deferral escalation bound (RUFU-1442)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T00:00:00.000Z"));
    resetFinalizationNoticeState();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays the transient defer below the escalation count, and escalates with a loud handoff at it", async () => {
    const task = escalationTask();
    const { store, historyCalls } = makeEscalationStore(task);
    const mailbox = fakeMailbox();

    // Passes below the count: today's transient-defer shape, unchanged, no operator artifact.
    for (let pass = 1; pass < POST_MERGE_EVIDENCE_REFUSAL_ESCALATION_COUNT; pass += 1) {
      const result = await runPass(store, mailbox.wrapped);
      expect(result.outcome).toBe("blocked");
      expect(result.reason ?? "").toContain("post-merge evidence");
      expect(episodeOf(task)?.refusalCount).toBe(pass);
      vi.advanceTimersByTime(POST_MERGE_EVIDENCE_REFUSAL_REFRESH_FLOOR_MS + 60_000);
    }
    expect(mailbox.calls).toHaveLength(0);
    const escalationLinesBefore = historyCalls.filter((call) => call.dedupeKey.startsWith("post-merge-evidence-refusal-escalated:"));
    expect(escalationLinesBefore).toHaveLength(0);

    // The pass AT the count records the 6th unchanged record and escalates: mailbox once, History names it.
    const atCount = await runPass(store, mailbox.wrapped);
    expect(atCount.outcome).toBe("blocked");
    expect(episodeOf(task)?.refusalCount).toBe(POST_MERGE_EVIDENCE_REFUSAL_ESCALATION_COUNT);
    expect(mailbox.calls.length).toBeGreaterThanOrEqual(1);
    expect(mailbox.calls[0]!.content).toContain("STAS-552");
    const escalationLines = historyCalls.filter((call) => call.dedupeKey.startsWith("post-merge-evidence-refusal-escalated:"));
    expect(escalationLines.length).toBeGreaterThanOrEqual(1);
    expect(escalationLines[0]!.action).toContain("escalated");

    // A repeat pass inside the same notification window does NOT mint a second mailbox row (bounded by
    // the notice key's cooldown bucket): the delivery is counted by INSERTIONS, not by attempts.
    const insertionsBefore = mailbox.counts.insertions;
    vi.advanceTimersByTime(POST_MERGE_EVIDENCE_REFUSAL_REFRESH_FLOOR_MS + 60_000);
    await runPass(store, mailbox.wrapped);
    expect(mailbox.counts.insertions).toBe(insertionsBefore);
  });

  it("a changed refusal signature resets to a fresh episode instead of escalating", async () => {
    const task = escalationTask();
    const { store, historyCalls } = makeEscalationStore(task);
    const mailbox = fakeMailbox();

    // Open an episode whose stored count is already at the bound ...
    task.sourceMetadata = {
      [POST_MERGE_EVIDENCE_REFUSAL_METADATA_KEY]: {
        signature: `${GATE_ID}:missing:active-continuation`,
        firstAt: "2026-12-11T00:00:00.000Z",
        lastAt: "2026-12-11T06:00:00.000Z",
        refusalCount: POST_MERGE_EVIDENCE_REFUSAL_ESCALATION_COUNT + 3,
        gateId: GATE_ID,
        state: "missing",
        reseedReason: "active-continuation",
      },
    };
    // ... but THIS pass observes a DIFFERENT refusal (task-state-changed): the signature changes, the
    // episode restarts at one record, and nothing escalates on the strength of the old episode's count.
    const result = await runPass(store, mailbox.wrapped);
    expect(result.outcome).toBe("blocked");
    const episode = episodeOf(task);
    expect(episode?.signature).toBe(`${GATE_ID}:missing:task-state-changed`);
    expect(episode?.refusalCount).toBe(1);
    expect(mailbox.calls).toHaveLength(0);
    expect(historyCalls.filter((call) => call.dedupeKey.startsWith("post-merge-evidence-refusal-escalated:"))).toHaveLength(0);
  });
});