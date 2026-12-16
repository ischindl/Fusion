---
category: architecture-patterns
module: planning-spec-shape-repair
date: 2026-12-16
problem_type: systemic_gap
component: engine
severity: high
applies_when:
  - "A planning-lane refusal parks a card `failed` and nobody can name which lane will undo it"
  - "A spec lock refuses `section-duplicate` / `mission-duplicate` on a card that is still being planned"
  - "You are about to 'restore' an H2 heading that arrived inside the Original Description region"
  - "You are tempted to bulk-rewrite affected cards' PROMPT.md as a sweep"
tags:
  - planning
  - spec-lock
  - duplicate-sections
  - recovery-owner
  - original-description
---

# The duplicate-section refusal and its recovery owner (RUFU-752)

## What "no recovery owner" means for a planning-lane refusal

A planning-lane refusal is only as good as the lane that can undo it. RUFU-489's card sat five days
`status: "failed"`, bound to an agent whose log had been silent for 354 938 s, refused by
`PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE: section-duplicate (file-scope)` - and its defect was purely
a **layout** problem: the operator's request quoted a `## File Scope` heading, the specification
transfer spliced it into `## Original Description` at its own level, and when the region did not
resolve the copied heading read as authored structure to every consumer that decides a card's fate.
Nothing repaired the layout, nothing re-dispatched the card (triage discovery excludes `failed`),
and the History line promised "retrying once for changed prompt text" on the same pass that wrote
`status: "failed"`. "No recovery owner" is that conjunction: a durable park, a named agent that can
neither act nor recover, and a trace that promises a retry the park itself refutes. The fix has
three parts, and each answers one leg of that conjunction: **prevention** (the duplicate is never
produced), **repair before refusal** (the duplicate is converged where it is detected), and **an
honest owner on every arm that still parks** (the park names the operator's concrete remedy).

## Why the strip only hides a resolvable region

Both `canonicalizePlan` (the spec lock's parser) and the approval path call
`stripGeneratedOriginalDescription(...)` BEFORE the H2 scan. That strip resolves the Original
Description region by its markers: a **marker-bounded, resolvable** region is removed before any
heading is counted, so a `## File Scope` quoted inside one is inert - invisible to the duplicate
check by construction. The measurement that bounds this card's blast radius (durable project memory,
2026-11-21) re-derived the affected-card count WITH the strip applied: a raw count of "open cards
carrying a duplicated heading" includes stripped verbatim bodies inside resolvable regions, which
the lock never sees. The REAL residual exposure is a region that resolves to nothing:
`stripGeneratedOriginalDescription` returns the document UNCHANGED when the region does not
resolve, so for unmarked and unresolved shapes every copied heading is document structure, and the
lock refuses the plan forever. Prevention and repair therefore target exactly that residual - never
the inert region.

## The three-rung ladder and its empty-result no-proof contract

The operator's own bytes come from ONE authoritative ladder, `resolveOriginalDescriptionBody`
(extracted by RUFU-846, consumed by both repair seams): (1) the stored `original-description` task
document - what Planning Mode writes with the raw request; (2) a plan-shaped description's parsed
body; (3) the raw description. The ladder's **empty result proves nothing**: an empty (`""`) body
means no operator bytes are known, and a repair that re-binds the region against an empty body
would ERASE the stored region, so the helper refuses the re-bind (`empty-operator-body` /
`no-known-body`) and the document stays byte-identical. The ladder is never replaced by a second
derivation (never `task.description` alone), and `task.description` is never modified by any path -
the repair writes PROMPT.md only.

## Repair before refusal at both seams

One core helper, `collapseDuplicateSpecSections`, runs at two seams that share the ladder and the
episode module:

- **Site A - finalization** (`finalizeApprovedTaskBody`, before the DB mirror and the evidence
  capture): the repaired document lets the SAME pass complete - the mirror, the evidence capture,
  and the approval lock all receive the repaired bytes.
- **Site B - the spec lock's refusal catch** (the `isUnavailablePlanLockError` branch of
  `specifyTask`): the repair runs AFTER the RUFU-534 shrink arm and BEFORE the repeat guard; a
  granted repair is written under the planning lock, the refusal marker is re-recorded with the
  hash of the REPAIRED bytes (never cleared), and the card continues on the planning lane's
  retry-hold state.

The helper's contract is conservative by construction: re-bind the region first (a copied heading
stops being visible structure), then merge repeated EXACT lock aliases into their first occurrence
(keeping every body line in document order, deleting only duplicate heading lines), then re-prove
with BOTH `canonicalizePlan` and `inspectPromptDocument` before reporting a change. When either
proof fails, the original text is returned untouched. A duplicated empty required section
(`## Mission`) is refused, never written: a blank Mission passes the duplicate detector and fails
the lock later, which would trade a blocked merge for a laundered one.

