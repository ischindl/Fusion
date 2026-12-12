---
title: "A workspace member's identity must be asked of the repository that owns it, or acquisition loops forever"
date: 2026-11-12
category: reliability
problem_type: reliability
module: "@fusion/engine"
component: worktree / workspace-acquisition
tags:
  - workspace
  - worktree
  - submodule
  - gitlink
  - worktree-administration
  - acquisition
  - retry-budget
  - run-audit
  - external-block
symptoms:
  - "a workspace card logs `remembered workspace worktree for <member> is missing/unusable (<path>); re-acquiring` once per dispatch, forever (measured: twelve cycles for one card between 2026-09-26T18:47Z and 2026-09-27T21:21Z)"
  - "the named member directory is present, populated, and `git status --porcelain` is clean with rc=0"
  - "the very next line refuses the re-acquire with `Branch fusion/<id> is already checked out at <parent worktree>`"
  - "the node terminates `step-failed`, lifecycle containment keeps the card in `in-progress` because in-progress may not move backward, and planner-oversight refuses the retry because a session is still active"
  - "removing the parent worktree directories with `git worktree remove --force` does NOT clear the refusal; the next acquisition names a nested member path instead"
  - "`git worktree list` in the member directory shows only its own administration directory, never the task's member checkout"
root_cause: "every git-identity question about a workspace member's checkout was asked of the member directory's own repository, but a gitlink member's checkout is administered by the enclosing superproject worktree, so the probe answered 'unregistered' about a checkout that exists"
resolution: "one shared member-identity resolution seam that returns WHICH repository owns the question, plus a drift verdict whose repair is chosen by the drift's DIRECTION (fast-forward only, never a rewind), plus one bounded named external-block park with a fixed reason code and a per-episode announcement bound"
applies_when: "any probe asks whether a workspace member's worktree is live, who holds its branch, whether its directory is empty, or which administration owns its registration"
---

## The shape that triggers it

A workspace whose members are **submodule checkouts** (gitlinks, tree mode `160000`) rather than
ordinary clones. `detectWorkspaceRepos` scans only direct children and never classifies the root,
nothing in `packages/**/src/**` reads `.gitmodules` (re-measured: 0 hits), and the docs only advise
that a workspace root is not a Git repository. The shape is therefore admitted by configuration with
no code path objecting. saneca was restructured onto three ordinary clones on 2026-10-03, which
removed the natural reproducer but not the admissibility: the class is dormant, not closed.

## Why the loop is self-sustaining

Measured on a real git fixture built the same way production had it (`update-index --add
--cacheinfo 160000,<sha>,<member>` plus a `.gitmodules`, materialized with `submodule update --init`):

1. `classifyTaskWorktree` receives `repoAbsPath = join(workspaceRootDir, repoRelPath)`, i.e. the
   **member** directory as the repository to ask.
2. `git -C <root>/<member> worktree list --porcelain` answers with exactly one entry: the member's
   own administration directory (`<root>/.git/modules/<member>`). It does not list the task's member
   checkout, because that checkout's `.git` points at a different store:
   `<root>/.git/worktrees/<task-worktree>/modules/<member>`.
3. So `isRegisteredGitWorktree` says false, `classifyTaskWorktree` says `unregistered`, and the card
   logs `is missing/unusable` about a directory that is populated and status-clean.
4. The card re-acquires. The superproject's OWN `git worktree list` does list the task worktree
   holding `fusion/<id>`, so `git worktree add` refuses with `already checked out at <parent>`.
5. The node terminates `step-failed`; lifecycle containment refuses the backward move out of
   `in-progress`; planner-oversight refuses the retry against a live session. Nothing inside the
   loop can break it, and each dispatch spends another unit of the retry budget.

Two facts make this hard to see coming. A materialized submodule is a separate repository, so its
own `worktree list` names its administration directory and never its working directory. And an
**uninitialized** gitlink is an empty directory whose `rev-parse --show-toplevel` walks up to the
superproject worktree, which is byte-identical to the answer RUFU-390's phantom member gives: the
toplevel probe alone cannot tell those two shapes apart. The discriminator is the tree entry mode,
`git ls-tree HEAD -- <member>` answering `160000 commit <sha>` for a gitlink and nothing for a
phantom.

## What was done

- `packages/engine/src/worktree/workspace-member-identity.ts` is the one seam that answers "which
  repository owns this member's identity question", returning `repoDir` (the enclosing superproject
  worktree for a gitlink, the member itself for an ordinary clone) plus presence, the recorded
  gitlink sha, and HEAD. It reads the tree mode, and it proves `--show-toplevel` equals the member
  path before trusting `rev-parse HEAD`, because an uninitialized gitlink otherwise answers the
  superproject's sha and fakes agreement with the gitlink.
- Gitlink/HEAD drift is a **repairable state**, not "unusable" — but only in one direction. A member
  purely BEHIND its recorded gitlink with a detached HEAD is synced forward (`git submodule update
  -- <member>` from the enclosing superproject worktree, never `--init`) and reused; a member that is
  ahead, diverged, attached to a named branch, or whose direction cannot be proven is reused exactly
  where it stands. See "The first fix overshot" below.
- Both destructive release primitives now aim at every administration that can see the registration:
  the pre-acquire prune in `worktree-acquisition.ts` and the post-landing residue sweep in
  `post-landing-worktree-cleanup.ts`. This is why operator-side `worktree remove --force` on the
  parent did not clear the refusal: a nested registration that only the owning store lists is
  invisible to a prune aimed at the parent.
