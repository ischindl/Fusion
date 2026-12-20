/**
 * FNXC:PostgresCutover 2026-07-04-00:00:
 * Migrated from the legacy SQLite `new TaskStore(tmpDir)` harness to the
 * PostgreSQL extension harness. `runTaskRetry` resolves its store through the
 * CLI command path (`project-context.resolveProject`), which is independent of
 * the extension store cache the harness injects — so `resolveProject` is
 * redirected to the harness's PG-backed store, and the full retry lifecycle
 * (moveTask / updateTask / getTask / logEntry) runs against real PostgreSQL
 * state instead of the removed SQLite runtime.
 *
 * FNXC:CliTests 2026-07-16-08:45:
 * FN-8102 repairs stale retry scaffolding left after the PG migration: every
 * lifecycle seed and verification read must use the initialized harness store,
 * rather than the removed `createStore()` helper.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pgDescribe } from "../../../core/src/__test-utils__/pg-test-harness.js";
import { readGateEvidenceWitness } from "../../../core/src/workflows/gate-evidence-witness.js";
import { IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX } from "../../../engine/src/merge/pre-merge-gate-reseed.js";
import { createPgExtensionHarness } from "./pg-extension-harness.js";

// `runTaskRetry` resolves its store via resolveProject() (commands/task.ts →
// project-context.ts), a separate cache from the extension store the harness
// injects. Redirect resolveProject to the harness PG store so the command path
// and the seeded task share one isolated PostgreSQL database.
const resolveProjectMock = vi.hoisted(() => vi.fn());
const closeProjectStoreMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../project-context.js", () => ({
  resolveProject: resolveProjectMock,
  // FNXC:CliTests 2026-07-16-08:47: FN-8102 keeps command-finally cleanup
  // awaitable while the PG harness retains ownership of the test store lifecycle.
  closeProjectStore: closeProjectStoreMock,
  /*
  FNXC:ProjectRoutingVisibility 2026-09-23-00:12 (RUFU-269): `runTaskRetry` reaches
  `getBoardCommandContext`'s cwd-fallback branch when `resolveProject` has no answer, and that branch now
  wraps its store with the SHARED `project-context.ts` `asLocalProjectContext` (task.ts's private copy is
  gone). A double that omits the export turns the fallback into a call of `undefined`.
  */
  asLocalProjectContext: (store: unknown) => ({
    projectId: process.cwd(),
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    resolvedFrom: "cwd-fallback",
    store,
  }),
}));

import { runTaskRetry } from "../commands/task.js";

const pgTest = pgDescribe;

