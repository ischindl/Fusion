import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

/*
FNXC:GateEvidenceWitnessSentences 2026-12-11-05:45 (RUFU-908):
RUFU-225 froze 52 days behind a sentence that LIED about the card: "pre-merge workflow steps that
never ran" for a gate whose row a reopen move had DESTROYED after an approved verdict. The repair lane
(RUFU-908 Step 3) recreates the record, and this file pins the sentence half: every operator-facing
surface (the stall reason, the mailbox notice, the seed and park-clear History lines) tells the truth
for the WITNESSED class - what was destroyed, by which move, and which remedy clears it - while an
un-witnessed card keeps every string byte-identically and the stall `code` never grows a new chip.
The witness is a REPORTING key (D3): no refusal, no dedupe key, and no mailbox metadata key changes.
*/
const recovery = vi.hoisted(() => ({
  capture: vi.fn(),
  reroute: vi.fn(),
  resolveColumns: vi.fn(),
  resolveGate: vi.fn(),
  blocker: vi.fn(),
}));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveProjectColumnsForRoles: recovery.resolveColumns,
  resolvePreMergeGateForTask: recovery.resolveGate,
  getTaskMergeBlocker: recovery.blocker,
}));
vi.mock("../merge/merge-content-capture.js", () => ({ captureMergeContentDescriptor: recovery.capture }));
/*
The seed lane is the seam this file controls directly; the park classifier, the witness reader and the
finder stay REAL, because a mocked classifier would let a broken witness classification pass as a
repaired sentence.
*/
vi.mock("../merge/pre-merge-gate-reseed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../merge/pre-merge-gate-reseed.js")>()),
  rerouteUnrunPreMergeGateToReview: recovery.reroute,
}));

import {
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  buildPreMergeGateApprovalBlocker,
  deriveTaskStallReason,
  gateEvidenceWipedStallReason,
  isPreMergeStepsNotRunRefusal,
  parsePreMergeGateApprovalBlocker,
  readGateEvidenceWitness,
  type Task,
} from "@fusion/core";
import { AUTO_MERGE_RETRY_REJECTED_PREFIX } from "../merge/stale-content-park.js";
import { SelfHealingManager } from "../self-healing.js";
import {
  UNRUN_GATE_PARK_NO_ACTION_EVENT,
  unrunGateParkNoticeKey,
} from "../notification/unrun-gate-park-notice.js";
import type { UnrunPreMergeGateRefusalReason } from "../merge/pre-merge-gate-reseed.js";

/** RUFU-225's terminal sentence: the retry rejection wrapping the canonical never-ran blocker. */
const RETRY_REJECTED = `${AUTO_MERGE_RETRY_REJECTED_PREFIX} Cannot merge RUFU-225FIX: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`;

/** The structural witness a reopen move writes: `plan-review` completed, then its row was erased. */
const WITNESS = {
  wipedAt: "2026-09-17T12:00:00.000Z",
  movedFrom: "in-review",
  movedTo: "todo",
  moveSource: "user",
  priorSatisfied: [{ gateId: "plan-review", status: "passed", verdict: "APPROVE", completedAt: "2026-09-16T10:00:00.000Z" }],
};

function parkedTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-225FIX",
    title: "Wiped gate row after an approved verdict",
    description: "",
    column: "in-review",
    status: "failed",
    error: RETRY_REJECTED,
    autoMerge: true,
    worktree: "/tmp/rufu-225fix",
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    dependencies: [],
    mergeRetries: 3,
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [{ workflowStepId: "code-review", status: "passed", reviewInputFingerprint: "fp" }],
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T14:08:16.000Z",
    ...overrides,
  } as Task;
}

/** The same card WITH the destruction witness: the gate is missing but was witnessed satisfied. */
function wipedTask(overrides: Partial<Task> = {}): Task {
  return parkedTask({ sourceMetadata: { "gate-evidence-wiped": WITNESS }, ...overrides });
}

