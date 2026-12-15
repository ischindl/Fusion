---
title: "Trunk junk at the worktree root: tracked scratch, `git add -A` capture, and the FN-2152 gitlink harm"
date: 2026-12-14
category: developer-experience
module: .gitignore
problem_type: repo_hygiene
applies_when: "A code review cites a repo-root file or directory as the live card's own scratch, or a session is about to drop a temporary file at the project root."
symptoms:
  - "A code-review finding names a root entry (e.g. `.up.patch`) as the reviewed card's untracked scratch and predicts the merger will stage it, while the entry predates the card's merge-base and is unfixable by that card by construction."
  - "`git status --porcelain` at a worktree root shows entries that every lane inherits from trunk, so reviewers cannot tell trunk junk from the card's own scratch."
root_cause: session_leftovers_committed_and_unignored_root_paths_stageable_by_git_add_dash_A
resolution_type: untrack_plus_narrow_root_anchored_ignore_rules
severity: medium
related_components:
  - .gitignore
  - packages/engine/src/merger.ts
  - packages/engine/src/merge/merger-integration-worktree.ts
  - packages/engine/src/execution/worktree-change-preservation.ts
  - packages/dashboard/src/pr-conflict-resolver.ts
  - packages/cli/src/__tests__/root-scratch-hygiene.test.ts
---

# Trunk junk at the worktree root

## What was measured

Measured 2026-11-22 in a task worktree and re-measured 2026-12-14 on the remediation lane (RUFU-1159):

- `.up.patch` was **tracked on main** (blob `18c39a7112507166ec438cf75fb803eb2c1be910`, carried unfixed
  through 7+ merge commits since the fork re-base `f2db502381`). It sat in every task worktree root and in
  every squash base.
- Its payload was **stale**: `git apply --check --reverse .up.patch` failed at
  `packages/core/src/merge/task-merge.ts:2`, referencing a symbol (`evaluatePreMergeAdmissionDecision`)
  that no longer exists. Dead content, not a pending change.
- **No reader or writer**: a whole-tree grep for `up\.patch` (and for the other session leftovers below)
  returned nothing in `packages`, `scripts`, `docs`, `plugins`, or root markdown.
- **No ignore rule matched it**: `git check-ignore -v .up.patch` exited 1.

## The harm mechanism (why this is not cosmetic)

Five staging sites run bare or intent-to-add `git add -A` at a repository root:

- `packages/engine/src/merger.ts` — merge finalise / amend sites and the second staging site.
- `packages/engine/src/merge/merger-integration-worktree.ts` — integration worktree staging.
- `packages/engine/src/execution/worktree-change-preservation.ts` — `git add -A --intent-to-add`, which
  registers untracked root paths in the index.
- `packages/dashboard/src/pr-conflict-resolver.ts` — `runGitCommand(["add", "-A"], cwd, GIT_TIMEOUT_MS)`.

Those commands stage anything untracked-and-unignored at the root. A stray root **directory** that happens to
contain a nested repository becomes a `160000` gitlink in HEAD (FN-2152), producing broken submodule entries
in the squash commit. A stray root **file** becomes committed junk that a later code review blames on the
live card — measured on RUFU-715, where one of three reviewer findings named `.up.patch` as that card's own
scratch; the file predates the card's merge-base, so the finding was unfixable by construction.

The defensive layer stays untouched by design: `filterStagedGitignoredPaths` in `merger.ts`
(`check-ignore --no-index` + `git reset HEAD --`) and the FN-2152 `160000` gitlink filter. This card adds
only the **preventive layer**: narrow root-anchored ignore rules plus untracking.

## The counter-hazard (why the rules are narrow)

