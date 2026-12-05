---
category: reliability
module: workspace-merge
tags: [workspace, finalization, review]
problem_type: livelock
---

# Workspace empty merge-boundary finalization livelock

## Symptom

A second workspace merge pass could lose its repository set after an earlier land, infer success from the empty set, and repeatedly schedule recovery without finalizing. The visible task could retain completed steps while a historical checkout commit, a failed Code Review, and restart-reset retry counters prevented useful progress.

## Resolution

Merge readiness preserves confirmed-scope repositories with durable `landedSha` evidence as finalization obligations. Unexplained empty sets, duplicate declarations, and duplicate worktree paths fail closed. An empty set stops being unexplained only under the narrow rule in `workspace-zero-commit-delivery-not-applicable.md`: a confirmed declaration, or a card carrying `noCommitsExpected` whose confirmed scope names no repository, plus landing or ref-read proof for every repository it is answerable for — never the bare fact that a set is empty. Direct landing and recovery consult canonical pre-merge blockers, use durable transient retry state, and distinguish technical lease/fence failures from real contention.

Workspace review remediation stores only the scope revision, failing repository, and normalized review input signature. The rerun uses that repository's acquired worktree without persisting a singular/root route. Scope changes clear both approval evidence and this target atomically; an APPROVE for the matching current scope clears the target as it records refreshed evidence. An unchanged repeated `REVISE`, including an empty finding list, parks for operator action instead of dispatching another executor.

## H1–H13 evidence matrix

| Hypothesis | Conclusion | Prevention |
| --- | --- | --- |
| H1 empty second-pass obligations | Confirmed | `resolveWorkspaceMergeReadiness` retains landed scoped repositories and blocks unexplained emptiness. |
| H2 historical same-ID commit attribution | Confirmed | Main-checkout evidence is bounded by base/landing proof and task ownership. |
| H3 operator-only refusal consumes retries | Confirmed | `main_checkout_edit` parks on first refusal without executor retry consumption. |
| H4 failed review ignored by recovery | Confirmed | Landing and recovery use the canonical merge blocker before scheduling or Git mutation. |
| H5 recovery logged as success before result | Confirmed | Recovery logs scheduling separately from proven landing/finalization. |
| H6 restart resets loop budget | Confirmed | `mergeTransientRetryCount` is persisted before transient recovery scheduling. |
| H7 empty-finding REVISE loops | Confirmed | Durable normalized remediation signatures fence repeated unchanged review input. |
| H8 wrong worktree remediation | Confirmed | Remediation selects the failing repository worktree and suppresses singular route persistence. |
| H9 later repositories unreviewed | Confirmed | Current fingerprints require approval evidence for every modified repository. |
| H10 competing completion owners | Contributing signal | Existing graph continuation, merge pending, dispatch fence, and repository lease ownership remain authoritative. |
| H11 out-of-scope formatting | Non-causal safety guard | File Scope evidence remains a merge block and was not weakened. |
| H12 optional deployment callback | Confirmed risk | Direct `landWorkspaceTask` performs its own canonical blocker check. |
| H13 planning dispatch noise | Non-causal signal | Existing PostgreSQL planning-episode deduplication remains unchanged. |

## FN-112 linked-task-worktree regression

FN-106 correctly rejected unexplained empty obligations, but its landing capture compared `HEAD` with `entry.branch` from `entry.worktreePath`. In production that path is the live linked task worktree, where both names normally resolve to the same task tip. The self-comparison made reviewed changes look empty and produced `Workspace merge has no evidenced landing obligations`.

Landing now uses one range for all evidence: the immutable acquisition `baseCommitSha` to the persisted task branch. Legacy entries without that SHA resolve their recorded repository target and derive a merge base against that branch. This matches Code Review's acquisition-base-to-linked-`HEAD` fingerprint while retaining the fail-closed readiness rule for unreadable bases, stale review fingerprints, out-of-scope work, duplicates, net-zero branches, and unexplained emptiness. Real-Git lifecycle coverage keeps a registered linked task worktree alive rather than substituting the main checkout, and proves exactly-once integration advancement, durable per-repository and aggregate landing proof, and terminal finalization.

## Regression coverage

Run the targeted engine workspace merger, self-healing, checkout-guard, review-routing, lease, real-Git slow, PostgreSQL workspace, CLI, and dashboard consumer tests listed in FN-106. The symptom fixture covers a pre-baseline same-ID commit, a previously landed scoped repository, an all-landed second pass, failed Code Review admission, recreated recovery owners, and the live linked-task-worktree shape repaired by FN-112.

