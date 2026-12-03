import type { WorkflowIr } from "../workflows/workflow-ir-types.js";
import { resolveFastLaneRoute, type FastLaneTask } from "../workflows/workflow-fast-lane.js";
import type { WorkflowIrResolverStore, WorkflowSelection } from "../workflows/workflow-ir-resolver.js";
import { resolveWorkflowIrForTaskWithProvenance } from "../workflows/workflow-ir-resolver.js";
import { resolveReviewColumns } from "../workflows/workflow-lifecycle-traits.js";
import {
  isWorkflowOptionalGroupEnabled,
  resolveWorkflowOptionalSteps,
} from "../workflows/workflow-optional-steps.js";

/*
FNXC:RequiredPreMergeSteps 2026-08-22-21:12:
An enabled optional group is a required merge gate even before it has produced a
result. Plan Review, Code Review, and Browser Verification omit `phase`, so they
resolve to pre-merge and must be included alongside groups that ran in earlier lanes.
Merge doors pass this resolved set while recovery scanners retain legacy result-only
semantics so they can discover and repair resultless cards.
FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC4): "recovery scanners" here means the
DISCOVERY side (revival row scans, FN-9243 reseed search). Disposal-side consumers that reason
about an already-proven-blocked card — the in-review stall classifier and the store hydration
sites — forward this set so their refusal sentence matches the door's byte-for-byte.
*/
/** Resolves enabled optional-group ids that must have a terminal pre-merge result. */
export function resolveRequiredPreMergeStepIds(
  ir: WorkflowIr,
  enabledWorkflowSteps: readonly string[] | undefined,
  task?: FastLaneTask,
): ReadonlySet<string> {
  /*
  FNXC:FastLane 2026-08-29-03:15:
  Fast mode records skipped pre-merge group evidence, but the merge door must also understand the
  route itself. Otherwise a stale enabledWorkflowSteps list can demand a gate that Fast deliberately
  never dispatches. Unsupported Fast workflow shapes return an inactive route and retain standard
  merge requirements.
  */
  if (task && resolveFastLaneRoute(ir, task).active) return new Set();
  return new Set(
    resolveWorkflowOptionalSteps(ir)
      .filter((step) => step.phase === "pre-merge")
      /*
      FNXC:ReportingOnlyGroup 2026-08-26-06:56:
      A reporting group records what it observed; it carries no approval, so requiring one from it can
      only produce a false blocker. Measured: the Documentation milestone returned an advisory REVISE,
      which records `advisory_failure`, which this set turned into "task has enabled pre-merge
      workflow steps without a current approval" — a reporter holding the merge door shut.
      */
      .filter((step) => !step.reportingOnly)
      .filter((step) => isWorkflowOptionalGroupEnabled(enabledWorkflowSteps, step.templateId, step.defaultOn))
      .map((step) => step.templateId),
  );
}

export type PreMergeGateResolution = "not-workflow-aware" | "no-selection" | "read-failed" | "selection";

/*
FNXC:WorkflowAdmissionReadCause 2026-12-03-14:10 (RUFU-1323, item 3 of RUFU-1322):
`read-failed` used to be the whole answer. `resolvePreMergeGateForTask` caught the selection read and
threw the error away, and `GET /tasks/:id/workflow-admission` answered the operator's question
"why can't this card enter work?" with a bare `{ resolution: "read-failed" }` — measured on
`GET /api/tasks/STAS-511/workflow-admission?projectId=proj_203869387892476c`, which returned
`{ allApproved: false, gates: [], requiredGateIds: [], resolution: "read-failed" }` with no cause at all.
Three different failures produced that one string: this transaction read throwing, the caller having no
engine handle at all, and the admission decision read throwing. Those are three different operator
actions, so they now carry three different readers.

The payload is a CLOSED CLASSIFICATION, never the error text. The message an unreadable store returns
carries connection strings and credentials (`postgres://user:***@host`), and this object is
rendered on an operator-facing HTTP surface; the classifier therefore reads only enough of the value to
place it in a bucket and returns enums. The full error keeps its own home in the engine log.
*/
/** Which read failed. One grammar across the core helper and the route that surfaces it. */
export type WorkflowGateReadFailureReader = "workflow-selection" | "admission-decision" | "engine-handle";

