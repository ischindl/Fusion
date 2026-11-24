---
title: "A LAN backup that only fast-forwards stops backing up main and says nothing about it"
date: 2026-11-17
category: reliability
problem_type: reliability
module: "scripts / lan-backup"
component: off-box backup lane
tags:
  - backup
  - git-push
  - force-with-lease
  - rewrite
  - squash-merge
  - observability
  - onedev
symptoms:
  - "`git push lan --all` answers `! [rejected] main -> main (non-fast-forward)` on every run"
  - "the backup log repeats `RESULT=partial drifted_branches=1` (later `=43`) hundreds of times in a row"
  - "`lan/main` sits N commits behind and 1 diverged while the last `RESULT=ok` is weeks old"
  - "a freshly created backup target is never seeded: the first auto run logs `RESULT=in-sync` and pushes nothing"
  - "no alert, no card, no exit code an operator can see: the failing runs are detached git-hook children"
root_cause: "a plain push cannot deliver a rewritten ref, and the run reported its own failure only in an aggregate key whose meaning was 'number of differing refs' — so a permanently refused `main` looked like ordinary drift"
resolution_type: product-fix
applies_when: "changing scripts/lan-backup.sh, choosing how a backup lane handles rewritten refs, or diagnosing a stale mirror ref on OneDev"
---

## The shape (RUFU-713)

`scripts/lan-backup.sh` keeps an off-box copy of this checkout on the LAN OneDev server (remote
`lan`). It pushes with `git push --all` + `--tags` and nothing else. That is sound while every ref
only ever fast-forwards. It stops being sound the first time a ref is REWRITTEN — a squash-merge
into `main`, an amend, a rebase — because a non-fast-forward ref is refused, and refused forever:
the local rewrite does not go away, so no later run can ever deliver it.

Measured on the live target before the fix: `RESULT=ok drifted_branches=0` last appeared
2026-09-09; every run since was `RESULT=partial`, 292 of them. `lan/main` was 11 commits behind
`main` in this worktree (118 behind the then-current `main` in the primary checkout), and `main`
itself was one of the rejected refs. Three separate defects had to line up for that to be
invisible:

1. **`drifted_branches` had two meanings.** It counted local branches whose remote value
   differed — including `main` — and the healthy state was `drifted_branches=0`. It was also
   the only signal in the RESULT line, so it had to mean "how bad is it" as well. A run that
   could not back up the most important ref printed a number that read like a count of trivia.
2. **Nothing in the log answered "is `main` backed up?"** `git push --all` prints a rejection
   block, but no log line named `main` as delivered or undelivered.
3. **No caller could see the exit code.** The managed hooks call `--only-main --detach`, so the
   process that knew about the failure was a detached child of a detached child. `RESULT=` in a
   log file was the entire alarm surface, and it was not an alarm.

## Why "just use --force" is the wrong repair

`--force` would deliver `main` and also silently destroy any server-side work on every other
rewritten ref. On this target 44 refs were rewrite-class, and one of them is `main`: the others
belong to worktrees, PR branches and other clones, and rewriting one on the server is exactly the
kind of loss a backup lane must never cause. The bulk push also cannot carry a per-ref
expectation, so a blanket force would be unconditional for all 44.

The repair is therefore split by ref class and bound to measured state:

- **Pass 1 unchanged** — plain, non-forced, non-atomic `--all` + `--tags`. One protected or
  refused ref must never block the other ~300.
- **Pass 2, one ref per invocation** — for each ref classified as a rewrite,
  `git push "$REMOTE" --force-with-lease="refs/heads/<name>:<tip>" "refs/heads/<name>:refs/heads/<name>"`
  where `<tip>` is the value **this same run** measured with its own `ls-remote`. The lease form
  implies the force, so no bare `--force` exists in the file at all: a bare force is clobbering,
  a lease is an optimistic-concurrency check that fails loudly if the tip moved mid-run.

`--force-with-lease` combined with `--atomic` is also wrong here: `--atomic` turns one protected
ref into a whole-run refusal, which is the property pass 1 exists to avoid. Hence one ref per
invocation, and hence a second pass at all.

## The policy, which is not an implementation detail

- `main` is **always** delivered, lease-forced even when the remote tip's object is not visible
  locally (then the discarded count reads `unknown`, never a guessed `0`).
- A rewritten **non-`main`** branch is **left alone**: reported as `skipped_rewrite`, its remote
  value untouched. `LAN_BACKUP_REWRITE_ALLOW` (comma-separated globs on the branch name) is the
  operator's opt-in to widen the forced set; it can never narrow the `main` rule.
- Every forced ref logs `old_tip`, `new_tip` and `discarded=<n|unknown>`, so an overwrite is
  auditable after the fact.