- The silent loop has one bounded, named end: `parkWorkspaceMemberBlock` writes the FN-209 external
  block (`origin: "project-configuration"`), one History line, and one `worktree:workspace-member-blocked`
  audit row under a fixed code, retaining column, steps, worktree, and branch so Retry resumes
  rather than restarts. Codes: `workspace-member-uninitialized`, `workspace-member-identity-indeterminate`,
  `workspace-member-gitlink-sync-failed`, `workspace-member-release-refused`.
  `worktree:workspace-member-gitlink-synced` makes the successful repair countable too.

## Traps for the next author

- **An absent path is `missing` regardless of who owns it.** The first cut of the identity
  classifier answered `indeterminate` for an absent path whose owner could not be named, and that
  turned RUFU-390's own pinned re-acquire arm into a dead end. Ownership is only interesting once
  there is something there. RUFU-390's read-only suite is what caught this.
- **Never infer failure from empty stdout.** `git status --porcelain` prints nothing for a healthy
  checkout and `git submodule update` prints nothing for an already-aligned member. A helper that
  folds empty stdout into the failure value reads a healthy member as unreadable, which is the same
  class of defect this card fixes. Success is carried as its own flag.
- **Do not trust a member's HEAD without proving its toplevel.** See above; it silently reports the
  superproject's sha.
- **A fresh absent member must not be refused a release plan.** Refusing there breaks every healthy
  first acquisition of an ordinary sub-repo; the honest answer is "nothing to release". The same answer
  belongs to a leftover directory no repository claims — only a path some repository DOES claim, with
  no administration nameable, justifies the refusal.
- Reuse the realpath comparator `isSamePath` in `packages/engine/src/worktree/lane-legs.ts`. A second
  comparator drifts from the lane guards that already use it.
- Keep the `is missing/unusable` sentence byte-identical and reserved for genuinely
  missing/unusable members: several existing tests pin it, and it is the sentence an operator
  searches for.
- New `worktree:*` event names belong in the `DatabaseMutationType` union in
  `packages/engine/src/util/run-audit.ts` and are documented as **prose** in `docs/run-audit.md`,
  beside the RUFU-390 paragraph. A `| event |` table row would put them in the curated catalogue,
  which `run-audit-catalogue.test.ts` locks table-for-table.

## The first fix overshot (code review, RUFU-379)

The drift verdict shipped as "sync the member to the recorded gitlink", and that sentence was wrong in
both directions of what it protected.

- **The rewind (P0).** A gitlink that disagrees with its member's HEAD is the NORMAL state for a card
  implementing inside a submodule: the engine refuses to stage gitlink updates, so the member carries
  commits the recorded gitlink will never name until the card lands. Syncing on any disagreement
  therefore checked the member back over the commits the card exists to produce, and the sync is silent
  — the work vanished with no error anywhere. The direction of the drift must be asked before anything
  moves: `git rev-list --count HEAD..<gitlink>` and `git rev-list --count <gitlink>..HEAD` classify the
  member as `behind`, `ahead`, `diverged`, or `unknown`, and only a detached member that is purely
  behind is fast-forwardable. Anything else is reused exactly where it stands, with no movement, no
  audit row, and the disagreement left for the review diff to present. The refusal lives INSIDE
  `syncMemberToRecordedGitlink`, not only in its caller, because a primitive that rewinds execution
  work must not depend on each caller remembering to guard it; the destructive primitive now also
  proves its lane from roots named by the task and the workspace layout rather than from the path it is
  about to write, since a path derived from the target proves nothing about who owns it.
- **The leftover directory (P1).** A present directory that Fusion could not name an owner for was
  answered with a hard release refusal, and the ordinary multi-clone acquisition — the shape most
  projects actually run — can produce exactly that state as the residue of an aborted `git worktree
  add`. Before the identity seam existed, `git worktree add` walked straight through an empty leftover
  directory. The refusal is now reserved for a path that is present AND demonstrably claimed by some
  repository (a recorded gitlink, a path resolved inside a repository, or an identity the seam itself
  proved phantom); an unclaimed leftover and any absent path answer "nothing to release" and fall
  through to the pre-existing create path and its error ladder.
- **The repetition (P1).** A blocked member parks, and the next dispatch re-enters acquisition while
  the condition is unchanged by definition, so the block rewrite, the History line, and the audit row
  were all reproduced per dispatch — the same defect the card was filed against, relocated from the log
  into the audit store. The park now carries a per-episode record at key level in `sourceMetadata`,
  keyed by `(member, code, gitlinkSha, headSha)` with no counter in the identity, and re-announces at
  most once per 15-minute floor. The floor is not a tuning knob: it is shorter than the maintenance
  cadence but longer than any dispatch loop, so the first park is always announced and a sustained one
  is still countable.

**Anti-pattern to keep out:** treating "the recorded sha and the checked-out sha differ" as a single
boolean. It is a direction, and the two directions have opposite safe remedies.

## How to prove it without the production project

`packages/engine/src/__tests__/_workspace-gitlink-fixture.ts` builds the gitlink shape with real
git, and every suite using it asserts a non-zero fixture count so a `describeIfGit` skip cannot
masquerade as coverage. The fixture is the only surviving substrate for this defect: no live board
exercises the shape any more, so if the fixture goes away the class becomes unprovable again.
