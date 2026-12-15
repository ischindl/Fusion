---
title: "The product's only gitlink (160000) staging guard sits on the merge lane that no production merge dispatches"
date: 2026-12-06
category: reliability
problem_type: documentation-drift
module: "@fusion/engine"
component: merger / aiMergeTask legacy staging guard
applies_when:
  - "Reading or rewording `refusing to stage gitlink` in `packages/engine/src/merger.ts`"
  - "Deciding whether workspace landing can encounter a root-level gitlink entry"
  - "Reasoning about whether a nested repository or submodule is protected at land time"
  - "Changing the pre-land gitlink discrimination in `packages/engine/src/merge/merge-gitlink-discrimination.ts`"
resolution_type: forensic_record
severity: low
tags:
  - gitlink
  - submodule
  - merge
  - legacy-lane
  - aiMergeTask
  - workspace
  - diagnosability
---

## What this document is

A measured record, not a fix. RUFU-528 deliberately changed **no merge code**: `packages/engine/` is
untouched by that card, the legacy guard below keeps its behaviour and its wording byte-identically,
and the live lane gained neither a refusal nor an unstage. The reason is stated in the last section.
Nothing written here is operator-visible at land time, because the sentence being examined is emitted
by a lane that no production merge dispatches.

## The sentence and its unchecked premise

`commitOrAmendMergeWithFixes` (`packages/engine/src/merger.ts:3650`) scans `git diff --cached --raw` in
the merge root, matches any entry whose new mode is `160000` with the regex at `merger.ts:3745`, runs a
shell-interpolated `git reset HEAD -- "<path>"`, and logs (`merger.ts:3748`):

```
<taskId>: refusing to stage gitlink "<path>" (project uses no submodules — likely a nested worktree). Unstaging.
```

The parenthetical states a fact the product never measures. `gitmodules` appears **zero** times in
product source (`packages/core/src`, `packages/engine/src`, `packages/dashboard/src`): no code path
reads a submodule declaration anywhere. The unstage itself is the behaviour the operator confirmed
correct against a real superproject root carrying foreign-dirty gitlinks (saneca's root `main` showing
` M lager-2026` and ` M lager-manager` next to file-only task content) - the alternative would let a
task carry somebody else's member advance into main. That endorsement is about the rule's **intent**;
it is not evidence that the rule currently runs, and this document is where the difference is recorded.

