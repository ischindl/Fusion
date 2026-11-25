---
category: test-failures
module: testing
date: 2026-11-25
problem_type: inherited-red
component: vitest-and-merge-gate
severity: medium
applies_when:
  - "A test file fails deterministically on refs/heads/main and no card owns it"
  - "A card inherits a red suite it did not cause and cannot tell its own failure apart from the inherited one"
  - "A .pg.test.ts run exits 0 and you must prove the tests really executed"
tags:
  - vitest
  - merge-gate
  - quarantine
  - postgres
  - ownership
  - fn-514
  - fn-295
  - rufu-998
---

# Inherited red: a deterministic failing suite nobody owns

A flaky test announces itself and gets quarantined. A suite that fails **deterministically** on
`main`, in a file no card touches, announces itself to nobody: the next card that touches the same
package inherits its red and cannot tell its own defect from the inherited one. Two such suites lived
on `main` until RUFU-998 — `packages/dashboard/app/__tests__/column-role-degraded-flags.test.ts` and
`packages/core/src/__tests__/postgres/moves-intake-only-hard-cancel.pg.test.ts` — and neither was a
flake, so the quarantine-on-sight rule never applied to them.

## Why the red becomes ownerless: three facts that compose

Each fact is individually sensible. Together they make ownerless deterministic red stable.

1. **`pnpm test` is changed-affected.** The root script is `node scripts/test-changed.mjs`, so a card
   only pays for the suites its own diff can reach. The card that *causes* the red usually never runs
   the file: the assertion lives far from the code it describes (a deleted affordance, a changed
   floor, a transition matrix), so it is not in the changed set.
2. **The merge gate is a named-file list, not a directory.** `pnpm test:gate` runs static checks, the
   curated engine `test:core` set, `@fusion/core test:pg-gate`, `@fusion/core test:unit-gate` and the
   CLI `test:ci-shape`. A suite outside those lists stays red forever with a green gate. Both files
   here were outside it.
3. **The broad suite is deliberately non-blocking.** `full-suite.yml` is titled "Full Suite
   (non-blocking)" and its own header says these jobs "never run on PRs and must never be added to
   branch-protection required checks. A red run here is information, not a merge stopper". So the
   only job that would have caught the red is the one that cannot stop a merge.

The same shape exists for the static ratchets that the blocking **Lint** job runs. Measured on this
card's head, where no file its own diff touches appears in any of the three reports:

- `pnpm check:lifecycle-columns` exits 1 — `packages/core/src/task-store/lifecycle-projection.ts:
  0 -> 1`. The baseline carries no entry for that file at all, so its single literal reads as a rise;
  the file itself arrived with `e0561cb2eb` (RUFU-583) and this card's diff never touches it.
- `pnpm check:move-target-literals` exits 1 — seven `packages/engine/**` files diverge from the
  baseline (five rises, two drops that demand `--update-baseline`).
- `pnpm check:quarantine-ledger` exits 1 — all 3 ledger entries are past their deletion deadline
  (65, 65 and 37 days overdue), which is the deletion ratchet AGENTS.md states as policy.

None of these is test red; all three are steps of a required check. A card that lands on top of them
cannot tell its own divergence from the inherited one without diffing the baseline first, which is the
same ownership failure this record is about, one layer down.

## Answer "is this file in the blocking gate?" from the script, not from a config

A `vitest.config.ts` `include` says what *could* run; only the named script list says what the gate
*does* run. Read the script:

```bash
node -e "const s=require('./packages/core/package.json').scripts;
  console.log(s['test:pg-gate']); console.log(s['test:unit-gate']);"
node -e "console.log(require('./package.json').scripts['test:gate'])"
```

Measured on this card's head, `test:pg-gate` names exactly three files
(`handoff-to-review-atomicity`, `review-lane-entry-lifecycle`, `task-lifecycle-e2e`), so
`moves-intake-only-hard-cancel.pg.test.ts` is **not** gate-blocking: its red was inheritance through
`pnpm test` and `test:full`, i.e. information, not a stopped merge. That is a priority fact, not a
license to leave it red — every card that touches `@fusion/core` Postgres lanes pays for it.

## A skipped Postgres file exits 0, which is a false green

`pgDescribe` skips when no server answers, and a skipped file is not evidence. Measured twice on the
same head, same command, only `FUSION_PG_TEST_URL_BASE` differing:

| Server state | Reporter output | Exit code |
| --- | --- | ---: |
| `postgresql://localhost:55432` healthy | `Test Files 1 passed`, `Tests 2 passed` | 0 |
| unset, default `localhost:5432` unreachable | `Test Files 1 skipped`, `Tests 2 skipped` | 0 |

