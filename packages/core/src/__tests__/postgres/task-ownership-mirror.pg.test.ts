/**
 * FNXC:TaskOwnershipRead 2026-12-18-19:46 (RUFU-1096):
 * The mirror carries the derived ownership answer. Seed real rows through production paths, write
 * the mirror through the production writer, and read it back from disk — the four states the report
 * proved indistinguishable must produce four distinguishable `ownership` objects, and the two cards
 * differing only by execution evidence (the RUFU-454 shape vs the planner-scratch shape) must NOT
 * share an answer.
 *
 * Harness shape copied from task-assigned-agent-parity.pg.test.ts (bound store per project, seeded
 * real rows, mirror read from disk).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import * as schema from "../../postgres/schema/index.js";
import type { AsyncDataLayer } from "../../postgres/data-layer.js";
import { TaskStore } from "../../store.js";
import {
  deriveTaskOwnership,
  formatTaskOwnershipToken,
  type TaskOwnership,
} from "../../tasks/task-ownership.js";

const PROJECT = "rufu1096-own";
const EXECUTOR_AGENT_ID = "agent-rufu1096-exec";

/** The lying fixture: execution lane, branch+worktree, stamps, both agent columns NULL. */
const HELD_ID = "RUFU-454";
/** The planner-scratch fixture: intake lane, same branch+worktree, NO execution stamps. */
const SCRATCH_ID = "RUFU-1090";
/** Fresh intake card: every ownership source empty. */
const FRESH_ID = "RUFU-1091";
/** Card durably assigned to a real seeded executor. */
const ASSIGNED_ID = "RUFU-1092";

interface MirrorOwnership {
  state: string;
  holder?: string;
  evidence: string[];
}

