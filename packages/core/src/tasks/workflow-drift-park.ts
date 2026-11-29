import { detectWorkflowDrift, type WorkflowIrPin } from "../workflows/workflow-ir-resolver.js";
import type { WorkflowIr } from "../workflows/workflow-ir-types.js";
import { parseWorkflowIr } from "../workflows/workflow-ir.js";
import { getBuiltinWorkflow, isBuiltinWorkflowId } from "../workflows/builtin-workflows.js";
import {
  MAX_WORKFLOW_DRIFT_PARK_CLEARS,
  WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY,
  WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS,
  type WorkflowDriftParkClearEpisode,
} from "../types.js";

export {
  MAX_WORKFLOW_DRIFT_PARK_CLEARS,
  WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY,
  WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS,
  type WorkflowDriftParkClearEpisode,
};

/*
FNXC:WorkflowDriftPark 2026-11-29-18:19 (RUFU-1252):
ONE owner-side home for the `Workflow drift park:` refusal class.

Before this module the class existed as two hand-typed copies of the same wording — the producer's
sentence in `executor/handle-graph-failure.ts` and a hand-rolled `startsWith("Workflow drift park:")`
+ `includes("Stale IR pin cleared")` pair in `merge/pre-merge-gate-reseed.ts` — and the sentence lied
about its own remedy. It claims "Stale IR pin cleared" while the arm that writes the park never nulls
`workflowIrPin`, and `detectDrift()`'s real `clearPin()` is undone by `pinNodeEntry()` the moment any
later node with a column is entered in the SAME run. Both consumers key on exactly that field, so the
card RUFU-1093 measured (`in-review`, `status='failed'`, pin `b77735ca:127390` / node `merge`) had no
recovery owner at all: the unrun-gate arm refuses a non-null pin, and no retry patch builder nulls it.
That is AGENTS.md's forbidden shape — a refusal whose named recovery owner reads a different fact than
the producer writes.

The contract this module enforces is therefore NAME COUPLING, not wording policy: the producer writes
`WORKFLOW_DRIFT_PARK_MESSAGE`, every matcher calls `isWorkflowDriftParkError()`, and a test
(`__tests__/workflow-drift-park-contract.test.ts`) proves the classifier accepts the producer's own
constant. Rewording the sentence then updates the matcher by construction; rewording one side alone is
a compile break or a red test rather than an orphaned population of parked cards.

The sentence is moved here BYTE-IDENTICAL from `handle-graph-failure.ts`, punctuation included. It is
NOT reworded: `workflow-ir-pin-wiring.test.ts` and the `getTaskMergeBlocker` stall projections read
this text, and a reworded sentence re-typed on the matching side is the exact drift this card removes.
*/

/** The class prefix the producer's sentence begins with. Matchers never re-type it. */
export const WORKFLOW_DRIFT_PARK_PREFIX = "Workflow drift park:";

/** The clause inside the sentence that ASSERTS the stale pin was cleared. A refusal whose
 *  prose promises this while `workflowIrPin` is still on the row is the defect RUFU-1252 removes. */
export const WORKFLOW_DRIFT_STALE_PIN_CLAUSE = "Stale IR pin cleared";

/**
 * The full refusal the drift-park arm writes to `tasks.error` and to the card's History line.
 * Byte-identical to the string that was inline in `handle-graph-failure.ts` before RUFU-1252.
 */
export const WORKFLOW_DRIFT_PARK_MESSAGE =
  "Workflow drift park: the workflow definition changed under this run (pinned node/column no longer in the current IR). Stale IR pin cleared — requeue the task to re-resolve the current workflow and continue.";

/**
 * Is this `task.error` the drift-park refusal class?
 *
 * Matches the class's two structural parts (prefix + stale-pin clause) rather than the whole
 * sentence, so an appended diagnostic survives, and requires BOTH — a card whose error merely
 * mentions drift in prose, or an unrelated `failed` sentence, is NOT this class and no automatic
 * lane may clear its badge on the strength of this predicate.
 */
export function isWorkflowDriftParkError(error: unknown): boolean {
  if (typeof error !== "string") return false;
  return error.startsWith(WORKFLOW_DRIFT_PARK_PREFIX)
    && error.includes(WORKFLOW_DRIFT_STALE_PIN_CLAUSE);
}

/** Closed verdict set for "may this pinned entry still be reached by a future traversal?". */
export type WorkflowDriftPinClass = "absent" | "stale" | "live";

/**
 * The row-level pin triple, in the shape `serialization.ts` hands back. `workflowIrPinColumnId`
 * arrives as `undefined` for a stored empty string (`row.workflowIrPinColumnId || undefined`), and
 * an empty string reaching a pin directly (slim projections, the raw row) means "no column", so
 * both spellings normalize to `undefined` here. Treating `''` as a column that exists would answer
 * `stale` for a perfectly live pin — the measured RUFU-1093 row carries `''`.
 *
 * Also accepts an already-built {@link WorkflowIrPin} (`{ nodeId, irHash, columnId }`). Without that
 * branch a caller holding a pin object rather than a row triple would read `absent` — the silent
 * wrong verdict, because "no pin" and "I looked at the wrong field" would be the same answer.
 */
