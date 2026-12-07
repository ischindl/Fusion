/*
FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
The wired half of the stranding owner. These cases stand in for the measured 2026-12-01 shape — a review
lane card holding only TERMINAL workflow-work-item rows and a required gate whose latest row died without
a verdict — and pin the ladder's durable contract: exactly one automatic reopening per card and gate per
episode, then a park that names both exits, moves no column, and announces itself exactly once per window.

The fake store mirrors `no-verdict-review-stall-park.test.ts`: hand-rolled, capture-not-just-accept on the
audit sink, and a constant workflow epoch (RUFU-584's collection defect class).
*/
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  GATE_RESEED_REARM_METADATA_KEY,
  REVIEW_STRANDING_PARK_PAUSE_REASON,
  gateReseedReArmPatch,
  getBuiltinWorkflow,
  resolveRequiredPreMergeStepIds,
  type Task,
  type WorkflowStepResult,
  type WorkflowWorkItem,
} from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import {
  REVIEW_STRANDING_METADATA_KEY,
  REVIEW_STRANDING_REVIVED_EVENT,
  REVIEW_STRANDING_PARKED_EVENT,
  REVIEW_STRANDING_EPISODE_MARKER_PREFIX,
} from "../scheduling/review-continuation-stranding.js";

const IR = getBuiltinWorkflow("builtin:coding")!.ir;
const REQUIRED = resolveRequiredPreMergeStepIds(IR, ["plan-review", "code-review"]);

const approvedPlanRow = (): WorkflowStepResult => ({
  workflowStepId: "plan-review",
  workflowStepName: "Plan Review",
  status: "passed",
  verdict: "APPROVE",
  reviewKind: "plan",
  startedAt: "2026-11-29T14:00:00.000Z",
  completedAt: "2026-11-29T14:00:00.000Z",
});

const verdictLessDeath = (): WorkflowStepResult => ({
  workflowStepId: "code-review",
  workflowStepName: "Code Review",
  status: "failed",
  reviewKind: "code",
  startedAt: "2026-11-30T12:38:28.456Z",
  completedAt: "2026-11-30T12:41:14.089Z",
});

function strandedCard(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1294-STRANDED",
    column: "in-review",
    status: null,
    error: null,
    paused: false,
    userPaused: false,
    branch: "fusion/rufu-1294-stranded",
    worktree: null,
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [approvedPlanRow(), verdictLessDeath()],
    sourceMetadata: {},
    updatedAt: "2026-11-30T12:41:14.089Z",
    ...overrides,
  } as unknown as Task;
}

function terminalItems(): WorkflowWorkItem[] {
  return [
    { id: "wi-1", state: "completed", kind: "task", nodeId: "plan-review" },
    { id: "wi-2", state: "failed", kind: "task", nodeId: "code-review" },
  ] as unknown as WorkflowWorkItem[];
}

function sweepStore(card: Task, items: WorkflowWorkItem[], auditBehavior: "record" | "throw" | "hang" | "absent" = "record") {
  const auditRows: Array<Record<string, unknown>> = [];
  const historyLines: string[] = [];
  const mailbox: Array<{ input: Record<string, unknown>; key: string }> = [];
  const store: Record<string, any> = {
    auditRows,
    historyLines,
    mailbox,
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false })),
    listTasks: vi.fn(async (options?: { column?: string }) => (options?.column === "in-review" ? [card] : [])),
    getTask: vi.fn(async (id: string) => (id === card.id ? card : undefined)),
    updateTaskAtomic: vi.fn(async (id: string, updater: (current: Task) => Record<string, unknown> | null) => {
      const patch = updater(card);
      if (!patch) return null;
      const sourceMetadataPatch = patch.sourceMetadataPatch as Record<string, unknown> | undefined;
      delete patch.sourceMetadataPatch;
      if (sourceMetadataPatch) {
        card.sourceMetadata = { ...(card.sourceMetadata ?? {}), ...sourceMetadataPatch };
      }
      Object.assign(card, patch);
      return card;
    }),
    logEntry: vi.fn(async (_id: string, action: string) => { historyLines.push(action); }),
    logEntryOnce: vi.fn(async (_id: string, entry: { action: string }) => { historyLines.push(entry.action); return true; }),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["plan-review", "code-review"] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: ["plan-review", "code-review"] })),
    peekMergeQueue: vi.fn(async () => []),
    getMergeRequestRecordAsync: vi.fn(async () => null),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getWorkflowDefinition: vi.fn(async (id: string) => (id === "builtin:coding" ? { ir: IR } : undefined)),
    listWorkflowDefinitions: vi.fn(async () => []),
    workflowDefinitionEpoch: vi.fn(() => 0),
    workflowSelectionEpoch: vi.fn(() => 0),
    getAgentLogs: vi.fn(async () => []),
    listWorkflowWorkItemsForTask: vi.fn(async () => items),
    /*
    The fake seed lane installs a RUNNABLE continuation exactly like the real idle-seed primitive, so the
    post-revive passes exercise the `active-continuation` suppression instead of re-classifying the same
    stranded shape (S2's second and third acts).
    */
    seedWorkspaceCodeReviewContinuationIfIdle: vi.fn(async () => {
      items.push({ id: `wi-seeded-${items.length}`, state: "runnable", kind: "task", nodeId: "code-review" } as unknown as WorkflowWorkItem);
      return { seeded: true };
    }),
    sendMessageOnce: vi.fn(async (input: Record<string, unknown>, key: string) => {
      if (mailbox.some((entry) => entry.key === key)) return { inserted: false };
      mailbox.push({ input, key });
      return { inserted: true };
    }),
  };
  if (auditBehavior === "throw") {
    store.recordRunAuditEvent = vi.fn(async () => { throw new Error("hostile sink"); });
  } else if (auditBehavior === "hang") {
    store.recordRunAuditEvent = vi.fn(() => new Promise(() => undefined));
  } else if (auditBehavior === "record") {
    store.recordRunAuditEvent = vi.fn(async (row: Record<string, unknown>) => { auditRows.push(row); });
  }
  // "absent": no recordRunAuditEvent at all — the bounded seam must absorb the missing sink.
  return Object.assign(new EventEmitter(), store) as EventEmitter & Record<string, any>;
}

