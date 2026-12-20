/**
 * FNXC:AssignedAgentLaneDown 2026-12-20-05:40 (RUFU-1224 code-review P2):
 * PG regression for the clear half of the assigned-agent lane-down announcement episode at the move
 * seam — the RUFU-258 single-site rule its siblings already follow. The episode was authored to explain
 * a card standing in a specific lane, so a real column change is the moment the announcement must be
 * re-proved: the move seam clears it whoever moved the card (operator drag, graph transition,
 * completion), and the next sweep pass re-publishes it if the owner is still down. This pins:
 * - a column change drops the key, including an operator move that was never a capacity release;
 * - a same-column write keeps it, because a no-op move is not a crossing;
 * - the clear is key-preserving, so a neighbouring provenance key survives the move;
 * - a card that never carried an episode gains none.
 *
 * The clear at this seam is fire-and-forget post-commit (the sibling clears are too), so the
 * disappearance assertions wait on the observable with a bounded poll instead of racing the write.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY, readAssignedAgentLaneDownEpisode } from "../../tasks/assigned-agent-lane-down.js";
import type { TaskStore } from "../../store.js";

const pgTest = pgDescribe;

function episode(overrides: Record<string, unknown> = {}) {
  const stamp = new Date().toISOString();
  return {
    agentId: "agent-exec-1",
    downCode: "error-retry-exhausted",
    firstAt: stamp,
    lastAt: stamp,
    count: 1,
    source: "self-healing:reconcile-assigned-agent-lane-down",
    ...overrides,
  };
}

/** The seam's clear is fire-and-forget; wait for the observable, bounded, never unbounded. */
async function waitForEpisodeGone(store: TaskStore, id: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await store.getTask(id);
    if (readAssignedAgentLaneDownEpisode(row?.sourceMetadata) === undefined) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

pgTest("assigned-agent lane-down episode clear at the move seam (PostgreSQL, RUFU-1224)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_lane_down_clear",
    projectId: "rufu1224-lane-down-clear",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /*
  Seeded through `sourceMetadataPatch`, the ONLY shape the store accepts for this field — a whole-field
  `sourceMetadata` write persists nothing. Every case re-reads the row and asserts the seed landed
  BEFORE asking the move seam to remove it: a clear is only proven by a clear that had something to
  clear.
  */
  async function seedCard(id: string, sourceMetadataPatch: Record<string, unknown>) {
    const store = h.store();
    await store.createTaskWithReservedId({ description: id, column: "todo" }, { taskId: id, applyDefaultWorkflowSteps: false });
    await store.updateTask(id, { sourceMetadataPatch });
    const seeded = await store.getTask(id);
    expect(seeded?.sourceMetadata).toMatchObject(sourceMetadataPatch);
    return seeded;
  }

  it("drops the episode on an operator column change", async () => {
    await seedCard("RUFU-1224A", { [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: episode(), keepMe: "kept" });

    await h.store().moveTask("RUFU-1224A", "in-progress", { moveSource: "user" });

    const row = await h.store().getTask("RUFU-1224A");
    expect(row!.column).toBe("in-progress");
    expect(await waitForEpisodeGone(h.store(), "RUFU-1224A"), "the move seam did not clear the episode").toBe(true);
    // The clear is key-preserving: the neighbouring provenance key survives the move.
    const after = await h.store().getTask("RUFU-1224A");
    expect(after!.sourceMetadata?.keepMe).toBe("kept");
  });

  it("keeps the episode on a same-column write, because a no-op move is not a crossing", async () => {
    await seedCard("RUFU-1224B", { [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: episode() });

    await h.store().moveTask("RUFU-1224B", "todo", { moveSource: "user" });

    const row = await h.store().getTask("RUFU-1224B");
    expect(row!.column).toBe("todo");
    expect(readAssignedAgentLaneDownEpisode(row!.sourceMetadata)).toBeTruthy();
  });

  it("moves a card that never carried an episode without inventing the key", async () => {
    await seedCard("RUFU-1224C", { keepMe: true });

    await h.store().moveTask("RUFU-1224C", "in-progress", { moveSource: "user" });

    const row = await h.store().getTask("RUFU-1224C");
    expect(row!.sourceMetadata).not.toHaveProperty(ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY);
  });
});