export function workflowDriftPinFromRow(row: {
  workflowIrPin?: string | null;
  workflowIrPinNodeId?: string | null;
  workflowIrPinColumnId?: string | null;
  nodeId?: string | null;
  irHash?: string | null;
  columnId?: string | null;
} | undefined | null): WorkflowIrPin | undefined {
  if (!row) return undefined;
  // Pin-object spelling takes precedence: it is the narrower, unambiguous shape.
  if (typeof row.nodeId === "string" && row.nodeId && typeof row.irHash === "string" && row.irHash) {
    const column = row.columnId;
    return { nodeId: row.nodeId, irHash: row.irHash, columnId: column ? column : undefined };
  }
  const irHash = row.workflowIrPin;
  const nodeId = row.workflowIrPinNodeId;
  if (!irHash || !nodeId) return undefined;
  const rawColumn = row.workflowIrPinColumnId;
  return { nodeId, irHash, columnId: rawColumn ? rawColumn : undefined };
}

/**
 * Classify a stored pin against a FRESHLY resolved workflow graph.
 *
 * Built on the same `detectWorkflowDrift` authority the graph runner uses, so the sweep's verdict and
 * the runner's guard cannot disagree about what "drifted" means. A pin whose node or column the
 * current graph no longer knows is `stale` by definition: no future traversal can enter it, so the
 * only thing it can still do is re-fire the drift guard forever. A pin the graph still resolves
 * cleanly is `live` and no automatic lane may null it (operator AC5).
 *
 * @param ir  the graph resolved by the caller through the SAME selection -> definition ->
 *            `parseWorkflowIr` chain the next dispatch will use. Deliberately not typed as
 *            possibly-undefined: an unreadable graph must be reported by the caller as
 *            "unresolvable" and refuse, never become a guessed verdict here.
 */
export function classifyWorkflowDriftPin(
  ir: WorkflowIr,
  pinRow: Parameters<typeof workflowDriftPinFromRow>[0],
): WorkflowDriftPinClass {
  const pin = workflowDriftPinFromRow(pinRow);
  if (!pin) return "absent";
  return detectWorkflowDrift(ir, pin) ? "stale" : "live";
}

/** The store surface {@link resolveWorkflowDriftGraph} needs. Structural, so a CLI command holding only a
 *  TaskStore, an engine sweep holding the full store, and a test fake all satisfy it without a cast. */
export interface WorkflowDriftGraphStore {
  getTaskWorkflowSelection?: (taskId: string) => { workflowId: string } | undefined | Promise<{ workflowId: string } | undefined>;
  getTaskWorkflowSelectionAsync?: (taskId: string) => Promise<{ workflowId: string } | undefined>;
  getWorkflowDefinition?: (id: string) => Promise<{ ir?: unknown } | undefined>;
}

/**
 * Resolve the graph the NEXT dispatch of this card will actually interpret, or report that it cannot be
 * resolved by returning `undefined`.
 *
 * FNXC:WorkflowDriftPark 2026-11-29-20:55 (RUFU-1252):
 * This is the premise's ONLY resolution authority, deliberately mirroring
 * `WorkflowGraphTaskRunRunner.run()`'s own chain (selection -> builtin/custom definition ->
 * `parseWorkflowIr`) rather than reusing `resolveWorkflowIrForTask`. The latter is the right helper
 * everywhere else precisely BECAUSE it degrades: an unreadable selection or a missing definition falls
 * back to the project default graph instead of failing. For pin classification that degradation is
 * fatal in the dangerous direction - the default graph does not contain a custom workflow's `merge` node,
 * so a card whose own workflow was merely unreadable would be reported as holding a `stale` pin and an
 * automatic lane would null a pin that is live on the workflow the card really runs.
 *
 * Every one of the runner's four own refusals (a throwing selection read, no selection, no definition or
 * a throwing definition read, an IR that will not parse) returns `undefined` here, because a card in any
 * of them is a card the runner will not run a graph on either, so nothing can be said about its pin.
 */
export async function resolveWorkflowDriftGraph(
  store: WorkflowDriftGraphStore,
  taskId: string,
): Promise<WorkflowIr | undefined> {
  let selection: { workflowId: string } | undefined;
  try {
    selection = store.getTaskWorkflowSelectionAsync
      ? await store.getTaskWorkflowSelectionAsync(taskId)
      : await Promise.resolve(store.getTaskWorkflowSelection?.(taskId));
  } catch {
    return undefined;
  }
  if (!selection?.workflowId) return undefined;
  let definition: { ir?: unknown } | undefined;
  try {
    definition = isBuiltinWorkflowId(selection.workflowId)
      ? getBuiltinWorkflow(selection.workflowId)
      : await store.getWorkflowDefinition?.(selection.workflowId);
  } catch {
    return undefined;
  }
  if (!definition) return undefined;
  try {
    return parseWorkflowIr(definition.ir as WorkflowIr);
  } catch {
    return undefined;
  }
}

