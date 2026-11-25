---
title: "A task branch whose shared docs collided with a moved main had no owner for the conflict"
date: 2026-11-24
problem_type: reliability
module: "@fusion/engine"
component: worktree-base-refresh
tags:
  - worktrees
  - base-refresh
  - rebase-conflict
  - documentation-hotspots
  - delivery-proof
symptoms:
  - "Card History repeats: `Worktree base refresh skipped (stale-base-conflict) — kept local base; the merge-time rebase will retry with conflict resolution`"
  - "Or its fresh-worktree sibling: `Could not rebase new worktree onto <remote>/<branch> — kept local base. The merge-time rebase will retry with conflict resolution.`"
  - "The same History entry carries `Command failed: git rebase '<main tip sha>'` as its own detail"
  - "The sentence reappears on a different main tip each day with zero progress and no conflicting-file resolution"
  - "The card's steps are all done, its tree is clean, and no rebase is in progress, yet its behind count keeps growing"
root_cause: "The refusing seams promise the card that the merge-time rebase will arbitrate the conflict, but that label names the Stage 1/Stage 2 pre-merge rebase inside the soft-deprecated aiMergeTask body, which no production merge path calls; the sole live merge path never rebases the task branch, so nothing reconciles the card's own base"
resolution_type: documentation
---

## Mechanism

`refreshReusedWorktreeBase` in `packages/engine/src/worktree-base-refresh.ts` decides whether a git mutation is
needed with one ancestor predicate:

```ts
const headCurrent = await isAncestor(worktreePath, baseSha, originalHead);
```

- One guard runs before even that predicate: if the checkout's git directory carries an operation another
  process owns (`rebase-merge`, `rebase-apply`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `sequencer`), or
  that state cannot be read at all, the result is `base-reconciliation-required` with `executionSafe: false`.
  An interrupted or concurrent rebase is not this primitive's to abort, so an up-to-date checkout can still be
  refused here - this arm is about ownership of the tree, not about the base. It is pinned by
  `worktree-base-refresh-never-blocks-execution.test.ts` -> "preserves pre-existing Git operations without
  refreshing or compensating", which proves none of the six markers is touched and no mutation is attempted.
- When the checkout already contains the resolved integration tip, it returns `kind: "up-to-date"` and runs no
  mutation at all, reconciling a stale durable `task.baseCommitSha` on the way. A current checkout therefore
  cannot reach the *conflict* refusal, which is why that failure mode is specific to a branch that has
  genuinely fallen behind.
- When a mutation IS required, an unclean checkout is declined next as `dirty-worktree` rather than moved under
  live work. Only a clean checkout with its own commits proceeds to `rebase <baseSha>`.
- When that rebase conflicts, `compensate()` aborts the rebase, `reset --hard`s back to the card's own tip, and
  then *proves* the restoration by re-reading `HEAD` and `status --porcelain`. On a proven restore the result is
  `kind: "stale-base-conflict"` with `executionSafe: true` and `skipped: true`. A **failed** compensation returns
  `base-reconciliation-required` with `executionSafe: false`, because a half-rebased tree is unproven - the same
  kind and flag the ownership guard above returns, for the same underlying reason: the primitive cannot attest
  that the tree is the card's own.

`executionSafe` means "the tree is at a known-good commit with the session's work intact", not "the base is
current". The design note in the same file records the measurement behind that: the original design refused
dirty, conflicting, and unresolvable states as execution failures, and between 2026-08-01 and 2026-08-09 that
parked 99 tasks `failed` and paged the operator (74 `dirty-worktree`, 25 `stale-base-conflict`) while the
purpose-built non-parking lane fired zero times. 82 of the 99 landed within five minutes of their
"Task marked done by agent" entry - they were code-review-remediation re-entries into `execute()` on the task's
own warm worktree, exactly the checkout a refresh must leave alone. The refusal was not protecting anything; it
was the bug.

Three live seams write that promise into a card's History:

- `worktree-acquisition.ts` on a **reused**-base refresh: `Worktree base refresh skipped (<kind>) — kept local
  base; the merge-time rebase will retry with conflict resolution`. Quote it with the em dash the code writes - a
  grep for a flattened `-` finds no hit. Its `if (refresh.skipped)` branch passes `refresh.detail` as the **same**
  `store.logEntry` call's detail argument, which is why one record reads as two lines - the promise, then
  `Command failed: git rebase '<sha>'`. They are one event, not two failures.