/** What kind of failure it was. `unavailable` means the reader was never there, not that it broke. */
export type WorkflowGateReadFailureKind =
  | "connection"
  | "timeout"
  | "refused"
  | "programmer-fault"
  | "unavailable"
  | "unknown";

export interface WorkflowGateReadFailure {
  reader: WorkflowGateReadFailureReader;
  kind: WorkflowGateReadFailureKind;
}

/**
 * Place a caught value into the closed vocabulary above, reading NOTHING beyond the error name, its
 * `code`, and enough of its message to tell a transport failure from a server refusal. Never echoes
 * the message back: the caller gets an enum it can assert on and a surface it can render.
 */
export function classifyWorkflowGateReadFailure(
  err: unknown,
  reader: WorkflowGateReadFailureReader = "workflow-selection",
): WorkflowGateReadFailure {
  if (err instanceof TypeError || err instanceof ReferenceError) {
    return { reader, kind: "programmer-fault" };
  }
  const code = typeof (err as { code?: unknown })?.code === "string"
    ? ((err as { code: string }).code).toLowerCase()
    : "";
  const message = (err instanceof Error ? err.message : typeof err === "string" ? err : "").toLowerCase();
  const haystack = `${code} ${message}`;
  // A server refusal is not a transport failure: the statement reached the database and was rejected
  // (a cancelled `lock timeout` read is the measured shape), which is an actionable, different lesson.
  if (/canceling statement|lock timeout|statement timeout|permission denied|does not exist|syntax error/.test(haystack)) {
    return { reader, kind: "refused" };
  }
  if (/econnrefused|econneshrink|econntimedout|connection refused|connection terminated|server closed|socket hang ?up|econnreset|epipe|unavailable|cannot connect|no connection/.test(haystack)) {
    return { reader, kind: "connection" };
  }
  if (/etimedout|timed? ?out|deadline/.test(haystack)) {
    return { reader, kind: "timeout" };
  }
  return { reader, kind: "unknown" };
}

/*
FNXC:OrphanGateRowScope 2026-11-27-17:55 (RUFU-1071, Step 2):
ONE honest answer to "which gates does this card require?" for a caller holding a `ResolvedPreMergeGate`.

`resolvePreMergeGateForTask` fills `requiredPreMergeStepIds` with an EMPTY set when
`resolution === "not-workflow-aware"` — a store with no selection readers (a legacy embedder, a test
double), whose documented contract is result-only admission. Handing that empty set to a merge door
states something the resolver never proved: it looks like an authoritative "this card requires no
gate", and `getTaskMergeBlocker`'s row scans would honour it the moment a non-empty-set-only rule is
dropped. `undefined` is the shape that means "no identity", so the door says exactly that.

The helper deliberately does NOT collapse `read-failed` to `undefined`: a present-but-failing reader is
already refused at every merge door by the `provenance === "default" && !selectionAbsent` guard above
its call site, and a recovery lane that reads `read-failed` must keep seeing the gates the card may
still run rather than a blank slate.

Step 3's orphan-row owner (`engine/src/self-healing/reconcile-review-lane-delivery-gaps.ts`) consumes
the SAME gate object and reads `resolution` off it rather than re-deriving authority, so the door and
the retire owner cannot disagree about what is required — which is also what keeps the FN-7720 operator
bypass and this sweep selecting the same gates.
*/
/** The required-gate identity a merge door may forward, or `undefined` when the resolution proves none. */
export function deriveRequiredPreMergeStepIds(gate: ResolvedPreMergeGate): ReadonlySet<string> | undefined {
  return gate.resolution === "not-workflow-aware" ? undefined : gate.requiredPreMergeStepIds;
}

export type ResolvedPreMergeGate = {
  reviewColumns: ReadonlySet<string>;
  requiredPreMergeStepIds: ReadonlySet<string>;
  provenance: "selection" | "default";
  selectionAbsent?: boolean;
  resolution: PreMergeGateResolution;
  /** Exact selection used to resolve this gate; recovery passes it to the transactional seed fence. */
  expectedWorkflowSelection: WorkflowSelection | null;
  /**
   * Set only when `resolution === "read-failed"`: the closed classification of the read that threw.
   * Absent on every other resolution, so `resolution: "read-failed"` without this field means a build
   * that could not classify the failure, never a build that proved there was none.
   */
  readFailure?: WorkflowGateReadFailure;
};