pgTest("runTaskRetry", () => {
  const h = createPgExtensionHarness("fn-task-retry");

  beforeAll(h.beforeAll);
  beforeEach(async () => {
    await h.beforeEach();
    resolveProjectMock.mockResolvedValue({
      store: h.store(),
      projectId: h.rootDir(),
      projectPath: h.rootDir(),
      projectName: "test",
      isRegistered: false,
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    resolveProjectMock.mockReset();
    closeProjectStoreMock.mockClear();
    await h.afterEach();
  });
  afterAll(h.afterAll);

  it("retries merge-active missing-worktree session failures by clearing phantom metadata", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "missing worktree merge-active task",
      description: "test",
      column: "todo",
    });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    await store.updateTask(task.id, {
      status: "merging",
      error: "Refusing to start coding agent in missing worktree: /tmp/fusion-missing-worktree",
      worktree: "/tmp/fusion-missing-worktree",
      branch: `fusion/${task.id}`,
      // FNXC:CliTests 2026-08-23-16:14: FN-107 requires branchWriteOrigin provenance on every branch write; this engine-simulated fixture predates that guard.
      branchWriteOrigin: "engine" as const,
      sessionFile: "/tmp/fusion-session.json",
      steps: [{ name: "implemented", status: "done" }, { name: "fix", status: "pending" }],
      worktreeSessionRetryCount: 3,
      mergeRetries: 3,
    });

    await runTaskRetry(task.id);

    const verificationStore = h.store();
    const updated = await verificationStore.getTask(task.id);
    expect(updated.column).toBe("todo");
    expect(updated.status).toBeUndefined();
    expect(updated.error).toBeUndefined();
    expect(updated.worktree).toBeUndefined();
    expect(updated.branch).toBeUndefined();
    expect(updated.sessionFile).toBeUndefined();
    expect(updated.worktreeSessionRetryCount).toBe(0);
    expect(updated.mergeRetries).toBe(0);
    expect(updated.steps?.[0]?.status).toBe("done");
  });

  it("rejects unrelated merge-active tasks without the missing-worktree signature", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "ordinary merge", description: "test", column: "todo" });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    await store.updateTask(task.id, {
      status: "merging",
      error: "ordinary merge still running",
      steps: [{ name: "implemented", status: "done" }],
    });

    await expect(runTaskRetry(task.id)).rejects.toThrow(/not in a retryable state/);
  });

  it("clears the deadlock auto-pause when retrying a failed task", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "deadlock-paused task",
      description: "test",
      column: "todo",
    });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    await store.updateTask(task.id, {
      status: "failed",
      error: "merge deadlock",
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      steps: [{ name: "implemented", status: "done" }],
      mergeRetries: 4,
    });

    await runTaskRetry(task.id);

    const updated = await store.getTask(task.id);
    expect(updated.column).toBe("todo");
    expect(updated.status).toBeFalsy();
    expect(updated.error).toBeFalsy();
    expect(updated.paused).toBeFalsy();
    expect(updated.pausedReason).toBeFalsy();
    expect(updated.mergeRetries).toBe(0);
  });

  /*
  FNXC:NoVerdictReviewRecovery 2026-11-23-01:57 (RUFU-769, the second surface, the second wrong answer):
  The card above and this one differ by exactly one thing - a required pre-merge gate row that died with no
  verdict - and that row is why this command must not touch the card. Before the widening, `isDeadlockAutoPauseRecovery`
  called this shape EXECUTION recovery and rebound it to the hold lane (the case above proves that branch is
  live), while `fn_task_retry` called the same row a merge retry and reset it in place: one card, two
  destructive answers, and the failed gate row - the actual merge blocker - survived both. The command now
  throws before its first write, so neither story gets told.
  */
  it("refuses a deadlock-parked review card whose only gate evidence is a verdict-less failure, writing nothing", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "parked no-verdict review card",
      description: "test",
      column: "todo",
    });
    await store.updateTask(task.id, {
      steps: [{ name: "implemented", status: "done" }],
      enabledWorkflowSteps: ["code-review"],
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        findings: [{ id: "rufu-769-verdictless-gate", severity: "critical" }],
      }],
    });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    const parkedError = `${IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX}code-review has been failing without a verdict for 3 consecutive runs`;
    await store.updateTask(task.id, {
      status: "failed",
      error: parkedError,
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      mergeRetries: 4,
    });
    store.taskCache.delete(task.id);

    /* Prove the fixture first: this is the shape the execution branch used to rebind, so a seed that
       failed to reach the review lane would make the refusal below pass for the wrong reason. */
    const seeded = await store.getTask(task.id);
    expect(seeded.column).toBe("in-review");
    expect(seeded.status).toBe("failed");
    expect(seeded.pausedReason).toBe("in-review-stall-deadlock");
    expect(seeded.workflowStepResults?.[0]?.verdict).toBeUndefined();

    await expect(runTaskRetry(task.id)).rejects.toThrow(/has a failed review with no verdict/);

    const after = await store.getTask(task.id);
    // NOT the hold lane: the pre-fix execution branch moved exactly this card to `todo`.
    expect(after.column).toBe("in-review");
    expect(after.status).toBe("failed");
    expect(after.error).toBe(parkedError);
    expect(after.paused).toBeTruthy();
    expect(after.pausedReason).toBe("in-review-stall-deadlock");
    expect(after.mergeRetries).toBe(4);
    expect(after.workflowStepResults).toEqual(seeded.workflowStepResults);
    const log = (after.log ?? []) as Array<{ action?: string }>;
    expect(log.some((entry) => entry.action?.includes("Retry requested"))).toBe(false);
  });

  /*
  FNXC:TriageStuckKill 2026-11-11-02:25 (RUFU-562):
  The CLI half of "Retry releases the exhaustion park", measured against the real command path and a real
  PostgreSQL row rather than the patch builder alone. The 21 cards that produced this task sat in the planning
  lane carrying `STUCK_LOOP_EXHAUSTED: ... 6/6 times without planning completion`, and `fn task retry` was
  already accepting them: the park sets `status: "failed"`, so it passed the retry gate and `stuckKillCount`
  went to zero. What survived was `paused: true` with `pausedReason: stuck-loop-exhausted-manual-intervention-required`,
  and triage's `couldBeCandidate` refuses any paused card — so the command reported success and the card never
  planned again. That is the pre-fix behavior this case would have caught, and it is why the assertion covers
  BOTH halves plus the planning-pending status that lets triage pick the card up.

  Deliberately NOT asserted here: `pausedByAgentId`. `buildAutoPauseClearPatch` clears the pause and its reason
  and leaves the "who paused" attribution to `pauseTask(id, false)`, which this branch never calls — the same
  shape the three already-listed park reasons have had, so asserting it here would demand more of the shared
  guard than this change set out to give it.
  */
  it("releases the stuck-loop exhaustion park and zeroes its kill budget", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "planning card killed six times",
      description: "Build the thing",
      column: "todo",
    });
    await store.updateTask(task.id, {
      status: "failed",
      error: "STUCK_LOOP_EXHAUSTED: triage stuck detector killed the task 6/6 times without planning completion",
      paused: true,
      pausedReason: "stuck-loop-exhausted-manual-intervention-required",
      pausedByAgentId: "triage",
      stuckKillCount: 6,
    });

    await runTaskRetry(task.id);

    const updated = await store.getTask(task.id);
    // Still in a planning lane — the retry must not push a never-planned card into execution.
    expect(["todo", "hold"]).toContain(updated.column);
    expect(updated.paused).toBeFalsy();
    expect(updated.pausedReason).toBeFalsy();
    expect(updated.stuckKillCount).toBe(0);
    // A null status is planning-pending: the state triage plans from, not a failure it refuses.
    expect(updated.status).toBeFalsy();
    expect(updated.error).toBeFalsy();
  });

  /*
  FNXC:TriageStuckKill 2026-11-11-03:20 (RUFU-562):
  The limit of the widening, at the surface an operator actually types into. An operator who paused the card
  themselves stays authoritative over the engine's automatic park lift.

  Seeded through `pauseTask`, not `updateTask`: the store's field writer cannot write `userPaused` (named in
  `task-column-restart.ts`), so an `updateTask({ userPaused: true })` seed silently produces a row with no
  operator hold at all — measured when this case first ran and the guard correctly lifted the pause it was
  supposed to refuse. `pauseTask` is the seam that owns the flag.
  */
  it("does not lift an explicit operator pause while retrying a stuck-loop card", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "operator-held card",
      description: "Build the thing",
      column: "todo",
    });
    await store.updateTask(task.id, {
      status: "failed",
      error: "STUCK_LOOP_EXHAUSTED: triage stuck detector killed the task 6/6 times",
      stuckKillCount: 6,
    });
    await store.pauseTask(task.id, true, undefined, {
      userPaused: true,
      pausedReason: "stuck-loop-exhausted-manual-intervention-required",
    });

    await runTaskRetry(task.id);

    const updated = await store.getTask(task.id);
    expect(updated.userPaused).toBe(true);
    // The kill budget is still zeroed (the operator asked for a retry), but the hold survives it.
    expect(updated.stuckKillCount).toBe(0);
    expect(updated.paused).toBeTruthy();
  });

  /*
  FNXC:StrandedGateRetry 2026-10-13-04:40 (STAS-299 req 4 + Invariant C):
  The STAS-281 card at the CLI. Before this, `fn task retry FN-XXXX` on a card stranded by self-heal's
  FN-8492 orphan flip answered either "not in a retryable state" (the card carries no `failed`
  status — its failure is a step row) or, if the card had been re-stamped `failed`, ran the generic
  fallthrough below the stranded branch: that clears `worktree`, `branch`, `baseBranch` and
  `baseCommitSha`, i.e. it discards the branch and the approved plan to re-run a review session that
  was never asked to be re-planned. These two cases pin both halves: the shape that used to be
  refused is now retryable, and retrying it keeps the work.
  */
  const verdictlessPlanGateRow = {
    workflowStepId: "plan-review",
    workflowStepName: "Plan Review",
    phase: "pre-merge" as const,
    source: "optional-group" as const,
    status: "failed" as const,
    reviewKind: "plan" as const,
    startedAt: "2026-09-24T00:16:39.000Z",
    output: "Pending step result had no live session or lease; marked failed by self-healing (FN-8492).",
  };

  async function seedStrandedCard(store: ReturnType<typeof h.store>, status: "failed" | null) {
    const task = await store.createTask({
      title: "plan-review stranded in the hold lane",
      description: "test",
      column: "todo",
    });
    await store.updateTask(task.id, {
      status,
      error: status === "failed" ? "1 workflow step result(s) marked failed by self-healing (FN-8492)" : null,
      approvedPlanFingerprint: "7a73aaff",
      steps: [
        { name: "Preflight", status: "done" },
        { name: "Await the plan-review verdict", status: "pending" },
      ],
      currentStep: 1,
      worktree: "/tmp/fusion-stranded-worktree",
      branch: `fusion/${task.id}`,
      // FNXC:CliTests 2026-08-23-16:14: branch writes need provenance; this fixture simulates an engine-written branch.
      branchWriteOrigin: "engine" as const,
      baseBranch: "main",
      baseCommitSha: "0123456789abcdef0123456789abcdef01234567",
      workflowStepResults: [verdictlessPlanGateRow],
    });
    return task;
  }

  it("discharges a hold-lane verdict-less plan gate in place, keeping the approved plan and worktree", async () => {
    const store = h.store();
    const task = await seedStrandedCard(store, "failed");

    await runTaskRetry(task.id);

    const updated = await store.getTask(task.id);
    // The card is not re-queued anywhere: it already sat in the lane a re-queue would target.
    expect(updated.column).toBe("todo");
    expect(updated.status).toBeFalsy();
    expect(updated.error).toBeFalsy();
    // The gate row is discharged, which is what lets Plan Review re-run as a `missing` gate.
    expect(updated.workflowStepResults ?? []).toEqual([]);
    // Invariant C: nothing that constitutes the approved work is touched.
    expect(updated.approvedPlanFingerprint).toBe("7a73aaff");
    expect(updated.steps?.map((step) => step.status)).toEqual(["done", "pending"]);
    expect(updated.currentStep).toBe(1);
    expect(updated.worktree).toBe("/tmp/fusion-stranded-worktree");
    expect(updated.branch).toBe(`fusion/${task.id}`);
    expect(updated.baseBranch).toBe("main");
    expect(updated.baseCommitSha).toBe("0123456789abcdef0123456789abcdef01234567");
    const log = (updated.log ?? []) as Array<{ action?: string }>;
    expect(log.some((entry) => entry.action?.includes("gate row(s) discharged in todo"))).toBe(true);
  });

  it("reaches the stranded cards self-heal parked before the lifecycle fix, which carried no status", async () => {
    const store = h.store();
    /* Every card stranded by this defect BEFORE the fix has this shape: hold lane, approved plan,
       failed gate row, and no card-level failure at all. Those operators had no escape hatch, which
       is what made STAS-281 stall for 2.2 days with nobody owning it. */
    const task = await seedStrandedCard(store, null);

    await runTaskRetry(task.id);

    const updated = await store.getTask(task.id);
    expect(updated.column).toBe("todo");
    expect(updated.workflowStepResults ?? []).toEqual([]);
    expect(updated.approvedPlanFingerprint).toBe("7a73aaff");
    expect(updated.worktree).toBe("/tmp/fusion-stranded-worktree");
  });

  /*
  FNXC:PlanningStrandedRetry 2026-11-10-15:40 (RUFU-575, CLI surface of four):
  The two cards that motivated this task, seeded as found on the saneca board: SANE-282 sat `queued` in
  its planning lane and SANE-524 `needs-replan`, both carrying the spec-run terminal error, and both were
  answered here with "is not in a retryable state (status: ...)". `fn task retry` is the operator's only
  immediate lever, so an exhausted provider episode ended the card's life. Each case states its own data
  state, and the two controls below pin that the admission is a class and not a widening - the card this
  very task logged as capacity-throttled must STILL be refused.
  */
  const SPEC_TIMEOUT_ERROR = "Specification failed after 3 transient errors: Request timed out.";
  const SPEC_BODY = "# Task: Repair the lockfile drift\n\n## Steps\n\n- [ ] Step 0: Preflight\n- [ ] Step 1: Reproduce\n";
  /*
  FNXC:PlanningStrandedRetry 2026-11-10-23:58 (RUFU-575):
  The bootstrap seed body a card holds before any planner ran. It is a fixture, not a predicate: the
  residue of a provider timeout is legitimately a missing OR a seed-only PROMPT.md, so admission must
  accept all three states. A gate on seed-ness (`isUnplannedSeedPrompt`) or on the file existing would
  refuse exactly the reported card while every other test stayed green.
  */
  const SEED_ONLY_BODY = "## Original Description\n\nA card whose specification failed with transient provider errors.\n";
  const promptPathOf = (taskId: string) => join(h.rootDir(), ".fusion", "tasks", taskId, "PROMPT.md");

  async function seedPlanningStrandedCard(
    store: ReturnType<typeof h.store>,
    over: { status: "queued" | "needs-replan"; error: string | null; recoveryDisposition?: "escalated-reseed" | "escalated-execution-reseed"; specBody?: string | null },
  ) {
    const task = await store.createTask({
      title: "specification timed out in the planning lane",
      description: "test",
      column: "todo",
    });
    /*
    The specification is the FILE, not a row column — the board's destructive branch removes
    `.fusion/tasks/<id>/PROMPT.md` from disk. So the seed writes a real plan there and the assertion
    below reads it back: "the Retry preserved the specification" is only evidence where the
    specification actually lives.
    */
    const promptPath = join(h.rootDir(), ".fusion", "tasks", task.id, "PROMPT.md");
    await mkdir(join(h.rootDir(), ".fusion", "tasks", task.id), { recursive: true });
    /*
    FNXC:PlanningStrandedRetry 2026-11-11-23:16 (RUFU-575, Step 5 against a real PostgreSQL):
    `specBody: null` has to REMOVE the file, not merely skip writing it. `createTask` publishes a
    bootstrap prompt to `.fusion/tasks/<id>/PROMPT.md` as it creates the row (task-creation.ts's
    `buildBootstrapPrompt` + `writePromptFileAtomic`), so a seed that only omitted its own write left a
    seed body on disk and silently turned F4 into F5 - the fixture would have asserted "still absent"
    against a file its own setup had written. Deleting it models the residue a provider timeout actually
    leaves and keeps the assertion measuring the retry instead of the seed.
    */
    if (over.specBody === null) {
      await rm(promptPath, { force: true });
      expect(existsSync(promptPath)).toBe(false);
    } else {
      await writeFile(promptPath, over.specBody ?? SPEC_BODY, "utf-8");
    }
    await store.updateTask(task.id, {
      status: over.status,
      error: over.error,
      recoveryDisposition: over.recoveryDisposition,
      steps: [{ name: "Preflight", status: "pending" }],
      currentStep: 0,
      /* A real `TaskPlanningFailureState` shape (`lifecycleLockTransport` is one of its named markers),
         so the fixture states the intent the patch must clear rather than inventing a key. */
      planningFailure: {
        lifecycleLockTransport: {
          message: "Request timed out.",
          at: new Date(Date.now() - 86_400_000).toISOString(),
          attempt: 3,
        },
      },
      recoveryRetryCount: 3,
      nextRecoveryAt: new Date(Date.now() - 86_400_000).toISOString(),
      mergeRetries: 2,
      worktree: "/tmp/fusion-rufu-575-worktree",
      branch: `fusion/${task.id}`,
      // FNXC:CliTests 2026-08-23-16:14: branch writes need provenance; this fixture simulates an engine-written branch.
      branchWriteOrigin: "engine" as const,
      baseBranch: "main",
      baseCommitSha: "0123456789abcdef0123456789abcdef01234567",
    });
    return task;
  }

  it.each([
    { label: "SANE-282 (`queued`)", status: "queued" as const, error: SPEC_TIMEOUT_ERROR },
    { label: "SANE-524 (`needs-replan`)", status: "needs-replan" as const, error: SPEC_TIMEOUT_ERROR },
    { label: "post-FN-9512 (`queued`, no error, escalated-reseed)", status: "queued" as const, error: null, recoveryDisposition: "escalated-reseed" as const },
  ])("retries the stranded planning card from $label by re-arming planning in place", async (shape) => {
    const store = h.store();
    const task = await seedPlanningStrandedCard(store, shape);

    await runTaskRetry(task.id);

    const updated = await store.getTask(task.id);
    /* The re-arm: `needs-replan` is the request triage's todo rediscovery already honours, so the planner
       runs the specification again. The stale error and the planning bookkeeping that would make the
       next planner turn skip or re-park the card are gone. */
    expect(updated.status).toBe("needs-replan");
    expect(updated.error ?? null).toBeNull();
    expect(updated.planningFailure ?? null).toBeNull();
    expect(updated.recoveryDisposition ?? null).toBeNull();
    expect(updated.recoveryRetryCount ?? null).toBeNull();
    expect(updated.mergeRetries).toBe(0);
    /* Invariant C, the half this task is about: the card did not move and it kept everything that
       constitutes its work. Deleting the specification is what the BOARD used to do to this row. */
    expect(updated.column).toBe("todo");
    expect(await readFile(promptPathOf(task.id), "utf-8")).toBe(SPEC_BODY);
    expect(updated.steps?.map((step) => step.status)).toEqual(["pending"]);
    expect(updated.currentStep).toBe(0);
    expect(updated.worktree).toBe("/tmp/fusion-rufu-575-worktree");
    expect(updated.branch).toBe(`fusion/${task.id}`);
    expect(updated.baseBranch).toBe("main");
    expect(updated.baseCommitSha).toBe("0123456789abcdef0123456789abcdef01234567");
    const log = (updated.log ?? []) as Array<{ action?: string }>;
    expect(log.some((entry) => entry.action?.includes("planning run exhausted in todo"))).toBe(true);
  });

  /*
  FNXC:PlanningStrandedRetry 2026-11-10-23:58 (RUFU-575):
  F4 (no `PROMPT.md` at all) and F5 (seed-only body) of `## Symptom Verification`, on the same row the
  operator actually had. The whole point of the row-only classification is that these three bodies buy
  the SAME verdict: a provider timeout usually leaves no usable spec, so a surface that asked the file
  would answer `is not in a retryable state` to exactly the card this task exists to recover. The CLI
  never writes or deletes the spec, so the assertion here is that it never starts to: the byte state of
  the residue is unchanged, absent included.
  */
  it.each([
    { label: "a real plan body (F1-F3's spec state)", specBody: SPEC_BODY as string | null },
    { label: "no PROMPT.md at all (F4, the normal residue of a spec timeout)", specBody: null as string | null },
    { label: "only the bootstrap seed body (F5)", specBody: SEED_ONLY_BODY as string | null },
  ])("re-arms the stranded planning card whose specification state is $label", async ({ specBody }) => {
    const store = h.store();
    const task = await seedPlanningStrandedCard(store, { status: "queued", error: SPEC_TIMEOUT_ERROR, specBody });

    await runTaskRetry(task.id);

    const updated = await store.getTask(task.id);
    expect(updated.status).toBe("needs-replan");
    expect(updated.error ?? null).toBeNull();
    expect(updated.column).toBe("todo");
    if (specBody === null) {
      // The retry must not invent a specification either: the next planner pass owns that file.
      expect(existsSync(promptPathOf(task.id))).toBe(false);
    } else {
      expect(await readFile(promptPathOf(task.id), "utf-8")).toBe(specBody);
    }
  });

  it("still refuses a legitimately throttled queued card, which carries no planning-exhaustion evidence", async () => {
    const store = h.store();
    /* This task's own card logged exactly this line while waiting for a WIP slot: `queued` with
       maxConcurrent 12/12. It is progressing, the scheduler owns it, and admitting it would be the
       global reclassification of every queued card that this task forbids. */
    const task = await store.createTask({ title: "waiting for a slot", description: "test", column: "todo" });
    await store.updateTask(task.id, {
      status: "queued",
      error: "maxConcurrent capacity exhausted: used=12/12",
      steps: [{ name: "Preflight", status: "pending" }],
    });

    await expect(runTaskRetry(task.id)).rejects.toThrow(/not in a retryable state \(status: queued\)/);

    const updated = await store.getTask(task.id);
    expect(updated.status).toBe("queued");
    expect(updated.error).toBe("maxConcurrent capacity exhausted: used=12/12");
  });

  /*
  FNXC:ReseedLaneDiscriminator 2026-11-12-15:06 (RUFU-575 code review P0):
  The row an EXECUTION reseed leaves behind, in the same lane and with the same waiting status as the
  accepted post-FN-9512 planning row above. Before the lane split these two rows were byte-identical to
  every field this verb reads, so the verb re-armed a card whose spec, steps and worktree were intact onto
  a fresh planning pass. The refusal must name the real status, and the row must come back untouched.
  */
  it("refuses an execution-reseeded card the scheduler queued, and changes nothing on it", async () => {
    const store = h.store();
    const task = await seedPlanningStrandedCard(store, { status: "queued", error: SPEC_TIMEOUT_ERROR });
    // The executor's exhausted-retry reseed patch, then the scheduler's capacity stamp — the real sequence.
    await store.updateTask(task.id, {
      status: null,
      error: null,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      recoveryDisposition: "escalated-execution-reseed",
    });
    await store.updateTask(task.id, { status: "queued" });

    await expect(runTaskRetry(task.id)).rejects.toThrow(/not in a retryable state \(status: queued\)/);

    const updated = await store.getTask(task.id);
    expect(updated.status).toBe("queued");
    expect(updated.recoveryDisposition).toBe("escalated-execution-reseed");
    expect(updated.steps?.map((step) => step.status)).toEqual(["pending"]);
    expect(updated.column).toBe("todo");
    expect(await readFile(promptPathOf(task.id), "utf-8")).toBe(SPEC_BODY);
  });

  /*
  FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4, RUFU-472 / RUFU-474):
  The reported card, driven through the real command path against a real PostgreSQL row. Its work had landed,
  `code-review` still stood APPROVE, and the only blocker left was a post-merge gate that refused to report
  (`ci-repository-unresolved`) — a gate this Retry cannot re-run. The operator's remedy was an audited waiver;
  the command they reached for instead moved the card to the hold lane, whose reopen hook wipes
  `workflowStepResults` whole, so the APPROVE died with it and the blocker stayed. The refusal has to arrive
  BEFORE the move and say who can clear the card, and the worktree/branch metadata must survive being refused.

  The paired case below is what keeps this narrow: the same card whose post-merge gate DID report an approval
  offers no waiver, so Retry remains the legitimate remedy and the wipe it performs is the one the replay
  re-earns. Asserting only the refusal would let an over-broad classifier ship as green.
  */
  it("refuses a Retry that would erase the approval a waiver-only blocker still needs", async () => {
    const store = h.store();
    const heldWorktree = ["/tmp", "fusion-refused-retry-worktree"].join("/");
    const task = await store.createTask({
      title: "landed but held by a never-reporting post-merge gate",
      description: "test",
      column: "todo",
    });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    await store.updateTask(task.id, {
      status: "failed",
      error: "Required post-merge gate did not run: post-merge-verification",
      mergeDetails: { mergeConfirmed: true, commitSha: "0123456789abcdef" },
      enabledWorkflowSteps: ["code-review", "post-merge-verification"],
      workflowStepResults: [
        {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-14T10:00:00.000Z",
        },
        {
          workflowStepId: "post-merge-verification",
          workflowStepName: "Post-merge Verification",
          status: "skipped",
          phase: "post-merge",
          notRunReason: "ci-repository-unresolved",
          completedAt: "2026-11-14T10:05:00.000Z",
        },
      ],
      steps: [{ name: "implemented", status: "done" }],
      worktree: heldWorktree,
      branch: `fusion/${task.id}`,
      // FNXC:CliTests 2026-08-23-16:14: FN-107 branch-write provenance, as every engine-simulated seed here carries it.
      branchWriteOrigin: "engine" as const,
    });

    await expect(runTaskRetry(task.id)).rejects.toThrow(/Retry is refused here/);

    const after = await store.getTask(task.id);
    expect(after.column).toBe("in-review");
    expect(after.status).toBe("failed");
    const approval = (after.workflowStepResults ?? []).find((row) => row.workflowStepId === "code-review");
    expect(approval?.status).toBe("passed");
    expect(approval?.verdict).toBe("APPROVE");
    /* A refusal must cost the card nothing: the worktree and branch are what a later waiver merges from. */
    expect(after.worktree).toBe(heldWorktree);
    expect(after.branch).toBe(`fusion/${task.id}`);
  });

  it("still retries the same card once its post-merge gate has actually reported an approval", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "landed, every gate reported",
      description: "test",
      column: "todo",
    });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    await store.updateTask(task.id, {
      status: "failed",
      error: "merge finalization failed",
      mergeDetails: { mergeConfirmed: true, commitSha: "0123456789abcdef" },
      enabledWorkflowSteps: ["code-review", "post-merge-verification"],
      workflowStepResults: [
        {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-14T10:00:00.000Z",
        },
        {
          workflowStepId: "post-merge-verification",
          workflowStepName: "Post-merge Verification",
          status: "passed",
          verdict: "APPROVE",
          phase: "post-merge",
          completedAt: "2026-11-14T10:05:00.000Z",
        },
      ],
      steps: [{ name: "implemented", status: "done" }],
    });

    await runTaskRetry(task.id);

    const after = await store.getTask(task.id);
    expect(after.status ?? null).toBeNull();
    expect(after.error ?? null).toBeNull();
    /*
    FNXC:ApprovalDestroyingRetry 2026-11-14-04:45 (RUFU-599 Step 8):
    What this case owns is the DECISION, not the aftermath shape. A carrier that genuinely reported an
    approval owes no waiver, so the door must open — the refusal is for the shape where the approval is the
    only thing standing between the card and its deliverable. The cleared status/error is the observable
    grant; where the card then RESTS and whether the reported rows survive the bounce are the store's
    reopen policy by role (a landed review-lane card keeps its lane and its evidence, and this whole file
    runs against a real PostgreSQL store), which `reopen-semantics-by-role.test.ts` owns. Asserting either
    here pinned one store's shape onto a decision test.
    */
  });

  it("leaves a failed card in the review lane on its existing rebound path rather than re-arming planning", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "implementation failed", description: "test", column: "todo" });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    await store.updateTask(task.id, {
      status: "failed",
      error: "executor exhausted its retries",
      steps: [{ name: "implemented", status: "done" }, { name: "verify", status: "pending" }],
    });

    await runTaskRetry(task.id);

    /* Review owns its recovery: the class refuses this card on the COLUMN, so the pre-existing
       in-review execution-failure path still runs - rebound to the hold lane with a cleared status,
       NOT stamped `needs-replan`. Sentinelling the value the planning class would have written is the
       point: if the class ever grew a column-blind leg, this card would be sent back to planning. */
    const updated = await store.getTask(task.id);
    expect(updated.column).toBe("todo");
    expect(updated.status ?? null).toBeNull();
    expect(updated.steps?.map((step) => step.status)).toEqual(["done", "pending"]);
  });

  /*
  FNXC:ReviewEvidenceRetry 2026-12-12-18:35 (RUFU-979 Symptom Verification, CLI surface):
  The measured RUFU-379 shape driven through the real command path against a real PostgreSQL row: before
  this card the command's `isDeadlockAutoPauseRecovery` leg moved exactly this card to the hold lane, whose
  reopen hook wiped both APPROVE rows, flipped the steps back to pending, and cleared branch/worktree.
  The invariant asserted here is the PAIR: the approvals survive byte-identical AND the card never moves.
  */
  it("preserves both APPROVE rows in place for the measured RUFU-379 shape", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "review-evidence preserved",
      description: "test",
      column: "todo",
    });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    await store.updateTask(task.id, {
      status: "failed",
      error: "merge retries exhausted",
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      mergeRetries: 3,
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "plan-review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-12T02:53:19.641Z",
        },
        {
          workflowStepId: "code-review",
          workflowStepName: "code-review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-12T05:10:07.503Z",
        },
      ],
      steps: [{ name: "implemented", status: "done" }],
      branch: `fusion/${task.id}`,
      branchWriteOrigin: "engine" as const,
    });
    store.taskCache.delete(task.id);

    const seeded = await store.getTask(task.id);
    expect(seeded.column).toBe("in-review");
    expect(seeded.status).toBe("failed");
    const seededRows = seeded.workflowStepResults;
    const moveTaskSpy = vi.spyOn(store, "moveTask");

    await runTaskRetry(task.id);

    const after = await store.getTask(task.id);
    // The move is gone: the card keeps its lane, its rows, its steps.
    expect(moveTaskSpy).not.toHaveBeenCalled();
    expect(after.column).toBe("in-review");
    expect(after.workflowStepResults).toEqual(seededRows);
    expect(after.steps?.map((step) => step.status)).toEqual(["done"]);
    // The park is gone and the merge-retry counters were reset by the same write.
    expect(after.status ?? null).toBeNull();
    expect(after.error ?? null).toBeNull();
    expect(after.paused).toBeFalsy();
    expect(after.pausedReason).toBeFalsy();
    expect(after.mergeRetries).toBe(0);
    const log = (after.log ?? []) as Array<{ action?: string }>;
    expect(log.some((entry) => entry.action?.includes("review-evidence preserved"))).toBe(true);
  });

  it("refuses an approving card held by a non-liftable pause with the fixed code and zero lifecycle writes", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "approving card under a non-liftable pause",
      description: "test",
      column: "todo",
    });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    await store.updateTask(task.id, {
      status: "failed",
      error: "merge retries exhausted",
      paused: true,
      // A pause reason OUTSIDE the buildAutoPauseClearPatch allow-list: the engine may not lift it, so
      // the park is non-liftable. (An explicit `userPaused` review-lane hold never reaches this surface's
      // guard at all: `pauseTask` stamps `status: "paused"` on review-lane cards and the status gate above
      // refuses the shape first - measured 2026-12-12 while authoring this case.)
      pausedReason: "merge-publish-hold",
      mergeRetries: 3,
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "plan-review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-12T02:53:19.641Z",
        },
        {
          workflowStepId: "code-review",
          workflowStepName: "code-review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-12T05:10:07.503Z",
        },
      ],
      steps: [{ name: "implemented", status: "done" }],
    });
    store.taskCache.delete(task.id);

    const seeded = await store.getTask(task.id);
    const seededRows = seeded.workflowStepResults;
    const moveTaskSpy = vi.spyOn(store, "moveTask");
    const updateTaskSpy = vi.spyOn(store, "updateTask");

    await expect(runTaskRetry(task.id)).rejects.toThrow(/review-evidence-park-held/);

    // Zero lifecycle writes: no move, no task update. The only write is the bounded narration History line.
    expect(moveTaskSpy).not.toHaveBeenCalled();
    expect(updateTaskSpy).not.toHaveBeenCalled();
    const after = await store.getTask(task.id);
    expect(after.column).toBe("in-review");
    expect(after.workflowStepResults).toEqual(seededRows);
    expect(after.status).toBe("failed");
    expect(after.paused).toBeTruthy();
    expect(after.pausedReason).toBe("merge-publish-hold");
    expect(after.mergeRetries).toBe(3);
  });

  /*
  FNXC:CliRetryWriteOrder 2026-12-20-08:24 (RUFU-1213):
  The RUFU-928 fixture shapes. A review-lane card parked by the branch-conflict recovery lane
  (`pausedReason: branch-conflict-recovery-exhausted`, an engine-authored reason inside
  `buildAutoPauseClearPatch`'s allow-list) carrying branch/worktree, pending steps and gate rows.
  `withPlanApproval` adds the plan-review APPROVE_WITH_NOTES row — the exact measured RUFU-928
  shape, which RUFU-979's `classifyReviewEvidenceRetry` now answers in place; without it the card
  reaches the command's destructive execution branch, which is where the write-order defect lives
  (measured 2026-12-20 on this tree: move committed, `Retry was superseded...` thrown over it, zero
  History lines, mergeRetries left at 2).
  */
  async function seedParkedReviewCard(store: ReturnType<typeof h.store>, withPlanApproval: boolean) {
    const task = await store.createTask({ title: "RUFU-928 recovery-parked review card", description: "test", column: "todo" });
    await store.moveTask(task.id, "in-progress");
    await store.moveTask(task.id, "in-review");
    await store.updateTask(task.id, {
      status: "failed",
      error: "branch conflict recovery exhausted",
      paused: true,
      pausedReason: "branch-conflict-recovery-exhausted",
      branch: `fusion/${task.id}`,
      branchWriteOrigin: "engine" as const,
      worktree: `/tmp/fusion-${task.id}-worktree`,
      steps: [{ name: "implemented", status: "done" }, { name: "verify", status: "pending" }],
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: [
        ...(withPlanApproval ? [{
          workflowStepId: "plan-review",
          workflowStepName: "Plan Review",
          phase: "pre-merge" as const,
          status: "passed" as const,
          verdict: "APPROVE_WITH_NOTES",
          completedAt: "2026-11-25T00:00:00.000Z",
        }] : []),
        {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          phase: "pre-merge" as const,
          status: "failed" as const,
          verdict: "REVISE",
          findings: [{ id: "rufu-1213-finding", severity: "major" }],
          completedAt: "2026-11-25T00:05:00.000Z",
        },
      ],
      mergeRetries: 2,
      recoveryRetryCount: 4,
      worktreeSessionRetryCount: 3,
      sourceMetadataPatch: {
        branchConflictRecoveryEpisode: { refusalCount: 4 },
        wipAdmissionStall: { stallCount: 2, stallFirstAt: "2026-11-25T00:00:00.000Z" },
      },
    });
    store.taskCache.delete(task.id);
    return task;
  }

  /*
  FNXC:CliRetryWriteOrder 2026-12-20-08:24 (RUFU-1213, Symptom Verification):
  The defect pin. A review-lane card with an engine recovery park, branch/worktree set, pending
  steps and a failed REVISE gate row (no approving row, so RUFU-979's classifiers do not claim it)
  reaches the execution branch. Pre-fix the command moves the card FIRST; the reopen hook clears
  branch/worktree, so the surface's own fence (`buildManualRetryResetPatchIfCurrent`) rejects its
  own reset and the command throws `Retry was superseded...` OVER the committed move — the card
  lands in todo with emptied gate rows, unreset counters and no History line. Post-fix the
  invariant is the two-state one: either a byte-identical refusal, or the move landed WITH the
  command's narration and the reset values stuck. This case asserts state (b) end to end.
  */
  it("pins the RUFU-928 two-state invariant: the recovery-parked review retry moves narrated with its reset stuck", async () => {
    const store = h.store();
    const task = await seedParkedReviewCard(store, false);
    const seeded = await store.getTask(task.id);
    // Fixture proof: the shape must actually carry the evidence the defect destroys.
    expect(seeded.column).toBe("in-review");
    expect(seeded.branch).toBe(`fusion/${task.id}`);
    expect(seeded.workflowStepResults).toHaveLength(1);
    const moveSpy = vi.spyOn(store, "moveTask");

    await runTaskRetry(task.id);

    store.taskCache.delete(task.id);
    const after = await store.getTask(task.id);
    // State (b): the move landed AND the command narrated it AND the reset values stuck.
    expect(moveSpy).toHaveBeenCalled();
    expect(after.column).toBe("todo");
    expect(after.status ?? null).toBeNull();
    expect(after.error ?? null).toBeNull();
    expect(after.paused ?? false).toBeFalsy();
    expect(after.branch ?? null).toBeNull();
    expect(after.worktree ?? null).toBeNull();
    expect(after.mergeRetries).toBe(0);
    expect(after.worktreeSessionRetryCount).toBe(0);
    // The reopen hook clears recoveryRetryCount AFTER the reset zeroed it; both read as zero.
    expect(after.recoveryRetryCount ?? 0).toBe(0);
    expect(after.steps?.map((step) => step.status)).toEqual(["done", "pending"]);
    // The reopen hook discarded the gate rows; the landed RUFU-908 witness records the wipe.
    expect(after.workflowStepResults ?? null).toBeNull();
    const witness = readGateEvidenceWitness(after);
    expect(witness).toBeDefined();
    expect(witness?.movedFrom).toBe("in-review");
    expect(witness?.movedTo).toBe(after.column);
    // The reset's episode clears stuck; the RUFU-393 withheld key is NOT the manual patch's to clear.
    expect(after.sourceMetadata?.branchConflictRecoveryEpisode ?? null).toBeNull();
    expect(after.sourceMetadata?.wipAdmissionStall).toBeDefined();
    // The command's own narration landed after the move.
    const log = (after.log ?? []) as Array<{ action?: string }>;
    expect(log.some((entry) => entry.action?.includes("Retry requested from CLI"))).toBe(true);
  });

  /*
  FNXC:CliRetryWriteOrder 2026-12-20-08:24 (RUFU-1213):
  The exact measured RUFU-928 shape (plan-review APPROVE_WITH_NOTES + code-review failed REVISE).
  RUFU-979 (landed) owns whether a review-lane Retry may move at all while approvals stand; this
  case pins only the write-integrity half of the invariant across that contract: the command must
  never report a supersession over bytes that landed, and whichever honest outcome fires — the
  RUFU-979 in-place clear, a refusal, or a move — the card's state must match the narration.
  */
  it("keeps the exact RUFU-928 shape honest: no supersession error over a committed move", async () => {
    const store = h.store();
    const task = await seedParkedReviewCard(store, true);
    const seeded = await store.getTask(task.id);
    expect(seeded.workflowStepResults).toHaveLength(2);
    const moveSpy = vi.spyOn(store, "moveTask");

    let thrown: Error | null = null;
    try {
      await runTaskRetry(task.id);
    } catch (error) {
      thrown = error as Error;
    }

    store.taskCache.delete(task.id);
    const after = await store.getTask(task.id);
    // The command must never report a supersession over bytes that landed.
    expect(thrown === null || !/superseded/.test(thrown.message)).toBe(true);
    const log = (after.log ?? []) as Array<{ action?: string }>;
    const narrated = log.some((entry) => entry.action?.includes("Retry requested") || entry.action?.includes("Retry refused"));
    if (moveSpy.mock.calls.length > 0) {
      // State (b): moved AND narrated.
      expect(narrated).toBe(true);
    } else {
      // Not moved: the lane and every gate row survived byte-identical (the RUFU-979 in-place shape).
      expect(after.column).toBe("in-review");
      expect(after.workflowStepResults).toEqual(seeded.workflowStepResults);
    }
  });

  /*
  FNXC:CliRetryWriteOrder 2026-12-20-08:24 (RUFU-1213, Symptom Verification case 2):
  A concurrent lifecycle writer changes the branch after the command captured its snapshot. The
  fenced reset must then reject — and because the reset is the FIRST lifecycle write in the
  canonical order, the rejection writes zero lifecycle bytes: no move, no gate-row wipe, no
  narration. Pre-fix the move runs first and commits, so this case is red against the defect.
  The injected branch write is the concurrent writer's own; the assertions name everything else.
  */
  it("writes zero lifecycle bytes when a concurrent writer invalidates the fence before the reset", async () => {
    const store = h.store();
    const task = await seedParkedReviewCard(store, false);
    const seeded = await store.getTask(task.id);
    const concurrentBranch = `fusion/concurrent-writer-${task.id}`;
    const originalAtomic = store.updateTaskAtomic.bind(store);
    const originalUpdate = store.updateTask.bind(store);
    let injected = false;
    vi.spyOn(store, "updateTaskAtomic").mockImplementation((async (id: string, fn: (live: never) => unknown) => {
      if (!injected) {
        injected = true;
        // Simulate a concurrent lifecycle writer changing the branch after the command's snapshot.
        await originalUpdate(id, { branch: concurrentBranch, branchWriteOrigin: "engine" as const });
      }
      return originalAtomic(id, fn);
    }) as never);
    const moveSpy = vi.spyOn(store, "moveTask");

    await expect(runTaskRetry(task.id)).rejects.toThrow(/superseded/);

    expect(injected).toBe(true);
    expect(moveSpy).not.toHaveBeenCalled();
    store.taskCache.delete(task.id);
    const after = await store.getTask(task.id);
    expect(after.column).toBe("in-review");
    expect(after.workflowStepResults).toEqual(seeded.workflowStepResults);
    expect(after.branch).toBe(concurrentBranch);
    const log = (after.log ?? []) as Array<{ action?: string }>;
    expect(log.some((entry) => entry.action?.includes("Retry requested"))).toBe(false);
  });

  /*
  FNXC:CliRetryWriteOrder 2026-12-20-08:24 (RUFU-1213, Symptom Verification case 3):
  The fenced reset commits, then the move fails. The command must not throw the supersession
  sentence over landed bytes: it names what landed (the reset) and what did not (the move), writes
  one History line naming the partial application, and reports the partial application honestly.
  Pre-fix the move is the first write, so nothing has landed when it fails and this case is red.
  */
  it("narrates and honestly reports a partial application when the move fails after the fenced reset landed", async () => {
    const store = h.store();
    const task = await seedParkedReviewCard(store, false);
    vi.spyOn(store, "moveTask").mockRejectedValue(new Error("injected move failure"));

    await expect(runTaskRetry(task.id)).rejects.toThrow(/partially applied/);

    store.taskCache.delete(task.id);
    const after = await store.getTask(task.id);
    // The fenced reset landed before the move failed: the failure state and counters are cleared,
    // and the card never left its lane.
    expect(after.column).toBe("in-review");
    expect(after.status ?? null).toBeNull();
    expect(after.error ?? null).toBeNull();
    expect(after.mergeRetries).toBe(0);
    // The card's History names the partial application.
    const log = (after.log ?? []) as Array<{ action?: string }>;
    expect(log.some((entry) => entry.action?.includes("fenced reset had already landed"))).toBe(true);
  });
});