/**
 * The patch an operator-initiated Retry should add for a drift-parked card, or `{}` when none is owed.
 *
 * FNXC:WorkflowDriftPark 2026-11-29-20:55 (RUFU-1252):
 * Retry already nulls `status`/`error`, so a drift-parked card that gets only that keeps the field whose
 * non-nullity makes the next run drift again: the operator presses the door and the card re-parks itself.
 * The pin is nulled here ONLY when a freshly resolved graph proves it unreachable. An unreadable graph (the
 * `undefined` the caller may or may not have) yields `{}` - fail-closed, because nulling a pin the card's
 * own workflow still needs would destroy resume state to service a premise that was never measured.
 *
 * The caller must pass an `ir` from {@link resolveWorkflowDriftGraph}, never from
 * `resolveWorkflowIrForTask`: the degraded default graph is the AC5 violation this helper exists to avoid.
 */
export function workflowDriftRetryPinClear(
  task: Parameters<typeof workflowDriftPinFromRow>[0] & { error?: string | null },
  ir: WorkflowIr | undefined,
): {
  workflowIrPin?: string | null;
  workflowIrPinNodeId?: string | null;
  workflowIrPinColumnId?: string | null;
} {
  if (!isWorkflowDriftParkError(task.error)) return {};
  if (!ir) return {};
  if (classifyWorkflowDriftPin(ir, task) !== "stale") return {};
  return { workflowIrPin: null, workflowIrPinNodeId: null, workflowIrPinColumnId: null };
}

/*
FNXC:WorkflowDriftPark 2026-11-29-18:19 (RUFU-1252):
The helpers over the bounded per-card clear register declared in `types/task/task-core.ts` (where the key
constant and its episode shape live beside every other metadata register). Read and bump live HERE
because they are part of the refusal-class contract: the pass that enforces the bound and the surface
that reads it must not each grow their own arithmetic over a jsonb blob.
*/

/** Read the register defensively: absent, `null`, or a malformed shape means "no clears recorded",
 *  which admits. Over-arming invents a freeze; under-arming reproduces the unbounded spin. */
export function readWorkflowDriftParkClearEpisode(
  sourceMetadata: Record<string, unknown> | undefined,
): WorkflowDriftParkClearEpisode | undefined {
  const raw = sourceMetadata?.[WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY];
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Partial<WorkflowDriftParkClearEpisode>;
  if (typeof candidate.clearCount !== "number" || !Number.isFinite(candidate.clearCount)
    || candidate.clearCount < 1) return undefined;
  if (typeof candidate.lastAt !== "string" || Number.isNaN(Date.parse(candidate.lastAt))) return undefined;
  return {
    clearCount: Math.floor(candidate.clearCount),
    firstAt: typeof candidate.firstAt === "string" ? candidate.firstAt : candidate.lastAt,
    lastAt: candidate.lastAt,
    lastPinClass: candidate.lastPinClass === "stale" || candidate.lastPinClass === "live"
      ? candidate.lastPinClass
      : "absent",
  };
}

/** True when the next accepted clear would exceed the budget. An episode whose window has fully
 *  elapsed is expired and admits again — the bound is per-window, not lifetime. */
export function workflowDriftParkClearBudgetExhausted(
  episode: WorkflowDriftParkClearEpisode | undefined,
  nowMs: number,
): boolean {
  if (!episode) return false;
  const startedMs = Date.parse(episode.lastAt);
  if (Number.isNaN(startedMs)) return false;
  if (nowMs - startedMs > WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS) return false;
  return episode.clearCount >= MAX_WORKFLOW_DRIFT_PARK_CLEARS;
}

/**
 * Author the register patch for one accepted clear. Re-keys the window when the previous episode has
 * expired, and preserves `firstAt` while inside it so the operator can read how long the episode has
 * run. Written KEY-level through `sourceMetadataPatch` so every other provenance key survives.
 */
export function buildWorkflowDriftParkClearPatch(
  episode: WorkflowDriftParkClearEpisode | undefined,
  pinClass: WorkflowDriftPinClass,
  nowIso: string,
): { sourceMetadataPatch: Record<string, unknown> } {
  const nowMs = Date.parse(nowIso);
  const priorStart = episode ? Date.parse(episode.lastAt) : Number.NaN;
  const inWindow = episode !== undefined
    && !Number.isNaN(priorStart)
    && nowMs - priorStart <= WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS;
  const next: WorkflowDriftParkClearEpisode = {
    clearCount: inWindow ? (episode as WorkflowDriftParkClearEpisode).clearCount + 1 : 1,
    firstAt: inWindow ? (episode as WorkflowDriftParkClearEpisode).firstAt : nowIso,
    lastAt: nowIso,
    lastPinClass: pinClass,
  };
  return {
    sourceMetadataPatch: { [WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY]: next },
  };
}
