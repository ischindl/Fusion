import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import {
  POST_MERGE_GATE_UNREPORTED_EVENT,
  classifyUnreportedPostMergeGate,
  countUnreportedPostMergeGates,
  isPostMergeGatePassAlreadyQueued,
  postMergeGateClaimAgeMs,
  unreportedPostMergeGateKey,
} from "../self-healing/unreported-post-merge-gate.js";

/*
FNXC:PostMergeRecovery 2026-12-02-06:35 (RUFU-465, code-review P0/P1/P2):
This file was rewritten around three corrections the review forced, and each one is a claim a test now
measures rather than a claim a comment makes.

1. **A finding requires a LANDING.** The headline fixture is a card with `mergeDetails.mergeConfirmed` and a
   landing stamp. An unmerged review-lane card is asserted to produce zero rows AND zero attempts at the
   producer-surface probe — that probe is what forks `git show-ref` / `git merge-base`, so the assertion is
   about real subprocess cost per card per tick, not only about row counts.
2. **Only the two no-answer states are findings.** The headline fixture is therefore ZERO-RECORD (the gate
   never wrote anything), because a `failed`/`REVISE` row is an answer and answers belong to the lanes that
   own them (re-seed, convergence, FN-8492's orphaned-pending rewrite, FN-7720's waiver). The opposite-case
   matrix below asserts each answered shape names NOTHING.
3. **A never-run gate has an age.** It is measured from the card's own durable landing stamp, so the dedupe
   bucket advances while the card waits, and the register is pruned when a card's debt clears — pinned by the
   resolve-then-regress case, which is the only shape that proves a key is not permanent.

Report-only remains the sweep's safety case: it runs at every engine start and every maintenance tick, so the
`writes` array is asserted EMPTY, never merely untested. Metadata is checked key-by-key against a closed
allow-list, because the row is written from a card whose gate rows legitimately carry reviewer prose.
*/

const GATE_ID = "post-merge-verification";
const NOW = Date.now();

/** The landing stamp the headline fixture carries: a delivery 3 h old, so the claim age is measurable. */
const LANDED_AGE_MS = 3 * 60 * 60_000;

/** A durable refusal — an ANSWER, which this sweep must never name. */
function refusedRows(ageMs: number) {
  const at = new Date(NOW - ageMs).toISOString();
  return [{ workflowStepId: GATE_ID, phase: "post-merge", status: "failed", verdict: "REVISE", completedAt: at }];
}

function cardFor(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-286",
    title: "Landed but unverified",
    description: "",
    column: "in-review",
    status: "failed",
    branch: "fusion/rufu-286",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    /*
     * Landed, with a landing stamp. `mergeConfirmed` is the admission condition the merge door itself uses,
     * and `mergedAt` is the durable instant the card's debt is measured from — the two facts the sweep is
     * allowed to claim about a card, both of them about the DELIVERY rather than about its lane.
     */
    mergeDetails: {
      mergeConfirmed: true,
      mergedAt: new Date(NOW - LANDED_AGE_MS).toISOString(),
      commitSha: "abc1234",
      baseBranch: "main",
    },
    enabledWorkflowSteps: [GATE_ID],
    // The headline population: the gate never reported at all. A row that refused is a different test.
    workflowStepResults: [],
    createdAt: new Date(NOW - 9 * 86_400_000).toISOString(),
    updatedAt: new Date(NOW - 30 * 60_000).toISOString(),
    ...overrides,
  } as unknown as Task;
}

const SECOND_GATE_ID = "post-merge-smoke";
/** A non-builtin id, which is the only kind whose definition read the resolver actually performs. */
const CUSTOM_WORKFLOW_ID = "WF-465-TWO-GATES";