/*
FNXC:CliRetryWriteOrder 2026-12-20-08:24 (RUFU-1213):
Non-PG unit lane for the write order: a recording fake TaskStore captures the call sequence of
`runTaskRetry`'s destructive branches and proves the fenced reset is observed BEFORE `moveTask`
and the `logEntry` narration AFTER it. The fake's `moveTask` simulates the reopen hooks
(`applyReopenFieldClears` / `applyResetOnEntryEffects`) by clearing branch, worktree, gate rows and
transient failure state, so a move-first regression makes the command's own fence
(`buildManualRetryResetPatchIfCurrent`) reject its reset and the ordering assertion fails — the
test has teeth without PostgreSQL, which matters because the pg lane self-skips when the shared
test database is unreachable.
*/
describe("runTaskRetry write order (recording fake store)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resolveProjectMock.mockReset();
    closeProjectStoreMock.mockClear();
  });

  function makeRecordingStore(initial: Record<string, unknown>) {
    let state: Record<string, unknown> = { ...initial };
    const calls: string[] = [];
    let stateAtMove: Record<string, unknown> | null = null;
    const applyPatch = (patch: Record<string, unknown>) => {
      const { sourceMetadataPatch, ...rest } = patch;
      const next: Record<string, unknown> = { ...state, ...rest };
      if (sourceMetadataPatch && typeof sourceMetadataPatch === "object") {
        const sm: Record<string, unknown> = { ...((state.sourceMetadata as Record<string, unknown>) ?? {}) };
        for (const [key, value] of Object.entries(sourceMetadataPatch as Record<string, unknown>)) {
          if (value === null) delete sm[key];
          else sm[key] = value;
        }
        next.sourceMetadata = sm;
      }
      state = next;
    };
    const store = {
      getTask: async () => ({ ...state }),
      getSettings: async () => ({}),
      resetTerminalFailureAutoRecoveryBudget: async () => {},
      updateTaskAtomic: async (_id: string, fn: (live: Record<string, unknown>) => unknown) => {
        const patch = await fn(state);
        calls.push(patch ? "updateTaskAtomic:applied" : "updateTaskAtomic:skipped");
        if (patch) applyPatch(patch as Record<string, unknown>);
        return { ...state };
      },
      moveTask: async (_id: string, toColumn: string) => {
        calls.push("moveTask");
        stateAtMove = { ...state };
        // Simulate the reopen hooks the real move seam runs on a live-work -> planning crossing.
        state = {
          ...state,
          column: toColumn,
          branch: undefined,
          worktree: undefined,
          workflowStepResults: undefined,
          status: undefined,
          error: undefined,
          paused: undefined,
          recoveryRetryCount: undefined,
        };
        return { ...state };
      },
      logEntry: async (_id: string, action: string) => {
        calls.push(`logEntry:${action}`);
        return null;
      },
    };
    resolveProjectMock.mockResolvedValue({
      store,
      projectId: "fake-root",
      projectPath: "/tmp/fake-root",
      projectName: "fake",
      isRegistered: false,
    });
    return {
      calls,
      getState: () => ({ ...state }),
      getStateAtMove: () => stateAtMove,
    };
  }

  function fakeParkedReviewTask(): Record<string, unknown> {
    return {
      id: "KB-900",
      title: "fake parked review card",
      description: "test",
      column: "in-review",
      status: "failed",
      error: "branch conflict recovery exhausted",
      paused: true,
      pausedReason: "branch-conflict-recovery-exhausted",
      userPaused: false,
      branch: "fusion/KB-900",
      branchWriteOrigin: "engine",
      worktree: "/tmp/fake-worktree",
      steps: [{ name: "implemented", status: "done" }, { name: "verify", status: "pending" }],
      mergeRetries: 2,
      recoveryRetryCount: 4,
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        verdict: "REVISE",
        findings: [{ id: "f1", severity: "major" }],
      }],
      enabledWorkflowSteps: ["plan-review", "code-review"],
      sourceMetadata: {},
    };
  }

  it("execution branch: the fenced reset is observed before moveTask and the narration after it", async () => {
    const rec = makeRecordingStore(fakeParkedReviewTask());

    await runTaskRetry("KB-900");

    const resetIndex = rec.calls.indexOf("updateTaskAtomic:applied");
    const moveIndex = rec.calls.indexOf("moveTask");
    const logIndex = rec.calls.findIndex((call) => call.startsWith("logEntry:"));
    expect(resetIndex).toBeGreaterThanOrEqual(0);
    expect(moveIndex).toBeGreaterThan(resetIndex);
    expect(logIndex).toBeGreaterThan(moveIndex);
    // No task patch may be applied after the move: the reset is the only one this branch writes.
    expect(rec.calls.indexOf("updateTaskAtomic:applied", moveIndex)).toBe(-1);
    expect(rec.getState().column).toBe("todo");
  });

  it("generic fallthrough: the fenced reset (branch/worktree clear included) lands before the move", async () => {
    const rec = makeRecordingStore({
      ...fakeParkedReviewTask(),
      id: "KB-901",
      column: "in-progress",
      workflowStepResults: [],
      enabledWorkflowSteps: undefined,
    });

    await runTaskRetry("KB-901");

    const resetIndex = rec.calls.indexOf("updateTaskAtomic:applied");
    const moveIndex = rec.calls.indexOf("moveTask");
    const logIndex = rec.calls.findIndex((call) => call.startsWith("logEntry:"));
    expect(resetIndex).toBeGreaterThanOrEqual(0);
    expect(moveIndex).toBeGreaterThan(resetIndex);
    expect(logIndex).toBeGreaterThan(moveIndex);
    // The generic fallthrough's reset patch itself clears the branch refs (to null); they must be
    // gone BEFORE the move runs, not cleared by the move afterwards.
    const atMove = rec.getStateAtMove();
    expect(atMove?.branch).toBeNull();
    expect(atMove?.worktree).toBeNull();
    expect(atMove?.mergeRetries).toBe(0);
    expect(rec.getState().column).toBe("todo");
  });
});
