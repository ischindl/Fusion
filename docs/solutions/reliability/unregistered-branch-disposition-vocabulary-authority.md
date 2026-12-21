---
title: "Unregistered-branch dispositions must derive from one vocabulary authority"
date: 2026-12-21
category: reliability
problem_type: reliability
module: "@fusion/engine"
component: merger / branch-conflicts
tags:
  - branch-conflict
  - merge-finalize
  - vocabulary
  - attribution
  - sanity-rules
symptoms:
  - "the acquisition lane says \"Preserve this unregistered branch and inspect its foreign or unattributed commits before retrying\" while the merge lane brands the same branch a phantom"
  - "the operator must arbitrate between two contradictory engine surfaces for one git state"
  - "merge-finalize failure text that branded the branch a phantom steers the operator toward a purge the evidence never proved"
root_cause: "two engine lanes classified the same git state (task branch not checked out in any live worktree, carrying commits outside the integration base, unattributable by trailer or tip ownership) with opposite dispositions, and the merge-finalize lane authored its own \"phantom\" vocabulary instead of deriving from the branch-authority probe it already ran"
resolution_type: product-fix
applies_when: "diagnosing contradictory unregistered-branch dispositions, touching merge-finalize failure vocabulary, or editing branch-collision recovery wording"
---

## The measured contradiction (RUFU-569 finding, reconciled by RUFU-1450)

One git state — a task branch that is not checked out in any live worktree, carries commits
outside the integration base, and cannot be attributed by trailer or tip ownership — was
classified by two engine lanes with opposite dispositions:

- **Surface A** (`packages/engine/src/execution/branch-conflicts.ts`, the `foreign-unmerged`
  arm of the bare branch-collision classification): the branch is REAL. Its
  `recommendedAction` reads "Preserve this unregistered branch and inspect its foreign or
  unattributed commits before retrying."
- **Surface B** (`packages/engine/src/merger.ts`, the `commitOrAmendMergeWithFixes` catch):
  the same branch was branded a phantom through an internal machine reason and a board-facing
  classification thrown into task error text (both former literals are preserved in
  `packages/cli/CHANGELOG.md` history and in git history; they are deliberately not reproduced
  here so no old vocabulary literal survives under `docs/`).

The operator had to choose between the engine's own contradictory surfaces. The phantom
branding is exactly the SANE-480 error shape: a stale path or an unproven attribution was
never evidence that a branch is phantom.

## The SANE-480 rule

A stale path is never evidence that a branch is phantom. Zero commits over ONE member's
parent branch says nothing about sibling members. Purge/recreate logic must never be derived
from an unproven attribution claim — measured consequence on this board: two cards once asked
to purge a branch holding a safety fix at tip `e72a7307ed0b`.

## The resolution (RUFU-1450)

The second of the two offered forms was taken — rename one side's vocabulary so the two
sentences describe genuinely different states — because the single authority the first form
would have asked for already exists: `isBranchAuthoritativeForTask` in
`packages/engine/src/execution/branch-conflicts.ts`, which `merger.ts` already consumes in the
`commitOrAmendMergeWithFixes` catch block.

- Surface B's internal reason was renamed to `"branch-authority-unproven"` (the former literal
  survives only in CHANGELOG/git history);
  the board-facing classification became `"branch authority unproven (no reset for retry)"`.
- The two duplicated classification ternaries collapsed into one shared pure helper,
  `classifyMergeFinalizeFailureReason`, exported for tests as
  `__testOnlyClassifyMergeFinalizeFailureReason`, so the vocabulary has a single authoring
  point and cannot drift between the verification-fix and build-verification-fix throw sites.
- Surface A's sentence stays byte-identical; its four test pins
  (`acquisition-conflict-revalidation.test.ts`, `branch-conflict-phantom-echo.test.ts`,
  `branch-conflicts.test.ts`, `self-healing-stale-acquisition-conflict.test.ts`) pass without
  edits.
- No behavior, git operation, or control-flow change: the catch block's reset-to-
  `preAttemptHeadSha` logic and the `branchAuthority`/`originalError` payload are untouched.

After the change the two sentences describe genuinely different trigger states —
acquisition-time bare branch collision vs merge-finalize attribution failure — with a
consistent disposition: preserve and inspect; never purge on unproven authority.

## Adjacent shape

See `zero-own-commit-foreign-base-recovery-loop.md` for the related branch-conflict recovery
loop (cited, not duplicated). The historical `phantom-guard diagnostics` mergerLog block keeps
its name: "phantom-merge guard" is the established name of the guard against FABRICATED merge
commits, not a claim about the branch's existence.
