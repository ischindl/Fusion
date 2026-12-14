/*
FNXC:UnrunPostMergeGateRecovery 2026-09-28-07:34 (RUFU-370):
RUFU-306 bounded the post-merge gate SEED, and the bound held — what stayed unbounded was the DEFERRAL.
Production showed the pair seconds apart, all day, with no operator-visible artifact:

  Auto-merge finalization deferred for SANE-452: required post-merge evidence gate
    'post-merge-verification' has not reported [post-merge gate reseed: workspace]
  Auto-merge finalization deferred for STAS-288: required post-merge evidence gate
    'post-merge-verification' has not reported [post-merge gate reseed: active-continuation]

SANE-452's land is proven, so the missing evidence is not missing work: the `workspace` refusal is issued
by this seam by construction and the card deferred forever with zero seed attempts ever made. These tests
pin the three things that separate a terminal refusal from a transient one, and the operator artifact that
must exist once it is terminal. A negative proof at the bottom shows the pre-fix shape (one indistinguishable
deferral reason) can no longer be produced.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageStore, Task, TaskStore } from "@fusion/core";

import { clearFinalizationNotice, resetFinalizationNoticeState } from "../merge/finalization-refusal-notice.js";

import {
  isTerminalPostMergeReseedRefusal,
  resumeMissingPostMergeGate,
} from "../merge/post-merge-gate-reseed.js";
import {
  notifyUnreachablePostMergeGate,
  unreachablePostMergeGateNoticeKey,
  unreachablePostMergeGateReason,
  finalizeProvenAutoMergeTask,
} from "../merge/auto-merge-finalization.js";

const GATE_ID = "post-merge-verification";
const BLOCKER = `required post-merge evidence gate '${GATE_ID}' has not reported`;
const HOUR = 60 * 60 * 1000;

function fakeStore() {
  const auditEvents: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  const store = {
    recordRunAuditEvent: (input: { mutationType: string; metadata: Record<string, unknown> }) => {
      auditEvents.push({ mutationType: input.mutationType, metadata: input.metadata });
    },
  };
  return { store: store as unknown as TaskStore, auditEvents };
}

function fakeMailbox() {
  const seen = new Map<string, number>();
  const calls: Array<{ content: string; metadata: Record<string, unknown> }> = [];
  const messageStore = {
    sendMessageOnce: vi.fn(async (input: { content: string; metadata: Record<string, unknown> }, key: string) => {
      calls.push({ content: input.content, metadata: input.metadata });
      const hit = (seen.get(key) ?? 0) + 1;
      seen.set(key, hit);
      return { message: {} as never, inserted: hit === 1 };
    }),
  };
  // A mutable holder, not a getter: destructuring a getter freezes its value at destructure time.
  const counts = { insertions: 0 };
  const wrapped = {
    sendMessageOnce: vi.fn(async (input: { content: string; metadata: Record<string, unknown> }, key: string) => {
      const result = await messageStore.sendMessageOnce!(input, key);
      if (result.inserted) counts.insertions += 1;
      return result;
    }),
  } as unknown as Pick<MessageStore, "sendMessageOnce">;
  return {
    messageStore: wrapped,
    seen,
    calls,
    /** How many passes actually CREATED a message row - the number that must stay at one per window. */
    counts,
  };
}

/** The announcement row this file is about, counted straight off the recording store. */
function unreachableRows(auditEvents: Array<{ mutationType: string }>): Array<{ mutationType: string; metadata: Record<string, unknown> }> {
  return auditEvents.filter((event) => event.mutationType === "task:auto-merge-finalize-post-merge-gate-unreachable");
}

describe("terminal vs transient post-merge reseed refusals (RUFU-370)", () => {
  it("names the refusals that can never produce the evidence row", () => {
    // SANE-452: refused by this seam by construction — a workspace card is not seedable here at all.
    expect(isTerminalPostMergeReseedRefusal("workspace")).toBe(true);
    // A workflow without the node cannot run it, and a spent budget has nothing left to spend.
    expect(isTerminalPostMergeReseedRefusal("no-post-merge-node")).toBe(true);
    expect(isTerminalPostMergeReseedRefusal("rerun-budget-exhausted")).toBe(true);
    expect(isTerminalPostMergeReseedRefusal("unsupported-store")).toBe(true);
  });

  it("keeps conditions that can genuinely clear on a later pass transient", () => {
    // STAS-288: an active continuation is a real hold that ends; parking it would be a false wedge.
    expect(isTerminalPostMergeReseedRefusal("active-continuation")).toBe(false);
    // Operator holds and a changed workflow selection must stay re-evaluated, never handed off as dead.
    expect(isTerminalPostMergeReseedRefusal("operator-held")).toBe(false);
    expect(isTerminalPostMergeReseedRefusal("workflow-selection-changed")).toBe(false);
    expect(isTerminalPostMergeReseedRefusal("no-merge-proof")).toBe(false);
    expect(isTerminalPostMergeReseedRefusal("seeded")).toBe(false);
  });
});