- `workspace-base-refresh.ts` mirrors it per workspace member: `Workspace base refresh skipped [<repoRelPath>]
  (<kind>) — kept local base; the merge-time rebase will retry with conflict resolution`.
- `rebaseNewWorktreeOntoRemote` in `executor/worktree-create-outer.ts` writes it on the **fresh**-worktree path:
  `Could not rebase new worktree onto <remoteRef> — kept local base. The merge-time rebase will retry with
  conflict resolution.`, through a `store.logEntry` wrapper that swallows its own failures. It runs under the
  `worktreeRebaseBeforeMerge` setting, which `docs/settings-reference.md` still lists as live on this path - so the
  promise is not only a relic of the inert stage, and its own conflict arm (`rebase --abort` plus
  `executorLog.warn`, no card-side detail) cannot keep it either.

Every card-History line making this deferral is written by the mechanism that just refused, which is why the list of
who publishes the promise and the list of who can undo it are the same list - neither is the merge lane.

## Why the promised retry has no live owner

The sentence defers to the "merge-time rebase". Measured on `main`, the stage that label carries is inert, and the
lane that does run does something else. Three facts, each read from source rather than inherited from the
refusal's own wording:

- **The named stage never runs on a card's branch.** The Stage 1 (remote) and Stage 2 (local-base) pre-merge
  rebases, `runLocalBaseRebase` among them, are nested inside `aiMergeTask` in `packages/engine/src/merger.ts`.
  That function's own JSDoc records it: `runAiMerge` "is now the SOLE merge path; no production code calls
  `aiMergeTask`". The durable merge-write inventory pins the nesting as data - `enclosingSymbolPath:
  "aiMergeTask>runLocalBaseRebase"` beside the evidence line "No call edge from runAiMerge, landWorkspaceTask, or
  landOneRepo" - and `docs/settings-reference.md` states `worktreeRebaseLocalBase` "has no live merge-path effect
  today". `docs/architecture.md` forbids this citation outright: the legacy auto-prerebase policy "is retained but
  inert, so executor reused-base refresh must not describe it as live merger behavior". What that stage does on a
  conflict - ancestor short-circuit, then `rebase --abort` plus `mergerLog.warn` on failure, with
  `store.appendAgentLog` reached only on success - explains why the promise was *written*, and nothing more.
- **The production merge never rebases the branch at all.** `runAiMerge` (`merge/merger-ai.ts`) builds a
  throwaway detached clean room at the integration branch's current tip, AI-merges the task branch into it as one
  squash commit, and CAS-advances the integration ref. The branch itself is never moved, so a card even 112 commits
  behind - RUFU-343's measured figure - is merged against the current tip while still sitting on its stale base. Its conflict policy is in the
  clean-room prompt: "Resolve every conflict in favor of the task branch's intent; never drop the task's changes to
  make a conflict go away." That is real arbitration, but it is a *pick-a-side* rule applied once to the aggregate
  content at landing - not the union decision a shared document needs, and nothing that lands back in the branch.
- **The one live rebase that can arbitrate sits behind the push, and reconciles the integration branch.** When
  publishing is configured and the remote has diverged, `runPushAfterMergeStep` calls `pushAfterMergeToRemote`,
  which builds a detached push clean room and runs `pushToRemoteAfterMerge` -> `pullWithRebaseAndResolveConflicts`
  -> `resolveRebaseConflictSet` -> `resolveComplexRebaseConflictsWithAi` (a merger session told to resolve and
  stage conflicted files and explicitly not to `rebase --continue`). It brings the integration branch into line
  with a remote; it never touches a card's branch base.

So the honest gap is narrower and worse than "nobody can arbitrate": the History sentence defers the card to a
stage that no production merge path runs, which means **nothing reconciles the branch's own base**. The card keeps
its stale base, the next dispatch re-measures it as behind, and the same refusal repeats against a moving `main`.
The live lane arbitrates *content* once, at landing, in favor of the branch - a different act from rebasing, and on
RUFU-343 the collision was in fact settled by hand before any squash ran. A busy shared file makes the wait worse
monotonically: each landed commit touching `docs/architecture.md` or `AGENTS.md` widens the collision, so the
refusal gets less likely to clear on its own with time. Settling one is work for an agent with a shell.

## How to resolve one

This is the procedure for a collision that is genuinely owed - a branch ref that exists, is behind the base, and
whose card is still open. Confirm that premise first (see the next section); a snapshot whose content already
landed is not this case. Nothing in the merge pipeline will do this work for the card: it never rebases the branch,
so an agent holding a shell is the only party that can decide to keep both sides.

1. **Find the holder from git, never from the card.** `git worktree list --porcelain` names the checkout that
   owns the branch. A branch already checked out elsewhere cannot be rebased from a second checkout.
2. **Make git non-interactive before anything else.** Export `GIT_EDITOR=true`, `GIT_SEQUENCE_EDITOR=true`, and
   `GIT_TERMINAL_PROMPT=0`. Without them a `rebase --continue` opens an editor in a lane that cannot answer one,
   and the session dies holding a half-rebased tree.
3. **Ask for the base region.** `merge.conflictstyle = diff3` adds the common ancestor hunk, which is what makes
   "keep both" decidable instead of guesswork about which side invented a line.
4. **Resolve one replayed commit at a time**, not the aggregate. A docs branch replaying eight commits over six
   upstream edits has up to eight distinct collisions, and resolving the union of all of them at once hides which
   contribution is being dropped.
5. **The union rule: keep both sides.** In this repository's shared hotspots (`AGENTS.md`, `docs/architecture.md`,
   `docs/run-audit.md`) every hunk is additive documentation. Both the upstream contribution and the branch's own
   must survive resolution. Watch the shape: if both sides are *one long line* (these three files often hold a
   whole invariant as a single wrapped line), git cannot see an insertion point inside it and every edit collides
   wholesale. Resolve by concatenating the surviving contributions, and re-check with the base region which side
   *replaced* a phrase - keeping both sides does not mean restoring text upstream already superseded.
6. **Banned resolutions.** `-X ours` / `-X theirs`; `git checkout --ours|--theirs <file>`; replacing a whole file
   from one side; deleting an upstream `FNXC:` block, standing rule, run-audit row, or changeset entry. Each of
   these discards a side and silently destroys documentation another card delivered.
7. **Stage narrowly.** `git add -- <resolved paths>` only. Never `-A` (it sweeps unrelated dirt into the replayed
   commit) and never `-f` (force-adding an ignored path such as anything under `.fusion/` puts gitignored state
   into a landed commit).
8. **Fold the resolution into the replayed commit** with `rebase --continue`. Do not add a new file and do not add
   a "resolve conflicts" commit: the squash-landed delivery must stay content-comparable to the branch it came
   from.
9. **`rebase --skip` a commit that became empty** because its content already landed by another route. This is
   routine after a squash landing and is not lost work; check the patch-id before skipping if unsure.
10. **Stop and report** on a genuine semantic contradiction - two sides that cannot both be true, not merely two
    sides that both want the same paragraph. That is an authoring decision, and an agent picking a side is how a
    shipped document starts asserting something nobody decided.

## How to prove it lost nothing

Answer the obligation question with content, never with ancestry. This project lands by squash
(`directMergeCommitStrategy = "always-squash"`), and a squash republishes N branch commits as one main commit with
new SHAs and a different patch-id, so **every** ancestry test against a pre-land snapshot reads false on a
completed delivery. `git merge-base --is-ancestor <pre-rebase snapshot> main` returning false is the *expected*
result, and treating it as "unlanded" is the misjudgement that starts an unneeded third rebase.

The three sound predicates, all read-only:

1. **Content containment.** Ask whether each artifact is present in the delivered tree, not whether its commit is:
   `git cat-file -e main:<path>`, `git show main:<path> | grep -c '<symbol or id this card contributed>'`, and
   `git log --format='%h %s' main --grep='<task id>'`. For a trailer, `git log main --grep='Fusion-Task-Id: <id>'`.
   An empty trailer result is an observation about squash-message shape, not a missing delivery - attribute from
   the commit subject too.
2. **Union preserved.** In the delivered copies of the hotspot files, count both the upstream ids that were ahead
   of the base and the card's own id. Both nonzero is the assertion that the collision was resolved by keeping
   both sides rather than by dropping one.
3. **Net-delta zero.** `git merge-tree --write-tree main <ref>` is safe to run against anything: it writes a tree
   object and touches no checkout, no ref, and no index. Two readings matter and they are different facts. If the
   printed tree equals `main^{tree}`, the branch adds zero content and is delivered. If it reports a conflict,
   that is the **shape of history** in a stale snapshot and is not a work order - confirm with content
   containment. To compare a suspected duplicate delivery, `git patch-id --stable` over each side's aggregate diff
   is the equivalence test that survives a squash; `git cherry` is not, because a squash changes the patch-id.
   And to prove a *rebase* lost nothing, compare the two branch generations commit by commit with
   `git range-diff <base>...<old tip> <base>...<new tip>`: every row should read `=` except the commits whose
   conflicts were actually resolved, which read `!`. Per-commit granularity is the point - an aggregate
   `diff --stat` between two rebases reports a difference without saying which commit owes it.

Discover the row state with the board tools (`fn_task_show`), never by inferring a card's status from its refs: a
delivered card's branch ref is routinely gone, and a surviving ref is evidence, not an obligation.

## What actually happened on RUFU-343

Measured and recorded on 2026-11-24 from inside this card's own worktree, against `main` = `22326f4de5` and
re-measured unchanged against `6f3ea62c1b` after `main` moved mid-card, read-only
throughout:

- **The symptom was real and repeated.** Two History entries ninety minutes apart, each on a different main tip
  (`8621edacc4` at 12:07:36Z, `13d27f97a8` at 13:40:15Z on 2026-11-10), both the base-refresh sentence carrying
  `Command failed: git rebase '<tip>'`, both on the card's own docs commit `a801211e97 docs(RUFU-343): document
  the recoverable stall-deadlock stale-content park` - re-verified here as a real commit touching exactly
  `.changeset/rufu-343-stale-content-park-admission.md`, `AGENTS.md`, `docs/architecture.md`, and
  `docs/run-audit.md`, and as an ancestor of `refs/backup/rufu-343-pre-rebase-931`. The two History rows themselves
  are as reported by the intake; this lane verified the producing seam in source (`worktree-acquisition.ts`'s
  `refresh.skipped` branch), not the two rows.
- **It was resolved and delivered, not rebased away.** The delivered squash `e006c4a1b3 fix(RUFU-343): a disproven
  stall-deadlock park releases itself instead of owning the card` carries the `Fusion-Task-Id: RUFU-343` trailer,
  and an earlier slice `de6e8dee88` is also on `main`. In that landing `docs/architecture.md` and `AGENTS.md` each
  changed exactly one line (one insertion, one deletion, both extending the card's own existing bullet) and no
  upstream line was removed. The union claim below rests on those per-id counts, not on the diffstat shape: a
  dropped side is disproved by the missing id, and the diffstat here only shows that this particular landing did
  not delete anything.
- **Both sides are alive.** `RUFU-349`, `RUFU-469`, `RUFU-320` are present in `main:docs/architecture.md` and
  `RUFU-351`, `RUFU-447`, `RUFU-485` in `main:AGENTS.md`, while `RUFU-343` is present in both `main:AGENTS.md` and
  `main:docs/run-audit.md`, and the changeset plus `stale-content-park.ts` with its `classifyStaleContentPark`
  export resolve on `main`.
- **The closure proves it independently.** RUFU-343's own merger log (2026-11-12T23:51Z) records
  `had no net changes vs main but work already landed (proof=trailer sha=e006c4a1) — finalizing as no-op`, after
  `git merge-tree --write-tree` returned a tree equal to `HEAD^{tree}` and identical `patch-id --stable` values on
  both sides. That is predicate 1, 3, and the trailer form, executed by the **live** merge lane - the line is
  `merger-ai.ts`'s no-op landing proof, not the deprecated body - read against the real branch.
- **Nothing is owed today.** No `refs/heads/fusion/rufu-343` exists in loose refs or `packed-refs`, and the row is
  `done` with 8/8 steps, so no dispatch and no base refresh can target it again. `refs/backup/rufu-343-pre-rebase-931`
  (`e5fbc45cde`), `refs/backup/rufu-343-pre-rebase-20261105` (`fd1a109e3a`), `refs/remotes/lan/fusion/rufu-343`, and
  the `pre-rebase/RUFU-343` tag are **snapshots and rollback anchors, not obligations**; do not tidy them away.
  `git merge-tree --write-tree main` against either snapshot still reports a conflict in `docs/architecture.md`
  (and add/add conflicts in test files for the later remote snapshot) - recorded as a stale snapshot whose content
  already landed, not converted into work.
- **The hand resolution has a named author and a measured record.** It was performed by this card's own earlier
  run (2026-11-11T00:36-00:41Z) and recorded in this card's own task document `delivery-931`, so the decision is
  not folklore. Measured there, not inferred:
  - The real conflict surface was **one file, not four**. Of the four paths the conflicted commit touched, only
    `docs/architecture.md` conflicted, and only in one block; `AGENTS.md`, `docs/run-audit.md` and
    `packages/engine/src/self-healing.ts` auto-merged clean. A commit's `--name-only` list is the *touched* set,
    not the *conflicting* set - only the rebase reveals which is which.
  - Both sides of the block were **one long line** in `## Lifecycle invariants`, which is why the collision read
    as total rather than as an additive insertion. The three diff3 regions measured 8 726 chars (base), 9 831
    (upstream `main`, whose edits landed mid-line), and 11 406 (the card's side, which appended its block after
    the word `measurement.`). The resolution was upstream's line **plus** the card's 2 680-char block: a
    concatenation, with no `-X ours`/`-X theirs` and no whole-file replacement.
  - The oracle greps after resolution are the reusable part, and the third one is the instructive one:
    `ANY unfinished step to run while that row is younger than` = 1 (upstream side alive),
    `RUFU-343 makes that same park recoverable` = 1 (card side alive), and
    `Exhausting or finishing the remediation steps` = **0** - the base phrase upstream had *replaced* was
    deliberately not resurrected. "Keep both sides" means keep both sides' *contributions*, not restore every
    byte the merge base happened to contain; a phrase upstream superseded stays superseded.
  - Contents-preservation was checked per commit with `git range-diff main...<old tip> main...<new tip>`:
    commits 1-6 and 8 read `=` (identical), the single `!` being the docs commit that was resolved. That is the
    right granularity - an aggregate `diff --stat` between two rebases hides which commit changed.
