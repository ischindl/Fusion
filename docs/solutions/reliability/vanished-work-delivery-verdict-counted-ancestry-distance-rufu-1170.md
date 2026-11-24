---
title: "The vanished-work alarm counted commits that were only ancestry-distance ahead, so every squash-landed card looked like lost work"
date: 2026-11-24
category: reliability
problem_type: reliability
module: "@fusion/engine / @fusion/core"
component: self-healing / notification / run-audit
tags:
  - vanished-task
  - run-audit
  - mailbox-alerting
  - squash-landing
  - patch-id
  - git-cherry
  - tri-state
  - rufu-225
  - rufu-283
  - rufu-523
  - rufu-690
  - rufu-1170
symptoms:
  - "`task:vanished-approved-work` reports `unmergedCommitCount: 1` for a card whose work is verifiably on `main`"
  - "a `fusion/<id>` branch reads \"N ahead\" forever after a squash landing, with the patch already applied"
  - "positive vanished-work rows cannot be trusted: some are real lost work and some are delivered cards"
  - "an operator receives a vanished-work notice for a card whose diff is sitting in `main`'s history"
root_cause: "`unmergedCommitCount` came from `git rev-list --count <branch> --not <base>`, which measures how far a branch is FROM its merge-base, never whether its content reached the integration branch. This project lands by squash by default, and a squash landing creates a new commit on `main` that is not a descendant of the branch: the branch stays exactly as far ahead as it was, permanently. The same field is both the alarm's predicate and the operator's number, so an ancestry distance was read as an amount of work at risk."
resolution_type: code_and_test
---

## What this is

`reconcile-vanished-task-dirs` (RUFU-283) reports `.fusion/tasks/<ID>/task.json` mirrors whose id resolves
on no board read. One of its fields, `unmergedCommitCount`, was produced by `git rev-list --count
<branch> --not <base>`. That command answers "how many commits sit between the merge-base and the branch";
it has no opinion about delivery. Under squash landing — `directMergeCommitStrategy="always-squash"`, this
project's default — the landing commit is not a descendant of the branch, so **every squash-landed branch
is permanently N ahead**, and the sweep reported that N as work at risk.

The number is load-bearing in three places, all of which inherited the wrong meaning:

1. `classifyVanishedTaskDir` picks the reason from `unmergedCommitCount > 0`, so a delivered card is filed
   in the `*-branch-unmerged` classes.
2. `vanishedFindingRequiresOperatorNotice` decides who gets paged.
3. The audit row's `unmergedCommitCount` is the operator's measurement of how much work is lost, and it is
   inside RUFU-523's dedupe signature.

## Ground truth, measured

Six throwaway repositories, one per landing shape, each with content-bearing commits (an empty commit is
not a delivery, and a fixture full of them measures nothing). `main` is the integration branch. Reproduce
with the commands in the table, in this order, per branch.

| branch (shape)                                   | `git rev-list --count <branch> --not main` | `git cherry main <branch> <merge-base>` | surviving `+` | `merge-base --is-ancestor <branch> main` | net-delta patch-id in base scan | correct verdict |
| ------------------------------------------------ | ----------------------------------------- | --------------------------------------- | ------------- | --------------------------------------- | ------------------------------- | --------------- |
| `fusion/rufu-225` — 1 commit, never landed       | `1`                                       | `+`                                     | 1             | no                                      | no                              | 1               |
| `fusion/rufu-195` — 2 commits, never landed      | `2`                                       | `++`                                    | 2             | no                                      | no                              | 2               |
| `fusion/rufu-1028` — 1-commit **squash landing** | `1`                                       | `-`                                     | 0             | no                                      | **MATCH**                       | **0**           |
| `fusion/rufu-450` — **3-commit squash landing**  | `3`                                       | `+++`                                   | 3             | no                                      | **MATCH**                       | **0**           |
| `fusion/rufu-1041` — half landed, half new       | `2`                                       | `-+`                                    | 1             | no                                      | no                              | 1               |
| `fusion/rufu-282` — ref never created            | exit 128, stderr                          | n/a (no merge-base)                     | n/a           | n/a                                     | n/a                             | `null`          |

Commands:

```bash
git merge-base main <branch>                                        # 0-padded base for every read below
git rev-list --count <branch> --not main                            # the OLD authority (ancestry distance)
git merge-base --is-ancestor <branch> main; echo $?                 # exit 0 contained / 1 not / 128 unusable
git cherry main <branch> $(git merge-base main <branch>)            # per-commit patch equivalence: '+' = not on base
git diff <merge-base> <branch> | git patch-id --stable              # the branch's AGGREGATE net delta
git log --format='From %H' -p --no-merges <merge-base>..main | git patch-id --stable   # base-side landed patches
git rev-parse --verify "refs/heads/<branch>"                        # existence guard: missing ref is null, not 0
git diff --quiet <merge-base> <branch>; echo $?                     # 1 differs / 0 changes no bytes / >=2 unusable
```

Two rows are the whole argument:

- **`fusion/rufu-1028`** — `rev-list` says 1, `git cherry` says the commit is already on `main` (`-`).
  Ancestry distance and delivery disagree, and the alarm used the first.
- **`fusion/rufu-450`** — three commits squashed into one landing commit. `rev-list` says 3 **and `git
  cherry` says `+++`**: no individual commit is patch-equivalent to anything on `main`, because none of them
  landed individually. The aggregate net delta `git diff <mb> <branch> | git patch-id --stable` equals the
  landing commit's patch id exactly. So a rule that counts per commit — `rev-list`, or `cherry`, or
  per-commit `patch-id` — is wrong on this row, and `cherry` alone cannot satisfy the acceptance case that
  names three commits.