describe("operator handoff for an unreachable post-merge gate", () => {
  /*
  FNXC:UnreachableGateNoticeBounded 2026-11-28-03:40 (RUFU-408):
  The `unavailable` arm is bounded by the SHIPPED transition gate in `finalization-refusal-notice.ts`, which
  is process-wide by design (one daemon-wide instance, keyed by card and refusal state). A case that inherits
  an earlier case's bound can pass for the wrong reason, so every case here starts from a clean authority —
  the same reset `repeat-refusal-audit-notice.test.ts` performs for the shipped class.
  */
  beforeEach(() => {
    resetFinalizationNoticeState();
  });

  it("delivers one operator artifact per (task, gate, refusal) window", async () => {
    const { store, auditEvents } = fakeStore();
    const { messageStore, seen } = fakeMailbox();
    const now = Date.UTC(2026, 8, 28, 7, 0, 0);

    const first = await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "SANE-452", gateId: GATE_ID, refusal: "workspace", evidenceBlocker: BLOCKER, now,
    });
    const repeat = await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "SANE-452", gateId: GATE_ID, refusal: "workspace", evidenceBlocker: BLOCKER,
      now: now + HOUR,
    });

    expect(first.notice).toBe("inserted");
    expect(repeat.notice).toBe("deduped");
    /*
    FNXC:UnreachableGateNoticeBounded 2026-11-06-09:34 (RUFU-408):
    The repeat pass created NO new operator record, so it must not add an audit row that says otherwise.
    Before this, every pass wrote its own row while only the mailbox row deduped: measured on SANE-452, one
    fresh row every ~28 s from 12:07 onward, each claiming `notice: delivered`.
    */
    expect(first.recorded).toBe(true);
    expect(repeat.recorded).toBe(false);
    expect(unreachableRows(auditEvents)).toHaveLength(1);
    expect(unreachableRows(auditEvents)[0]?.metadata).toMatchObject({ notice: "inserted" });
    // Same window -> the same idempotency key, so the store collapses the repeat to one row.
    expect(seen.size).toBe(1);
    expect(messageStore.sendMessageOnce).toHaveBeenCalledTimes(2);
    const [notice] = [...seen.keys()];
    expect(notice).toContain("system:unrun-post-merge-gate:SANE-452");
    expect(notice).toContain(":workspace:");
  });

  it("re-announces the same refusal after the cooldown window instead of silencing it forever", () => {
    const early = unreachablePostMergeGateNoticeKey("SANE-452", GATE_ID, "workspace", 0);
    const later = unreachablePostMergeGateNoticeKey("SANE-452", GATE_ID, "workspace", 7 * HOUR);
    expect(early).not.toBe(later);
    // A different refusal on the same card is a different episode, not a duplicate of the first.
    expect(unreachablePostMergeGateNoticeKey("SANE-452", GATE_ID, "workspace", 0))
      .not.toBe(unreachablePostMergeGateNoticeKey("SANE-452", GATE_ID, "rerun-budget-exhausted", 0));
  });

  it("still records the durable handoff row when no mailbox store is wired", async () => {
    const { store, auditEvents } = fakeStore();
    const outcome = await notifyUnreachablePostMergeGate({
      store,
      messageStore: null,
      taskId: "STAS-288",
      gateId: GATE_ID,
      refusal: "workspace",
      evidenceBlocker: BLOCKER,
      now: Date.UTC(2026, 8, 28, 7, 0, 0),
    });

    expect(outcome.notice).toBe("unavailable");
    // No mailbox means the audit row IS the operator record, so the first pass must always write it.
    expect(outcome.recorded).toBe(true);
    const row = auditEvents.find((event) => event.mutationType === "task:auto-merge-finalize-post-merge-gate-unreachable");
    expect(row?.metadata).toMatchObject({ taskId: "STAS-288", refusal: "workspace", notice: "unavailable" });
    // The audit row carries ids and fixed enums only — the blocker sentence stays out of run-audit.
    expect(JSON.stringify(row?.metadata)).not.toContain("has not reported");
  });

  it("cannot change or delay finalization when the mailbox sink hangs", async () => {
    const { store } = fakeStore();
    const hanging = {
      sendMessageOnce: () => new Promise<never>(() => {}),
    } as unknown as Pick<MessageStore, "sendMessageOnce">;

    await expect(notifyUnreachablePostMergeGate({
      store, messageStore: hanging, taskId: "SANE-452", gateId: GATE_ID, refusal: "workspace",
      evidenceBlocker: BLOCKER, timeoutMs: 5,
    })).resolves.toMatchObject({ notice: "unavailable" });
  });
});

