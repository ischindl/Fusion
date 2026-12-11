---
category: workflow-learnings
module: packages/engine/src/worktree/worktree-acquisition.ts
tags: [workspace, submodule, worktree, branch-conflict, attribution, acquisition, phantom-claim]
problem_type: false-failure-classification
applies_when: a workspace card's member resolves through the parent repository, or acquisition refuses with "is already checked out at" a path under the primary checkout's submodule directory
---

# A lane claim registered under a submodule path is the lane, not a phantom: repoint it, and never call its work foreign

Recorded 2026-12-11 on RUFU-568, generalizing RUFU-390's "one branch lives in exactly one worktree, so
repoint instead of fighting git" fix to the shapes RUFU-390's probe could not see.

## The incident shape

A saneca workspace named a member after a git submodule of the root repository
(`lager-manager`). Two shapes exist, and both end in the same refusal:

1. **Initialized submodule member.** The member has its own repository/toplevel. The lane's worktree was
   registered *inside the submodule's own git directory*, at
   `<primary-checkout>/<member>/.fusion/worktrees/<id>`. Acquisition from the task worktree called
   `git worktree add` on the same branch and git refused with
   `Branch fusion/<id> is already checked out at <submodule path>`.
2. **Uninitialized submodule member.** The member directory does not exist in the task worktree, so git
   resolves it *through the parent*: the member and the root share one git common-dir
   (`<root>/.git`). The parent's registry answers the holder lookup.

What made this expensive was not the refusal but the sentence after it. The collision report classified
the branch by **where** it was registered, not by **what it carried**: "unregistered", "N stranded
commits", "inspect its foreign or unattributed commits". The branch actually carried 22+ commits over
its origin, including the task's own safety fix with a `Fusion-Task-Id: <id>` trailer, and its HEAD
equaled `origin/fusion/<id>` — the work was already on the git server. The parent branch showed zero
commits over main because the parent-side change was only a submodule pointer bump, which is why the
claim read as phantom to anyone looking only at the parent. Operator-facing surfaces built on that
sentence then recommended purging the branch — the only copy of the fix in the working tree.

## The rules

**Repoint rule (acquisition).** A branch is registered live in exactly one registry. When the member's
resolved repository already holds the task's working branch in a registered worktree whose path still
exists, repoint the persisted workspace-worktree entry at that holder and return
`alreadyAcquired: true` — do not attempt `git worktree add` against a registry that already holds the
branch. The existsSync liveness filter belongs in the reuse arm only: a registered-but-dead path is a
different recovery's adoption case, never a repoint.

**Sentence rule (collision reporting).** Every collision report must classify by the commits the branch
carries, using the attribution grammar (`reportBranchAttribution` / `summarizeTaskAttributedCommits`),
not by registration location. When ANY commit on the branch is task-attributed — the requesting card's
id, or another card's id — the report names the counts and the owning card ids and states that
preservation is safer. The word "discard" appears only in the zero-attribution generic sentences, which
stay byte-identical because an honestly stale branch with no attribution anywhere is still a legitimate
cleanup. The BranchConflictError message prefix (parsed by `executor/worktree-conflict-info.ts` and
`isAcquisitionExhaustionError`) never changes; only the recommended-action tail is classified.

## Why the pointer bump misled

A submodule member's parent-side diff is a single gitlink (pointer) change. `git log main..parent-branch`
is empty, `git rev-list --count` is zero, and every surface that measures "stranded work" by the parent's
commit list reports nothing — while the submodule's own branch holds the whole change. Measure delivery on
the repository that owns the branch, never on the repository that references it.

## Where this lives

- `packages/engine/src/worktree/workspace-root-member.ts` — the membership probe:
  `git rev-parse --path-format=absolute --git-common-dir` (with an older-git fallback), kinds
  `own-repository` | `workspace-root-repository` | `member-repository` | `unknown` (fail-closed), plus
  `gitCommonDir` and `sharesRootCommonDir`.
- `packages/engine/src/worktree/worktree-acquisition.ts` — the member-claim reuse arm after the RUFU-390
  root arm; both emit `worktree:workspace-root-member-reused` with outcome `reused-member-claim` vs
  `reused-registered-worktree`.
- `packages/engine/src/execution/branch-conflicts.ts` — the attribution-aware recommended-action builder;
  the three generic sentences survive verbatim as the zero-attribution variant.
- `packages/engine/src/__tests__/submodule-member-claim-reuse.real-git.test.ts` — real-git regression:
  the fixture first proves the raw `git worktree add` refusal, then proves acquisition repoints.