/*
FNXC:PostMergeRecovery 2026-12-02-05:00 (RUFU-465 Step 4, code-review hardening):
A graph the resolver ACCEPTS, carrying two required post-merge gates. It has to be a real v2 optional-group
shape: the resolver degrades a malformed definition to the built-in coding IR, and the earlier fixture in this
file (nodes keyed by `type`, no `version`) is exactly that, so it silently resolved the BUILT-IN graph rather
than the one it declared. Two gates is the point — with one gate the reported count is `1` whether it was
measured over the requirement authority or produced by the failed-read fallback, which makes the count's own
claim untestable at one gate.
*/
function irWithTwoPostMergeGates() {
  const gate = (id: string) => ({
    id,
    kind: "optional-group",
    column: "in-review",
    config: {
      phase: "post-merge",
      defaultOn: true,
      template: { nodes: [{ id: `${id}-check`, kind: "prompt", config: { gateMode: "gate" } }] },
    },
  });
  return {
    version: "v2",
    id: CUSTOM_WORKFLOW_ID,
    name: "Two post-merge gates",
    nodes: [{ id: "merge-attempt", kind: "action", column: "in-review" }, gate(GATE_ID), gate(SECOND_GATE_ID)],
    edges: [],
    columns: [{ id: "in-review", label: "In review", traits: [] }],
  };
}

interface BoardOptions {
  task?: Task;
  ledger?: Array<{ nodeId: string; state: string; leaseOwner?: null | string }>;
  ledgerReadable?: boolean;
  /** A sink that refuses, throws, or hangs — the row must not become a lifecycle dependency. */
  auditSink?: (event: unknown) => Promise<unknown>;
  /** A graph the resolver honors, when the case needs to state what the IR owes rather than inherit the built-in. */
  ir?: unknown;
}

function boardFor(options: BoardOptions = {}) {
  const task = options.task ?? cardFor();
  const tasks = new Map<string, Task>([[task.id, task]]);
  const writes: string[] = [];
  const audits: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];

  const record = vi.fn(async (event: unknown) => {
    const row = event as { mutationType?: string; metadata?: Record<string, unknown> };
    audits.push({ mutationType: String(row.mutationType), metadata: row.metadata ?? {} });
    return options.auditSink ? options.auditSink(event) : undefined;
  });

  const store = Object.assign(new EventEmitter(), {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false } as Settings)),
    /*
    FNXC:PostMergeRecovery 2026-12-02-06:35 (RUFU-465, code-review P0):
    `getRootDir` is the FIRST statement of `resolvePostMergeProducerSurface`, before its settings read and
    before any `spawnSync` of `git show-ref` / `git merge-base`. Returning a non-string keeps the probe
    resolving `undefined` exactly as an unset rootDir does today — so nothing about a landed card's verdict
    changes — while making the attempt itself observable. A zero call count is therefore proof the probe never
    started and no git process was forked, which is the cost the landedness admission exists to bound.
    */
    getRootDir: vi.fn(() => undefined),
    getTask: vi.fn(async (id: string) => tasks.get(id)),
    listTasks: vi.fn(async () => [...tasks.values()]),
    // Every mutating surface is recorded, so "report-only" is a measurement and not a claim.
    updateTask: vi.fn(async (id: string, patch: Partial<Task>) => {
      writes.push(`updateTask:${Object.keys(patch).join(",")}`);
      return tasks.get(id) ?? ({} as Task);
    }),
    updateTaskAtomic: vi.fn(async () => { writes.push("updateTaskAtomic"); return null; }),
    moveTask: vi.fn(async () => { writes.push("moveTask"); }),
    moveTaskIf: vi.fn(async () => { writes.push("moveTaskIf"); }),
    handoffTaskToReview: vi.fn(async () => { writes.push("handoffTaskToReview"); }),
    logEntry: vi.fn(async () => { writes.push("logEntry"); }),
    logEntryOnce: vi.fn(async () => { writes.push("logEntryOnce"); return true; }),
    sendMessage: vi.fn(async () => { writes.push("sendMessage"); }),
    sendMessageOnce: vi.fn(async () => { writes.push("sendMessageOnce"); return true; }),
    recordRunAuditEvent: record,
    flushRunAuditSink: vi.fn(async () => undefined),
    /*
    FNXC:PostMergeRecovery 2026-12-02-04:05 (RUFU-465 Step 4, code-review hardening):
    The selection names a NON-builtin id exactly when the case injects its own graph. That prefix check is
    not decoration: `resolveWorkflowIrById` short-circuits on `isBuiltinWorkflowId` and never calls
    `getWorkflowDefinition`, so a fixture that selects `builtin:coding` silently measures the built-in graph
    and the injected IR is dead code. A named custom id is the only selection through which a test can state
    what the IR owes rather than inherit it.
    */
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: options.ir ? CUSTOM_WORKFLOW_ID : "builtin:coding", stepIds: [GATE_ID] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: options.ir ? CUSTOM_WORKFLOW_ID : "builtin:coding", stepIds: [GATE_ID] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir: options.ir ?? null })),
    /*
    FNXC:WorkflowIrEpoch 2026-12-02-04:35 (RUFU-465 Step 7, merge-fixture store surface):
    `SelfHealingManager.batchWorkflowIrCache()` constructs the epoched IR cache with an EAGER call to
    `store.workflowDefinitionEpoch()`, so a fake without the seam throws a bare TypeError inside the sweep's own
    try/catch — the silent shape RUFU-517 recorded. Here the swallow is doubly wrong: the sweep derives its
    `unreportedGateCount` over the resolved IR, so a fake that cannot answer the epoch would quietly pin the
    count at its 1-gate fallback and the two-gate case would measure nothing. A board that never writes a
    workflow definition needs a constant epoch, which is what the shared `_self-healing-store-fake.ts` returns.
    */
    workflowDefinitionEpoch: vi.fn().mockReturnValue(0),
    workflowSelectionEpoch: vi.fn().mockReturnValue(0),
    listWorkflowWorkItemsForTask: options.ledgerReadable === false
      ? vi.fn(async () => { throw new Error("ledger unreadable"); })
      : vi.fn(async () => options.ledger ?? []),
  });

  const manager = new SelfHealingManager(store as unknown as TaskStore, { rootDir: "/repo" });
  /*
   * `settle` mutates the live row in place, so one board can narrate a sequence of passes — the wedge, then
   * the resolution, then a regression. The dedupe register is process-local and the manager is the only thing
   * that owns it, so the resolve-then-regress case cannot be written against two boards.
   */
  function settle(overrides: Partial<Task>) {
    tasks.set(task.id, { ...tasks.get(task.id)!, ...overrides } as Task);
  }
  return { store, manager, task, writes, audits, settle };
}