### The resolved region is operator-protected bytes

Measured red-before-green on this card: a marked, RESOLVED region quoting a lock heading PLUS
authored copies used to collapse all three into the region's heading - the merge moved the planner
bullets INTO the region and deleted the region's own heading line, overwriting the recorded
operator bytes while both re-proofs still passed (both proofs resolve the region by its MARKERS
alone, so the region's heading was invisible structure and nothing re-checked the region bytes).
The resolved range's lines are now protected: a heading inside one is never a merge participant.
An UNRESOLVED region (start marker without an acceptable end) stays unprotected - its bytes are not
provably the recorded operator region, the no-guess rule runs the other way - and the merge stays
the only, re-proof-gated path there.

## Episode, not shared budget

`MAX_RECOVERY_RETRIES = 3` is shared with stale-branch recovery, the executor's worktree path, and
`recordRetry`. Charging a SUCCESSFUL repair lets a planner that regenerates the defect exhaust the
card's transient-failure budget and still land on the `failed` park - so a granted repair leaves
`recoveryRetryCount` at its live value and carries its own count on
`sourceMetadata.specShapeRepairEpisode`, capped at 3 (`SPEC_SHAPE_REPAIR_CAP`) and keyed on a spec
fingerprint (the RUFU-485 discipline - never on `task.status`, which the repair/park writes). A
genuinely different spec - the operator fixed the duplicate at its source - earns a fresh episode
with a full budget. Three granted repairs over ONE fingerprint is the cap, and the cap earns a
terminal that names the operator's remedy (`SPEC_SHAPE_REPAIR_EXHAUSTED:`), not an ownerless park.
Reaching the cap parks; it never launders into a silent `failed`.

## Why there is no bulk rewrite

Repair runs only for a card being planned, one card per pass, each with its own History line and
audit row. A silent bulk rewrite over the already-affected cards would rewrite the arbiter of
their plan review without a record - the operator excluded it. An already-parked card recovers on
its FIRST re-dispatch after `fn_task_retry` (both planning-discovery filters exclude `failed`, so
this card does not resurrect parked cards by itself; it guarantees the park is no longer written
when the defect is repairable).

## The two no-duplicate controls

Two controls pin that the repair lane is silent on healthy documents: the core unit control (a
healthy document is never rewritten - `not-duplicated`, byte-identical) and the engine loop control
(a healthy card converges with no repair audit row, no episode, and its section bytes preserved
verbatim). Site A runs the helper on EVERY finalize, so the no-op path is the common case and the
controls are the ratchet against a helper that starts editing healthy specs.

## Why `execute-workflow-graph.ts` and RUFU-485's owner sweep are NOT the owner here

`execute-workflow-graph.ts` reads the durable file, so Site A's repaired bytes are visible to it
without a second repair path; growing one would fork the repair contract across two lanes. RUFU-485's
owner sweep (`task:reconcile-deterministic-spec-rejection-parks`) re-admits a card whose
deterministic VERDICT repeated on unchanged content - its premise is content identity, and a
duplicate-section card that REGENERATES its defect between passes has a different fingerprint each
time, so that sweep's contract cannot see it. The duplicate class's owner is the planning lane
itself: Site A completes the pass, Site B writes the claimable retry-hold state triage already
consumes; neither writes `status: "failed"`, and the only `failed` parks left on this class name the
operator's remedy (edit the PROMPT.md section shape or fix the description that quotes a heading,
then Retry - a changed spec earns a fresh repair budget).

## Where the evidence lives

- Helper: `packages/core/src/planner/spec-shape-repair.ts` (unit suite
  `packages/core/src/__tests__/planner/spec-shape-repair.test.ts`, incl. the resolved-region
  protection pin and both-barrels identity parity).
- Seams: `packages/engine/src/triage.ts` (Site A block in `finalizeApprovedTaskBody`, Site B in the
  spec-lock catch; episode leaf
  `packages/engine/src/healing/spec-shape-repair-episode.ts`).
- Loop harness: `packages/engine/src/__tests__/triage-spec-shape-repair-loop.test.ts` (parser-derived
  lock - read, `canonicalizePlan`, throw only while unavailable; never a fixed mock).
- Audit row: `task:planning-spec-shape-repaired`, prose-only in `docs/run-audit.md` (outside the
  curated delivery-pipeline catalogue, the RUFU-485 precedent), bounded emission through the
  FN-9175 seam.