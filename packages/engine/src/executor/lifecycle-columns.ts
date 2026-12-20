/**
 * FNXC:CodeOrganization 2026-08-03-12:50:
 * Workflow lifecycle column resolvers peeled from executor.ts (U4 Slice A pure helpers).
 * Fail-soft to legacy ids; re-exported from executor.ts for callers/tests that import the facade.
 *
 * FNXC:WorkflowLifecycleTraits 2026-07-19-09:10 (U5b / KTD-10 / KTD-1):
 * Every executor "requeue to backlog for retry/resume" rebound targets the task's
 * TRAIT-derived backlog column (resolveReboundTarget: hold → intake → first), not the
 * literal "todo". builtin:coding resolves to `todo` so the default pipeline is
 * byte-identical; a custom/renamed workflow lands its recovered card in a valid
 * backlog column. These are the KTD-1 RECOVERABLE rebounds (they preserve progress /
 * resume state); the KTD-1 exhaustion parks (FN-8141 blocked, retry-exhausted) set
 * status:"failed" in place WITHOUT a move and are intentionally untouched here.
 * One IR resolution per rebound (a recovery path, not an enumeration loop); any
 * resolution failure falls back to the legacy "todo" so a rebound is never stranded.
 *
 * FNXC:WorkflowLifecycleColumns 2026-07-30-15:10 (Phase C convergence):
 * THE "ALREADY THERE?" GUARDS NOW COMPARE AGAINST THIS RESULT. Eight call sites read
 * X.column !== "todo" before moving to the resolved column — so on a renamed board the
 * guard was ALWAYS true and the engine issued a move into the column the card was already
 * in. That is a real move: moveTaskInternal runs the reset-on-entry effects again. At the
 * preserveProgress: false site (stale workflow parse pins) it reset step progress a second
 * time on a card that had only been re-checked, and every site re-ran the status/error/pause
 * clears. The move TARGET was converted here in U5b; the guards in front of it were not,
 * which is the half-conversion shape: the correct target reached through a check that could
 * not see it. Each site now resolves once and uses the same value for both.
 *
 * FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
 * This module no longer only RESOLVES columns. `moveTaskToReboundLane` is the one place a rebound
 * MOVE is admitted, because resolution alone cannot refuse a destination: a resolved target the
 * source lane may not reach is a refusal, and a refusal needs to know the source lane — which is
 * why the resolver and the guard now sit behind one call.
 */
import type { MoveTaskOptions, TaskDetail, TaskStore, WorkflowIr, WorkflowSelectionCache } from "@fusion/core";
import {
  columnHasFlag,
  resolveCompleteColumn,
  resolveContainedBackwardTarget,
  resolveLifecycleColumns,
  resolveReboundTarget,
  resolveTerminalColumns,
  resolveWorkflowIrForTask,
  TransitionRejectionError,
} from "@fusion/core";
import {
  containmentLiveSignature,
  shouldLogContainmentRefusal,
} from "../execution/lifecycle-move.js";
import { diagnosticSignature, logDiagnosticOnce } from "../util/durable-diagnostic-log.js";

/**
 * The task's completion column, fail-soft to the legacy id. Mirrors
 * `resolveReboundColumnFor` below: one IR resolution on a rare guard path, and a
 * resolution failure must keep today's behaviour rather than answer "not terminal".
 */
/** The terminal ids from before workflows owned the vocabulary. */
export const LEGACY_TERMINAL_COLUMNS: readonly string[] = ["done"];