- **A current base really does make the refusal unreachable.** After the resolution, a further replay onto the
  then-current main tip (`48051d5af3`) applied 8/8 commits with **zero conflict** and moved the behind count to
  0. That is the same fact the `headCurrent` short-circuit encodes, observed from the other side: once a branch
  contains its base, the conflict arm cannot be reached at all.
- **Still unverified, deliberately:** nothing about the resolution itself remains unverified; what remains
  unverified is incidental - the exact wall-clock order of the two refusals relative to the merge queue's own
  scheduling passes, which no durable row records.

## What this does not fix

- **The `skipped` waiver gate class** (`RUFU-657`, `RUFU-872`): the asymmetry where `hasRecordedCodeReviewVerdict`
  recognises only `bypassedBy` while the merge door also honours a receipt waiver. That is a decision logic
  question owned by those cards and dispositioned by the operator. Nothing here weakens, reinterprets, or clears a
  verdict or waiver.
- **The merge door's decision logic** (`RUFU-644`, `RUFU-844`, `RUFU-604`): whether the merge queue runs, refuses,
  or refuses without a trace. This document describes a collision class, not a gate.
- **Landing itself.** A squash, its attribution trailer, and the landed claim remain the merge lane's action. This
  document is written from read-only probes and creates no commit on any branch but its own.
