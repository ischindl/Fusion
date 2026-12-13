/**
 * FNXC:SlaveLaneScope 2026-12-10-01:30 (RUFU-1412):
 * Master/slave topology. Measured on the shared database 2026-12-10: the slave engine competed
 * with the central for UNROUTED cards through three lanes that bypass the scheduler's slave
 * scope - triage planning discovery, ReviewDispatchSweep, and executor unpause-resume. This
 * suite pins the shared ownership predicate and the recovery-lane guard that consumes it.
 */
// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import {
  getSlaveTaskScope,
  isTaskRoutedToThisNode,
  setSlaveTaskScope,
  canMergeLocallyOnThisNode,
} from "../node-task-scope.js";
import { dispatchUnpauseResume } from "../executor/unpause-resume.js";
import type { Task } from "@fusion/core";

const OWN = "node_0eba864d6fc74d38";
const OTHER = "node_a715fee379914606";

afterEach(() => {
  setSlaveTaskScope(undefined);
});

describe("isTaskRoutedToThisNode", () => {
  it("a master (no slave context) may act on every task, including unrouted ones", () => {
    expect(getSlaveTaskScope()).toBeUndefined();
    expect(isTaskRoutedToThisNode({ nodeId: null })).toBe(true);
    expect(isTaskRoutedToThisNode({ nodeId: OWN })).toBe(true);
    expect(isTaskRoutedToThisNode({})).toBe(true);
  });

  it("a slave acts only on tasks explicitly routed to its own node id", () => {
    setSlaveTaskScope(OWN);
    expect(isTaskRoutedToThisNode({ nodeId: OWN })).toBe(true);
    expect(isTaskRoutedToThisNode({ nodeId: OTHER })).toBe(false);
    expect(isTaskRoutedToThisNode({ nodeId: null })).toBe(false);
    expect(isTaskRoutedToThisNode({ nodeId: "" })).toBe(false);
    expect(isTaskRoutedToThisNode({})).toBe(false);
  });

  it("clearing the scope restores full-board access (master / unresolved identity)", () => {
    setSlaveTaskScope(OWN);
    expect(isTaskRoutedToThisNode({ nodeId: null })).toBe(false);
    setSlaveTaskScope(undefined);
    expect(isTaskRoutedToThisNode({ nodeId: null })).toBe(true);
  });
});

/*
FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452):
the merge lane's predicate is STRONGER than the routing predicate: a positively-known slave defers
ALL merges, including cards routed to itself, because the integration checkout belongs to the project
owner and the slave's checkout can be stale or divergent (measured RUFU-1392 on workhorse-01).
*/
describe("canMergeLocallyOnThisNode (merge lane ownership predicate)", () => {
  it("a master (no slave context) merges locally — pre-existing fail-open preserved", () => {
    expect(getSlaveTaskScope()).toBeUndefined();
    expect(canMergeLocallyOnThisNode()).toBe(true);
  });

  it("a slave never merges locally, for EVERY card shape — including the card routed to itself", () => {
    // The `nodeId: OWN` case is the design decision and gets its own named assertion: the measured
    // RUFU-1392 incident was a card routed to WH-01 itself, and a slave's per-card routing cannot
    // make a local merge safe.
    setSlaveTaskScope(OWN);
    expect(canMergeLocallyOnThisNode(), "nodeId: OWN (the design decision)").toBe(false);
    expect(canMergeLocallyOnThisNode(), "nodeId: OTHER").toBe(false);
    expect(canMergeLocallyOnThisNode(), "nodeId: null").toBe(false);
    expect(canMergeLocallyOnThisNode(), "nodeId: ''").toBe(false);
    expect(canMergeLocallyOnThisNode(), "no nodeId key").toBe(false);
  });

  it("clearing the scope restores local merging (unresolved identity fails open to master)", () => {
    setSlaveTaskScope(OWN);
    expect(canMergeLocallyOnThisNode()).toBe(false);
    setSlaveTaskScope(undefined);
    expect(canMergeLocallyOnThisNode()).toBe(true);
  });
});

describe("dispatchUnpauseResume slave guard", () => {
  it("a slave refuses an unrouted in-progress task before touching any dependency", async () => {
    // The guard is the FIRST statement: an empty deps object proves no lane state was read.
    // Measured shape: the slave found RUFU-905 (nodeId null, in-progress) and tried to
    // unpause-and-resume its execution four times while the central owned the card.
    setSlaveTaskScope(OWN);
    const task = { id: "RUFU-905", status: "in-progress", nodeId: null } as Task;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(dispatchUnpauseResume({} as any, task)).resolves.toBe(false);
  });

  it("a slave refuses a task routed to ANOTHER node", async () => {
    setSlaveTaskScope(OWN);
    const task = { id: "RUFU-677", status: "in-review", nodeId: OTHER } as Task;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(dispatchUnpauseResume({} as any, task)).resolves.toBe(false);
  });

  it("a master is NOT short-circuited by the guard (empty deps throws past the guard)", async () => {
    // Negative control: with no slave scope the guard must not fire, so the call proceeds
    // into the lane body and fails on the empty deps - proof the guard is slave-only.
    const task = { id: "RUFU-905", status: "in-progress", nodeId: null } as Task;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(dispatchUnpauseResume({} as any, task)).rejects.toThrow();
  });
});