function reportedRows(audits: Array<{ mutationType: string; metadata: Record<string, unknown> }>) {
  return audits.filter((row) => row.mutationType === POST_MERGE_GATE_UNREPORTED_EVENT);
}

describe("reconcileUnreportedPostMergeGates reports the wedge nobody reports", () => {
  it("reports a landed review card whose required post-merge gate never reported", async () => {
    const { store, manager, audits, writes } = boardFor();

    const reported = await manager.reconcileUnreportedPostMergeGates();

    expect(reported).toBe(1);
    const rows = reportedRows(audits);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({
      taskId: "RUFU-286",
      column: "in-review",
      workflowStepId: GATE_ID,
      state: "missing",
      recoveryDue: expect.any(String),
      unreportedGateCount: 1,
    });
    /*
     * A never-run gate is NOT ageless. Its debt began at the landing, which the card states durably, so the
     * age is the landing's elapsed time and the dedupe bucket advances while the card waits. A `0` here would
     * pin the key at `:0` and reduce "one row per window of waiting" to "one row per engine lifetime".
     */
    const ageMs = Number(rows[0]!.metadata.ageMs);
    expect(ageMs).toBeGreaterThanOrEqual(LANDED_AGE_MS - 5_000);
    expect(ageMs).toBeLessThan(LANDED_AGE_MS + 60_000);
    // Report-only is measured, not asserted in a comment: the sweep writes no task field and sends nothing.
    expect(writes).toEqual([]);
    /*
     * The probe ran for a landed card. `getRootDir` answers once for the pass-level evidence-contract probe
     * before any card is examined, so the probe's own read is the SECOND call — the count, not the mere
     * presence of a call, is what the unlanded case below compares against.
     */
    expect(store.getRootDir.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("names NOTHING for an unmerged review card and never reaches for a git probe", async () => {
    /*
    FNXC:PostMergeRecovery 2026-12-02-06:35 (RUFU-465, code-review P0):
    Every acting post-merge owner establishes the landing first, and the gate statuses this sweep reports are
    only ever read as a MERGE blocker. A card that has not merged owes nothing here — and each one admitted
    would cost `resolvePostMergeProducerSurface`'s `git show-ref` + `git merge-base`, once per card per tick.
    The probe's first statement is the store's `getRootDir`, so zero calls is proof no probe — and no git
    process — was attempted, and that the sweep skipped the card before doing per-card work at all.
    */
    const { store, manager, audits } = boardFor({
      task: cardFor({ mergeDetails: { commitSha: "abc1234", baseBranch: "main" } }),
    });

    const reported = await manager.reconcileUnreportedPostMergeGates();

    expect(reported).toBe(0);
    expect(reportedRows(audits)).toHaveLength(0);
    expect(store.getRootDir.mock.calls.length).toBeLessThanOrEqual(1);
    expect(store.listWorkflowWorkItemsForTask).not.toHaveBeenCalled();
    expect(store.getWorkflowDefinition).not.toHaveBeenCalled();
  });

  it("admits a card whose status is `failed`, which is the population every acting owner refuses", async () => {
    // RUFU-611's auto-replan terminal branch leaves exactly this row shape, and the re-seed's four surfaces
    // all stop at a `failed` card. A status filter here would recreate the ownerless class.
    const { manager, audits } = boardFor({ task: cardFor({ status: "failed" }) });

    await manager.reconcileUnreportedPostMergeGates();

    expect(reportedRows(audits)).toHaveLength(1);
  });

  it.each([
    ["a durable refusal (`failed` / `REVISE`)", refusedRows(3 * 60 * 60_000)],
    ["an unwaived `skipped` row with no verdict", [{ workflowStepId: GATE_ID, status: "skipped", completedAt: new Date(NOW - 3 * 60 * 60_000).toISOString() }]],
    ["a `passed` row whose verdict is not an approval", [{ workflowStepId: GATE_ID, status: "passed", verdict: "REVISE", completedAt: new Date(NOW - 3 * 60 * 60_000).toISOString() }]],
    ["an approval", [{ workflowStepId: GATE_ID, status: "passed", verdict: "APPROVE", completedAt: new Date(NOW - 3 * 60 * 60_000).toISOString() }]],
  ] as Array<[string, Array<Record<string, unknown>>]>)("names nothing for %s, because a gate that answered is another lane's", async (_label, rows) => {
    const { manager, audits } = boardFor({ task: cardFor({ workflowStepResults: rows as never }) });

    const reported = await manager.reconcileUnreportedPostMergeGates();

    expect(reported).toBe(0);
    expect(reportedRows(audits)).toHaveLength(0);
  });

  it("reports a gate that was dispatched and never answered, aged from its own dispatch", async () => {
    const dispatchedAt = new Date(NOW - 40 * 60_000).toISOString();
    const { manager, audits } = boardFor({
      // The landing is older than the dispatch, so the claim began at the landing — the older of the two.
      task: cardFor({ workflowStepResults: [{ workflowStepId: GATE_ID, status: "pending", startedAt: dispatchedAt }] as never }),
    });

    await manager.reconcileUnreportedPostMergeGates();

    const rows = reportedRows(audits);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({ workflowStepId: GATE_ID, state: "pending" });
    expect(Number(rows[0]!.metadata.ageMs)).toBeGreaterThanOrEqual(LANDED_AGE_MS - 5_000);
  });

  it("reports an honest not-run carrier as `missing`, the same state as a row never written", async () => {
    /*
    RUFU-375's ladder is core's: a gate that REFUSED TO RUN is the absence downstream, not a report. The
    sweep inherits that reading instead of holding its own, so both shapes arrive as `missing`.
    */
    const notRun = [{
      workflowStepId: GATE_ID,
      status: "skipped",
      // A registered HONEST not-run reason: this is the shape core's ladder calls the absence, not a report.
      notRunReason: "tooling-unavailable",
      completedAt: new Date(NOW - 90 * 60_000).toISOString(),
    }];
    const { manager, audits } = boardFor({ task: cardFor({ workflowStepResults: notRun as never }) });

    await manager.reconcileUnreportedPostMergeGates();

    expect(reportedRows(audits)[0]!.metadata).toMatchObject({ state: "missing" });
  });

  it("reports the same finding a second time only once per window of the card's own waiting", async () => {
    const { manager, audits } = boardFor();

    await manager.reconcileUnreportedPostMergeGates();
    await manager.reconcileUnreportedPostMergeGates();

    // One wedge is one record per window at any poll cadence — the cadence bound this family uses.
    expect(reportedRows(audits)).toHaveLength(1);
  });

  it("prunes its register when the debt clears, so a later regression is nameable again", async () => {
    /*
    FNXC:PostMergeRecovery 2026-12-02-06:35 (RUFU-465, code-review P2):
    The register's whole safety property is that it bounds ANNOUNCEMENTS, not that it remembers cards forever.
    An add-only register makes the first record the last one: a card whose gate reports, whose `workflowStepResults`
    are then wiped by a reopen move, and whose gate goes unreported again inside one process is silent exactly
    when it is worst. The age here never crosses a window boundary, so a second row can only appear if the
    resolve pass actually retired the key — nothing else in this test could produce it.
    */
    const { manager, audits, settle } = boardFor();

    await manager.reconcileUnreportedPostMergeGates();
    expect(reportedRows(audits)).toHaveLength(1);

    settle({ workflowStepResults: [{ workflowStepId: GATE_ID, status: "passed", verdict: "APPROVE", completedAt: new Date(NOW).toISOString() }] });
    await manager.reconcileUnreportedPostMergeGates();
    expect(reportedRows(audits)).toHaveLength(1);

    settle({ workflowStepResults: [] });
    await manager.reconcileUnreportedPostMergeGates();
    expect(reportedRows(audits)).toHaveLength(2);
  });

  it("suppresses a card that already has an unclaimed runnable successor for that gate", async () => {
    const { manager, audits } = boardFor({ ledger: [{ nodeId: GATE_ID, state: "runnable", leaseOwner: null }] });

    const reported = await manager.reconcileUnreportedPostMergeGates();

    expect(reported).toBe(0);
    expect(reportedRows(audits)).toHaveLength(0);
  });

  it("does not suppress when the ledger itself is unreadable, because a broken read must not hide a wedge", async () => {
    const { manager, audits } = boardFor({ ledgerReadable: false });

    await manager.reconcileUnreportedPostMergeGates();

    expect(reportedRows(audits)).toHaveLength(1);
  });

  it("treats an operator-waived skip as an answer and stays silent", async () => {
    const waived = [{
      workflowStepId: GATE_ID,
      phase: "post-merge",
      status: "skipped",
      completedAt: new Date(NOW - 3 * 60 * 60_000).toISOString(),
      bypassedBy: "operator",
    }];
    const { manager, audits } = boardFor({ task: cardFor({ workflowStepResults: waived }) });

    const reported = await manager.reconcileUnreportedPostMergeGates();

    expect(reported).toBe(0);
    expect(reportedRows(audits)).toHaveLength(0);
  });

  it("stays silent for a card outside the review vocabulary", async () => {
    const landed = boardFor({ task: cardFor({ column: "done" }) });
    expect(await landed.manager.reconcileUnreportedPostMergeGates()).toBe(0);
    expect(reportedRows(landed.audits)).toHaveLength(0);
  });

  it.each([
    ["the RUFU-648 operator-closure park, whose mirror may read `failed` afterwards", {
      status: "failed",
      externalBlock: { origin: "operator-closure", code: "OPERATOR_CLOSE_REQUIRED", message: "landed, needs a human to close", blockedAt: new Date(NOW - 86_400_000).toISOString() },
    }, 0],
    ["the FN-209 external-block freeze while its `blocked` mirror holds", {
      status: "blocked",
      externalBlock: { origin: "host-resource", code: "NETWORK_UNREACHABLE", message: "registry unreachable", blockedAt: new Date(NOW - 86_400_000).toISOString() },
    }, 0],
    /*
     * The boundary, stated in the direction that costs the sweep something. An FN-209 freeze says a host
     * obstacle stopped the work; it does NOT say a human owns the disposition, and RUFU-648 names
     * `isTaskExternallyBlocked` as the WRONG question for "leave this card alone" precisely because `status`
     * is a mirror a later failed step rewrites. The unreported gate is untouched by a network obstacle, so a
     * drifted FN-209 mirror is still a wedge with no witness unless this pass speaks. The operator-closure
     * family above is the one the sweep stands down for, and the doc says exactly that rather than "any
     * external block", which is the claim that would have made this case wrong.
     */
    ["an FN-209 freeze whose mirror a later failed step rewrote", {
      status: "failed",
      externalBlock: { origin: "host-resource", code: "NETWORK_UNREACHABLE", message: "registry unreachable", blockedAt: new Date(NOW - 86_400_000).toISOString() },
    }, 1],
  ] as Array<[string, Record<string, unknown>, number]>)("reads %s as %i row(s)", async (_label, fence, expectedRows) => {
    const { manager, audits, writes } = boardFor({ task: cardFor(fence as Partial<Task>) });

    const reported = await manager.reconcileUnreportedPostMergeGates();

    expect(reported).toBe(expectedRows);
    expect(reportedRows(audits)).toHaveLength(expectedRows);
    // Silence and speech are both report-only: neither disposition writes a field.
    expect(writes).toEqual([]);
  });

  it("keeps a hostile audit sink from changing the count, the row, or the card", async () => {
    const { manager, audits, writes } = boardFor({ auditSink: async () => { throw new Error("sink down"); } });

    await expect(manager.reconcileUnreportedPostMergeGates()).resolves.toBe(1);
    expect(audits).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  it("counts EVERY required post-merge gate with no accepted report, not just the one it is reporting", async () => {
    /*
    FNXC:PostMergeRecovery 2026-12-02-05:02 (RUFU-465 Step 4, code-review hardening):
    `unreportedGateCount` claims to be measured over core's OWN requirement authority, and the read that
    measures it has a fallback that answers `1`. With one owed gate the two answers are identical, so the
    claim was untestable: a permanently broken IR read would report a healthy-looking `1` forever. Two owed
    gates separate them, and the approved-gate case below proves the number is a measurement of what is
    UNREPORTED rather than a count of what the IR requires.
    */
    const { manager, audits } = boardFor({
      ir: irWithTwoPostMergeGates(),
      task: cardFor({ enabledWorkflowSteps: [GATE_ID, SECOND_GATE_ID] }),
    });

    await manager.reconcileUnreportedPostMergeGates();

    const rows = reportedRows(audits);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({ workflowStepId: GATE_ID, state: "missing", unreportedGateCount: 2 });
  });

  it("excludes a gate the graph already approved from the count, so the number is not the requirement count", async () => {
    const approvedFirst = [
      { workflowStepId: GATE_ID, phase: "post-merge", status: "passed", verdict: "APPROVE", completedAt: new Date(NOW - 60_000).toISOString() },
    ];
    const { manager, audits } = boardFor({
      ir: irWithTwoPostMergeGates(),
      task: cardFor({ enabledWorkflowSteps: [GATE_ID, SECOND_GATE_ID], workflowStepResults: approvedFirst as never }),
    });

    await manager.reconcileUnreportedPostMergeGates();

    const rows = reportedRows(audits);
    expect(rows).toHaveLength(1);
    // Two gates are owed, one is answered, so the measurement is 1 while the REQUIREMENT count is 2.
    expect(rows[0]!.metadata).toMatchObject({ workflowStepId: SECOND_GATE_ID, state: "missing", unreportedGateCount: 1 });
  });

  it("records only ids, counts and fixed enums — never a verdict, a note, or a path", async () => {
    const { manager, audits } = boardFor({
      task: cardFor({
        // A `pending` row still carries prose fields, and it is a reportable shape, so the row under test is
        // written while the card legitimately holds text that must not reach the audit store.
        workflowStepResults: [{
          workflowStepId: GATE_ID,
          status: "pending",
          startedAt: new Date(NOW - 60_000).toISOString(),
          notes: "the reviewer wrote prose here",
          lastError: "gate exploded at /some/path",
        }] as never,
      }),
    });

    await manager.reconcileUnreportedPostMergeGates();

    const metadata = reportedRows(audits)[0]!.metadata;
    expect(Object.keys(metadata).sort()).toEqual([
      "ageMs", "column", "recoveryDue", "state", "taskId", "taskStatus", "unreportedGateCount", "workflowStepId",
    ]);
    for (const value of Object.values(metadata)) {
      expect(typeof value === "string" || typeof value === "number").toBe(true);
    }
    expect(JSON.stringify(metadata)).not.toContain("prose");
    expect(JSON.stringify(metadata)).not.toContain("/some/path");
  });
});

describe("the unreported post-merge gate classifier, claim clock, and dedupe key", () => {
  it("classifies the two no-answer states out of core's decision and refuses every answered one", () => {
    const at = new Date(NOW - 60_000).toISOString();
    const rows = (row: Record<string, unknown> | undefined) => (row ? [{ workflowStepId: GATE_ID, ...row }] : []) as never;

    expect(classifyUnreportedPostMergeGate({ outcome: "resumable", gateId: GATE_ID }, [], NOW, 0)?.state).toBe("missing");
    expect(classifyUnreportedPostMergeGate(
      { outcome: "blocked", gateId: GATE_ID, reason: "pending" },
      rows({ status: "pending", startedAt: at }), NOW, 0,
    )?.state).toBe("pending");

    // Every arm of core's decision that says the gate SPOKE produces no finding, whatever the row looks like.
    expect(classifyUnreportedPostMergeGate({ outcome: "finalizable" }, [], NOW, 0)).toBeUndefined();
    for (const reason of ["failed", "skipped", "not-approved", "duplicate"] as const) {
      expect(classifyUnreportedPostMergeGate(
        { outcome: "blocked", gateId: GATE_ID, reason },
        rows({ status: "failed", verdict: "REVISE", completedAt: at }), NOW, 0,
      )).toBeUndefined();
    }
    // A reason core adds later is an answer by default, never a new finding this sweep adopts on its own.
    expect(classifyUnreportedPostMergeGate(
      { outcome: "blocked", gateId: GATE_ID, reason: "some-future-verdict" },
      rows({ status: "pending", startedAt: at }), NOW, 0,
    )).toBeUndefined();
  });

  it("ages a finding from the OLDEST durable proof of the debt, never from nothing", () => {
    const landedAgo = 8 * 60 * 60_000;
    const claimAge = landedAgo;
    // Zero-record: the landing is the only clock, and it is enough.
    expect(classifyUnreportedPostMergeGate({ outcome: "resumable", gateId: GATE_ID }, [], NOW, claimAge)!.ageMs).toBe(landedAgo);
    // A carrier row older than the landing cannot make the wait look shorter than it is.
    const older = classifyUnreportedPostMergeGate(
      { outcome: "blocked", gateId: GATE_ID, reason: "pending" },
      [{ workflowStepId: GATE_ID, status: "pending", startedAt: new Date(NOW - 30 * 86_400_000).toISOString() }] as never,
      NOW,
      claimAge,
    );
    expect(older!.ageMs).toBe(30 * 86_400_000);
  });

  it("derives the claim clock from the landing stamp, then the card clocks, and never invents one", () => {
    const mergedAt = new Date(NOW - 6 * 60 * 60_000).toISOString();
    expect(postMergeGateClaimAgeMs({
      mergeDetails: { mergedAt }, updatedAt: new Date(NOW - 60_000).toISOString(), createdAt: new Date(NOW - 9 * 86_400_000).toISOString(),
    } as never, NOW)).toBeGreaterThanOrEqual(6 * 60 * 60_000 - 1_000);
    // No landing stamp: the card's own clocks are the fallback, in that order.
    expect(postMergeGateClaimAgeMs({
      mergeDetails: {}, updatedAt: new Date(NOW - 2 * 86_400_000).toISOString(), createdAt: new Date(NOW - 9 * 86_400_000).toISOString(),
    } as never, NOW)).toBeGreaterThanOrEqual(2 * 86_400_000 - 1_000);
    // An unreadable clock is honestly zero — absence of a clock is not evidence of a long wait.
    expect(postMergeGateClaimAgeMs({ mergeDetails: {}, updatedAt: "not-a-date", createdAt: "not-a-date" } as never, NOW)).toBe(0);
  });

  it("counts only the no-answer gates out of core's per-gate states", () => {
    const statuses = [
      { gateId: GATE_ID, state: "missing" as const },
      { gateId: SECOND_GATE_ID, state: "not-approved" as const },
      { gateId: "third", state: "not-applicable" as const },
    ];
    expect(countUnreportedPostMergeGates(statuses, [])).toBe(1);
    expect(countUnreportedPostMergeGates(statuses, [
      { workflowStepId: SECOND_GATE_ID, status: "pending" },
    ] as never)).toBe(2);
    expect(countUnreportedPostMergeGates([], [])).toBe(0);
  });

  it("advances its dedupe key only as the card's own waiting advances", () => {
    const finding = (ageMs: number) => ({ gateId: GATE_ID, state: "missing" as const, ageMs });
    expect(unreportedPostMergeGateKey("T", finding(60_000))).toBe(unreportedPostMergeGateKey("T", finding(3 * 60_000)));
    expect(unreportedPostMergeGateKey("T", finding(60_000))).not.toBe(unreportedPostMergeGateKey("T", finding(7 * 86_400_000)));
    expect(unreportedPostMergeGateKey("OTHER", finding(60_000))).not.toBe(unreportedPostMergeGateKey("T", finding(60_000)));
  });

  it("is registered in BOTH startup recovery and periodic maintenance, or it never runs", () => {
    /*
    A sweep that exists and is never registered is the exact defect RUFU-279 records for the Memory Keeper
    lane — the audit store held zero rows because the pass sat behind a runtime flag nobody turned on. The
    registration is therefore a structural invariant worth a code-construct guard: both registries are inline
    literals inside `runStartupRecovery` / `runMaintenance`, so the name's occurrence count IS the wiring.
    */
    const source = readFileSync(fileURLToPath(new URL("../self-healing.ts", import.meta.url)), "utf8");
    const registrations = source.match(/name: "reconcile-unreported-post-merge-gate"/g) ?? [];
    expect(registrations).toHaveLength(2);
    // And the method it wires is the one under test, not a typo that TypeScript would not catch in a string.
    expect(source).toContain("async reconcileUnreportedPostMergeGates(");
    /*
     * The sweep's own admission must name the landing. Its comment is not the subject — the guard is that the
     * code reads the field the merge door reads, so a future edit that drops landedness fails here rather than
     * quietly reopening the unmerged-card population.
     */
    const sweepBody = source.slice(source.indexOf("async reconcileUnreportedPostMergeGates("));
    expect(sweepBody.slice(0, 4_000)).toContain("mergeDetails?.mergeConfirmed !== true");
  });

  it("suppresses only an unclaimed runnable/retrying successor, and never on an unreadable ledger", () => {
    const queued = [{ nodeId: GATE_ID, state: "runnable", leaseOwner: null }];
    expect(isPostMergeGatePassAlreadyQueued(GATE_ID, queued, true)).toBe(true);
    // Claimed, terminal, held, or a different node: none of these is a pass that will run this gate.
    expect(isPostMergeGatePassAlreadyQueued(GATE_ID, [{ nodeId: GATE_ID, state: "runnable", leaseOwner: "x" }], true)).toBe(false);
    expect(isPostMergeGatePassAlreadyQueued(GATE_ID, [{ nodeId: GATE_ID, state: "failed", leaseOwner: null }], true)).toBe(false);
    expect(isPostMergeGatePassAlreadyQueued(GATE_ID, [{ nodeId: "merge", state: "runnable", leaseOwner: null }], true)).toBe(false);
    expect(isPostMergeGatePassAlreadyQueued(GATE_ID, queued, false)).toBe(false);
  });
});