/*
FNXC:WorkflowResolvedColumns 2026-07-30-19:10 (exported for the follow-up dedup paths):
EXPORTED rather than copied. `eval-followups.ts` and `pr-comment-handler.ts` each carried their own
Closed-followup guards use this resolver for the same question, and a third
and fourth copy of the union-with-legacy reasoning is exactly the drift this program exists to remove.
Nothing else about the function changes.
*/
export async function resolveTerminalColumnsFor(
  store: TaskStore,
  taskId: string,
  /*
  FNXC:WorkflowLifecycleColumns 2026-08-12-00:20:
  Optional caller-owned IR and selection caches let sweeps read one IR per workflow and one
  selection per task. Single-task callers pass neither and retain the original behavior.
  */
  irCache?: Map<string, Awaited<ReturnType<typeof resolveWorkflowIrForTask>>>,
  selectionCache?: WorkflowSelectionCache,
): Promise<readonly string[]> {
  /*
  FNXC:WorkflowLifecycleColumns 2026-07-30-21:40 (PR #2568 review — greptile):
  THE UNION IS DELIBERATE, and the `catch` alone was not enough.

  `resolveWorkflowIrForTask` does NOT throw when a custom workflow definition is
  missing, corrupt or unavailable — it returns the BUILT-IN IR. So the catch below
  only covers hard failures, while the common degraded case hands back a
  valid-looking default whose terminals are `done`/`archived`. A renamed board in
  that state would resolve terminals that do not include its own terminal column,
  and this guard would go inert exactly as it did before the conversion.

  Unioning with the legacy pair closes that: a resolvable board contributes its real
  terminals, and the legacy ids remain recognised whether they came from a genuine
  default workflow or from a silent substitution.

  Over-inclusion is the SAFE direction here, and that is why a union is acceptable
  rather than sloppy. This guard answers "is the card already finished, so skip
  parking?" — being too inclusive occasionally skips parking a card that was not
  really terminal; being too exclusive MOVES a finished card out of its terminal
  column, which is the failure the conversion exists to prevent.
  */
  try {
    const resolved = resolveTerminalColumns(await resolveWorkflowIrForTask(store, taskId, irCache, selectionCache));
    return [...new Set([...resolved, ...LEGACY_TERMINAL_COLUMNS])];
  } catch {
    return LEGACY_TERMINAL_COLUMNS;
  }
}

/*
FNXC:WorkflowLifecycleColumns 2026-07-30-15:20 (fleet — executor.ts cluster):
The workflow's COMPLETE column, for the guards that ask "has this card finished?" and mean
completion specifically. `resolveTerminalColumnsFor` above returns the same workflow completion role for membership guards.

Same shape as the two helpers beside it: resolve from the task's own workflow, fall back to
the legacy id. `resolveWorkflowIrForTask` does not throw on a missing definition — it returns
the built-in default — so the catch covers hard failures only.
*/
export async function resolveCompleteColumnFor(store: TaskStore, taskId: string): Promise<string> {
  try {
    return resolveCompleteColumn(await resolveWorkflowIrForTask(store, taskId)) ?? "done";
  } catch {
    return "done";
  }
}

export async function resolveReboundColumnFor(store: TaskStore, taskId: string): Promise<string> {
  try {
    return resolveReboundTarget(await resolveWorkflowIrForTask(store, taskId)) ?? "todo";
  } catch {
    return "todo";
  }
}

/*
FNXC:WorkflowLifecycleColumns 2026-07-30-18:10 (tightening my own rule against #2765):
Does this IR express ANY lifecycle intent? #2765 published the general form of the distinction I hit
in the no-wip fix: an empty role result means either DECLARED AND EMPTY (a v2 board the operator
wrote that genuinely lacks the lane — a guard should act on it) or SYNTHESIZED (a v1 graph upgraded
in place; `synthesizeDefaultColumns` emits `{ id, name: id, traits: [] }` for the five default ids,
so every role resolves undefined even though those columns ARE the legacy lanes).

My first discriminator proxied this with "hold and review are both undefined". That is right for the
boards under test and wrong in general: a v2 workflow declaring, say, intake and complete but no
hold/wip/review would read as SYNTHESIZED and the resume router would proceed into a wip lane the
board does not have — the same failure the guard exists to stop, one case narrower.

`resolveLifecycleColumns` returns all six roles, so the honest question is whether ANY of them
resolved. Checking two of six was a proxy for that; this checks the thing.
*/
export function declaresAnyLifecycleRole(lifecycle: ReturnType<typeof resolveLifecycleColumns>): boolean {
  if (!lifecycle) return false;
  return Object.values(lifecycle).some((columnId) => columnId !== undefined);
}

/*
FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
Does THIS task's workflow give THIS column the `hold` (ready-lane) trait?

The merge boundary asks this question because the ready lane is the one lane whose exits the
engine does not own: `ROLE_TRANSITIONS` lets a hold card go to WIP (and that crossing is
KTD-2's scheduler-only seam in `execution/hold-release.ts`) or back to intake. A merge-class
column is not among them, so a merge attempt that finds the card resting in its ready lane
cannot move it anywhere, and the store's bare `Invalid transition` was being laundered into
`AUTO_MERGE_RETRY_FAILED`.

Trait, never a column literal, so a renamed board (`queued`, `backlog`, `ready`) is covered.
An IR that cannot be read answers `false`, which keeps today's behaviour on the degraded path
rather than inventing a refusal the workflow was never asked about.
*/
export async function columnDeclaresHoldTrait(
  store: TaskStore,
  taskId: string,
  columnId: string,
): Promise<boolean> {
  try {
    return columnHasFlag(await resolveWorkflowIrForTask(store, taskId), columnId, "hold");
  } catch {
    return false;
  }
}