`filterStagedGitignoredPaths` asks `git check-ignore --no-index` about every staged path, and `--no-index`
reports a path even when it is tracked. So a blanket rule (e.g. `*.patch`) that matched a still-tracked file
would silently unstage that file's legitimate changes from every squash, with nothing but a
`mergerLog.warn` line. That exact shape is measured in this repo by the `.snap` class: the `*.snap` rule plus
`check-ignore --no-index` used to unstage a modification to a still-tracked snapshot baseline
(`packages/engine/src/__tests__/__snapshots__/agent-heartbeat-procedures.test.ts.snap`), fixed by RUFU-1179
via the scoped negation `!packages/engine/src/__tests__/__snapshots__/*.snap` (`.gitignore:35`).
Consequence for every future rule: **never add a rule that matches a still-tracked path**. The tracked-and-
ignored baseline (`git ls-files --cached --ignored --exclude-standard`) was measured EMPTY on this tree;
`packages/cli/src/__tests__/root-scratch-hygiene.test.ts` pins it empty.

## Rules added (all root-anchored or filename-narrow, each with an FNXC note)

- `/.up.patch` — dead manual upstream-sync patch.
- `/.i18n-stage-files.txt` — sync-session staging list.
- `/artifacts/` — browser-smoke evidence captures. Root-anchored on purpose: deeper `artifacts` segments
  (`packages/engine/src/review-artifacts/`, `plugins/.../src/artifacts/`) are product code and stay trackable.
- `/.pytest_cache/` — regenerable pytest output.
- `Heap.*.heapsnapshot` — V8 heap snapshots (provenance:
  `docs/solutions/performance/dashboard-heap-growth-runbook.md`).

The pre-existing `.tmp-*` rule (FNXC:RepoScratchHygiene, widened 2026-12-02 by RUFU-1174 from
`.tmp-fn-*`/`.tmp-kb-*`) and the RUFU-1179 `.snap` negation were verified intact and untouched.

## Per-entry classification (each decided by four evidence readings: add-log, last-commit subject,
## `git ls-files`, reader grep — never by filename taste)

| Entry | Verdict | Evidence |
|---|---|---|
| `.up.patch` | session leftover — untracked (`git rm --cached`), kept on disk, ignored | no add record (carried by fork re-base merge); stale payload; no reader |
| `.i18n-stage-files.txt` | session leftover — removed (`git rm`), ignored against recurrence | ~40-path staging list of the completed 2026-09-22 sync; `packages/i18n/scripts/check-i18n-extract-clean.mjs` is prefix-scoped and does not read it |
| `MERGE-RULES-0922.md` | session leftover — removed (`git rm`), no recurrence rule (date-stamped one-off; `.tmp-*` covers the general case) | conflict-resolution notes for a sync that already landed; no reader |
| `audit/FN-4907-stale-settings-snapshots.md` | **deliberately tracked** — kept | committed documentation deliverable of completed task FN-4907 (added `576d0cae63`, finalized `500a55ff37`) |
| `reports/desktop-release-issues-2026-07-03.md` | **deliberately tracked** — kept | living field report updated by later fix commits (`89123997b9`, PR #1883) |
| `artifacts/**` (107 tracked paths) | session leftover — untracked in bulk (`git rm -r --cached`, kept on disk), ignored | added by merge/squash landings (`0017a0738d`, `d09f71bae5`, `0009d2f745`) — the exact `git add -A` capture mechanism; the `*-browser.test.ts` specs assert only on-disk presence of files they write at runtime, never tracked state, so untracking breaks no test and no CI job |

## The rule agents must follow

Run evidence goes in the already-ignored `.tmp-*` class (e.g. `.tmp-<task>-<topic>/`) or a task document via
`fn_task_document_write` — never a newly invented root name, and never a directory you plan to delete later
(a delete does not unstage what an interleaved `git add -A` already captured). Before staging anything at a
worktree root, check that the path is either yours or ignored; `git status --porcelain -uall` is the cheap
pre-flight.

## Regression coverage

`packages/cli/src/__tests__/root-scratch-hygiene.test.ts` asserts: `.up.patch` is untracked; every enumerated
scratch path (including the pre-existing `.tmp-*` class, via a synthetic probe) matches an ignore rule under
`git check-ignore --no-index`; and the tracked-and-ignored baseline stays exactly the measured empty set, so
no future rule may grow a rule that matches a tracked path.
`packages/engine/src/__tests__/merger-gitignored-path-guard.test.ts` carries the hazard case at the real
seam: a rule matching a tracked file makes `filterStagedGitignoredPaths` unstage it — the silent-content-loss
behaviour the repository-level baseline assertion exists to prevent.