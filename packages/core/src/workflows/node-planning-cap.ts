import { resolveLocalRegistryNodeId, type RegistryNodeIdentity } from "../engine-node-identity.js";
import {
  resolveMaxPlanningConcurrencySetting,
  type ConcurrencySettingsInput,
} from "./workflow-capacity.js";

/*
FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
The planning cap stops being ONE project-wide number and becomes a PARAMETER OF THE NODE.

THE DEFECT THIS REMOVES, measured 2026-12-12: the RUFU-1440 cap counted running planning work items
by `w.project_id` with NO cluster-node filter, so every engine on one project drew from a single
pool. A delegated slave node (workhorse-01) planned RUFU-1392 once, then starved behind the owner's
planning front over a todo backlog of 336 — the throttle said "the project capacity gate is full"
while the node itself held one pinned card. The per-node budget belongs beside `central.nodes`'
existing `max_concurrent` column.

THE FALLBACK LADDER, and why `source` is part of the answer:
  1. the node's own `max_planning_concurrency` (source "node") — the ONLY value that switches a gate
     to the per-engine numerator, because a per-node cap counted against the project-wide durable
     population would re-create the shared semaphore with extra steps (this node's own 4 sessions
     would be throttled by another node's 7);
  2. the project setting `maxPlanningConcurrency` (source "project") — RUFU-1440 behaviour, kept
     byte-identical for every deployment that has not configured the node parameter;
  3. the shipped default (source "default") — `resolveMaxPlanningConcurrencySetting` owns that
     fallback, so this module never restates the number.

The caller (triage's poll gate, the continuation drain's fence) branches on `source === "node"` and
nothing else: a resolution that failed to read, a node without identity, or an unset parameter all
land on arms 2/3, which keep the pre-existing gate. Fail-open here is the conservative direction —
the project `maxConcurrent` room still binds underneath every planning admission.

Node identity resolution reuses `resolveLocalRegistryNodeId` + the configured name, the SAME helpers
`canExecuteProjectLocally` uses (RUFU-1392 runtime selection): a node registered under its own name
resolves to itself even when type="remote", and only an unnamed process falls back to the
type="local" row.
*/

/** Which rung of the ladder answered. Closed set: "node" is the only per-engine arm. */
export type NodePlanningCapSource = "node" | "project" | "default";

/** One resolution of THIS engine's planning-session cap. */
export interface NodePlanningCapResolution {
  /** The effective cap: a positive integer in every arm. */
  cap: number;
  /** The rung that answered. "node" switches the gate to the per-engine numerator. */
  source: NodePlanningCapSource;
}

/** The registry-row shape the ladder reads: identity (for node resolution) plus the parameter. */
export interface NodePlanningCapNodeInput extends RegistryNodeIdentity {
  maxPlanningConcurrency?: number | null;
}

/** A configured parameter is a positive integer; everything else (null, 0, negative, fractional,
 *  NaN) is "not configured" and falls through the ladder. Same validity shape as the
 *  register/update seams enforce, so a value the API accepted can never resolve differently here. */
function isValidNodePlanningCap(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * Resolve this engine's planning-session cap from its own registry row, falling back to the
 * project setting and then the shipped default. PURE: no env read inside, no database — the caller
 * supplies the node list (from `centralCore.listNodes()`) and the configured name (from
 * `resolveConfiguredNodeName()`), exactly the inputs `canExecuteProjectLocally` passes to
 * `resolveLocalRegistryNodeId`.
 */
export function resolveNodePlanningCap(input: {
  nodes: ReadonlyArray<NodePlanningCapNodeInput>;
  configuredNodeName?: string;
  settings: ConcurrencySettingsInput;
}): NodePlanningCapResolution {
  const ownNodeId = resolveLocalRegistryNodeId(input.nodes, input.configuredNodeName);
  const ownNode = ownNodeId === undefined
    ? undefined
    : input.nodes.find((node) => node.id === ownNodeId);
  if (ownNode && isValidNodePlanningCap(ownNode.maxPlanningConcurrency)) {
    return { cap: ownNode.maxPlanningConcurrency, source: "node" };
  }
  const settingValue = (input.settings as Record<string, unknown> | null | undefined)?.maxPlanningConcurrency;
  const settingAnswers = typeof settingValue === "number"
    && Number.isFinite(settingValue)
    && settingValue > 0;
  return {
    cap: resolveMaxPlanningConcurrencySetting(input.settings),
    source: settingAnswers ? "project" : "default",
  };
}