## FN-120: review producer and landing consumer must share evidence

A valid merge boundary cannot be tested by constructing the verifier's fingerprint in fixtures. The production review capture must produce the approval consumed by landing, including the clean acquired-peer case. Otherwise attribution-aware review selection and raw branch-range landing can disagree while unit tests remain green.

## RUFU-653: a fourth delivery surface, and what it may not be used for

H3's refusal stayed correct and still livelocked a card for a different reason: the remedy it named was un-actionable. A card whose work was committed directly on a member's main checkout, while its acquired `fusion/<id>` worktree stayed empty, has nothing the three known surfaces can prove — no `landedSha` (nothing merged), zero commits ahead of its recorded acquisition base (so base ancestry proves nothing), and no `refs/remotes/` entry on the member repository (so `published-to-remote` cannot fire). Every pass answered `main_checkout_edit` with "land the work to the task branch", which would duplicate a commit that is already on main. The card held its branch, worktree, and file-scope lease while no automated lane could move it.

The guard now asks the question the other three surfaces cannot: is every structurally attributed commit contained in **both** the member main checkout and the acquired task branch tip? Containment in both is what converts a main-checkout commit from an edit into a delivery — the branch proves the card owns the commit, the checkout proves the commit is landed. `resolveWorkspaceMainCheckout` decides which checkout may be measured at all, and `proveMainCheckoutLanded` then issues four of its own read-only commands at that one path: `gitRevParse(cwd, "HEAD")` and `gitRevParse(cwd, branchRef)` for the two tips, `commitContainedInRef(cwd, sha, branchRef)` and `commitContainedInRef(cwd, sha, "HEAD")` for the two containments. No probe is aimed at the acquired worktree, because `cwd` is the resolved main checkout for all four. That is sound, not accidental: branch refs are shared between every linked worktree of one `--git-common-dir`, so the branch tip measured at the checkout is the same object the card's `fusion/<id>` worktree is standing on, while `HEAD` differs per checkout and only the main checkout can answer for itself. Reusing an acquired-worktree call for the tip instead, or measuring `HEAD` there, would ask a lane leg that may own no repository about a commit in another one — the Lane-leg measurement invariant's failure mode.

What keeps this from swallowing the guard: containment is required in both refs, never in main alone. Main-only containment remains `main_checkout_edit` — that is the bypass the guard exists to catch — and so are branch-only containment, an attributed commit whose object does not resolve, and a branch tip that cannot be read: each of the last two fails closed as `unproven`, which is a refusal and never landed. The cheaper `published-to-remote` warning is still consulted first, so a pushed commit keeps its existing answer and emits no new row.

**The honest limit, which is the part a later reader is most likely to erase.** The accepted arm writes no landing provenance: `entry.landedSha`, `mergeDetails.workspaceLandedShas`, and merge confirmation stay the merge lane's own statement that it integrated a card, and this guard integrated nothing — it observed containment. So the durable episode it writes (`sourceMetadata.mainCheckoutLanded`, author token `source: "main_checkout_landed"`) **discharges** a review card stuck behind the stale refusal but is never landing authority for filing the card's work as `absent`. That verb belongs to the two `landedSha` paths `reconcileWorkspaceLandedReview` already consults, and it stays correct precisely because this guard ran before merge: a card filed `absent` must have no attributed commit at all, and a guard episode proves the opposite. A mixed card — one landed member, one genuinely ahead — therefore refuses on the ahead member and is never filed `absent`, and the shipped RUFU-357 discharge arm (`zeroAhead` proven, no follow-up owed) is what carries such a card out of review, with or without the guard episode present. The episode is evidence that unblocks, never evidence that closes.

Surfaces this reaches: the guard and its audit outcome `already-landed` (`packages/engine/src/executor/workspace-main-checkout-guard.ts`), the accepted-arm write (`executor/record-main-checkout-landed.ts`), the shared resolver (`worktree/workspace-main-checkout-resolution.ts`), `fn task reconcile` and the dashboard's read-only 409 passthrough, which now answer a missing card as `task-not-found` instead of claiming it sits in a review lane. Coverage: `workspace-main-checkout-resolution.test.ts`, `workspace-main-checkout-landed.test.ts` (the symptom, red at base), `task-done-refusal-checkout.test.ts`, `reliability-interactions/task-done-refusal-x-invariant.test.ts`, and Cases A2/A3 of `self-healing-workspace-reconcile.test.ts`.