Two landing nouns stay distinct (the card's settled decision #5). The guard withholds the *land of the
member pointer* - the gitlink bump that records that a member moved. It has never withheld a *file-only
root land*, which is an ordinary merge. The per-repository workspace land loop never required the
pointer bump in the first place.

## Where the guard actually sits (measured 2026-12-05, base `5d2b636e68`)

Command:

```bash
grep -n "commitOrAmendMergeWithFixes" packages/engine/src/merger.ts
```

Non-comment hits: the declaration at `:3650`, and call sites at `:9151` and `:9300`. Both call sites
fall inside the `aiMergeTask` body, which spans `:6855` to the next top-level declaration
(`tryFastForwardFromOrigin` at `:10278`). `aiMergeTask`'s own docblock (`:6845-6850`) says so:

> `@deprecated` Soft-deprecated by master-plan U0 (2026-06-21). `runAiMerge` (`merger-ai.ts`, the
> FN-5633 clean-room AI merge path) is now the SOLE merge path; no production code calls
> `aiMergeTask`. The body is RETAINED for a later deletion pass and direct unit tests, but new callers
> must use `runAiMerge`.

The repository's own durable-write inventory agrees independently
(`packages/engine/src/__tests__/fixtures/merge-orphan-durable-write-inventory.json`, the
`executeMergeAttempt` row): *"No call edge from runAiMerge, landWorkspaceTask, or landOneRepo to
executeMergeAttempt; this imported module belongs to the legacy/independent subsystem closure."*

## The lane that really runs has no gitlink handling

Command (word-boundary, and the reason it is word-boundary):

```bash
grep -rnw --include='*.ts' --include='*.tsx' 160000 packages/ | grep -v CHANGELOG
```

```
packages/engine/src/merger.ts:3745:      const match = line.match(/^:\d{6} 160000 [^\t]+\t(.+)$/);
```

Exactly one product file names mode `160000`. **Use the word boundary**: a plain substring scan also
matches the unrelated `21600000` 6-hour interval constants in
`packages/dashboard/app/utils/heartbeatIntervals.ts`, `packages/core/src/types/settings/settings-scope.ts`,
and dashboard usage-indicator test fixtures; those are milliseconds, not git modes, and counting them
as gitlinks is how a census of one becomes a census of four.

The live lane - `runAiMerge` → `landOneRepo` → `landSquash` in `packages/engine/src/merge/` - builds
its squash in a clean room (the merge agent is instructed to run `git merge --squash <branch>`), then
Fusion validates the candidate sha/tree, runs `enforceAiMergeSquashGates` and the post-squash audit,
and advances the ref. A scan for `160000`, `gitlink`, or `submodule` across
`packages/engine/src/merge/` returns **zero** hits. Its dirty-root path is the stash /
`allowDirtyLocalCheckoutSync` route in `landSquash`, which is a different mechanic and not a mode
filter.

Consequence, stated so nobody re-reads the guard as protection: the operator-endorsed unstage is
enforced **only in a lane that does not run**, and the lane that runs has no nested-repository filter.

## What RUFU-528 changed instead

The invariant that makes the live-lane gap much smaller than it looks: after RUFU-528, a *supported*
workspace root cannot be a Git repository at all - the refusal is enforced at every boundary that
creates or grows the workspace configuration (`root-is-git-repository`), so a root-level gitlink entry
cannot arise in a conforming workspace. See
[../architecture/workspace-root-is-not-a-git-repository-and-the-unreachable-gitlink-guard.md](../architecture/workspace-root-is-not-a-git-repository-and-the-unreachable-gitlink-guard.md)
for the invariant and [../../workspaces.md](../../workspaces.md). A stray nested worktree inside a
conforming root is still a different shape from a member repository, and it is the shape the original
filter was really written for.

## The decision this record hands to an owner

RUFU-528 files this as a separate decision rather than shipping a silent behaviour change on the live
lane. The follow-up card (not created from the execution session that wrote this document; it is
carried as a completion recommendation for the operator to file) must settle, in this order:

1. Does the **live** lane (`runAiMerge` → `landOneRepo` → `landSquash`) need a nested-repository
   filter at all, given that a conforming workspace root has no repository to carry a gitlink?
2. If yes: is the discriminator a `.gitmodules` entry, or `git ls-files -s` mode `160000` plus
   ancestry proof in the **member** repository (RUFU-519's evidence seam)? The original filter's real
   target was a stray nested worktree, and that defence must not be lost - otherwise the lane starts
   staging arbitrary `160000` entries. Whatever it withholds is the *member pointer* land, never a
   file-only land.
3. Only then may the legacy sentence be reworded to state the enforced rule, and only if `aiMergeTask`
   survives its deletion pass. Rewording it before (1) and (2) changes output no operator can observe.

The fix is cheap once decided: the sibling guard `filterStagedGitignoredPaths` in the same file is
exported and covered by a real-git unit test
(`packages/engine/src/__tests__/merger-gitignored-path-guard.test.ts`), which is the precedent for how
a land-time filter on this lane gets tested.

## Why nobody should read this as "root land was blocked"

The original report claimed this guard blocked the root land of a submodule-shaped workspace and that
SANE-476/505/506 illustrated it. That was measured away before implementation: `git diff --raw
main...fusion/sane-N` on those three branches lists **zero** `160000` entries, so their root land was
an ordinary file-only merge, and their blockers were RUFU-379 (empty member directories in the task
worktree) and RUFU-519 (member evidence unreadable in the wrong object store). Do not reintroduce the
blocked-root-land framing, and do not cite this guard as protecting a production land.

## RUFU-1365 decision record (landed 2026-12-15, operator decision A)

The follow-up card named above is RUFU-1365. The operator chose **option A** on 2026-12-15 (recorded
in the card's `operator-decision` document): the live lane inherits the protection **with `.gitmodules`
discrimination**, because one project (`test_banks`) works with submodules and must have its submodule
bumps land correctly. Option B (publicly retire the rule) was explicitly rejected by the operator.

What landed:

- **The seam.** `enforceAiMergeSquashGates` (`packages/engine/src/merge/merger-ai-squash-gates.ts`) is
  the single pre-land point both live land paths pass (fresh land and approved-candidate recovery), so
  one rule covers both. A new module, `packages/engine/src/merge/merge-gitlink-discrimination.ts`,
  lists the `160000` destination entries of the approved candidate range (`git diff --raw <tip>..<squash>`;
  measured: the range form carries two mode fields and two SHAs per line, so the legacy index-form regex
  does not port unchanged) and classifies each against the **squash tree's** `.gitmodules`.
- **Declared entries pass through untouched.** Their member reachability is measured as a logged
  tri-state - `reachable` (the member gitdir resolves the recorded commit), `proven-absent` (gitdir
  exists, object does not), `unknown` (no member gitdir - the expected state in a clean-room worktree,
  because `git worktree add` does not initialize submodules). `unknown` is never collapsed into a
  refusal or into `proven-absent`: absence of evidence is not evidence of absence. Reachability is a
  measurement, never a refusal input.
- **Undeclared entries refuse.** No `.gitmodules`, or `.gitmodules` not naming the path (two distinct
  states, both undeclared), raises `UndeclaredGitlinkError`: the integration ref never moves, the clean
  room is reset to the tip, and the durable reconciliation record is dropped with the candidate, so a
  retry cannot re-select it. The refusal names the check that ran (the `.gitmodules` declaration lookup)
  and claims nothing about submodules it did not read. No new run-audit event was added; the refusal is
  surfaced on the card through the existing `store.logEntry` seam because no board surface reads
  run-audit.
- **The legacy sentence no longer asserts an unread fact.** The unreachable guard in
  `commitOrAmendMergeWithFixes` keeps unstaging every `160000` entry (its intent is unchanged) but its
  warning now states that the legacy lane reads no `.gitmodules` and treats the entry as a likely
  nested worktree, instead of claiming "project uses no submodules".

Single-repository projects (no `160000` entry at all) are byte-identical: the classifier's range read
returns an empty list and no gate consults anything else. Proven by
`packages/engine/src/__tests__/merger-ai-gitlink-live-lane.test.ts`, which drives `runAiMerge` itself -
never `aiMergeTask`, which no production merge dispatches - over real fixtures: undeclared-refusal,
declared-submodule-landing, the file-scope answer for a gitlink-only bump outside a strict declared
scope, the recovery-seam refusal, and the single-repo baseline.

**Worktree-slot answer:** not measurable now, and not affected. The original `maxWorktrees=7` report
concerned acquisition-side holders (RUFU-379's half); this change touches no worktree acquisition, so
it frees zero slots by construction. The retracted "gitlink guard blocked root land" claim stays
retracted.

**Boundaries:** RUFU-379 (acquisition gitlink/HEAD mismatch) and RUFU-519 (member evidence identity)
own the acquisition half; RUFU-528 owns the config-time root-shape refusal (`root-is-git-repository`),
whose tested contract explicitly never reads `.gitmodules` - the merge-lane reader here is a different
decision at a different seam and does not weaken that probe.
