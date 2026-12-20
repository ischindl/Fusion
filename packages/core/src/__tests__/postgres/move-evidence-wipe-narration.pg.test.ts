/**
 * FNXC:GateEvidenceWipeNarration 2026-12-20-10:02 (RUFU-1213 Step 4 + review remediation):
 * PG regression for the move-seam History narration of a gate-evidence wipe.
 *
 * The invariant: when ANY move wipes required gate evidence out of `workflowStepResults` (the
 * reopen hooks on a review-lane -> planning/WIP crossing), the card's History line must say so -
 * for every move source, not only user-attributed ones. The RUFU-908 D2 detection is deliberately
 * ungated by `moveSource`, so the narration must not be narrower than the detection: an
 * engine-sourced wiping move is witnessed in `sourceMetadata` (which no board surface renders) and
 * must still leave its History line. The RUFU-928 shape - a retry moved a review card to todo,
 * emptied its gate rows and left no History line explaining why - is the motivating case.
 *
 * This suite covers review -> WIP (user), review -> planning / hold lane (user), an engine-sourced
 * review -> WIP wiping move (the P0 remediation case), the WIP -> planning non-wipe (no narration),
 * and the dedupe against the RUFU-297 `task:move-cleared-approval-hold` notice pair, which already
 * narrates a move that cleared an approval hold.
 *
 * The narration is fire-and-forget post-commit (like the RUFU-297 pair), so positive assertions
 * wait on `vi.waitFor` for durability instead of racing a timer; the negative assertions take a
 * bounded settle window first because an absent write can never be waited on.
 *
 * Named `.pg.test.ts` under `postgres/` per the PgTestNamingContract: the move seam needs a real
 * store, and the spec's plain-name artifact is the non-pg unit lane for the narration helper
 * (move-evidence-wipe-narration.test.ts), which pins the hostile-sink property without PostgreSQL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { readGateEvidenceWitness } from "../../workflows/gate-evidence-witness.js";

const pgTest = pgDescribe;

/** The RUFU-928 shape: a failed REVISE code-review row the reopen hooks destroy. */
const revokedRows = [
  {
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    phase: "pre-merge" as const,
    status: "failed" as const,
    verdict: "REVISE" as const,
    findings: [{ id: "f1", severity: "major", message: "needs changes" }],
    startedAt: "2026-09-17T00:00:00.000Z",
    completedAt: "2026-09-17T13:20:31.000Z",
  },
];

