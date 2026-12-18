---
category: workflow-learnings
module: upstream-sync
tags: [upstream-sync, merge-gate, rebase, cherry-pick, fork-divergence]
problem_type: gate-drift-resolution
applies_when: landing an upstream sync on this fork's main, or resolving a conflict between an upstream commit and this fork's own behavior
---

# The main-branch gate is real on this fork

Recorded 2026-12 by RUFU-458 alongside the upstream-sync divergence ledger. Three sentences before this
file, the rule looked like prose: land upstream work by rebasing it onto what the fork already does, never
by bypassing what the gate checks. This file states what that rule changed in practice for the October 2026
residual set, so the next sync does not re-derive it.

## The gate is enforced, not advisory

CI blocks merges on exactly Lint, Typecheck, Build, and Gate (boot smoke + `pnpm test:gate`) — the thin
trusted merge gate described in `AGENTS.md`. On this fork that has one operational consequence for
upstream syncs: **a sync commit that makes the gate red cannot land, and neither side of a conflict gets
to land by simply winning the merge.** A conflict resolution that adopts an upstream file wholesale while
the fork's product code (or its test harness) still encodes the other behavior turns a merge into a red
gate the moment it lands. Every resolution in the ledger was therefore chosen by asking which side the
fork's own gates and behavior actually support — not by merge mechanics.

What that changed about pushing and rebasing:

- Sync work lands as merges/rebases that are re-verified against the fork's tree before landing, not as
  blind `git merge origin/main` + push. The fork's remotes are the fork (`ischindl/Fusion`) and `gitlab`;
  `origin` (upstream) is never pushed to by an agent — pushing there would publish a gate state the fork
  never measured.
- A rebase that drops a fork commit to make an upstream commit "apply cleanly" is a bypass by another
  name. Both FN-9442 and FN-9446 below were resolved by integration, and the resolution is recorded with
  its evidence in `upstream-sync-divergence-ledger.md`.

## FN-9442: one recovery, adopted with the fork's extensions (rebase, not bypass)

Upstream's FN-9442 (`resumeMissingPostMergeGate`) and the fork's RUFU-306 variant
(`reseedUnrunPostMergeGate`) were two implementations of one landed-review recovery. The resolution kept
**upstream's single mechanism with the fork's extensions layered on** — the durable attempt budget
(`MAX_POST_MERGE_GATE_RESEED_ATTEMPTS = 3`, RUFU-502), the named refusal taxonomy (RUFU-370), the evidence
contract threading (RUFU-430), the workspace refusal (SANE-507), the paused-card exemption (RUFU-391), and
the mailbox notice (RUFU-370) — and adopted upstream's sentence-derivation so blocker and decision can
never disagree. The resume/resumed vocabulary won. Bypassing would have meant keeping two live recovery
paths and letting the gate adjudicate which one a card hits; that is a race, not a resolution.

## FN-9446: a foreign assertion was returned, and its fixture conflict kept ours

Two gate-drift facts from the same PR, both first recorded in conversation and now durable in the ledger:

1. **Assertion divergence (returned, not appeased).** Upstream's strengthened expectation in
   `packages/engine/src/__tests__/triage-planning-retry-hold.test.ts` encoded a status flip this fork does
   not perform under the same conditions. The planning-time ruling returned it; the execution-time
   correction (RUFU-458) measured that the fork DOES reach the expected status once the retry backoff is
   cleared — the red was the harness assuming a back-to-back second `specifyTask` against this fork's
   live-row admission chokepoint. The repair conformed the harness to the fork's measured admission
   semantics and kept both upstream assertions unchanged. Either honest shape — return the assertion, or
   repair the harness against measured behavior — beats the two dishonest ones: weakening the assertion to
   compile, or adopting it against the fork's rules.
2. **Inventory-row fact (our regeneration won).** Both FN-9446 and FN-9430 conflicted only in the
   FN-8923 durable-write inventory fixture. Upstream's copy was generated from a tree that is not ours and
   carried no RUFU-455 / RUFU-384 rows; taking it would have silently deleted two records ours carries.
   Our regenerated copy was kept both times. A generated fixture pinned to a foreign tree is never a merge
   winner over the local regeneration — and the drift guard's bijectivity check exists precisely so a
   wrong copy cannot pass unnoticed.

## The standing rule

When an upstream commit and the fork's behavior disagree on a seam the gate touches:

1. Re-derive the disagreement against the execution-time tree — planning-time characterizations have
   already been wrong twice on this set.
2. Prefer integration (layer the fork's extensions on the stronger mechanism; return or repair a foreign
   assertion against measured behavior) over bypass (drop a side, weaken an assertion, adopt a foreign
   generated fixture).
3. Record the decision, the semantic marker searched, and the evidence in
   `upstream-sync-divergence-ledger.md` in the same change that lands it.