function manager(store: EventEmitter & Record<string, any>, messageStore: unknown = store) {
  return new SelfHealingManager(store, {
    rootDir: "/tmp/rufu-1294",
    messageStore,
    getExecutingTaskIds: () => new Set<string>(),
  } as never);
}

const episodeOf = (card: Task): Record<string, { revivals: number }> | undefined =>
  (card.sourceMetadata?.[REVIEW_STRANDING_METADATA_KEY] as { gates: Record<string, { revivals: number }> })?.gates;

describe("S1: the owner revives a stranded card exactly once and re-seeds its gate", () => {
  it("charges the episode, re-arms the budget, seeds the continuation, and says so durably", async () => {
    const card = strandedCard();
    const items = terminalItems();
    const store = sweepStore(card, items);

    const processed = await manager(store).reconcileReviewContinuationStranding();

    expect(processed).toBe(1);
    // One automatic revival charged, recorded under this lane's OWN key.
    expect(episodeOf(card)?.["code-review"]?.revivals).toBe(1);
    // The reseed budget was re-armed in the SAME write (re-arm boundary stamped; the register the seed
    // charge then writes on top is the fresh episode's first attempt, which is the re-arm's intended
    // effect — the OLD strikes are excused by the boundary, not deleted).
    const rearmFloor = (card.sourceMetadata?.[GATE_RESEED_REARM_METADATA_KEY] as { resetAt?: string })?.resetAt;
    expect(typeof rearmFloor).toBe("string");
    // The lane-owned History line uses the lane's marker, never the operator marker's sentence.
    expect(store.historyLines.some((line) => line.startsWith(REVIEW_STRANDING_EPISODE_MARKER_PREFIX))).toBe(true);
    // The re-seed ran: a runnable continuation exists.
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(1);
    expect(items.some((item) => item.state === "runnable")).toBe(true);
    // The row is this lane's own, ids/counts only.
    expect(store.auditRows).toContainEqual(expect.objectContaining({
      mutationType: REVIEW_STRANDING_REVIVED_EVENT,
      metadata: expect.objectContaining({ taskId: card.id, gateId: "code-review", revivalAttempt: 1, outcome: "revived" }),
    }));
    // S5 rides along: no column write, no status write, no pause.
    expect(card.column).toBe("in-review");
    expect(card.status).toBeNull();
    expect(card.paused).toBe(false);
  });
});

describe("S2: the operator door is not narrowed by the bound", () => {
  it("revive → quiet passes on the seeded continuation → a NEW episode revives again", async () => {
    const card = strandedCard();
    const items = terminalItems();
    const store = sweepStore(card, items);
    const sweep = manager(store);

    // Act 1: the one automatic reopening.
    expect(await sweep.reconcileReviewContinuationStranding()).toBe(1);
    const revivedRows = store.auditRows.filter((row) => row.mutationType === REVIEW_STRANDING_REVIVED_EVENT);
    expect(revivedRows).toHaveLength(1);

    // Acts 2 and 3: the seeded continuation is live work — the lane produces NOTHING.
    const linesAfterFirst = store.historyLines.length;
    expect(await sweep.reconcileReviewContinuationStranding()).toBe(0);
    expect(await sweep.reconcileReviewContinuationStranding()).toBe(0);
    expect(store.auditRows.filter((row) => row.mutationType === REVIEW_STRANDING_REVIVED_EVENT)).toHaveLength(1);
    expect(store.historyLines).toHaveLength(linesAfterFirst);

    // Act 4: an operator Retry stamps a fresh re-arm boundary (the door's own write) and the seeded run
    // dies again without a verdict. The current episode owes the card one automatic reopening again.
    card.sourceMetadata = { ...card.sourceMetadata, ...(gateReseedReArmPatch().sourceMetadataPatch as object) };
    items.length = 0;
    items.push(...terminalItems());

    expect(await sweep.reconcileReviewContinuationStranding()).toBe(1);
    expect(store.auditRows.filter((row) => row.mutationType === REVIEW_STRANDING_REVIVED_EVENT)).toHaveLength(2);
  });
});

