---
title: Persisted `task.steps` drifted from `PROMPT.md` — annotation remnants as step names and an 11x duplicated trailing step
date: 2026-11-20
category: data-integrity
module: "@fusion/core step parsers / task-store write seams / engine review revision"
problem_type: data_integrity
component: task-steps
severity: high
tags:
  - steps
  - prompt-md
  - depends-annotation
  - archive-round-trip
  - review-remediation
symptoms:
  - "A card's step list carries a name that is not a title at all but the tail of a `(depends:)` annotation — `3)`, `2)`, `1)`, or `2,3,4)` — while the same card holds other annotated steps whose names survived intact"
  - "The final step of a card appears many times in the stored list (up to 11 identical `Documentation & Delivery` rows on one card), so the board reads `Steps (8/11)`"
  - "`Steps (n/m)` — the stored step count and the number of `PROMPT.md` headings — disagree on live cards"
  - "Restoring an archived card reproduces exactly the same drift, so the corruption appears to survive a repair"
resolution_type: invariant_plus_write_guard
---

## The invariant that was missing

`Task.steps[]` is a **derived projection** of the card's own specification, not free-standing data:

```
steps = PROMPT.md headings (parseStepHeadings) + remediation rows + marked replay occurrences
```

Nothing in the code stated that, so nothing enforced it. Two unrelated producers wrote values that violated it,
and a third surface re-materialized the violation on every archive restore, which made the drift look
self-healing-resistant rather than simply re-authored.