- **The product gap that remains open**, and the honest reason to keep this note: three live seams write a promise
  whose owning stage no production merge path runs. Making the sentence truthful is unimplemented product work -
  either drop the deferral clause or name what can actually act - and it has two surfaces, not one: the operator-visible
  History text and the design note above the acquisition skip branch, which still tells the next reader that "the
  merge lane still rebases with conflict resolution before landing". The routing it should point at does not exist
  yet either: a shared-document collision needs an authoring decision that keeps both sides, and no lane in the
  merge pipeline is authorised to make one - the clean room is told to favour the task's intent, which is the
  opposite instruction. Until the sentence changes, the procedure above is the remedy and a card whose branch is
  genuinely behind has no automated way out of the refresh refusal.

## Related

- `docs/workspaces.md` -> "Dispatch-time base refresh" and the "Execution-only reused-base refresh" and "Unsafe
  checkout preparation" bullets in `docs/architecture.md` already publish which refresh outcomes exist and that a
  declined refresh defers to the merge lane. Those are the authority for the behaviour; this note explains the
  ownership gap around them and does not restate or fork the outcome list.
- `docs/settings-reference.md` (the `worktreeRebase*` reachability paragraph) is the authority for **which** rebase
  is live: `worktreeRebaseBeforeMerge` is live in `rebaseNewWorktreeOntoRemote` and the dependency-base resolver,
  while `worktreeRebaseLocalBase` gates only Stage 2 of the inert `aiMergeTask` body. Read that paragraph before
  citing any "merge-time rebase" as live behaviour - the same file pair that let this note's first draft repeat the
  wrong attribution also corrects it.