Both exit 0. The only difference is the **count**, so the count is the evidence: state the number of
executed tests, never a check mark. This is the concrete instance of the rule
[`docs/testing.md`](../../testing.md) already states — "A skipped `pgDescribe` block is not PostgreSQL
verification evidence" and "Prove the Postgres lanes executed by the reported test count". Provision a
throwaway server with `pnpm pg:test:up` on a port you **export first** (`pnpm pg:test:up` prints the exact
`export` line back). On this host the default `postgresql://localhost:5432` measured `unreachable` for
this OS user through `pnpm pg:test:status`, and `pg:test:up` refuses `--port 0` outright because the
harness requires 1024..65535 (`scripts/pg-test-server.mjs`).

## The repair ladder RUFU-998 actually used

`A behavior change owns every test that asserts the old behavior` (AGENTS.md) decided both halves, and
neither half was a product defect: **no shipped source changed.** `Column.tsx` already asked its
terminal question through the shared helper, so the repair lives entirely in the two test files and
this record. Do not go looking for a product diff that is not there.

- **Hal A — a floor is a measurement, not a target.** The guard demanded `>= 3` role-helper calls from
  two different components. Measured `is[A-Za-z]+ColumnRole(` occurrences: `Column.tsx` = 2,
  `ListView.tsx` = 11, identical on `main` and on this head. The third question was the review lane,
  and FN-514 deleted that control (`Column.tsx` still carries its words at line 769). Raising the
  floor to 3 would demand inventing a role question to satisfy an assertion; deleting the guard would
  discard the only witness against a refactor that drops the helpers. The honest repair is one
  measured floor **per file**, with a comment naming the affordance whose removal lowered it.
- **A guard matched one shape only.** The ratchet caught a board-level ternary but not
  `columnFlags?.complete === true || (!workflowMode && column === "done")`, which is the same
  board-level boolean answering a per-column question and is invisible to a ternary regex. The second
  shape now has its own guard, matched on `&&` so `ListView.tsx`'s four legitimate
  `if (!workflowMode || …)` rendering early-exits are not reported as regressions, and scoped to the
  component list because `utils/columnRoles.ts` is the one legal home for those legacy ids.
- **Hal B — walk the edges, do not name the lane.** The fixture teleported with
  `moveTask(id, "signoff", { bypassGuards: true })` and lost with
  `TransitionRejectionError: Invalid transition: 'inbox' -> 'signoff'. Valid targets: building`.
  `bypassGuards` never suppressed adjacency — the skip-list is `recoveryRehome` and
  `terminalFailureApplySameColumn` (`task-store/moves.ts`, whose own comment names exactly those
  two), and its own header comment had been telling the next reader the opposite. The edge is absent
  because `const planning = hold ?? intake` merges the missing hold lane into intake, making intake's
  only target a self-edge that the self-edge guard drops. The fixture now walks two legal edges and
  both assertions are byte-identical. Quarantine stayed untouched: a deterministic stale contract is
  not a flake, and a ledger row would additionally need a mirrored `exclude` in that package's Vitest
  config, which `pnpm check:quarantine-ledger` reports as `lockstep`.

## Traps met while repairing

- **One constant can encode two files' counts.** `>= 3` over `it.each(COMPONENTS)` made a legitimate
  reduction in one file read as a regression in both. Per-file floors are the cheaper lie.
- **A broken fixture reads like a product truth.** An intermediate draft of the ListView test claimed
  an already-open context menu keeps a stale entry list across a remap. It did not: this card's own
  fixture named a third workflow id the payload never declared, so the per-task lookup fell through to
  the cross-workflow union. A missing fixture entry and a stale menu look identical. Check that the
  payload declares the workflow the task points at before believing any "stale" observation.
- **An open index signature lets a deleted trait survive in a fixture.** `archived: true` still
  type-checked because `BoardWorkflowColumnFlags` (`packages/dashboard/app/api/projects/board-workflows.ts`)
  keeps `[key: string]: boolean | undefined`, which is how FN-295's removal kept compiling in a test
  long after the trait was gone.
- **Never weaken an assertion to keep it.** Neither row checkbox in `ListView.tsx` has a disabled path
  today, so `toBeDisabled()` had no subject and `toBeEnabled()` would be unfalsifiable. Deletion with a
  comment naming the change that removed its subject is the honest option.
- **Re-record derived ledgers in the same commit.** Removing a `DELIBERATE-LITERAL` marker lowers a
  `--strict` census count, which reads as a DROP unless the baseline is regenerated by the script
  (`node scripts/lifecycle-column-census.mjs --strict --update-baseline`) and committed with the edit.

## Related

- [`docs/testing.md`](../../testing.md) — gate lanes, the PG harness, "prove by reported test count".
- [`docs/solutions/test-failures/full-suite-stale-test-debt.md`](full-suite-stale-test-debt.md) — the
  census of the same debt when it is counted in bulk instead of per file.
- [`docs/solutions/test-failures/optional-flags-seam-hides-unconverted-column-guards.md`](optional-flags-seam-hides-unconverted-column-guards.md)
  — the optional-flags seam behind the Hal A role guards.
- `packages/dashboard/app/__tests__/column-role-degraded-flags.test.ts` — both ratchets, with their
  floors and the reason for each number.