function recoveryStore(task: Task) {
  const store: Record<string, unknown> = {
    getSettings: vi.fn(async () => ({ autoMerge: true, globalPause: false, enginePaused: false })),
    listTasks: vi.fn(async (o?: { column?: string }) => (o?.column === "in-review" ? [task] : [])),
    getTask: vi.fn(async () => task),
    getProjectId: vi.fn(() => "test-project"),
    getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    updateTaskAtomic: vi.fn(async (_id: string, reduce: (live: Task) => Partial<Task> | null) => {
      const patch = reduce(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    moveTask: vi.fn(async () => task),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    workflowDefinitionEpoch: vi.fn(() => 0),
    workflowSelectionEpoch: vi.fn(() => 0),
    logEntryOnce: vi.fn(async () => true),
  };
  return store as any;
}

function refused(reason: UnrunPreMergeGateRefusalReason) {
  recovery.reroute.mockResolvedValue({ rerouted: false, reason, nodeId: undefined, workflowStepId: undefined });
}

function auditRows(store: any, mutationType: string) {
  const sink = store.recordRunAuditEvent;
  if (!sink) return [];
  return sink.mock.calls
    .map((call: unknown[]) => (call[0] ?? {}) as { mutationType?: string; metadata?: Record<string, unknown> })
    .filter((row) => row.mutationType === mutationType);
}

function messageStore() {
  return { sendMessageOnce: vi.fn(async () => ({ message: { id: "m-1" }, inserted: true })) };
}

function noticeInputs(messages: ReturnType<typeof messageStore>) {
  return messages.sendMessageOnce.mock.calls as unknown as Array<[Record<string, any>, string]>;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-11T05:45:00.000Z") });
  recovery.resolveColumns.mockResolvedValue(new Set(["in-review"]));
  recovery.resolveGate.mockResolvedValue({
    provenance: "selection",
    selectionAbsent: false,
    requiredPreMergeStepIds: new Set(["plan-review", "code-review"]),
    reviewColumns: new Set(["in-review"]),
  });
  recovery.blocker.mockReturnValue(undefined);
  recovery.capture.mockResolvedValue({ kind: "singular", diff: { state: "fingerprint", fingerprint: "current" } });
  refused("active-continuation");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("RUFU-908 Step 4 - the mailbox notice tells the truth per evidence class", () => {
  it("names the wiped class, the gate, and both remedies for a WITNESSED card", async () => {
    const task = wipedTask();
    const store = recoveryStore(task);
    const messages = messageStore();
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-225fix", messageStore: messages });

    await manager.recoverMergeableReviewTasks();

    const calls = noticeInputs(messages);
    expect(calls).toHaveLength(1);
    const content: string = calls[0]![0].content;
    // The class is named and the destruction is attributed - the card is never told it "never ran".
    expect(content).toContain("evidence-wiped");
    expect(content).toContain("destroyed by a reopen move");
    expect(content).toContain("plan-review");
    // Both remedies are offered: re-run the gate, or an operator audited bypass.
    expect(content).toContain("re-run");
    expect(content).toContain("audited bypass");
    expect(content).not.toContain("never ran");
    expect(content).toContain(task.id);
    // The audit row carries the same fixed enum.
    const rows = auditRows(store, UNRUN_GATE_PARK_NO_ACTION_EVENT);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toEqual(expect.objectContaining({
      taskId: task.id,
      outcome: "seed-refused",
      evidenceState: "evidence-wiped",
    }));
    manager.stop();
  });

  it("keeps the un-witnessed notice byte-identical and its row on the never-ran default", async () => {
    const task = parkedTask();
    const store = recoveryStore(task);
    const messages = messageStore();
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-225fix", messageStore: messages });

    await manager.recoverMergeableReviewTasks();

    const calls = noticeInputs(messages);
    expect(calls).toHaveLength(1);
    const content: string = calls[0]![0].content;
    expect(content).toContain("never ran");
    expect(content).not.toContain("evidence-wiped");
    expect(content).toContain(task.id);
    expect(content).toContain("active-continuation");
    const rows = auditRows(store, UNRUN_GATE_PARK_NO_ACTION_EVENT);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toEqual(expect.objectContaining({ evidenceState: "never-ran" }));
    manager.stop();
  });

  it("changes no mailbox metadata key and no dedupe key: one notice per window for either class", async () => {
    const task = wipedTask();
    const store = recoveryStore(task);
    const messages = messageStore();
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-225fix", messageStore: messages });

    await manager.recoverMergeableReviewTasks();
    await manager.recoverMergeableReviewTasks();

    const calls = noticeInputs(messages);
    // Two passes inside one window: the SAME idempotency key, so the mailbox collapses to one message.
    expect(calls.length).toBe(2);
    expect(calls[1]![1]).toBe(calls[0]![1]);
    expect(calls[0]![1]).toBe(unrunGateParkNoticeKey(task.id, "seed-refused", "active-continuation", "plan-review", Date.now()));
    // The metadata key set is CLOSED: the evidence class never enters the mailbox metadata (D3).
    expect(Object.keys(calls[0]![0].metadata).sort()).toEqual([
      "kind",
      "outcome",
      "refusalReason",
      "taskId",
      "workflowStepId",
    ]);
    manager.stop();

    // After the window a fresh key and a second notice: the class changes the CONTENT, not the bound.
    vi.advanceTimersByTime(WEDGE_RENOTIFY_COOLDOWN_MS + 60_000);
    await manager.recoverMergeableReviewTasks();
    const later = noticeInputs(messages);
    expect(later).toHaveLength(3);
    expect(later[2]![1]).not.toBe(calls[0]![1]);
  });
});

describe("RUFU-908 Step 4 - the seed and park-clear History sentences tell the truth per evidence class", () => {
  it("states the destroyed record and the recreation for a WITNESSED repaired card", async () => {
    const task = wipedTask();
    const store = recoveryStore(task);
    recovery.reroute.mockResolvedValue({
      rerouted: true,
      reason: "seeded",
      nodeId: "plan-review",
      workflowStepId: "plan-review",
      evidenceState: "evidence-wiped",
    });
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-225fix" });

    await manager.recoverMergeableReviewTasks();

    const seedLines = (store.logEntry.mock.calls as unknown as Array<[string, string]>)
      .map((call) => call[1])
      .filter((line) => line.startsWith("[pre-merge]"));
    expect(seedLines).toHaveLength(2);
    for (const line of seedLines) {
      expect(line).toContain("evidence-wiped");
      // Neither sentence ever claims the gate never ran.
      expect(line).not.toContain("never ran");
    }
    // A re-run has NOT finished: the seed sentence says the fresh run RECREATES the record, never that it did.
    expect(seedLines[0]).toContain("a reopen move destroyed");
    expect(seedLines[0]).toContain("recreates its record");
    expect(seedLines[1]).toContain("Cleared the retry-rejected merge park");
    const repaired = auditRows(store, "task:merge-unrun-gate-park-repaired");
    expect(repaired).toHaveLength(1);
    expect(repaired[0]!.metadata).toEqual(expect.objectContaining({ evidenceState: "evidence-wiped" }));
    manager.stop();
  });

  it("keeps the un-witnessed repaired-card sentences byte-identical", async () => {
    const task = parkedTask();
    const store = recoveryStore(task);
    recovery.reroute.mockResolvedValue({
      rerouted: true,
      reason: "seeded",
      nodeId: "plan-review",
      workflowStepId: "plan-review",
      evidenceState: "never-ran",
    });
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-225fix" });

    await manager.recoverMergeableReviewTasks();

    const seedLines = (store.logEntry.mock.calls as unknown as Array<[string, string]>)
      .map((call) => call[1])
      .filter((line) => line.startsWith("[pre-merge]"));
    expect(seedLines).toEqual([
      `[pre-merge] Self-healing re-seeded the workflow graph at the never-ran pre-merge gate 'plan-review' that had parked this card.`,
      `[pre-merge] Cleared the retry-rejected merge park after re-seeding a fresh run of the never-ran gate 'plan-review'.`,
    ]);
    const repaired = auditRows(store, "task:merge-unrun-gate-park-repaired");
    expect(repaired).toHaveLength(1);
    expect(repaired[0]!.metadata).toEqual(expect.objectContaining({ evidenceState: "never-ran" }));
    manager.stop();
  });
});

describe("RUFU-908 Step 4 - the review-lane stall reason names the witness, code unchanged", () => {
  const NOW = Date.parse("2026-12-11T05:45:00.000Z");

  function stallContext() {
    return {
      reviewColumns: new Set(["in-review"]),
      requiredPreMergeStepIds: new Set(["plan-review", "code-review"]),
      now: NOW,
    };
  }

  it("replaces the lying not-run reason with the witnessed sentence for a WITNESSED card", async () => {
    // The real merge door composes the blocking-status wrapper over the canonical not-run blocker.
    recovery.blocker.mockReturnValue(`task is marked 'failed': ${RETRY_REJECTED}`);
    const task = wipedTask();

    const stall = await deriveTaskStallReason(task, stallContext());

    expect(stall).toEqual({
      code: "pre-merge-gate-pending",
      reason: gateEvidenceWipedStallReason("plan-review"),
      observedAt: new Date(NOW).toISOString(),
    });
    // The witness sentence keeps the canonical not-run sentence as its TAIL, so every includes-based
    // consumer (isPreMergeStepsNotRunRefusal) still recognizes the class.
    expect(stall!.reason.endsWith(PRE_MERGE_STEPS_NOT_RUN_BLOCKER)).toBe(true);
    expect(isPreMergeStepsNotRunRefusal(stall!.reason)).toBe(true);
    // The TRUTHFUL clause comes FIRST: the gate ran and a reopen move destroyed its record. The
    // canonical not-run sentence survives only as the required tail, never as the whole claim.
    expect(stall!.reason.startsWith("Gate 'plan-review' ran and completed")).toBe(true);
    expect(stall!.reason).toContain("reopen move destroyed its completion record");
  });

  it("keeps the un-witnessed card's reason byte-identical with no new chip", async () => {
    recovery.blocker.mockReturnValue(`task is marked 'failed': ${RETRY_REJECTED}`);
    const task = parkedTask();

    const stall = await deriveTaskStallReason(task, stallContext());

    expect(stall).toEqual({
      code: "pre-merge-gate-pending",
      reason: PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
      observedAt: new Date(NOW).toISOString(),
    });
  });

  it("keeps the gate-named approval parser intact: the witness sentence is not mistaken for it", () => {
    // The gate-named no-current-approval refusal still parses, and the witnessed stall sentence -
    // a different shape - is never parsed as one.
    const gateNamed = buildPreMergeGateApprovalBlocker("plan-review");
    expect(parsePreMergeGateApprovalBlocker(gateNamed)).toBe("plan-review");
    expect(parsePreMergeGateApprovalBlocker(gateEvidenceWipedStallReason("plan-review"))).toBeUndefined();
  });
});

describe("RUFU-908 Step 4 - the witness reader degrades, never claims", () => {
  it("reads a malformed witness as no witness, so the card keeps the never-ran sentences", async () => {
    recovery.blocker.mockReturnValue(`task is marked 'failed': ${RETRY_REJECTED}`);
    const task = wipedTask({ sourceMetadata: { "gate-evidence-wiped": { wipedAt: "", priorSatisfied: "nope" } } });
    expect(readGateEvidenceWitness(task)).toBeUndefined();

    const stall = await deriveTaskStallReason(task, stallContextForRead());
    expect(stall!.reason).toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
  });

  function stallContextForRead() {
    return {
      reviewColumns: new Set(["in-review"]),
      requiredPreMergeStepIds: new Set(["plan-review", "code-review"]),
      now: Date.parse("2026-12-11T05:45:00.000Z"),
    };
  }
});