/** What a guarded rebound did — or why it deliberately moved nothing. */
export interface ReboundLaneMoveResult {
  /** The column the rebound resolved to, for the caller's own diagnostics. */
  reboundColumn: string;
  moved: boolean;
  /** The lane the card is in at decision time. */
  column: string;
  /** Set only when nothing moved: why the card was left where it is. */
  disposition?: "no-task" | "already-there" | "retained";
}

/*
FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
THE rebound move, with containment asked BEFORE the move.

Twenty engine recovery sites rebound a card to `resolveReboundColumnFor` — the workflow's ready
lane — to retry it. Each one called `store.moveTask` raw. Raw is the fail-open door: those calls
pass no `moveSource`, and core's direction policy (`evaluateLifecycleDirectionPostcondition`,
F1/F2/F5) reads the RAW option, so an option-less call is the documented operator-compatible
legacy route and the policy never sees the move. The durable table then allows `in-review → todo`
outright. Measured on the live board: an approved card sitting in review was rebound to `todo`,
and its own merge retry could no longer leave the ready lane, because the only legal exit from a
hold column is WIP and that crossing is the scheduler's alone.

So the destination is now checked against the SOURCE lane, using core's own adjacency rule
(`resolveContainedBackwardTarget`: review/merge-class may step back to WIP, WIP may step back to
hold, nothing else steps back automatically). Since RUFU-1131 the store authority reads the RESOLVED
mover source, so an undeclared automatic step to the ready lane is refused for every governed
source. Three dispositions:

- governed source (WIP/review/merge-class lane) — the card is RETAINED in place with one bounded
  History line; its delivery owner (same-node re-arm, review-lane auto-merge retry, or an operator)
  re-enters it. The seam never reaches the move below for a governed card.
- ungoverned source (intake, or a lane the workflow declares no role for) — today's forward or
  role-less move, now declared explicitly as `moveSource: "engine"`; a residual authority refusal is
  converted into the retained disposition with a bounded History line instead of throwing inside a
  recovery path.
- the live row itself cannot be read — degrades to the declared engine move, the same fail-open
  discipline the IR read below already follows. A row that merely does not exist (deleted card) is
  not this path — that one stops the move, because there is nothing to move.

The refusal is a sighting record, not a state record: it reuses `containmentLiveSignature` +
`shouldLogContainmentRefusal` + `logDiagnosticOnce`, the same signature and window every other
containment refusal writes, so one card cannot be silent for one refusal and chatty for another.
*/
export async function moveTaskToReboundLane(
  store: TaskStore,
  taskId: string,
  options?: MoveTaskOptions,
): Promise<ReboundLaneMoveResult> {
  const reboundColumn = await resolveReboundColumnFor(store, taskId);
  /*
  The live row is what containment judges, so its ABSENCE must not read as a verdict. A row that
  cannot be read — a store under repair, a partial test double — degrades to the pre-conversion move,
  the same fail-open discipline the IR read below already follows and the same one `task-creation.ts`
  applies to its admission guard: a guard that turns a broken read into a refusal makes recovery
  hostage to the store it is recovering through. A read that SUCCEEDS and finds no card is a different
  fact and still stops here, because there is nothing to move.
  */
  let live: TaskDetail | undefined;
  let rowReadable = true;
  try {
    live = await store.getTask(taskId);
  } catch {
    rowReadable = false;
  }
  if (rowReadable && !live) return { reboundColumn, moved: false, column: reboundColumn, disposition: "no-task" };
  if (live && live.column === reboundColumn) return { reboundColumn, moved: false, column: live.column, disposition: "already-there" };

  let ir: WorkflowIr | undefined;
  if (rowReadable && live) {
    try {
      ir = await resolveWorkflowIrForTask(store, taskId);
    } catch {
      // Hard resolution failure: containment degrades to today's move rather than inventing a
      // refusal about a board nobody could read. (A merely MISSING definition is not this path —
      // `resolveWorkflowIrForTask` answers with the built-in IR, whose traits ARE declared, so the
      // default pipeline is governed here exactly as a custom v2 board is.)
      ir = undefined;
    }
  }
  if (ir && live) {
    /*
    The governed-source test mirrors `resolveContainedBackwardTarget`'s own class test through the
    same `columnHasFlag` primitive it uses. It is stated here because the resolver answers
    `undefined` for TWO different facts — "this lane steps back nowhere" and "this lane's adjacent
    lane is undeclared" — and those two must not share a disposition: the first is ungoverned
    (leave today's move alone), the second is governed and has nowhere legal to go (retain).
    */
    const governedSource = columnHasFlag(ir, live.column, "humanReview")
      || columnHasFlag(ir, live.column, "mergeOrchestration")
      || columnHasFlag(ir, live.column, "mergeBlocker")
      || columnHasFlag(ir, live.column, "countsTowardWip");
    if (governedSource) {
      /*
      The adjacency answer is consumed, never re-derived (the FN-6064 / F2 lesson: a mover that
      re-encodes a shipped rule drifts from it). Both review-class lanes therefore land here with
      different verdicts under RUFU-670, but RUFU-1131 (2026-12-19) tightens the store authority:
      the validator now reads the RESOLVED source, so this seam's undeclared move is refused for EVERY
      governed source — F5 refuses the WIP -> ready-lane crossing (no registered planning reason
      authorises it), and F2 refuses a merge-orchestration lane stepping back two ranks to the ready
      lane (RUFU-534's `merge -> hold` release edge predates the tightened reading and has no
      registered reason either). A governed card therefore NEVER reaches the move below: it is
      retained in place and its delivery owner (same-node re-arm, review-lane auto-merge retry, or an
      operator) re-enters it. Only an UNGOVERNED source (intake, or a lane with no lifecycle role)
      keeps today's forward/role-less move, declared explicitly as an engine move below.
      */
      const contained = resolveContainedBackwardTarget(ir, live.column);
      const signature = containmentLiveSignature(live);
      if (shouldLogContainmentRefusal(store, taskId, `rebound-retained:${reboundColumn}`, signature)) {
        await logDiagnosticOnce(store, taskId, {
          action: contained
            ? `Lifecycle rebound retained in '${live.column}' — an automatic retry may step this card back to '${contained}' at most, never into the ready lane '${reboundColumn}'; the card stays with its own delivery owner (review-lane auto-merge retry, or an operator) [RUFU-670/RUFU-1131]`
            : `Lifecycle rebound retained in '${live.column}' — the move authority refuses an undeclared automatic step to the ready lane '${reboundColumn}' (${contained ? `containment target '${contained}'` : 'no adjacent implementation lane'}); the card stays in place with its checkout and step progress intact [RUFU-1131]`,
          dedupeKey: `lifecycle-containment:rebound-retained:${reboundColumn}:${diagnosticSignature(signature)}`,
        });
      }
      return { reboundColumn, moved: false, column: live.column, disposition: "retained" };
    }
  }

  /*
  FNXC:LifecycleContainment 2026-12-19-16:25 (RUFU-1131):
  Only an UNGOVERNED source reaches this move (intake, or a lane with no lifecycle role): a forward
  intake -> ready-lane progression or a role-less lane the direction policy does not rank, both legal
  without a registered reason. The source is declared explicitly — RUFU-1131 closed the option-less
  fail-open route at the store authority, so this move now says who it is. The catch remains as a
  safety net: if a board's traits change under the resolver's feet and the authority still refuses,
  the seam converts the refusal into the retained disposition with a bounded History line instead of
  throwing inside a recovery path.
  */
  try {
    await store.moveTask(taskId, reboundColumn, { ...options, moveSource: "engine" });
    return { reboundColumn, moved: true, column: reboundColumn };
  } catch (error) {
    if (!(error instanceof TransitionRejectionError)) throw error;
    if (rowReadable && live) {
      const signature = containmentLiveSignature(live);
      if (shouldLogContainmentRefusal(store, taskId, `rebound-refused:${reboundColumn}`, signature)) {
        await logDiagnosticOnce(store, taskId, {
          action: `Lifecycle rebound retained in '${live.column}' — the move authority refused the automatic step to the ready lane '${reboundColumn}' (${error.rejection.code}); the card stays in place with its checkout and step progress intact [RUFU-1131]`,
          dedupeKey: `lifecycle-containment:rebound-refused:${reboundColumn}:${diagnosticSignature(signature)}`,
        });
      }
    }
    return { reboundColumn, moved: false, column: live?.column ?? reboundColumn, disposition: "retained" };
  }
}
