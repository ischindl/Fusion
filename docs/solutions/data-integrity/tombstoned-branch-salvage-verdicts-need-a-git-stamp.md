---
title: Nine "missing" commits on three tombstoned cards — every contract already lives on main, and git could not say so
date: 2026-12-05
category: data-integrity
module: "delivery recovery / vanished-work salvage / RUFU-1169 adjudication"
problem_type: data_integrity
component: salvage-adjudication
severity: medium
tags:
  - vanished-work
  - tombstoned-branch
  - git-cherry
  - reasoned-drop
  - salvage-adjudication
  - rufu-1169
symptoms:
  - "`git rev-list --count main..<ref>` and `git cherry main <ref>` both report nonzero for a branch whose row was deleted months ago, so the board reads the branch as un-delivered work"
  - "A salvage card holds an approved plan, a complete step ledger, and zero commits of its own, and the branch tip turns out to be another card's base commit"
  - "`Salvaged-from:` appears nowhere in recent `main` history, so a reasoned drop is indistinguishable from a silent failure"
  - "The card that would have written the drop reason sits in `todo` with `code-review` at zero result rows and no merge evidence, ten days after plan approval"
resolution_type: durable_adjudication_record
---

## The measurement that started it

`RUFU-1169` was filed on 2026-11-23 from the self-healing vanished-work sweep: six tombstoned rows, of which
three branches held commits that `git cherry` said were genuinely absent from `main`
(`fusion/rufu-195` 2, `fusion/rufu-225` 3, `fusion/rufu-291` 4). `fusion/rufu-342` was excluded at filing time
because `RUFU-1066` already owns it. The card's own acceptance rule is unambiguous: each branch ends either
**landed on main** or **gone with a written reason naming a current-main symbol** — "Both are legitimate;
silence is not."

Re-measured read-only on 2026-12-05 at `main` = `87104b727f`, from the primary checkout:

| ref | tip | `main..<ref>` | `git cherry` `+` lines |
| --- | --- | --- | --- |
| `fusion/rufu-195` | `db07e88d0a` | 2 | 2 |
| `fusion/rufu-225` | `15d85e19e2` | 3 | 3 |
| `fusion/rufu-291` | `fca3534631` | 4 | 4 |

`git log main -400 | grep -ci salvaged-from` answers **0**. The three refs are still anchored:
`git for-each-ref` counts **3** refs under `refs/keep/` and `refs/rescue/`.

## The verdict: all three contracts are already on main, by other hands

The count above is true and meaningless. `git cherry` compares patch text; a contract re-implemented against a
rewritten trunk never patch-matches the branch that first proposed it. Reading the trunk, not the diff, settles it:

| branch | contract its FNXC blocks encoded | current-main proof (read, not remembered) | landed by |
| --- | --- | --- | --- |
| `rufu-195` | dispose the lifecycle-column guards, record the deliberate residue, re-record the census baseline | `scripts/lib/lifecycle-column-census.mjs` (318 lines) with `scripts/lib/lifecycle-column-census-baseline.json` at `"byFile": {}` plus a populated `deliberateByFile` — main went further than the branch proposed and zeroed the census | `7c3faaf7cd` `RUFU-546: dispose the last lifecycle-column guards and zero the census` |
| `rufu-225` | a durable APPROVE must durably advance a card out of review; pin the advance/deferral boundary end to end | `packages/engine/src/__tests__/review-verdict-durable-advance.test.ts` (371 lines) and `packages/core/src/__tests__/move-done-failed-premerge-refusal.test.ts`, both present on main | `1097223aef` `RUFU-739: land review-verdict advance pins and the review-advance ownership map` |
| `rufu-291` | one authority for required post-merge gates, name their evidence stalls, fence completion, dispatch the re-seed bound to strikes | `packages/engine/src/merge/post-merge-gate-reseed.ts` (871 lines), `packages/core/src/merge/post-merge-evidence-contract.ts`, `.changeset/rufu-306-post-merge-gate-reseed.md`, plus the later un-run-gate re-arm family | `7fe913f693` `fix(RUFU-306): re-seed an unreported post-merge gate instead of parking landed cards in review` |

