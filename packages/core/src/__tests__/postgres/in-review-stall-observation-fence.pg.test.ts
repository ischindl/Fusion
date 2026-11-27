import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { TaskStore } from "../../store.js";
import type { AsyncDataLayer } from "../../postgres/data-layer.js";
import * as schema from "../../postgres/schema/index.js";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  seedPreExistingTaskIdDuplicate,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

pgDescribe("TaskStore in-review stall observation fence", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_in_review_stall_fence",
    poolMax: 4,
    projectId: "in-review-stall-fence",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const entry = (action = "In-review stall surfaced [merge-blocker]: blocked") => ({
    timestamp: new Date().toISOString(),
    action,
  });

  it("commits the observation log and disposition fields atomically", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "atomic stall disposition" });

    const outcome = await store.applyInReviewStallObservationFenced(task.id, () => ({
      logEntry: entry("In-review stall auto-disposed [merge-blocker]: threshold reached"),
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      status: "failed",
      error: "deadlock",
    }));

    expect(outcome).toMatchObject({ applied: true });
    const live = await store.getTask(task.id);
    expect(live).toMatchObject({
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      status: "failed",
      error: "deadlock",
    });
    expect(live?.log.some((item) => item.action.includes("auto-disposed"))).toBe(true);
  });

  it("re-reads workflow progress published before a stale observation applies", async () => {
    const store = h.store();
    const peer = new TaskStore(h.rootDir(), undefined, { asyncLayer: h.layer() });
    const task = await store.createTask({ description: "stale stall observation" });
    const selectedResults = task.workflowStepResults;

    await peer.updateWorkflowStepResultsFenced(task.id, () => ({
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        startedAt: "2026-09-10T08:00:00.000Z",
      }],
    }));

    const outcome = await store.applyInReviewStallObservationFenced(task.id, (live) =>
      live.workflowStepResults === selectedResults ? { logEntry: entry() } : null);
    expect(outcome).toEqual({ applied: false, reason: "refused" });
    expect((await store.getTask(task.id))?.log.some((item) => item.action.startsWith("In-review stall"))).toBe(false);
  });

  it("preserves an observation that wins the lock before a workflow result writer", async () => {
    const store = h.store();
    const peer = new TaskStore(h.rootDir(), undefined, { asyncLayer: h.layer() });
    const task = await store.createTask({ description: "observation before workflow progress" });
    let workflowWrite: ReturnType<TaskStore["updateWorkflowStepResultsFenced"]> | undefined;
    let workflowWriterSawObservation = false;

    const observation = await store.applyInReviewStallObservationFenced(task.id, () => {
      workflowWrite = peer.updateWorkflowStepResultsFenced(task.id, (live) => {
        workflowWriterSawObservation = live.log.some((item) => item.action.startsWith("In-review stall surfaced"));
        return {
          workflowStepResults: [{
            workflowStepId: "code-review",
            workflowStepName: "Code Review",
            phase: "pre-merge",
            status: "failed",
            startedAt: "2026-09-10T08:01:00.000Z",
          }],
        };
      });
      return { logEntry: entry() };
    });

    expect(observation).toMatchObject({ applied: true });
    expect(workflowWrite).toBeDefined();
    await expect(workflowWrite!).resolves.toMatchObject({ applied: true });
    expect(workflowWriterSawObservation).toBe(true);
    const live = await store.getTask(task.id);
    expect(live?.log.filter((item) => item.action.startsWith("In-review stall surfaced"))).toHaveLength(1);
    expect(live?.workflowStepResults).toEqual([
      expect.objectContaining({ workflowStepId: "code-review", startedAt: "2026-09-10T08:01:00.000Z" }),
    ]);
  });

  it("serializes concurrent admissible sweeps without losing logs and disposes once", async () => {
    const store = h.store();
    const peer = new TaskStore(h.rootDir(), undefined, { asyncLayer: h.layer() });
    const task = await store.createTask({ description: "concurrent stall observations" });
    await store.updateTask(task.id, { log: [entry()] });

    const compute = (live: Awaited<ReturnType<TaskStore["getTask"]>>) => {
      if (!live || live.paused) return null;
      const priorObservations = live.log.filter((item) => item.action.startsWith("In-review stall surfaced"));
      if (priorObservations.length < 2) return { logEntry: entry() };
      return {
        logEntry: entry("In-review stall auto-disposed [merge-blocker]: threshold reached"),
        paused: true,
        pausedReason: "in-review-stall-deadlock",
        status: "failed",
        error: "deadlock",
      };
    };
    const outcomes = await Promise.all([
      store.applyInReviewStallObservationFenced(task.id, compute),
      peer.applyInReviewStallObservationFenced(task.id, compute),
    ]);

    expect(outcomes.filter((outcome) => outcome.applied)).toHaveLength(2);
    const live = await store.getTask(task.id);
    expect(live?.log.filter((item) => item.action.startsWith("In-review stall surfaced"))).toHaveLength(2);
    expect(live?.log.filter((item) => item.action.includes("auto-disposed"))).toHaveLength(1);
    expect(live).toMatchObject({ paused: true, pausedReason: "in-review-stall-deadlock", status: "failed" });
  });

  it("isolates colliding task ids by project for reads, locks, and updates", async () => {
    const bind = (projectId: string): AsyncDataLayer => ({ ...h.layer(), projectId });
    const storeA = new TaskStore(h.rootDir(), undefined, { asyncLayer: bind("stall-project-a") });
    const storeB = new TaskStore(h.rootDir(), undefined, { asyncLayer: bind("stall-project-b") });
    const taskId = "FN-STALL-COLLISION";
    await storeA.createTaskWithReservedId(
      { description: "project A stall" },
      { taskId, applyDefaultWorkflowSteps: false },
    );
    /*
    FNXC:TaskIdGlobalUniqueness 2026-11-08-10:38 (RUFU-320):
    Project B's row is copied in through the admin connection instead of created. The DB-wide id claim
    refuses a NEW second project's write of a claimed id, so the only cross-project collision left to
    guard against is the one that PREDATES the claim table -- and RUFU-320 deliberately leaves those rows
    in place, which is exactly why this fence must keep id-only locks and updates partition-scoped.
    */
    await seedPreExistingTaskIdDuplicate(h.adminDb(), {
      taskId,
      fromProjectId: "stall-project-a",
      toProjectId: "stall-project-b",
    });
    // The copy starts byte-identical; B writing its own value proves the id-only update hit B's partition.
    await storeB.updateTask(taskId, { description: "project B stall" });

    const [outcomeA, outcomeB] = await Promise.all([
      storeA.applyInReviewStallObservationFenced(taskId, () => ({ logEntry: entry("project A observation") })),
      storeB.applyInReviewStallObservationFenced(taskId, () => ({ logEntry: entry("project B observation") })),
    ]);

    expect(outcomeA).toMatchObject({ applied: true, task: { description: "project A stall" } });
    expect(outcomeB).toMatchObject({ applied: true, task: { description: "project B stall" } });
    expect((await storeA.getTask(taskId))?.log.map((item) => item.action)).toContain("project A observation");
    expect((await storeA.getTask(taskId))?.log.map((item) => item.action)).not.toContain("project B observation");
    expect((await storeB.getTask(taskId))?.log.map((item) => item.action)).toContain("project B observation");
    expect((await storeB.getTask(taskId))?.log.map((item) => item.action)).not.toContain("project A observation");
  });

  it("does not write for refused, missing, or deleted rows", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "stall refusal" });
    await expect(store.applyInReviewStallObservationFenced(task.id, () => null))
      .resolves.toEqual({ applied: false, reason: "refused" });
    await expect(store.applyInReviewStallObservationFenced("FN-missing", () => ({ logEntry: entry() })))
      .resolves.toEqual({ applied: false, reason: "task-missing" });
    await h.layer().db.update(schema.project.tasks)
      .set({ deletedAt: new Date().toISOString() })
      .where(eq(schema.project.tasks.id, task.id));
    await expect(store.applyInReviewStallObservationFenced(task.id, () => ({ logEntry: entry() })))
      .resolves.toEqual({ applied: false, reason: "task-deleted" });
  });

  /*
  FNXC:StallParkReleaseBound 2026-11-23-04:50 (RUFU-877):
  The disposition writes the no-attempt release register in the same statement as the park. Two facts had to
  be proven at the seam that actually holds the lock, not by a fake:
  - unrelated `sourceMetadata` provenance survives. The engine's fake of this method (FN-9317) spreads the
    whole patch, so a whole-column overwrite would have looked correct there and destroyed `branchContext`
    on a real database - the data RUFU-554 proves is unreconstructable once lost.
  - the value lands as a jsonb OBJECT. `log` on this very statement is written through `toJsonArray`, and
    RUFU-858 measured that feeding pre-stringified text to a jsonb column writes a SCALAR that then poisons
    every project-wide read; a scalar here would read back as no-facts and silently disarm the bound.
  */
  it("merges the stall-park episode key at key level without disturbing unrelated sourceMetadata", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "stall park episode" });
    await store.updateTask(task.id, {
      sourceMetadataPatch: {
        branchContext: { assignmentMode: "shared", branch: "fusion/shared-branch" },
        planAdmissionStall: { signature: "sweep:other", firstAt: "2026-11-20T00:00:00.000Z" },
      },
    });

    const episode = {
      signature: "0123456789abcdef",
      code: "merge-blocker",
      noAttemptParkCount: 2,
      firstParkAt: "2026-11-23T00:00:00.000Z",
      lastParkAt: "2026-11-23T01:00:00.000Z",
    };
    const outcome = await store.applyInReviewStallObservationFenced(task.id, () => ({
      logEntry: entry("In-review stall auto-disposed [merge-blocker]: deadlock"),
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      status: "failed",
      error: "deadlock",
      sourceMetadataPatch: { stallParkEpisode: episode },
    }));

    expect(outcome).toMatchObject({ applied: true });
    const live = await store.getTask(task.id);
    expect(live).toMatchObject({ paused: true, pausedReason: "in-review-stall-deadlock" });
    expect(live?.sourceMetadata?.stallParkEpisode).toEqual(episode);
    expect(live?.sourceMetadata?.branchContext).toEqual({ assignmentMode: "shared", branch: "fusion/shared-branch" });
    expect(live?.sourceMetadata?.planAdmissionStall).toEqual({ signature: "sweep:other", firstAt: "2026-11-20T00:00:00.000Z" });

    // The column is an object, not a double-encoded scalar: a scalar reads back as no facts and disarms the bound.
    // The project id is the harness's own `projectId` option, spelled literally as every other raw-SQL probe here does.
    const shape = await h.adminDb().execute(sql`SELECT jsonb_typeof(source_metadata) AS shape
      FROM project.tasks WHERE id = ${task.id} AND project_id = 'in-review-stall-fence'`);
    expect((shape as unknown as Array<{ shape: string }>)[0]?.shape).toBe("object");
    const episodeShape = await h.adminDb().execute(sql`SELECT jsonb_typeof(source_metadata -> 'stallParkEpisode') AS shape
      FROM project.tasks WHERE id = ${task.id} AND project_id = 'in-review-stall-fence'`);
    expect((episodeShape as unknown as Array<{ shape: string }>)[0]?.shape).toBe("object");
  });

  it("persists no register when the fenced decision refuses", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "stall park refusal" });
    await store.updateTask(task.id, { sourceMetadataPatch: { unrelated: { kept: true } } });

    await expect(store.applyInReviewStallObservationFenced(task.id, () => null)).resolves.toEqual({
      applied: false, reason: "refused",
    });

    const live = await store.getTask(task.id);
    expect(live?.sourceMetadata).toEqual({ unrelated: { kept: true } });
    expect(live?.sourceMetadata?.stallParkEpisode).toBeUndefined();
  });

  it("clears the column only for an explicit null patch, matching updateTask's contract", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "stall park clear" });
    await store.updateTask(task.id, { sourceMetadataPatch: { stallParkEpisode: { signature: "s" } } });

    const outcome = await store.applyInReviewStallObservationFenced(task.id, () => ({
      logEntry: entry("In-review stall observation"),
      sourceMetadataPatch: null,
    }));

    expect(outcome).toMatchObject({ applied: true });
    expect((await store.getTask(task.id))?.sourceMetadata).toBeUndefined();
  });
});