pgDescribe("the task.json mirror carries the derived ownership answer (RUFU-1096)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "rufu1096_own" });
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const store = (): TaskStore =>
    new TaskStore(h.rootDir(), undefined, { asyncLayer: { ...h.layer(), projectId: PROJECT } as AsyncDataLayer });

  const ensureTasksRoot = (): void => {
    mkdirSync(join(h.rootDir(), ".fusion", "tasks"), { recursive: true });
  };

  const readMirror = (taskId: string): Record<string, unknown> => {
    const raw = readFileSync(join(h.rootDir(), ".fusion", "tasks", taskId, "task.json"), "utf8");
    return JSON.parse(raw) as Record<string, unknown>;
  };

  let bound: TaskStore;

  const seed = async (): Promise<void> => {
    ensureTasksRoot();
    /*
    Cards are created BEFORE any agent exists: the intake owner resolver assigns a freshly created
    card to a registered agent when one exists, and an auto-assigned fixture would answer
    `agent-assigned` for a state whose point is the ABSENCE of a durable assignee. The agent row is
    registered afterwards and only the ASSIGNED_ID card receives the assignment.
    */

    // The RUFU-454 shape, created directly in the execution lane with the incident's geometry.
    await bound.createTaskWithReservedId({
      title: "held-by-execution fixture",
      description: "RUFU-1096 mirror ownership",
      column: "in-progress",
      branch: "fusion/rufu-454",
      branchWriteOrigin: "operator",
      worktree: ".fusion/worktrees/rufu-454",
    } as never, { taskId: HELD_ID, applyDefaultWorkflowSteps: false });
    // The execution stamps are stamped after insert: create input does not carry them, and the
    // card's held shape is defined by their presence.
    await bound.updateTask(HELD_ID, {
      firstExecutionAt: "2026-11-18T19:20:00.000Z",
      executionStartedAt: "2026-11-18T19:20:00.000Z",
    });

    // The planner-scratch shape: same branch/worktree, intake lane, NO execution stamps.
    await bound.createTaskWithReservedId({
      title: "planner-scratch fixture",
      description: "RUFU-1096 mirror ownership",
      column: "todo",
      branch: "fusion/rufu-1090",
      branchWriteOrigin: "operator",
      worktree: ".fusion/worktrees/rufu-1090",
    } as never, { taskId: SCRATCH_ID, applyDefaultWorkflowSteps: false });

    await bound.createTaskWithReservedId({
      title: "fresh intake fixture",
      description: "RUFU-1096 mirror ownership",
      column: "todo",
    } as never, { taskId: FRESH_ID, applyDefaultWorkflowSteps: false });

    await bound.createTaskWithReservedId({
      title: "durably assigned fixture",
      description: "RUFU-1096 mirror ownership",
      column: "todo",
    } as never, { taskId: ASSIGNED_ID, applyDefaultWorkflowSteps: false });

    const now = new Date().toISOString();
    await bound.asyncLayer!.db.insert(schema.project.agents).values({
      projectId: PROJECT,
      id: EXECUTOR_AGENT_ID,
      name: EXECUTOR_AGENT_ID,
      role: "executor",
      roles: ["executor"],
      state: "idle",
      taskId: null,
      createdAt: now,
      updatedAt: now,
    });
    await bound.updateTask(ASSIGNED_ID, { assignedAgentId: EXECUTOR_AGENT_ID });
  };

  beforeEach(async () => {
    bound = store();
    await seed();
    // Re-publish every mirror through the production writer from the authoritative row, so the
    // asserted file is the file writeTaskJsonFileImpl writes today.
    for (const id of [HELD_ID, SCRATCH_ID, FRESH_ID, ASSIGNED_ID]) {
      const task = await bound.getTask(id);
      await bound.writeTaskJsonFile(bound.taskDir(id), task);
    }
  });

  it("mirrors state: lane-held for the RUFU-454 shape (execution lane + stamps, NULL agent fields)", () => {
    const mirror = readMirror(HELD_ID);
    const ownership = mirror.ownership as MirrorOwnership;
    expect(ownership).toBeDefined();
    expect(ownership.state).toBe("lane-held");
    expect(ownership.evidence).toContain("firstExecutionAt");
    expect(ownership.state).not.toBe("unassigned");
    expect(ownership.state).not.toBe("absent");
  });

  it("mirrors state: unassigned for the planner-scratch card (branch + worktree, no stamps)", () => {
    const mirror = readMirror(SCRATCH_ID);
    const ownership = mirror.ownership as MirrorOwnership;
    expect(ownership).toBeDefined();
    expect(ownership.state).toBe("unassigned");
  });

  it("mirrors state: unassigned for a fresh intake card", () => {
    const mirror = readMirror(FRESH_ID);
    const ownership = mirror.ownership as MirrorOwnership;
    expect(ownership).toBeDefined();
    expect(ownership.state).toBe("unassigned");
  });

  it("mirrors state: agent-assigned naming the seeded executor for the assigned card", () => {
    const mirror = readMirror(ASSIGNED_ID);
    const ownership = mirror.ownership as MirrorOwnership;
    expect(ownership).toBeDefined();
    expect(ownership.state).toBe("agent-assigned");
    expect(ownership.holder).toBe(EXECUTOR_AGENT_ID);
  });

  it("the two cards differing only by execution evidence do NOT share an answer", () => {
    const held = deriveTaskOwnership(readMirror(HELD_ID) as never);
    const scratch = deriveTaskOwnership(readMirror(SCRATCH_ID) as never);
    expect(formatTaskOwnershipToken(held)).not.toBe(formatTaskOwnershipToken(scratch));
    expect((held as TaskOwnership).state).toBe("lane-held");
    expect((scratch as TaskOwnership).state).toBe("unassigned");
  });

  it("a mirror carrying ownership is accepted by the re-import readers (tolerance, proven)", () => {
    const mirror = readMirror(HELD_ID);
    // The malformed-metadata gate only reads named fields; an extra derived key must not trip it.
    expect(bound.getMalformedTaskMetadataReason(mirror as never, HELD_ID)).toBeUndefined();
  });

  it("a stale ownership key carried by a re-imported mirror is recomputed, never echoed", async () => {
    const mirror = readMirror(SCRATCH_ID) as Record<string, unknown> & { ownership: MirrorOwnership };
    mirror.ownership = { state: "lane-held", holder: "agent-stale", evidence: ["invented"] };
    // Re-import the poisoned mirror object through the production writer: the answer must be the
    // derivation's, not the file's.
    const task = await bound.getTask(SCRATCH_ID);
    const poisoned = { ...task, ownership: mirror.ownership } as never;
    await bound.writeTaskJsonFile(bound.taskDir(SCRATCH_ID), poisoned);
    const rewritten = readMirror(SCRATCH_ID);
    const ownership = rewritten.ownership as MirrorOwnership;
    expect(ownership.state).toBe("unassigned");
    expect(ownership.holder).toBeUndefined();
  });
});