## The fix: one verdict, per branch

`createUnmergedCommitProbe` (`packages/engine/src/notification/vanished-task-detection.ts`) is the single
producer of `unmergedCommitCount`, and it answers "how many commits on this branch are not proven
delivered" through four ordered read-only tiers:

| tier | read                                                             | exit / output meaning                                                  | verdict                          |
| ---- | ---------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------- |
| 1    | `git rev-parse --verify refs/heads/<branch>`                     | non-zero: the ref exists on no board read                              | `null`                           |
| 2    | `git merge-base --is-ancestor <branch> <base>`                    | 0 contained / 1 not contained / 128 unusable range                     | 0 on 0, `null` on anything else  |
| 3    | `git cherry <base> <branch> <merge-base>`                          | counts `-`-free output; command failure → unusable                     | surviving `+` count, or `null`   |
| 4    | aggregate net-delta `patch-id` against a bounded base-side scan   | match → the branch arrived as one landing commit; `diff --quiet` exit 0 → it changes no bytes | 0 on a match, positive otherwise |

Rules the tiers must obey, and why:

- **The verdict is per BRANCH, never per commit.** Both per-commit forms (`rev-list`, `cherry`) read a
  squash landing as undelivered work; only an aggregate comparison sees it. This is the difference between
  AC1 passing and AC1b passing.
- **Every tier failure degrades to `null`, not to a verdict.** A command that cannot run leaves the count
  positive (tiers 3 and 4 only) or `null` (tiers 1 and 2, which the verdict needs absolutely). `0` is a
  claim that some read *succeeded* and proved delivery, so `0` and `null` never collapse — RUFU-690's
  tri-state, unchanged in meaning.
- **The landed scan is bounded at 200 commits, and the bound points the honest way.** Over bound, tier 4 is
  skipped, the count stays positive, and the skip is logged. A skipped scan can only ever *miss a mute*
  (one delivered card keeps alarming); it can never invent an all-clear. The inverse bound would launder
  undelivered work into silence.
- **Read-only, async, no object writes.** No `fetch`, no `cherry-pick`, no index or ref write; the pipeline
  bounds only its final stdout (`GIT_MAX_BUFFER`) because the diff text stays inside the pipe. `execSync` is
  banned here by `engine-no-blocking-shellout`.

## The notice rule that the reason list could not express

`vanishedFindingRequiresOperatorNotice(reason, unmergedCommitCount)` gained a **required** second argument
and returns `false` on a proven `0` in every class. The two tombstone suppressions from RUFU-690 stay an
explicit named list — a new reason class must default to alarming, never to silence.

The count clause is not decoration. For the `row-missing-*` half of the taxonomy the reason list suppresses
nothing, and that is exactly where a delivered card with no row anywhere lands: it moves from
`row-missing-branch-unmerged` to `row-missing-branch-missing`. Suppressing nothing there means the delivered
card keeps paging **under a new label** — a renamed alarm is not a fixed one. `null` remains alarming for
`state-unresolved` and for the row-missing shapes, so an unmeasured branch is never read as an all-clear.

What a proven `0` still does: the run-audit row is written, with `unmergedCommitCount: 0`, through the
same `logEntryOnce` path, and the per-pass summary counts the finding as `suppressed`. The gate changes who
is paged, never what is recorded. The mailbox key (`system:vanished-work:<taskId>:<reason>:<bucket>`) also
changed reason in that transition, so silence comes from the gate and not from a dedupe accident — pinned by
the sweep case that measures one card at 1 and then at 0 inside the same 6-hour bucket.

`unmergedCommitCount` stays inside RUFU-523's signature
(`reason|branchRef|unmergedCommitCount|gateApproved`, windowed by `WEDGE_RENOTIFY_COOLDOWN_MS`), so the
delivery verdict arrives as a legitimate re-report instead of a second alert. Event name, metadata keys, and
every reason value are unchanged.

## The second consumer

`classifyPlanningAdmissionStall` builds the same probe for its `recoverable-work` rung. Under the ancestry
count, an aged planning card whose stale branch had been squash-delivered claimed recoverable work forever.
With the branch-level verdict the rung is content-based: a delivered branch answers `0` and the card falls
to the residual code, while a branch that really holds undelivered commits keeps its positive and its label.

## Do not undo

- **Do not restore `rev-list --count` as the authority.** It is still the right tool for a *distance*
  question (`inspectOrphanedBranch` uses its own copy for exactly that), and it is the wrong tool for
  "is this card's work lost". If you re-add it, AC1 and AC1b go red for the reason in their titles.
- **Do not count `git cherry`'s output as the answer.** It satisfies AC1 and fails AC1b, measured above.
- **Do not let a failed read produce `0`.** Every "assume delivered on error" shortcut is the RUFU-690
  collapse in reverse.
- **Do not widen the notice suppression list by negation.** Named classes only.
- The remaining copies of the ancestry count elsewhere in the engine are tracked as follow-up work, not
  silently left: this card changed the vanished-work producer only.

## Where it is pinned

- `packages/engine/src/__tests__/vanished-approved-work-diagnostic.test.ts` — the six real shapes against the
  real probe (no override), including the never-created ref's `null`.
- `packages/core/src/__tests__/vanished-task-detection.test.ts` — the notice gate as a `Record` over the
  reason union, so a new class fails typecheck instead of defaulting to alarming.
- `packages/engine/src/__tests__/vanished-task-detection-sweep.test.ts` — the 1 → 0 transition inside one
  cooldown bucket: audit row re-reported, mailbox never called again.
- `packages/engine/src/__tests__/vanished-work-audit-notice.test.ts` — RUFU-523's signature and window,
  untouched by this change and still green.