/*
FNXC:PreMergeGateResolution 2026-08-23-08:51:
FN-180 restores main's deleted `Legacy direct-merger callers have no workflow selection to resolve.
Keep their historical admission semantics; graph-owned tasks supply one.` carve-out without treating a
fallback IR as proof that a task enabled its default review gates. The real PostgreSQL TaskStore always
exposes selection readers; `not-workflow-aware` is only for legacy embedders and test doubles, and keeps
result-only semantics. A present reader that returns no selection makes builtin:coding the real task
workflow and can require its default-on gates; a read failure and a selected workflow that degrades to
default both fail closed at merge doors with `merge gate could not resolve the task workflow`.
*/
export async function resolvePreMergeGateForTask(
  store: WorkflowIrResolverStore,
  taskId: string,
  enabledWorkflowSteps: readonly string[] | undefined,
  task?: FastLaneTask,
): Promise<ResolvedPreMergeGate> {
  const resolverStore = store as WorkflowIrResolverStore & {
    getTaskWorkflowSelection?: (id: string) => unknown;
    getTaskWorkflowSelectionAsync?: (id: string) => Promise<unknown>;
  };
  const readSelection = resolverStore.getTaskWorkflowSelectionAsync
    ? () => resolverStore.getTaskWorkflowSelectionAsync!(taskId)
    : typeof resolverStore.getTaskWorkflowSelection === "function"
      ? () => Promise.resolve(resolverStore.getTaskWorkflowSelection!(taskId))
      : undefined;

  let resolution: PreMergeGateResolution;
  let selection: unknown;
  let readFailure: WorkflowGateReadFailure | undefined;
  if (!readSelection) {
    resolution = "not-workflow-aware";
  } else {
    try {
      selection = await readSelection();
      resolution = selection ? "selection" : "no-selection";
    } catch (err: unknown) {
      resolution = "read-failed";
      readFailure = classifyWorkflowGateReadFailure(err, "workflow-selection");
    }
  }

  // Reuse the public resolver with the already-read selection so its IR fallback and prompt overrides
  // remain canonical without issuing a second selection read that could race this classification.
  const cachedSelectionStore = Object.create(resolverStore) as WorkflowIrResolverStore;
  cachedSelectionStore.getTaskWorkflowSelection = () => selection as never;
  cachedSelectionStore.getTaskWorkflowSelectionAsync = async () => selection as never;
  const resolved = await resolveWorkflowIrForTaskWithProvenance(cachedSelectionStore, taskId);
  const selectionAbsent = resolution === "not-workflow-aware" || resolution === "no-selection";
  /*
  FNXC:NoVerdictReviewRecovery 2026-09-23-20:18:
  Recovery must seed against the exact selection that produced its required-gate decision. Returning
  a copied selection lets the transactional continuation writer reject an operator workflow change
  rather than re-running a coincidentally named node from a stale classification.
  */
  const expectedWorkflowSelection = selection && typeof selection === "object"
    && typeof (selection as Partial<WorkflowSelection>).workflowId === "string"
    && Array.isArray((selection as Partial<WorkflowSelection>).stepIds)
    && (selection as Partial<WorkflowSelection>).stepIds!.every((stepId) => typeof stepId === "string")
    ? {
      workflowId: (selection as WorkflowSelection).workflowId,
      stepIds: [...(selection as WorkflowSelection).stepIds],
    }
    : null;
  return {
    reviewColumns: new Set(resolveReviewColumns(resolved.ir)),
    requiredPreMergeStepIds: resolution === "not-workflow-aware"
      ? new Set<string>()
      : resolveRequiredPreMergeStepIds(resolved.ir, enabledWorkflowSteps, task),
    provenance: resolution === "read-failed" ? "default" : resolved.source,
    selectionAbsent,
    resolution,
    expectedWorkflowSelection,
    ...(readFailure ? { readFailure } : {}),
  };
}
