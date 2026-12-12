import { describe, expect, it } from "vitest";
import { resolveNodePlanningCap } from "../workflows/node-planning-cap.js";
import {
  DEFAULT_MAX_PLANNING_CONCURRENCY,
  resolveMaxPlanningConcurrencySetting,
} from "../workflows/workflow-capacity.js";

/*
FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
The ladder's contract: a configured node parameter is the ONLY arm that reports source "node" (the
per-engine numerator switch), and every unset/invalid shape falls through to the project setting and
then the shipped default WITHOUT restating the default number here — the expectations read it from
the same resolver the production ladder uses.
*/

const NODES = [
  { id: "node_central", name: "central", type: "local" },
  { id: "node_wh", name: "workhorse-01", type: "remote" },
];

describe("resolveNodePlanningCap (RUFU-1446 ladder)", () => {
  it("answers the node parameter when the configured name resolves to a node with a valid cap", () => {
    const resolution = resolveNodePlanningCap({
      nodes: NODES.map((node) => (node.id === "node_wh" ? { ...node, maxPlanningConcurrency: 4 } : node)),
      configuredNodeName: "workhorse-01",
      settings: { maxPlanningConcurrency: 10 },
    });
    expect(resolution).toEqual({ cap: 4, source: "node" });
  });

  it("a named remote node resolves to ITSELF, not the type=local row (DelegationNodeIdentity order)", () => {
    const resolution = resolveNodePlanningCap({
      nodes: [
        { ...NODES[0], maxPlanningConcurrency: 12 },
        { ...NODES[1], maxPlanningConcurrency: 3 },
      ],
      configuredNodeName: "workhorse-01",
      settings: { maxPlanningConcurrency: 10 },
    });
    expect(resolution).toEqual({ cap: 3, source: "node" });
  });

  it("an unnamed process falls back to the type=local row's parameter", () => {
    const resolution = resolveNodePlanningCap({
      nodes: [{ ...NODES[0], maxPlanningConcurrency: 7 }, NODES[1]],
      configuredNodeName: undefined,
      settings: { maxPlanningConcurrency: 10 },
    });
    expect(resolution).toEqual({ cap: 7, source: "node" });
  });

  it("falls back to the project setting when the node parameter is unset", () => {
    const resolution = resolveNodePlanningCap({
      nodes: NODES,
      configuredNodeName: "workhorse-01",
      settings: { maxPlanningConcurrency: 6 },
    });
    expect(resolution).toEqual({ cap: 6, source: "project" });
  });

  it.each([
    ["null", null],
    ["zero", 0],
    ["negative", -3],
    ["fractional", 2.5],
    ["NaN", Number.NaN],
  ])("falls through the ladder for an invalid node parameter (%s)", (_label, value) => {
    const resolution = resolveNodePlanningCap({
      nodes: [{ ...NODES[1], maxPlanningConcurrency: value as number | null }],
      configuredNodeName: "workhorse-01",
      settings: { maxPlanningConcurrency: 10 },
    });
    expect(resolution).toEqual({ cap: 10, source: "project" });
  });

  it("falls back to the shipped default when neither rung answers, and never restates the number", () => {
    const resolution = resolveNodePlanningCap({
      nodes: NODES,
      configuredNodeName: "workhorse-01",
      settings: {},
    });
    expect(resolution).toEqual({
      cap: DEFAULT_MAX_PLANNING_CONCURRENCY,
      source: "default",
    });
    expect(resolution.cap).toBe(resolveMaxPlanningConcurrencySetting({}));
  });

  it("an invalid project setting also lands on the default arm, not the project arm", () => {
    const resolution = resolveNodePlanningCap({
      nodes: NODES,
      configuredNodeName: undefined,
      settings: { maxPlanningConcurrency: 0 },
    });
    expect(resolution.source).toBe("default");
    expect(resolution.cap).toBe(DEFAULT_MAX_PLANNING_CONCURRENCY);
  });

  it("no registry row at all (empty list) fails open to the project ladder", () => {
    const resolution = resolveNodePlanningCap({
      nodes: [],
      configuredNodeName: "workhorse-01",
      settings: { maxPlanningConcurrency: 10 },
    });
    expect(resolution).toEqual({ cap: 10, source: "project" });
  });

  it("a configured name matching no row does not guess another node's parameter", () => {
    const resolution = resolveNodePlanningCap({
      nodes: [{ ...NODES[1], maxPlanningConcurrency: 3 }],
      configuredNodeName: "some-other-node",
      settings: { maxPlanningConcurrency: 10 },
    });
    // No type="local" row either: identity unresolved -> project arm, never node_wh's 3.
    expect(resolution).toEqual({ cap: 10, source: "project" });
  });
});