- `docs/solutions/reliability/pinned-worktree-ignored-only-acquisition-reclaim.md` - the same acquisition funnel,
  where a preserve/refuse decision left a registration behind.

<!--
FNXC:MergeTimeRebaseConflictOwnership 2026-11-24-21:29:
RUFU-931 was opened to rebase a branch whose docs commits collided with six upstream edits in
docs/architecture.md. Measured at intake the collision was blocking every automatic merge pass, and the
History sentence the card printed promised a merge-time rebase "with conflict resolution". The intake read that as
the same mechanism that had just refused, because the pre-merge rebase stage answers a conflict with rebase --abort
plus mergerLog.warn and never reaches its card-side appendAgentLog - a claim the 23:24 note below corrects, because
that stage is not reachable from the production merge path at all. By the time this card ran, the collision had
already been settled by hand and delivered (squash e006c4a1b3, trailer Fusion-Task-Id: RUFU-343), the branch
ref was gone, and the card was done, so the instance owed nothing and a third rebase would have been the
harm the title forbids. What this card owns instead is the class: the both-sides resolution procedure, the
content-containment proof predicates that replace ancestry across a squash landing, and the explicit statement
that a merge-tree conflict on a stale snapshot is not a work order. The gate class this card must never touch
is the skipped-receipt-waiver asymmetry owned by RUFU-657, which is decision logic and the operator's to
disposition.

