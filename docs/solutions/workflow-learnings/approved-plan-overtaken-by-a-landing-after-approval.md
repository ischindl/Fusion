---
title: An approved plan can be overtaken by a landing that happened AFTER approval — compare two clock readings before dispatching any Size-L card
date: 2026-12-05
category: workflow-learnings
module: "intake hygiene / plan-review admission / premise adjudication"
problem_type: process_defect
component: dispatch-admission
severity: medium
tags:
  - premise-staleness
  - plan-review
  - dispatch-admission
  - size-l
  - rufu-656
  - rufu-386
  - rufu-641
symptoms:
  - "A card holds an approved plan and zero commits, and the symptom card named in its Original Description is already `done` with a real passed gate"
  - "The remedy the card's `Before -> After` demands is already on `main`, committed days AFTER that card's plan was approved"
  - "An implementation agent is bound to a Size-L card whose remaining work is a census, not code"
  - "A card that cannot produce a diff sits in an intake lane waiting to be dispatched, and every tick that passes makes re-dispatch more damaging"
resolution_type: durable_adjudication_record
---

## The class

A plan is approved at time `T_plan`. A commit that delivers the same remedy lands at `T_land > T_plan`.
The card is still live, still unbound-from-completion, and still reads as work. Nothing in the board state
says "your premise was repaired by somebody else while you were queued." So the next dispatch buys a full
Size-L implementation session for work that is already published, and the honest implementation of that
spec would *re-add* what `main` already carries.

This is not the same class as a stale spec (dangling file citations, replan caps, planning exhaustion) and
not the same class as a vanished branch. Those say "the plan is broken." Here the plan is intact and true —
it is simply **already delivered**.

## The discriminator (read-only, from trunk, before dispatch)

Two numbers, both already stored, neither requiring a write:

1. `gate plan-review: ... completedAt=<ISO>` on the candidate card — the approval moment.
2. `git log main -i --grep='<delivering card id>' --date=iso-strict --pretty='%h %ad %s'` — the landing
   moment of the commit that carries the remedy.

If the delivering commit is contained in `main` and its date is after `completedAt`, the plan is
**premise-superseded**. Then confirm the remedy is really in the shipped source, not just in a commit
subject, by reading the named call site — a commit message is a claim about the diff, the call site is the
diff.

## Measured instance: RUFU-656

`RUFU-656` was filed 2026-10-14 to rescue `RUFU-386`, which sat in `in-review` under an
`in-review-stall-deadlock` park with **zero** `code-review` result rows while its deliverer was already on
`main`. Its stated `After` was: a required pre-merge gate with zero rows becomes re-seedable even under its
own deadlock park.

Measured 2026-12-05 at `main` = `f94e6b33d8`, read-only from the primary checkout:

| fact | value |
| --- | --- |
| `RUFU-656` plan-review | `passed` / `APPROVE_WITH_NOTES`, `completedAt 2026-11-18T04:58:15.494Z` |
| `RUFU-656` code-review | enabled, **zero** result rows |
| `RUFU-656` post-merge-verification | enabled, **zero** result rows |
| `RUFU-656` merge | `mergedAt=null`, `mergeConfirmed=false`, `commitSha=null` |
| its subject `RUFU-386` | `column=done`, `status=done`, `code-review` **passed** `startedAt 2026-11-03T01:20:19.582Z`, `mergedAt 2026-11-03T01:35:54.996Z`, `commitSha 53c20424c1`, `noOpMerge=true` |
| the remedy on `main` | `a219945657` "RUFU-641: repair stall-parked never-ran gates and seed skipped gates owed a verdict", commit date **2026-12-03T04:09:59Z** |

So the symptom died on 2026-11-03 — **15 days before** the plan that describes it was approved — and the
remedy landed on 2026-12-03, **15 days after** that approval. Both numbers point the same way.

The remedy is verified in shipped source, not from the subject line:
`routeUnrunGateParkBackToReview` (`packages/engine/src/self-healing.ts:21006`) calls
`rerouteUnrunPreMergeGateToReview(... { allowDeadlockPark: true })` at `:21032`, and its release patch
returns `{ status: null, error: null, mergeRetries: 0, paused: false, pausedReason: null }`. Before
`a219945657` that arm cleared `status/error/mergeRetries` but not the pause pair, so its own admission
predicate rejected every card it was handed — which is precisely the gap `RUFU-656` existed to close. The
card's alternative branch (an explicit audited disposition with a readable CLI sentence) was the `or` half
of its own spec, not additional scope.

