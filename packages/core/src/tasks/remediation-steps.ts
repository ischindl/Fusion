import type { TaskStep } from "../types/task/task-log.js";
import { boundRemediationHeadline, MAX_REMEDIATION_HEADLINE_CHARS, stripRemediationPrefixes } from "./remediation-composition.js";

/*
FNXC:RemediationGrowth 2026-11-23-03:20 (RUFU-865 Step 2):
The prefix stripper is re-exported from the shared composition module rather than duplicated here, so a
name seam and a title seam can never disagree about what counts as an inherited marker.
*/
export { stripRemediationPrefixes };

export interface RemediationStepInput {
  name?: string;
  remediation: NonNullable<TaskStep["remediation"]>;
  dependsOn?: number[];
}

/**
 * FNXC:ReviewGatedCoding 2026-08-23-04:52:
 * Review remediation names deliberately omit their gate. `Fix (Verification): …` collides with
 * legacy lexical replay/evidence rules, while the durable remediation provenance is the sole
 * authority for gate identity.
 *
 * FNXC:ReviewRemediationLabels 2026-08-28-23:05:
 * Code Review titles are short operator-facing headlines, while bodies can hold 4,000-character
 * explanations. Render the title on task cards, list rows, and detail progress, but preserve the
 * body in remediation.detail for deduplication and executor instructions.
 *
 * FNXC:RemediationGrowth 2026-11-23-03:20 (RUFU-865 Step 2):
 * The name is now stripped before it is re-prefixed and bounded to MAX_REMEDIATION_HEADLINE_CHARS. A
 * model-echoed `Fix:` inside a correction plan used to double the prefix on every wave, because the old
 * formatter prefixed whatever text arrived without looking at it. Stripping first makes the marker
 * idempotent, so wave two carries one marker, not two. `remediation.detail` keeps the FULL text
 * untouched: `hasOpenEquivalentRemediationStep` deduplicates on it, so bounding the headline must not
 * reach into it. The `Fix: ` prefix itself stays, and no gate word (`review`, `verification`, `test`,
 * `qa`) is introduced, because the collision-free-name rule in remediation-steps.test.ts forbids it.
 */
export function formatRemediationStepName(input: { title?: string; detail?: string; name?: string }): string {
  const source = [input.title, input.detail, input.name].find((value) => value?.trim()) ?? "review finding";
  const headline = boundRemediationHeadline(source, MAX_REMEDIATION_HEADLINE_CHARS);
  return `Fix: ${headline || "review finding"}`;
}

/** Structural provenance, rather than a step name, classifies appended review work. */
export function isRemediationStep(step: TaskStep): step is TaskStep & { remediation: NonNullable<TaskStep["remediation"]> } {
  return step.remediation !== undefined;
}

/** True only when a review handoff gives the executor concrete named work to run. */
export function hasPendingRemediationWork(task: { steps?: readonly TaskStep[] }): boolean {
  return (task.steps ?? []).some((step) => step.status === "pending" && isRemediationStep(step));
}

/**
 * FNXC:LifecycleContainment 2026-08-30-12:57:
 * A review revision may enter WIP only after its workflow has produced the work it expects an
 * executor to perform. Named-remediation workflows require structural provenance, while a
 * trailing-reopen workflow deliberately uses its ordinary reopened pending occurrence instead.
 * Do not stamp that occurrence with remediation provenance: parse-steps preserves the full list
 * whenever any step carries it, which would permanently prevent a normal re-parse after one review.
 */
export function hasPendingReviewRemediationWork(
  task: { steps?: readonly TaskStep[] },
  options: { stepReopenPolicy: "reopen-trailing" | "none" },
): boolean {
  if (hasPendingRemediationWork(task)) return true;
  return options.stepReopenPolicy === "reopen-trailing"
    && (task.steps ?? []).some((step) => step.status === "pending");
}

/*
FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-516):
`hasPendingReviewRemediationWork` answers "has this workflow got a remediation MODEL" and under
`reopen-trailing` it is satisfied by ANY pending ordinary step. That is correct for the stall
classifier that consumes it, and it was fatal at the graph-failure guard, which reads the same
answer as "a remediation round therefore already exists for THIS failed gate, so do not produce one".
Measured on RUFU-290 (2026-10-02, main 6b46cadd64): a card reached `in-review` with steps 1-5 `done`,
one leftover `pending` step and ZERO own commits; the reviewer authored a `REVISE` proving the change
was absent; the guard swallowed the sole remediation producer, and the card stood in review with
`status = None`, `error = None` and no owner while the log said "remediation was not scheduled".

This sibling asks the narrower question the guard actually needs: does pending work exist that some
production writer scheduled FOR this failed gate. Structural `Fix:` provenance answers it outright; a
trailing-reopen round answers it only when the round's publication is provable, which is what
`remediationRoundProven` reports. The input is deliberately a boolean rather than the gate row's
`remediationAttemptSignature`: that field has no production writer at these seams (the only caller of
`claimRemediationAttempt` is tests, per the `FNXC:ReviewRemediation 2026-08-31-09:00` note in
`handle-graph-failure.ts`), so a signature-keyed predicate would collapse to structural-only under the
default `reopen-trailing` policy - where a legitimate revision produces a reopened trailing occurrence
and no structural `Fix:` step - and would refuse the review-to-WIP bounce this containment exists to
allow. The provenance itself is produced by the engine (`optional-step-revision.ts
.isReviewRemediationRoundProven`), which is the only layer that can see the episode marker; this file
stays store-free and log-free like its sibling.

FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-447 coordination):
RUFU-447 freezes `isRemediationStep` / `hasPendingRemediationWork` /
`hasPendingReviewRemediationWork` semantics for `isAwaitingReviewRevision` consumers. This is an ADDED
sibling with its own options object; no existing signature or answer changes.
*/
export function hasScheduledReviewRemediationWork(
  task: { steps?: readonly TaskStep[] },
  options: { stepReopenPolicy: "reopen-trailing" | "none"; remediationRoundProven: boolean },
): boolean {
  if (hasPendingRemediationWork(task)) return true;
  return options.stepReopenPolicy === "reopen-trailing"
    && options.remediationRoundProven === true
    && (task.steps ?? []).some((step) => step.status === "pending");
}

export function remediationWaveCount(steps: readonly TaskStep[]): number {
  return steps.reduce((highest, step) => Math.max(highest, step.remediation?.wave ?? 0), 0);
}

const normalize = (value: string | undefined): string => (value ?? "").replace(/\\/g, "/").trim().replace(/\s+/g, " ").toLowerCase();

/** Only open equivalent work is deduplicated; a recurrence after completion is new work. */
export function hasOpenEquivalentRemediationStep(
  steps: readonly TaskStep[],
  candidate: Pick<TaskStep, "remediation">,
): boolean {
  const remediation = candidate.remediation;
  if (!remediation) return false;
  return steps.some((step) =>
    isRemediationStep(step)
    && (step.status === "pending" || step.status === "in-progress")
    && normalize(step.remediation.filePath) === normalize(remediation.filePath)
    && normalize(step.remediation.detail) === normalize(remediation.detail),
  );
}

export function remediationDeclaredFiles(steps: readonly TaskStep[]): string[] {
  return [...new Set(steps.flatMap((step) => step.remediation?.declaredFiles ?? []).map((file) => file.trim()).filter(Boolean))].sort();
}