FNXC:MergeTimeRebaseConflictOwnership 2026-11-24-22:10:
Step 3 required reading this note back against source and the two tests, which corrected three prose claims:
base-reconciliation-required with executionSafe:false is NOT exclusive to a failed compensation (the
pre-existing-Git-operation guard returns it before headCurrent is even evaluated, pinned by the test
"preserves pre-existing Git operations without refreshing or compensating"), "a current checkout cannot reach
the refusal" is true only of the conflict refusal, and the 82-of-99 landing window is measured from
"Task marked done by agent" rather than from the park. The hand resolution was also promoted from "unverified"
to measured once this card's own delivery-931 task document was found: it names the author (this card's
2026-11-11 run), the single conflicting file of the four touched, the diff3 byte counts, the three oracle greps
including the one that stayed 0 because upstream had superseded that phrase, and the range-diff per-commit
equivalence. A lesson this note records as unverifiable must be re-searched for a record before it ships as one.

FNXC:MergeTimeRebaseConflictOwnership 2026-11-24-23:24:
Code review rejected the ownership lesson above as derived from the inert prerebase, and the error had been
inherited from the intake rather than measured: runLocalBaseRebase is nested inside aiMergeTask, whose own JSDoc
says runAiMerge is the SOLE merge path and that no production code calls it; the durable merge-write inventory
pins the nesting as data (enclosingSymbolPath "aiMergeTask>runLocalBaseRebase", axis1Evidence "No call edge from
runAiMerge, landWorkspaceTask, or landOneRepo"); docs/settings-reference.md records worktreeRebaseLocalBase as
having "no live merge-path effect today"; and docs/architecture.md already prohibits exactly this citation, that
the retained-but-inert auto-prerebase policy must not be described as live merger behavior. Re-measured on main:
runAiMerge never rebases the task branch - clean room at the integration tip, one squash, "Resolve every conflict
in favor of the task branch's intent" - and the only live rebase carrying AI conflict resolution sits behind the
push (runPushAfterMergeStep -> pushAfterMergeToRemote -> pushToRemoteAfterMerge ->
pullWithRebaseAndResolveConflicts -> resolveRebaseConflictSet -> resolveComplexRebaseConflictsWithAi) and
reconciles the integration branch, never the card's base. The gap is therefore "the promise defers to a stage no
production merge path runs, so nothing reconciles the branch's own base", not "no lane can arbitrate a docs
collision", and the clean room's favour-the-task policy makes the live arbitration actively non-union rather than
merely absent. The same review found a third live writer this note had missed: rebaseNewWorktreeOntoRemote in
executor/worktree-create-outer.ts puts the same promise in card History on the fresh-worktree path, under the one
setting settings-reference.md still calls live. Durable lesson, and it outlives this file: a claim about who owns a
deferral is only worth the enclosing symbol the call graph actually reaches - read the JSDoc and the enclosing-symbol
inventory before citing a function as live behaviour, because a retained-and-inert body reads exactly like live
code from the inside. Both notes above are superseded on this point and kept for the record.
-->
