---
"@runfusion/fusion": patch
---

summary: A post-merge gate that refused to run now reads "not executed" on the card, not "failed".
category: fix
dev: The graph executor's required-post-merge disposition now asks core's `isNotRunPostMergeEvidence` instead of re-deriving a stricter rule, so a durable `skipped` row carrying `notRunReason` (e.g. `ci-repository-unresolved`) no longer yields `[post-merge] Workflow step failed: <gate>` / `gate-result-not-approved`. The gate stays unsatisfied — the deferred Done crossing still needs a `passed` row with an authoritative approval and the merge door still refuses — and `REVISE`, `failed`, `passed`-without-approval, operator `bypassedBy` waivers, FN-295 `remediationArchivedAt` carriers, and `gate-persistence-unavailable` keep their blocking behavior unchanged.