Measured over 900 live authoritative PostgreSQL rows (`projectId proj_9326d74a133b421a`): 6 cards / 8 rows held a
remnant-shaped name, 55 cards / 104 surplus rows held an unmarked duplicate name, and **59 live cards would fail a
naive whole-list validator** — the measurement that decided the shape of the fix (see "Why the guard is
delta-scoped" below).

## Symptom 1 — the name is the tail of an annotation

**Proven producer: dead code.** A historical fallback for a "malformed `(depends:)` annotation" inside
`parseStepHeadings` resolved the step name by finding the **first** closing paren on the heading's first line and
then the next colon:

```
const parenIdx = line.indexOf(")");                       // FIRST closing paren
const colonAfterParen = parenIdx >= 0 ? line.indexOf(":", parenIdx) : -1;
const colonIdx = colonAfterParen >= 0 ? colonAfterParen : line.indexOf(":");
const fallbackName = line.slice(colonIdx + 1).trim();
```

Liveness window measured with `git log -S 'colonAfterParen'`: introduced `2a3c285bae` (2026-06-04), removed
`29d362f9d2` (FN-9435, 2026-09-30). Every affected card was planned inside that window.

That algorithm explains the reporter's control observation exactly — **whether a name survives depends on the
heading's inner parenthesis count**, not on the annotation:

| stored name | heading that produced it | mechanism |
|---|---|---|
| `3)` | `### Step 5: Add memory_focus column (renumbered 0059) + schema-applier registration (depends: 3)` | first `)` is an **inner** one; the next colon is `depends:` |
| `2,3,4)` | `### Step 5: Cross-lane completeness check (read-only, no drive-by fixes) (depends: 2,3,4)` | same |
| `2)` | `### Step 3: Wire the HONOURS set (evidence writes land on the named card) (depends: 2)` | same |
| `One shared target-resolution seam (depends: 1)` | `### Step 2: One shared target-resolution seam (depends: 1)` | **no** inner parens: the first `)` is the annotation's own, no colon follows it, so the heading colon wins and the full text is kept *with* the annotation |
| `Wire the HONOURS set` | `### Step 3 (depends: 1,2): Wire the HONOURS set` | prefix form, matched by the annotated regex — clean |

Reproduction was 8/8 exact against the literal headings. **The current parser cannot produce any of these** — it
returns the clean title for the suffix form and throws `StepDependencyValidationError(malformed)` for an
unreadable annotation. The remnants are a fossil, which is precisely why they had to be refused at the write seam
instead of "fixed in the parser": there was nothing left to fix.

**Two live residual producers remained**, both inside the shared matcher `matchStepHeadings`
(`packages/core/src/tasks/step-parsers.ts`), whose `[^:]*` character class does not exclude `\n`:

1. A title-less annotated heading `### Step 5 (depends: 2,3,4)` — the matcher captures `2,3,4)`.
2. A newline-spanning heading `### Step N` written without its colon — the scan runs across line boundaries to
   the *next colon anywhere*, capturing that later line's remainder and silently swallowing the headings in
   between. Measured: `### Step 0 Preflight` + body + `### Step 1: Real first task` yielded a **single** match
   named `Real first task`, spanning 3 lines.

**Fix.** Both classes are closed at one site: the matcher is line-bounded (`[^\n:]*`), and one exported predicate
— `classifyStepName` / `isStepNamePersistable`, shared by the parser, the store seam, the engine and the audit
scripts through every barrel — refuses `^\d+(,\d+)*\)$` plus anything that could not round-trip a `### Step i:`
heading (a literal `(depends:`, a newline, a leading `### `). `parseStepHeadings` now **throws**
`StepNameValidationError` rather than returning a refused name. The class is deliberately *not* a
`StepDependencyValidationError`: that one means unusable `(depends:)` coordinates and routes to plan repair, and
conflating them would silently widen RUFU-545's coordinate semantics.

## Symptom 2 — the trailing step duplicated up to 11x

**Proven producer: `reopenLastStepForRevision` — appending is intended; writing an identical, unmarked row is
not.** The design is sound: a completed step is immutable execution history, so a revision that must re-run the
trailing step appends a fresh pending occurrence rather than rewriting the finished one. The defect is that the
appended row was a byte-for-byte copy with **no structural marker**, so 11 legitimate replays are
indistinguishable from corruption on the board. The `steps.some(s => s.status === "pending")` guard caps growth at
one append per all-terminal cycle, so the count equals the number of review-rejection cycles the card survived.

**Why 11 is over the declared ceiling.** The accounted arm enforces
`effectiveMaxRevisions = min(maxRevisions, ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS)`, and that absolute ceiling is
**8**. The overload / unaccounted arm — `send-task-back-for-fix.ts`, the `reopen-trailing` branch taken when
`replayAccounting` is absent — performed **no attempt count and no ceiling check at all**. RUFU-180's 11 copies are
10 appends over an 8-replay ceiling, which the accounted arm cannot produce; RUFU-172 (16x) and RUFU-177 (8x) sit at
or above the same bound.

**Fix.** The appended row carries `TaskStep.replay: { occurrence, sourceIndex, appendedAt, authority }`
(JSONB-additive, no migration) and inherits the replayed row's `dependsOn` verbatim; no row is ever renumbered, so
the existing `(depends:)` coordinate semantics hold unchanged. The unaccounted arm now enforces the same ceiling.
Marking is forward-only: pre-existing unmarked copies stay unmarked until an operator repairs them.

**A third legitimate repeat carries no marker at all: the remediation verification gate.**
`planRemediationPlacement` appends one pending `Testing & Verification` row per review-remediation wave — the earlier
wave's occurrence stays `done`, because finished history is not re-opened — and the plan's own trailing verification
heading carries that same name. So a card that survived two review bounces stores the name three times with nothing
on the row saying why, and the guard's first cut judged every occurrence past the first an unmarked duplicate. That
mis-classification was worse than a noisy board: a refusal *drops* the `steps` field while the rest of the patch
lands, so a Code Review `REVISE` lost its `Fix:` rows, and the audit's `--apply` would have deleted completed
verification passes it was handed to count. The name is code-owned (`REMEDIATION_VERIFICATION_STEP_NAME`), so the
account is by name equality inside the one shared predicate — `isStepDuplicateJustified` = remediation provenance,
or marked replay provenance, or that gate name. Exact equality is deliberate: `Testing & Verification notes` is
implementation prose and stays a duplicate candidate. The lesson generalizes: before a duplicate rule calls a
repetition corruption, enumerate the appenders that repeat a row **by design** and ask which of them can carry a
marker; a name a single module owns needs no marker to be justified.

## Symptom 3 — why the drift reproduced itself

`generatePromptFromArchiveEntryImpl` re-materialized `### Step ${i}: ${step.name}` from the stored rows and
**never serialized `(depends:)`**. An archive restore therefore rebuilt a `PROMPT.md` carrying the drifted names,
lost every dependency edge, and re-parsed into the same drifted list. A repair that only cleaned the stored array
would have been undone by the next restore — which is why the round-trip writer had to be fixed in the same change
as the guard.

It now emits exactly one heading per stored row in stored order and re-serializes the annotation in the coordinate
form the parser expects. A stored name the parser would refuse is never emitted as an ambiguous heading — it becomes
a stable position-derived stand-in and is warned — and the identity guarantee is proven by reading the generated
document back through `parseStepHeadings` and asserting the regenerated list matches the stored rows in length,
order and names. Step statuses and row provenance are deliberately **not** carried by markdown: `restoreTaskFromArchive`
projects the archived rows unchanged, so a restore cannot rewrite an archived card's statuses.

## Why the guard is delta-scoped, not whole-list

The write guard compares the incoming list against the stored list read **inside the same locked operation** and
refuses only what *this* write adds or renames. A status transition (`pending → in-progress → done`, `skipped`) is
never a delta.

That scoping is not an economy — it is the measured 59-card population above. A whole-list validator run on both
persist surfaces (`updateTask`'s `steps` patch and `updateTaskStepImpl`'s read-modify-write of the *entire* task)
would have refused every ordinary progress update on those 59 live cards, including the operator's own
`fn task step`, over data this card deliberately does not repair. A drifted card keeps working; the seam adds one
deduplicated `[integrity-warning]` History line naming the inherited rows, and the audit is what counts them.
Genuine whole-list authoring writes — an explicit `steps` patch that differs from storage, the `parse-steps` node's
replacement — are still judged outright. `normalizeTaskFromDiskImpl` stays read-tolerant: a guard belongs on a
write, never on a read.

## Authority, not the compatibility mirror

`TaskStore.getTask` / `Task.fromRow` **re-derive** `steps` from `PROMPT.md` when the stored array is empty. Measured
on the live row set: **60 rows carry an empty stored `steps` array**, so a projected read reports every one of them
as perfectly consistent. The audit therefore needs the raw authoritative row — added as a minimal
`TaskStore`-owned async raw read, because `readTaskRowFromDb` is SQLite-only and throws in backend mode. Reading
`.fusion/tasks/<ID>/task.json` is not an alternative: RUFU-222 is the concrete divergence — the on-disk mirror shows
`2x Preflight`, and the card **has no live row at all**, so a mirror-reading audit reports drift the board does not
have. An empty stored array is classified `unparsed`, never drift and never a false clean.

## The predicate reached only two of the three barrels

The shared name-shape rule was exported from `packages/core/src/tasks/step-parsers.ts` and re-exported from
`store.ts`, and every automated check stayed green while the operator's audit crashed. `scripts/audit-step-drift.mjs`
resolves its predicates as `core = openBackend().core`, which is `await import(packages/core/dist/index.js)`
(`scripts/lib/backend-db.mjs`), and an ESM barrel re-export must name each symbol literally — the root barrel has no
`export *` from `./store.js` or `./tasks/step-parsers.js`, so the property was `undefined`. Measured effect: the
**first** card with a non-empty stored `steps` array threw
`TypeError: core.isRemediationVerificationGateStep is not a function`, escaping into `main().catch`, so the
report-only audit printed no report and `--apply` repaired nothing. The only cards that survived were the
empty-`steps` ones that skip the filter callback — precisely the ones needing no audit, which is why an early
manual run over a mostly-unparsed board looked healthy.

Three things had to be true together, and only the third is checkable:

1. A new core predicate crosses **all three** barrels in the same commit: `index.ts`, `index.gate.ts` and
   `store.ts`. `gate-barrel-run-audit-parity.test.ts` matches only `./run-audit/` specifiers, so a one-sided
   `./tasks/` export is invisible to it, and lint, typecheck and build cannot see a dynamic property read in a
   `.mjs` script.
2. A script's own injected fake must never be the only witness. `audit-step-drift.test.mjs` loaded its predicates
   from `packages/core/src/tasks/step-parsers.ts` — which exports the symbol — so 15 injected tests stayed green
   against a production surface that threw.
3. The guard is a **source scan**, not a list: the test extracts every `core.<symbol>` from the script and asserts
   each resolves on `packages/core/src/index.ts`, so a call site added tomorrow is covered the day it is written.
   A companion test drives `main()` with a fake `openBackendFn` handing back that root barrel, which is the
   production call path the `TypeError` escaped on.

## Related

- Task: RUFU-625 (this change), RUFU-545 (the `(depends:)` coordinate semantics it preserves), FN-9435 (removed the
  historical fallback), FN-1242 (`reopenLastStepForRevision`'s append-not-rewrite design), RUFU-652 (the
  delta-only patch envelope both persist surfaces share).
- Tests: `packages/core/src/__tests__/step-integrity.test.ts` (the invariant, the name-shape predicate and the
  delta-scoped guard), `packages/core/src/__tests__/step-parsers-depends-indexing.test.ts` (the line-bounded
  matcher and the coordinate semantics it preserves),
  `packages/engine/src/__tests__/step-reopen-single-authority.test.ts` (replay provenance and the ceiling on both
  arms), `packages/engine/src/__tests__/parse-steps-runner-drift.test.ts` (the one whole-list authoring write), and
  `scripts/__tests__/audit-step-drift.test.mjs` (classification, including the measured fleet extremes).
- Operator surface: `scripts/audit-step-drift.mjs` (report-only by default; `--apply` is the explicit repair),
  documented in [`docs/workflow-steps.md`](../../workflow-steps.md) → The persisted step list is a derived projection.