describe("S3/S5: the spent episode parks the card — once, named, column-invariant, one notice per window", () => {
  it("parks with the named reason, both exits, the column untouched, and one mailbox notice", async () => {
    const card = strandedCard({
      sourceMetadata: {
        [REVIEW_STRANDING_METADATA_KEY]: {
          gates: { "code-review": { revivals: 1, firstAt: "2026-11-30T12:00:00.000Z", lastAt: "2026-11-30T12:00:00.000Z" } },
        },
      },
    });
    const items = terminalItems();
    const store = sweepStore(card, items);
    const sweep = manager(store);

    expect(await sweep.reconcileReviewContinuationStranding()).toBe(1);
    // S3: the park is the named disposition.
    expect(card.paused).toBe(true);
    expect(card.pausedReason).toBe(REVIEW_STRANDING_PARK_PAUSE_REASON);
    expect(card.userPaused).toBe(false);
    // S5: no column move, no status rewrite, no lifecycle write of any kind.
    expect(card.column).toBe("in-review");
    expect(card.status).toBeNull();
    // The History sentence names both sanctioned exits.
    const parkLine = store.historyLines.find((line) => line.includes("[review-stranding-park]"));
    expect(parkLine).toContain("Retry");
    expect(parkLine).toContain("review bypass");
    expect(parkLine).toContain(REVIEW_STRANDING_PARK_PAUSE_REASON);
    // Exactly one notice, delivered.
    expect(store.mailbox).toHaveLength(1);
    expect(store.auditRows).toContainEqual(expect.objectContaining({
      mutationType: REVIEW_STRANDING_PARKED_EVENT,
      metadata: expect.objectContaining({ taskId: card.id, outcome: "parked", notice: "inserted" }),
    }));

    // One notice PER WINDOW: a second pass over the parked card produces nothing at all.
    const linesBefore = store.historyLines.length;
    expect(await sweep.reconcileReviewContinuationStranding()).toBe(0);
    expect(store.mailbox).toHaveLength(1);
    expect(store.historyLines).toHaveLength(linesBefore);
    expect(store.auditRows.filter((row) => row.mutationType === REVIEW_STRANDING_PARKED_EVENT)).toHaveLength(1);
  });
});

describe("S6: a hostile audit sink cannot alter the disposition", () => {
  it.each(["throw", "hang", "absent"] as const)("survives a sink that will %s", async (behavior) => {
    const card = strandedCard({
      sourceMetadata: {
        [REVIEW_STRANDING_METADATA_KEY]: {
          gates: { "code-review": { revivals: 1, firstAt: "2026-11-30T12:00:00.000Z", lastAt: "2026-11-30T12:00:00.000Z" } },
        },
      },
    });
    const store = sweepStore(card, terminalItems(), behavior);

    const processed = await manager(store).reconcileReviewContinuationStranding();

    expect(processed).toBe(1);
    expect(card.paused).toBe(true);
    expect(card.pausedReason).toBe(REVIEW_STRANDING_PARK_PAUSE_REASON);
    expect(store.historyLines.some((line) => line.includes("[review-stranding-park]"))).toBe(true);
    expect(store.mailbox).toHaveLength(1);
  }, 15_000);
});

describe("the suppression vocabulary is the card's own, not a negation", () => {
  it("a user-paused stranded card is left byte-identical", async () => {
    const card = strandedCard({ userPaused: true });
    const items = terminalItems();
    const store = sweepStore(card, items);

    expect(await manager(store).reconcileReviewContinuationStranding()).toBe(0);
    expect(card.paused).toBe(false);
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(store.auditRows).toHaveLength(0);
    expect(store.historyLines).toHaveLength(0);
  });

  it("a card with a runnable continuation is invisible to the lane", async () => {
    const card = strandedCard();
    const items = [...terminalItems(), { id: "wi-live", state: "running", kind: "task", nodeId: "code-review" } as unknown as WorkflowWorkItem];
    const store = sweepStore(card, items);

    expect(await manager(store).reconcileReviewContinuationStranding()).toBe(0);
    expect(store.auditRows).toHaveLength(0);
  });
});