pgTest("gate-evidence wipe narration (PostgreSQL, RUFU-1213)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "rufu1213_wipe_narration",
    projectId: "rufu1213-narration",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  async function seedReviewCard(
    id: string,
    over: { status?: string; awaitingApprovalReason?: string; branch?: string; worktree?: string } = {},
  ) {
    const store = h.store();
    await store.createTaskWithReservedId(
      { description: id, column: "in-review" },
      { taskId: id, applyDefaultWorkflowSteps: false },
    );
    await store.updateTask(id, {
      enabledWorkflowSteps: ["code-review"],
      workflowStepResults: revokedRows as never,
      ...(over.status
        ? { status: over.status as never, awaitingApprovalReason: over.awaitingApprovalReason as never }
        : {}),
      ...(over.branch ? { branch: over.branch, branchWriteOrigin: "engine" as const } : {}),
      ...(over.worktree ? { worktree: over.worktree } : {}),
    });
    store.taskCache.delete(id);
  }

  async function logActions(id: string): Promise<string[]> {
    const task = await h.store().getTask(id);
    return (task?.log ?? []).map((entry) => entry.action ?? "");
  }

  it("review -> WIP user move narrates the wipe, naming the move source and retained references", async () => {
    const store = h.store();
    await seedReviewCard("rufu1213-n1", { branch: "fusion/rufu1213-n1", worktree: "/tmp/rufu1213-n1" });
    await store.moveTask("rufu1213-n1", "in-progress", { moveSource: "user" });
    const moved = await store.getTask("rufu1213-n1");
    expect(moved?.workflowStepResults ?? undefined).toBeUndefined();
    expect(readGateEvidenceWitness(moved!)).toBeDefined();
    // The WIP crossing wipes the gate rows but keeps the branch/worktree references.
    expect(moved?.branch).toBe("fusion/rufu1213-n1");
    await vi.waitFor(async () => {
      const actions = await logActions("rufu1213-n1");
      const line = actions.find((a) => a.includes("Gate evidence wiped by move in-review → in-progress"));
      expect(line).toBeDefined();
      expect(line).toContain("move source: user");
      expect(line).toContain("branch reference not discarded");
      expect(line).toContain("worktree reference not discarded");
    });
  });

  it("review -> planning (hold lane) user move narrates the wipe and names the discarded references", async () => {
    const store = h.store();
    await seedReviewCard("rufu1213-n2", { branch: "fusion/rufu1213-n2", worktree: "/tmp/rufu1213-n2" });
    await store.moveTask("rufu1213-n2", "todo", { moveSource: "user" });
    const moved = await store.getTask("rufu1213-n2");
    expect(moved?.workflowStepResults ?? undefined).toBeUndefined();
    expect(readGateEvidenceWitness(moved!)).toMatchObject({ movedFrom: "in-review", movedTo: "todo", moveSource: "user" });
    // The reopen into planning clears the branch and worktree references - the RUFU-928 core complaint.
    expect(moved?.branch ?? undefined).toBeUndefined();
    expect(moved?.worktree ?? undefined).toBeUndefined();
    await vi.waitFor(async () => {
      const actions = await logActions("rufu1213-n2");
      const line = actions.find((a) => a.includes("Gate evidence wiped by move in-review → todo"));
      expect(line).toBeDefined();
      expect(line).toContain("move source: user");
      expect(line).toContain("branch reference discarded");
      expect(line).toContain("worktree reference discarded");
    });
  });

  it("engine-sourced review -> WIP wiping move narrates exactly one History line (P0)", async () => {
    const store = h.store();
    await seedReviewCard("rufu1213-n5", { branch: "fusion/rufu1213-n5" });
    // The transition policy refuses engine review -> hold moves (F2); the sanctioned one-rank
    // review -> WIP revision crossing is the reachable engine-sourced wiping shape. No
    // workflowMoveSource token is set, so the reopen hooks do NOT exempt the wipe.
    await store.moveTask("rufu1213-n5", "in-progress", {
      moveSource: "engine",
      lifecycleReason: "code-review-revise-remediation",
    });
    const moved = await store.getTask("rufu1213-n5");
    expect(moved?.workflowStepResults ?? undefined).toBeUndefined();
    expect(readGateEvidenceWitness(moved!)).toMatchObject({ movedFrom: "in-review", movedTo: "in-progress", moveSource: "engine" });
    await vi.waitFor(async () => {
      const actions = await logActions("rufu1213-n5");
      const lines = actions.filter((a) => a.includes("Gate evidence wiped"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("move source: engine");
      expect(lines[0]).toContain("branch reference not discarded");
    });
  });

  it("WIP -> planning user move neither wipes nor narrates", async () => {
    const store = h.store();
    await store.createTaskWithReservedId(
      { description: "rufu1213-n3", column: "in-progress" },
      { taskId: "rufu1213-n3", applyDefaultWorkflowSteps: false },
    );
    await store.updateTask("rufu1213-n3", { workflowStepResults: revokedRows as never });
    store.taskCache.delete("rufu1213-n3");
    await store.moveTask("rufu1213-n3", "todo", { moveSource: "user" });
    const moved = await store.getTask("rufu1213-n3");
    // The reopen hooks only wipe on a review-lane exit: the rows survive and no witness exists.
    expect(moved?.workflowStepResults?.length).toBe(1);
    expect(readGateEvidenceWitness(moved!)).toBeUndefined();
    // An absent fire-and-forget write cannot be waited on: take a bounded settle window, then assert.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const actions = await logActions("rufu1213-n3");
    expect(actions.some((a) => a.includes("Gate evidence wiped"))).toBe(false);
  });

  it("dedupes against the RUFU-297 approval-hold clear narration", async () => {
    const store = h.store();
    await seedReviewCard("rufu1213-n4", { status: "awaiting-approval", awaitingApprovalReason: "release-authorization" });
    await store.moveTask("rufu1213-n4", "todo", { moveSource: "user" });
    const moved = await store.getTask("rufu1213-n4");
    // Pair invariant: the hooks wiped the evidence and the seam cleared the hold with it.
    expect(moved?.status ?? undefined).toBeUndefined();
    expect(moved?.workflowStepResults ?? undefined).toBeUndefined();
    await vi.waitFor(async () => {
      const actions = await logActions("rufu1213-n4");
      expect(actions.some((a) => a.includes("Approval hold cleared on move out of review"))).toBe(true);
    });
    // The RUFU-297 line already narrates this move; the wipe narration must not add a second line.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const actions = await logActions("rufu1213-n4");
    expect(actions.filter((a) => a.includes("Gate evidence wiped"))).toHaveLength(0);
  });
});
