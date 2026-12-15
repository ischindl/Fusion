/*
FNXC:TaskDoneVocabulary 2026-12-15-20:16 (RUFU-1388):
`fn_task_done` is the terminal transition every executor lane ends on, so a closed vocabulary on this
tool must be refused where the refusal can NAME the admissible values. The third-party argument
validator in the pi runtime (`@earendil-works/pi-ai@0.86.1`, `dist/utils/validation.js` ->
`validateToolArguments`, measured and recorded in `packages/engine/src/task-write-target.ts`) rejects a
`Type.Union` of `Type.Literal`s with "must be equal to constant" repeated per arm plus "must match a
schema in anyOf" -- text that names no value, is not Fusion-owned, and cannot be edited here. That is
exactly how RUFU-1169 died on 2026-12-01: its executor sent a near-miss `recommendations[].category`
("fix", the changeset vocabulary) four times, was refused four times with a valueless message before
`execute` ever ran, and the session ended with a complete step ledger and no disposition. The same
treatment shipped for `category` on 2026-12-04 (see the FNXC:TaskRecommendations block in
create-task-done-tool.ts and validate-completion-recommendations.ts); this module completes it for the
two vocabularies the schema still const-gated: `outcome` and `obstacle`.

The invariant this module serves: every closed vocabulary on `fn_task_done` is declared as a plain
`Type.String` (so the third-party validator can never be the refuser), spelled out in the parameter
description (so the model reads the admissible set before it decides), and fail-closed here in
`execute` (so an off-list value can never fall through to the completion claim or silently behave as
`inside-worktree`). This module is pure -- no store, no session, no I/O -- so the guard is testable
without a harness and the vocabulary exists in exactly one place.
*/

/** The closed `outcome` vocabulary of `fn_task_done`. Declared once; the schema description and the fail-closed guard both read it. */
export const TASK_DONE_OUTCOME_VALUES = ["completed", "blocked"] as const;

/** The closed `obstacle` vocabulary of `fn_task_done`. Declared once; the schema description and the fail-closed guard both read it. */
export const TASK_DONE_OBSTACLE_VALUES = ["outside-worktree", "inside-worktree"] as const;

export type TaskDoneOutcomeValue = (typeof TASK_DONE_OUTCOME_VALUES)[number];
export type TaskDoneObstacleValue = (typeof TASK_DONE_OBSTACLE_VALUES)[number];

/** Membership test for `outcome`: exactly one of the two declared values, nothing else (including null, arrays, numbers). */
export function isAdmissibleTaskDoneOutcome(value: unknown): value is TaskDoneOutcomeValue {
  return (TASK_DONE_OUTCOME_VALUES as readonly unknown[]).includes(value);
}

/** Membership test for `obstacle`: exactly one of the two declared values. */
export function isAdmissibleTaskDoneObstacle(value: unknown): value is TaskDoneObstacleValue {
  return (TASK_DONE_OBSTACLE_VALUES as readonly unknown[]).includes(value);
}

/*
FNXC:TaskDoneVocabulary 2026-12-15-20:16:
The repair instruction differs per field: `obstacle` is only read when `outcome="blocked"`, and a caller
that got it wrong while stuck needs to know it must re-issue the WHOLE call. The message shape mirrors
the existing refusal feedback in create-task-done-tool.ts (tool-result text the model can act on), and
never repeats the third-party validator's constraint-violation prose.
*/
function formatReceivedValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Build the refusal for an off-list `fn_task_done` vocabulary value. The message names every admissible
 * value for the offending field and states the repair, so one self-correcting retry replaces the
 * guessing loop the const-gated schema produced.
 */
export function buildTaskDoneVocabularyRefusal(
  field: "outcome" | "obstacle",
  received: unknown,
  values: readonly string[],
): string {
  const admissible = values.map((value) => `"${value}"`).join(", ");
  const repair = field === "outcome"
    ? "Nothing was written and the task was NOT marked done; resend the same call with outcome set to one of these values."
    : "Nothing was written; re-issue the blocked call with obstacle set to one of these values (obstacle is only read when outcome=\"blocked\").";
  return `fn_task_done received an invalid "${field}" value: ${formatReceivedValue(received)}. Admissible values: ${admissible}. ${repair}`;
}