Therefore all nine commits are **reasoned drops**, and the reason is that main already answers the question —
which is the card's own decision rule `D2`: "do not land a second answer to a question main already answers."
`fusion/rufu-342` is untouched here and remains owned by `RUFU-1066`.

## The actual defect: a reasoned drop carries no git stamp

A drop is authored on the card, and the branch ref is deliberately left in place as the only surviving evidence
of the work. Nothing in git records the decision, so every later read of `git cherry` re-reports delivered
intent as lost work, and the next sweep or audit re-files the same salvage. The two dispositions the card is
allowed to end in are not symmetric in the history: landing writes a commit, dropping writes a sentence into a
lane state that is not tracked, is not greppable, and — as this record's own author discovered — is not always
readable.

The asymmetry is the bug. **A reasoned drop must leave a tracked artifact, or the finding is immortal.** The
minimum viable stamp is a sentence naming the current-main symbol and the commit that landed it, in a file that
`check-nonlatin-tracked-text` and `git log --grep` can both see. This file is that stamp for these three
branches.

```bash
# The three reads that decide a salvage, in this order. Never decide from the counts alone.
git rev-list --count main..<ref>          # ancestry distance
git cherry main <ref>                     # patch equivalence ("+" survives adaptation)
git log --format='%h %ad %s' --date=short main -- <contract-file>   # who really landed the contract
```

## What this record does not claim

- It is **not** `RUFU-1169`'s `AC1` as the card defines it: `AC1` asks the *card's own History* to carry the
  per-branch decision. This record is authored by a different agent than the one that ran the card's steps, and
  the card's History could not be read (below). Treat it as the git-side stamp, not as a reviewer verdict, and
  do not treat it as evidence that any step of that card was honestly executed.
- No ref, tag, or worktree was mutated. Nothing was cherry-picked. `code-review` for `RUFU-1169` still has zero
  result rows and no merge evidence exists, because there is nothing left to merge.
- `RUFU-1169`'s ledger says seven steps done against a branch whose tip is `ae62b1c4ae`, the base commit of a
  different card, 0 commits ahead of main. Whether that ledger records real adjudication or real work was not
  verifiable from git and is not settled here.

## Why the card's History could not be read

The read path died on TaskStore boot, measured three times in one session at 2026-12-05 09:03-09:07Z:

```
connect=2ms applySchema=21517ms schemaBackend=21519ms (elapsed 30042ms of the 30000ms budget)
Retry this same call — the boot is still running in the background and the next call is served from it.
connect=2ms applySchema=21517ms schemaBackend=21519ms (elapsed 118490ms of the 30000ms budget)
```

Two facts the carrier for this family has to account for. First, `applySchema` finished **under** its budget at
21.5 s, and the boot was still unfinished at 118 s — the stall is not the DDL pass the earlier reports blamed.
Second, the retry guidance is falsified by the same numbers: the identical attribution on every attempt shows
one abandoned boot that never populated the cache, so "the next call is served from it" promises a remedy that
this measurement disproves. SQL reads were no substitute here either — the production database is credential-
gated behind the global Fusion directory, which agent sessions are not permitted to read.

/*
FNXC:VanishedWorkSalvage 2026-12-05-09:11:
Requirement encoded from a measured reproduction, not a hypothesis. RUFU-1169 was filed on 2026-11-23 against
three tombstoned branches holding nine commits, sat through an approved plan on 2026-11-30, and ten days later
still reported todo/todo with zero own commits and zero code-review rows. Re-reading main proved all three
contracts already live there (RUFU-546 zeroed the lifecycle-column census, RUFU-739 landed the review-verdict
advance pins, RUFU-306 landed the post-merge gate re-seed), so `git cherry` nonzero was describing adaptation,
not loss. The card's own disposition rule makes a drop legitimate, but a drop is authored only onto a card in a
lane state: it writes nothing git can see, which is why the same nine commits keep being re-filed as lost work.
The rule this record encodes is that a reasoned drop owes a tracked artifact naming the current-main symbol and
the landing commit, because an untracked sentence in a lane that no lane claims is indistinguishable from the
silent failure the salvage was filed to detect.
*/