/*
FNXC:UnreachableGateNoticeBounded 2026-11-06-09:34 (RUFU-408):
SYMPTOM VERIFICATION for the reporting half of the SANE-452 report. Reproduction: a card whose post-merge
re-seed is refused TERMINALLY (here `unsupported-store`, a refusal that can never produce the row, on a
non-workspace card) is finalised twice, the way the auto-merge sweep finalises a stuck card every pass. Before
this change each pass re-emitted the audit row, re-claimed `notice: delivered`, re-warned the deferred sentence,
and — because the notice value sat inside the History dedupe key — would have written a second durable History
row the moment a repeat was recognisable as a repeat.

Two windows govern two surfaces here and are deliberately not conflated: the mailbox/audit announcement is
bounded by the 6 h notice bucket, while the card History row is bounded by `logPostMergeEvidenceOnce`'s own
refresh floor. `logEntryOnce` is faked to honour that window the way the real store does, because a fixture
that accepted every call would measure the fixture's amnesia rather than the lane's one-row guarantee.

Task ids are unique per case: the History fallback's process-local map is shared across the whole file, so two
cases naming one card would measure each other's bound; the notice bound itself is the shipped authority, which
each describe resets in `beforeEach`.
*/
function finalizeHarness(task: Task, seed: { unsupported?: boolean; refusal?: string } = {}) {
  const auditEvents: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  const historyRows: Array<{ action: string; dedupeKey: string }> = [];
  const historyKeys = new Map<string, number>();
  const logLines: string[] = [];
  const store = {
    getTask: vi.fn(async () => task),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      const { sourceMetadataPatch, ...rest } = patch as Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> | null };
      if (sourceMetadataPatch === null) task.sourceMetadata = undefined;
      else if (sourceMetadataPatch !== undefined) task.sourceMetadata = { ...(task.sourceMetadata ?? {}), ...sourceMetadataPatch };
      return Object.assign(task, rest);
    }),
    updateTaskAtomic: vi.fn(async (_id: string, update: (current: Task) => Partial<Task> | Promise<Partial<Task>>) => Object.assign(task, await update(task))),
    moveTask: vi.fn(async (_id: string, column: string) => Object.assign(task, { column })),
    logEntry: vi.fn(),
    logEntryOnce: vi.fn(async (_id: string, input: { action: string; dedupeKey: string; windowMs: number }) => {
      if (Date.now() - (historyKeys.get(input.dedupeKey) ?? 0) < input.windowMs) return false;
      historyKeys.set(input.dedupeKey, Date.now());
      historyRows.push({ action: input.action, dedupeKey: input.dedupeKey });
      return true;
    }),
    recordRunAuditEvent: vi.fn((input: { mutationType: string; metadata: Record<string, unknown> }) => {
      auditEvents.push({ mutationType: input.mutationType, metadata: input.metadata });
    }),
    getSettings: vi.fn(async () => ({})),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: task.enabledWorkflowSteps ?? [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: task.enabledWorkflowSteps ?? [] })),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
  } as unknown as TaskStore;
  (store as unknown as { moveTaskIf: unknown }).moveTaskIf = vi.fn(
    async (_id: string, column: string, predicate: (t: Task) => unknown) => {
      if (!await predicate(task)) return { task, moved: false };
      return { task: await (store as unknown as { moveTask: (id: string, c: string) => unknown }).moveTask(task.id, column), moved: true };
    },
  );
  /*
  The refusal comes from the seam, not from a stubbed verdict: `unsupported-store` is exactly what the seam
  answers when the store has no idle-seed primitive, which is what makes the hand-off terminal. Supplying the
  primitive instead lets a case ask for a transient refusal by name.
  */
  if (!seed.unsupported) {
    (store as unknown as { listWorkflowWorkItemsForTask: unknown }).listWorkflowWorkItemsForTask = vi.fn(async () => []);
    (store as unknown as { seedWorkspaceCodeReviewContinuationIfIdle: unknown }).seedWorkspaceCodeReviewContinuationIfIdle =
      vi.fn(async () => ({ seeded: false, reason: seed.refusal ?? "active-continuation" }));
  }
  const run = (mail?: Pick<MessageStore, "sendMessageOnce">) => finalizeProvenAutoMergeTask({
    store,
    taskId: task.id,
    source: "self-healing",
    ...(mail ? { messageStore: mail } : {}),
    result: { task, mergeConfirmed: true, commitSha: task.mergeDetails?.commitSha } as never,
    log: (message: string) => { logLines.push(message); },
  });
  return { store, auditEvents, historyRows, logLines, run };
}