- `--prune`/`--delete` remain forbidden. The lease is a transport guard against a tip that moved
  while we computed; it is not a claim that this checkout is the sole writer of a ref (FN-1046
  showed OneDev lane refs carry other writers' commits).

## The alarm contract

```
RESULT=ok|partial|absent|in-sync  mode=auto|main|always  main_ok=1|0|absent
main_lag=<n>|unknown  drifted_branches=<n>  skipped_rewrite=<n>  forced=<n>  forced_failed=<n>
```

`main_ok` is derived by reading `refs/heads/main` **back from the remote** after the pushes, never
from a push exit code — pass 1 legitimately reports `FAILED` whenever any ref is refused, which is
normal while non-main rewrites are deliberately skipped. `main_lag` is computed **before** pushing,
so a run that cannot deliver `main` still states how far behind it left the copy. Exit code: 0 when
`main` was delivered (skipped rewrites are not a failure), 1 when it was not. The four benign early
exits — lock timeout, remote-add failure, remote unreachable, `ls-remote` failure — stay exit 0 by
design and stay loud in the log, because a backup must never fail a developer's commit.

### The counter and the trigger are two different things

Measuring drift over every ref in every mode is what makes `drifted_branches` honest, but a number
that is honest is not automatically a good **trigger**. A box holding skipped rewrites has
permanently non-zero drift, so a run whose trigger is `drift > 0` never reaches its in-sync exit:
every hook-spawned `--only-main` run walks the bulk push and a commit burst turns the log into
`RESULT=lock-timeout` lines. The trigger is therefore decided per mode while the counter keeps its
single whole-board meaning:

| mode | trigger for the push | reports |
|---|---|---|
| `always` | unconditionally | whole-board drift |
| `only-main` (the hook's shape) | main not already delivered in this run's snapshot | whole-board drift |
| `auto` | any drift | whole-board drift |

Because the three modes can now disagree, every `RESULT` line names the mode that wrote it.
`RESULT=in-sync mode=only-main drifted_branches=43` is a truthful sentence — `main` is off-box and
the other 43 are refs this run deliberately does not touch — where the same line without the mode
key reads as a contradiction. The first version of the new classifier made this mistake and a review
caught it: `drift` had been given a second job, which is the same defect that hid the original
118-commit lag under a single key.

The managed hook still swallows the exit code and stays `exit 0`. It is also detached, which cannot
propagate an exit code at all. So the log line, not the status code, is the hook path's alarm.

And the honest limit of this fix: **no automated caller reads the exit code today.** The only
callers that exist are the three managed hooks, which discard the status on purpose, and a human at
a terminal. Nothing wires this script into a scheduler or a cron entry on this box. Making the exit
code meaningful is what lets a future caller exist; it does not by itself page anyone when the
backup stops, and anyone reading the log is the alarm mechanism until someone wires one up.

## What the real run proved

After the fix, one `--always` run against the live target:

```
check mode=always drifted_branches=51 main_lag=11
push --all FAILED
push forced main old_tip=cf23f276… new_tip=e0561cb2… discarded=1
RESULT=ok main_ok=1 main_lag=0 drifted_branches=51 skipped_rewrite=43 forced=1 forced_failed=0
```

- `git ls-remote lan refs/heads/main` equals local `main`; lag 0, divergence 0.
- All 43 skipped rewrites kept their server values (verified by re-reading all 553 remote branch
  refs against the run's own snapshot: `changed=0 gone=0`).
- The bulk line kept its `FAILED`, as it must.
- The re-run and the `--only-main --detach` hook shape both exit 0 with `main_ok=1`.

Before forcing `main`, verify what the force discards. Here it was `cf23f276` — and
`git rev-parse <lan-tip>^{tree}` equalled the tree of `f336f52e`, the same-subject commit already on
local `main`: a stale pre-rewrite copy, zero content loss. That comparison is the pre-flight check,
not a formality; the discarded commit's own parent was an ancestor of local `main`, which is what a
rewrite looks like from the server's side.

### Re-measured on the live target, 2026-11-21, with the key set this file finally writes

`main` had moved again since that first run, and the box now held 59 rewrite-class refs:

```
check mode=always drifted_branches=59 main_lag=0
push --all FAILED
push --tags ok
RESULT=ok mode=always main_ok=1 main_lag=0 drifted_branches=59 skipped_rewrite=59 forced=0 forced_failed=0
```

Exit 0, and the whole-board census of the remote before versus after the run is the proof that the
policy is a policy: 876 refs before, 880 after, `gone=0` (never `--prune`), 4 refs created, 2 refs
moved and both proven fast-forwards (`f085334356 -> 2d2b9ecbbb`, `1097223aef -> 2d2b9ecbbb`). Not
one of the 59 skipped rewrites changed value; each of their pre-run tips is recorded in the card's
`step7-pre-run-remote-state` document, so a skip is reversible in principle and an overwrite would
have been auditable. The gone-condition was read back from the server, not from the push: remote
`refs/heads/main` equals `git rev-parse main` and `git rev-list --count <lan-tip>..main` is `0`,
with `main..lan-tip` also `0`, so the copy is neither behind nor diverged. No OneDev branch
protection refused anything, so the ticket's possible server-side blocker did not materialise.

## Hermetic coverage

**The lane that runs these cases is `pnpm test:scripts` (or `test:full`).** `pnpm test`, `pretest`
and `test:gate` never collect `scripts/__tests__/*.test.mjs`, so a green `pnpm test` after editing
this script means nothing about the backup — an editor who trusts it would ship a broken backup lane
without a single red check.

`scripts/__tests__/lan-backup.test.mjs` drives the script through `LAN_BACKUP_*` overrides against
a temp bare repo, with `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` pointed at empty files so operator
config cannot leak in. Thirteen cases: rewritten `main` healed; fast-forward plus new ref delivered
without any forced line; rewritten non-main skipped and its remote copy alive; allowlist glob opted
in and the forced line names old/new/discarded; main forced against a remote tip whose object the
repo has never seen (both counts `unknown`); a remote `update` hook refusing `main` exits 1 with
`main_ok=0` while an unrelated new ref still lands; a managed hook never fails a commit against a
closed port; a code-construct ratchet forbidding `--prune`, `--atomic` and any bare `--force`; three
rewrites allowed in ONE run all reach the push - single-rewrite cases cannot distinguish "the
loop finished" from "the loop stopped after its first push", so this is what guards pass 2 past
its first iteration; a refusal on the FIRST planned rewrite still delivers the refs queued behind
it, which is the failure arm the multi-rewrite success case cannot speak for; an empty remote
counted as drift so the first auto run seeds the target
instead of declaring itself in-sync; `--only-main` stays silent when main is delivered and
permanently-undeliverable refs drift, yet still pushes everything once main needs it, which is what
holds the counter/trigger separation above in place; and a detached run started by a relative path
re-executes the file that was invoked rather than a same-named file inside `LAN_BACKUP_REPO`, which
is what makes the detached alarm line come from the code under review. The rewritten-`main` case was
written first and observed failing with `! [rejected] main -> main (non-fast-forward)` against the
pre-fix script, and the empty-remote case caught a real defect in the first version of the new
classifier (the `NR == FNR` join below) that would have made every fresh backup target silently do
nothing.

## Three smaller traps worth recording

- The snapshot temp file used to be `rm -f`'d **before** the push loop. Any lease expectation has
  to be captured while that snapshot is alive, so the plan file is built first and the snapshot
  discarded only after.
- **A detached child spawned as `bash "$0"` after `cd "$REPO"` runs the repo's copy of that
  relative path, not the invoked file.** The tool changes directory to `LAN_BACKUP_REPO` and then
  re-execs itself for the detached path, so a relative invocation resolved `$0` *inside the repo*
  and silently ran a different revision. This was found by running the hook shape against the real
  target from a worktree: the child logged `RESULT=in-sync` with no `mode=`/`main_ok=` keys, which
  is the pre-fix line written by the primary checkout's copy. The hook itself passes an absolute
  path, so the shipped guarantee held while the verification path lied - the worst combination, an
  untested branch that appears to confirm itself. `SELF` is now resolved to an absolute path before
  the `cd`, and case M pins it with a decoy at the relative path inside the fixture repo.
- **The `NR == FNR` two-file join is wrong when the first file can be empty**, and this snapshot
  legitimately is empty on a fresh backup target. With zero records read from file 1, `NR` and
  `FNR` stay equal for every line of file 2, so the local refs get filed as the *remote* side:
  every branch reads `insync`, `drifted_branches=0`, and the auto run announces `RESULT=in-sync`
  having delivered nothing. The rewrite that introduced this was caught by the empty-remote case
  in the test file, and the join now discriminates inputs by `FILENAME`. Anything that classifies
  remote state must be tested against an empty remote, because that is the one state where the
  whole point of the tool is still unproven.
- A fixture that stages with `git add --all` inside a repo whose working tree also contains the
  script under test commits that copy, and the next `git checkout` of a branch without it deletes
  it from the tree. Stage the one file you meant to change.
- `check mode=only-main` reported `drift=0|1` (main only) while the auto mode reported a full
  count under the same word. `drifted_branches` now means one thing in every mode: local branches
  whose remote value differs. `--only-main` pushes exactly what it always pushed, and it is still
  *triggered* by main alone — see the counter/trigger table above.
- `LAN_BACKUP_LOCK` names the lock in the log line only — the actual `flock` is taken on the
  descriptor of `LAN_BACKUP_LOG`. Two callers with different `LAN_BACKUP_LOG` values are therefore
  NOT mutually excluded. Untouched here (changing the lock target would break exclusion against any
  already-running copy), but it is the next thing to fix in this file.
