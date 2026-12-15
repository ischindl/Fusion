---
"@runfusion/fusion": patch
---

summary: Reconcile now closes squash-landed review cards sitting at the integration tip instead of refusing them forever.
category: fix
dev: Adds the read-only classifyBranchContribution classifier (bases at-integration-tip and merge-identical, never cherry/patch-id). The landed-review fence suppresses branch-has-unlanded-content only for an at-tip card and re-derives its delivery proof through findAlreadyMergedTaskCommit; the misbound sweep routes the same shape through the same fence and settles it through the shared settleAbsentBranchReconcileResult helper. Every other rejection, the phase vocabulary, and the foreign-tip ordering stay byte-identical.