function refusedCard(id: string): Task {
  return {
    id,
    column: "in-review",
    autoMerge: true,
    steps: [{ name: "implementation", status: "done" }],
    enabledWorkflowSteps: [GATE_ID],
    workflowStepResults: [],
    mergeDetails: { mergeConfirmed: true, commitSha: "abc123" },
  } as unknown as Task;
}

describe("the unreachable announcement is bounded per window, not per pass (RUFU-408)", () => {
  // Same reason as above: the no-mailbox cases measure the shipped authority, so they own a clean one.
  beforeEach(() => {
    resetFinalizationNoticeState();
  });

  it("writes one mailbox row, one audit row, and one deferred sentence across two finalize passes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 6, 9, 0, 0));
    try {
      const task = refusedCard("RUFU-408-TERMINAL");
      const h = finalizeHarness(task, { unsupported: true });
      const mail = fakeMailbox();

      const first = await h.run(mail.messageStore);
      const second = await h.run(mail.messageStore);

      // Both passes still refuse: bounding the announcement must not quiet the refusal itself.
      expect(first).toMatchObject({ outcome: "blocked", postMergeEvidenceBlocked: true });
      expect(second).toMatchObject({ outcome: "blocked", postMergeEvidenceBlocked: true });
      for (const pass of [first, second]) {
        expect(pass.reason ?? "").toMatch(/post-merge gate unreachable: unsupported-store/);
      }
      // The seam re-offers the notice every pass; the durable key is what collapses it to one row.
      expect(mail.counts.insertions).toBe(1);
      expect(unreachableRows(h.auditEvents)).toHaveLength(1);
      expect(unreachableRows(h.auditEvents)[0]?.metadata).toMatchObject({ notice: "inserted", refusal: "unsupported-store" });
      expect(h.logLines).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps exactly one durable History row under one stable key and never claims the notice was not sent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 6, 9, 5, 0));
    try {
      const task = refusedCard("RUFU-408-HISTORY");
      const h = finalizeHarness(task, { unsupported: true });
      const mail = fakeMailbox();

      await h.run(mail.messageStore);
      await h.run(mail.messageStore);

      const keys = h.historyRows.map((row) => row.dedupeKey);
      expect(h.historyRows).toHaveLength(1);
      expect(new Set(keys)).toEqual(new Set(["post-merge-evidence-refusal:gate:terminal:unsupported-store"]));
      // The sentence describes THIS pass honestly: a notice went out earlier in the window, so it may not
      // claim silence, and it may not claim a fresh hand-off either.
      expect(h.historyRows[0]?.action).not.toContain("was not sent");
      expect(h.historyRows[0]?.action).toContain("operator notification was delivered to the operator mailbox");
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes one audit row across two passes when no mailbox store can be wired at all", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 6, 9, 10, 0));
    try {
      const task = refusedCard("RUFU-408-NOSTORE");
      const h = finalizeHarness(task, { unsupported: true });

      await h.run();
      await h.run();

      // With no mailbox the audit row IS the operator record: it must exist, and it must not repeat.
      expect(unreachableRows(h.auditEvents)).toHaveLength(1);
      expect(unreachableRows(h.auditEvents)[0]?.metadata).toMatchObject({ notice: "unavailable" });
      expect(h.logLines).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("announces again once the cooldown bucket rolls, so bounding is per-window and never permanent", async () => {
    const { store, auditEvents } = fakeStore();
    const { messageStore, counts } = fakeMailbox();
    const windowStart = Date.UTC(2026, 10, 6, 0, 0, 0);

    const early = await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "RUFU-408-ROLLED", gateId: GATE_ID, refusal: "rerun-budget-exhausted",
      evidenceBlocker: BLOCKER, now: windowStart,
    });
    const repeat = await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "RUFU-408-ROLLED", gateId: GATE_ID, refusal: "rerun-budget-exhausted",
      evidenceBlocker: BLOCKER, now: windowStart + HOUR,
    });
    const rolled = await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "RUFU-408-ROLLED", gateId: GATE_ID, refusal: "rerun-budget-exhausted",
      evidenceBlocker: BLOCKER, now: windowStart + 7 * HOUR,
    });

    expect([early.notice, repeat.notice, rolled.notice]).toEqual(["inserted", "deduped", "inserted"]);
    expect([early.recorded, repeat.recorded, rolled.recorded]).toEqual([true, false, true]);
    expect(counts.insertions).toBe(2);
    expect(unreachableRows(auditEvents)).toHaveLength(2);
  });

  it("keeps a transient refusal deferring per pass without ever emitting the unreachable row", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 6, 9, 15, 0));
    try {
      const task = refusedCard("RUFU-408-TRANSIENT");
      const h = finalizeHarness(task, { refusal: "active-continuation" });
      const mail = fakeMailbox();

      const first = await h.run(mail.messageStore);
      const second = await h.run(mail.messageStore);

      for (const pass of [first, second]) {
        expect(pass).toMatchObject({ outcome: "blocked", deferredPostMergeEvidence: true });
        expect(pass.reason ?? "").toMatch(/has not reported/);
        expect(pass.reason ?? "").not.toMatch(/post-merge gate unreachable/);
      }
      // An operator hand-off for a hold that can genuinely clear would be a false wedge.
      expect(unreachableRows(h.auditEvents)).toHaveLength(0);
      expect(mail.counts.insertions).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  /*
  FNXC:BoundedRefusalWriterProof 2026-12-14-01:41 (RUFU-1128):
  The RUFU-408 cases above pin the collapse of an IDENTICAL refusal to one row. The invariant is finer:
  `count(*)` over this type must answer "cards and distinct walls per window", so every discriminating
  field (`refusal`, `gateId`) must record a new row immediately, and `clearFinalizationNotice` must re-arm
  the collapsed key so a card's next real refusal is never swallowed. The three cases below assert that at
  ROW level through `notifyUnreachablePostMergeGate` itself - on the store's recorded audit events, not on
  helper return values - because the shipped discrimination only ever proved at helper/key level before.
  */
  it("records a new row when the refusal changes, at row level through the writer", async () => {
    const { store, auditEvents } = fakeStore();
    const { messageStore, counts } = fakeMailbox();
    const now = Date.UTC(2026, 11, 14, 0, 0, 0);

    // Same card, same gate, same fixed `now` (one cooldown bucket); only the refusal changes.
    const first = await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "RUFU-1128-DISCRIM-REFUSAL", gateId: GATE_ID, refusal: "workspace",
      evidenceBlocker: BLOCKER, now,
    });
    const second = await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "RUFU-1128-DISCRIM-REFUSAL", gateId: GATE_ID, refusal: "rerun-budget-exhausted",
      evidenceBlocker: BLOCKER, now,
    });

    expect([first.notice, first.recorded, second.notice, second.recorded]).toEqual(["inserted", true, "inserted", true]);
    // A changed refusal is a transition, not a restatement: two distinct rows, each keeping the shape.
    const rows = unreachableRows(auditEvents);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.metadata).toMatchObject({ taskId: "RUFU-1128-DISCRIM-REFUSAL", workflowStepId: GATE_ID, refusal: "workspace", notice: "inserted" });
    expect(rows[1]?.metadata).toMatchObject({ taskId: "RUFU-1128-DISCRIM-REFUSAL", workflowStepId: GATE_ID, refusal: "rerun-budget-exhausted", notice: "inserted" });
    // With a mailbox wired both rows arrive through the `inserted` arm: the second notice key differs,
    // so the mailbox store inserts a new row too.
    expect(counts.insertions).toBe(2);
  });

  it("records a new row when the named gate changes, including the gate-less arm", async () => {
    const { store, auditEvents } = fakeStore();
    const { messageStore } = fakeMailbox();
    const now = Date.UTC(2026, 11, 14, 0, 30, 0);

    await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "RUFU-1128-DISCRIM-GATE", gateId: GATE_ID, refusal: "workspace",
      evidenceBlocker: BLOCKER, now,
    });
    await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "RUFU-1128-DISCRIM-GATE", gateId: "plan-review", refusal: "workspace",
      evidenceBlocker: BLOCKER, now,
    });
    // No gate at all: the row renders `workflowStepId: null` (the emit writes `args.gateId ?? null`) while
    // the notice key renders the `unknown` gate arm.
    await notifyUnreachablePostMergeGate({
      store, messageStore, taskId: "RUFU-1128-DISCRIM-GATE", refusal: "workspace",
      evidenceBlocker: BLOCKER, now,
    });

    const rows = unreachableRows(auditEvents);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.metadata?.workflowStepId)).toEqual([GATE_ID, "plan-review", null]);
    for (const row of rows) {
      expect(row.metadata).toMatchObject({ taskId: "RUFU-1128-DISCRIM-GATE", refusal: "workspace", notice: "inserted" });
    }
  });

  it("re-arms the collapsed key after clearFinalizationNotice so the next refusal is never swallowed", async () => {
    const { store, auditEvents } = fakeStore();
    const now = Date.UTC(2026, 11, 14, 1, 0, 0);
    // Mailbox-less on purpose: `unavailable` is the arm that consults the funnel guard
    // (`shouldRecordFinalizationRefusal`), so this case measures the guard through the writer.
    await notifyUnreachablePostMergeGate({
      store, messageStore: null, taskId: "RUFU-1128-FORGETTABLE", gateId: GATE_ID, refusal: "workspace",
      evidenceBlocker: BLOCKER, now,
    });
    // Identical identity again: the repeat collapses to the first row.
    await notifyUnreachablePostMergeGate({
      store, messageStore: null, taskId: "RUFU-1128-FORGETTABLE", gateId: GATE_ID, refusal: "workspace",
      evidenceBlocker: BLOCKER, now,
    });
    expect(unreachableRows(auditEvents)).toHaveLength(1);

    // The RUFU-386 property through the writer: the audit key lives inside the set-enumerated clear in
    // `clearFinalizationNotice`, so after the clear the same refusal is news again.
    clearFinalizationNotice("RUFU-1128-FORGETTABLE");
    await notifyUnreachablePostMergeGate({
      store, messageStore: null, taskId: "RUFU-1128-FORGETTABLE", gateId: GATE_ID, refusal: "workspace",
      evidenceBlocker: BLOCKER, now,
    });
    expect(unreachableRows(auditEvents)).toHaveLength(2);
    expect(unreachableRows(auditEvents)[1]?.metadata).toMatchObject({
      taskId: "RUFU-1128-FORGETTABLE", workflowStepId: GATE_ID, refusal: "workspace", notice: "unavailable",
    });
  });
});

describe("the forever-defer shape is gone (negative proof)", () => {
  it("a workspace card is refused without a single seed attempt", async () => {
    const task = {
      id: "SANE-452",
      column: "in-review",
      enabledWorkflowSteps: [GATE_ID],
      workflowStepResults: [],
      mergeDetails: { commitSha: "81fb15fd00000000000000000000000000000000" },
      workspaceWorktrees: { saneca: { branch: "fusion/sane-452", worktreePath: "/tmp/x" } },
      log: [],
    } as never;
    const { store } = fakeStore();

    const refusal = await resumeMissingPostMergeGate(store, task, { source: "auto-merge", contract: undefined });
    expect(refusal).toMatchObject({ outcome: "not-seeded", reason: "workspace" });

    // Pre-fix, this card's finalization reason was the bare blocker — byte-identical to a transient
    // deferral, which is why the loop was invisible. The terminal reason can no longer equal it.
    const reason = unreachablePostMergeGateReason(BLOCKER, refusal.reason);
    expect(reason).not.toBe(BLOCKER);
    expect(reason).toBe(`${BLOCKER} [post-merge gate unreachable: workspace]`);
  });
});