## The disposition rule

A premise-superseded card with **zero own commits** has no lane that can finish it:

- **Not review.** A `code-review` gate over a zero diff cannot manufacture merge evidence; demanding one
  produces a failed gate, not a delivery.
- **Not re-dispatch.** An executor session would either re-add code `main` already contains, or overwrite a
  completed step ledger to say the thing it already says.
- **Therefore: operator closure park** (`fn_task_park_for_operator`, `OPERATOR_CLOSE_REQUIRED`). It freezes
  the card, releases its admission slot, and states a reason only a human can discharge. That is the same
  disposition `RUFU-1169` reached for the same structural reason, and it is why this record exists on trunk
  as well as on the card.

Do not soften a refusal to make the card advance. If the card's spec demands an action that no lane can
take, the card's honest end-state is a named human wait, not a fabricated verdict.

## Why this record is on trunk and not only on the card

The park write itself was refused twice this tick by the store-open path
(`fn extension TaskStore boot timed out after 30000ms`; `connect=1ms applySchema=35628ms`,
`elapsed 94271ms -> 164993ms` across two calls). Identical `applySchema` beside a growing `elapsed` is the
signature of one abandoned boot that never fills its cache, so the tool's "the next call is served from it"
hint is not a reason to keep retrying, and the adjudication must not be hostage to it. A commit on `main`
is the durable form of a reasoned drop; a card row is the volatile form. See
[tombstoned-branch-salvage-verdicts-need-a-git-stamp](tombstoned-branch-salvage-verdicts-need-a-git-stamp.md)
for the same reasoning applied to salvage verdicts.

This file is committed with **no `fix(<id>):` prefix and no `Fusion-Task-Id:` trailer, deliberately.**
Structural attribution on the main checkout is exactly the shape the workspace completion guard refuses
(`worktree:workspace-main-checkout-edit`), so stamping this record to a card id would put this commit in a
later card's way. The absence is a decision, not an omission.

## Second shape: the delta was stale the minute it was written (no approval to compare against)

The discriminator above needs `plan-review completedAt`. A card whose gate has **zero result rows** has no
approval timestamp, so the documented check cannot even run, and the reader concludes "nothing happened to
this card yet". That is the wrong reading. The supersession can sit *inside the planning input itself*: a
plan delta authored at `T_delta` that prescribes a remedy which landed at `T_land < T_delta`. There is no
race to adjudicate, because the prescription was born redundant. Planning such a delta manufactures a card
whose own acceptance step cannot be satisfied honestly: a step that demands mutation proof ("show the new
assertions are unsatisfiable before the fix") is green before the work starts, so proving it would require
reverting code `main` already carries. Plan Review must REVISE that, not approve it, and the delta must be
reconciled **before** planning rather than paid for afterwards in a REVISE cycle.

### Measured instance: RUFU-1345 (2026-12-06)

The delta was appended 2026-12-06T13:40Z. Read-only at `main` = `c249603357`:

| delta prescription | verdict | proof |
| --- | --- | --- |
| dedup the proof list before the suffix rung uses it | **DELIVERED** | `f7f794953c` "fix(RUFU-1345): count distinct landed files in the completion-claim suffix rung", `merge-base --is-ancestor` exit 0, shipped at `packages/engine/src/merge/completion-claim-evidence-guard.ts:658` as `Array.from(new Set([...landedFileSet, ...await readLandedCommitFiles()]))`, i.e. the delta's own prescription verbatim, with the delta's own RUFU-528 measurement (six of ten refused citations) inside its FNXC note |
| add the suffix rung at all | **DELIVERED** | `6428558c2c` "...corroborate a path citation that names a file by its trailing segments", ancestor of `main`, dated 2026-12-05 |
| split the refusal into "not in landedFiles" vs "not on the integration ref" | OPEN | one code carries both states: `path-not-on-integration-ref` declared at `:93`, pushed once at `:698` |
| count the suffix rung's two outcomes | OPEN | `pathSuffixAmbiguousCount` / `pathLandedViaSuffixCount` do not exist; the metadata block at `:919-936` counts only the three sha counts, `pathNotOnIntegrationRefCount`, and `blockingFindingCount`, so after a fix there is nothing to measure |
| exclude a path that sits in a prose command line | HALF OPEN | the shipped exclusion rejects only code-literal characters (`NON_PATH_CHARACTER_RE` at `:170`), but harvesting splits the line on whitespace at `:227`, so `vitest run packages/core/src/x.ts` still yields the bare token `packages/core/src/x.ts` as a citation |
| exclude an abbreviated path | OPEN | TWO ellipsis shapes survive, not one, and the extension regex is not the reason. Executed against the shipped artifact: `docs/solutions/reliability/...md` and `.../docs/x.md` are both harvested; a bare `...md` is NOT. Mechanism: `looksLikeCitedPath` rejects at `:193` on `segments.length < 2`, so the surviving shapes survive by carrying a slash, and the first-segment gate at `:198` only rejects an EMPTY first segment or a TLD, of which `...` is neither. See the subsection below. |

Reconciling first is what keeps the surviving half credible: four of the six prescriptions above are dead and
two and a half are real, and a delta that buries real gaps under delivered ones gets the whole thing REVISEd
or none of it.

### Executed, not read: the abbreviation row was imprecise in BOTH directions

A follow-up reading claimed this record's example was wrong because a bare `...md` fails the gate. It is
right about that shape and wrong about the conclusion, and reading the source was how both sides talked past
each other. The predicate was therefore EXECUTED against the built artifact, which answers for the shipped
behaviour rather than for anyone's parse of the code:

```bash
node --input-type=module -e '
import { extractCompletionClaimCitations } from "./packages/engine/dist/merge/completion-claim-evidence-guard.js";
for (const s of ["docs/solutions/reliability/...md","...md",".../docs/x.md","vitest run packages/core/src/x.ts"])
  console.log(JSON.stringify(s), "->", JSON.stringify(extractCompletionClaimCitations(s).paths));
'
```

| cited shape | harvested | why |
| --- | --- | --- |
| `docs/solutions/reliability/...md` | yes | survives; `...md` satisfies the extension test AND the `>= 2` segment gate |
| `...md` (bare) | **no** | rejected at `:193`, one segment only - the follow-up reading's true observation, and it does not rescue the rule |
| `.../docs/x.md` | yes | survives; `:198` rejects only an EMPTY first segment or a TLD, and `...` is neither |
| `vitest run packages/core/src/x.ts` | yes | harvesting splits the line on whitespace at `:227`, so the bare path token is a citation |

The remedy is therefore narrower and better aimed than "tighten the extension regex": a surviving ellipsis
citation is produced by the SEGMENT gates (`:193` and `:198`) accepting a non-empty, non-TLD first segment
and by whitespace tokenisation at `:227`, never by the extension test alone. A fix that edits `/\.[A-Za-z][A-Za-z0-9]*$/` would leave
both surviving shapes harvested and could still be green, because neither shape depends on that regex.

Durable method, generalized from this exchange: when a lane and I disagree about what a guard does, the
arbiter is the exported predicate run over the disputed shapes, not a second reading of the source. Where the
built artifact exists, import it and print the verdict.

### The clock trap that hid this for one full review pass

`git log --format='%aI'` answers in the *author's* offset. `f7f794953c` reports `2026-12-06T13:37:14+01:00`,
which is `12:37:14Z`. Read against the delta's `13:40Z` stamp, the delivered fix looked three minutes old and
therefore concurrent; it was 63 minutes old and therefore prior. Never do that arithmetic. Containment is the
discriminator and it is binary:

```bash
git merge-base --is-ancestor <sha> main && echo "already delivered"   # exit 0 = delivered
```

Dates are narrative after a positive containment, never the test.

## What to do on sighting

1. Read `plan-review completedAt` off the candidate card.
2. `git log main -i --grep='<named subject card id>' --date=iso-strict --pretty='%h %ad %s'`, then read the
   named call site to prove the remedy is the shipped code and not the commit subject.
3. If the delivering commit post-dates the approval and the card has zero own commits, park it for operator
   closure with both clock readings and the call-site path in the reason.
4. Record the class once here. A family whose remedy is "one operator closure click" should be closed by
   family, not by card.
5. When the candidate's gate has zero result rows, skip step 1 (there is no approval to compare against) and
   adjudicate the delta instead: for each prescription, resolve the named call site in shipped source and ask
   whether the shipped line already *is* the fix. Use `merge-base --is-ancestor` for containment, never offset
   arithmetic.
6. Strike the delivered prescriptions from the planning input before the planner reads it, and keep the open
   ones in the same edit so the survivor set stays credible. An artifact that merely disclaims a delta is
   evidence, not contract: the planner reads the card description, so the strike has to reach the description.
   When the store refuses that write, name in the handoff which numbered items are dead, because a planner
   that is not told will re-derive them.
