---
"@runfusion/fusion": patch
---

summary: A card held by a file-scope overlap wait now says which release condition still owes it.
category: fix
dev: Adds `describeOverlapWaitUnmet` (closed token vocabulary, derived from `overlapPredecessorRelease` + `overlapDeliveryIsSettled`, no second delivery predicate); the graph-failure exhaustion arm distinguishes a spent wait from an owed one, the release sweep narrates a withheld reconciliation and names its losing read arm, and both notices are deduped through `logDiagnosticOnce`. Corrects the stale "five release faces" count to six. No new run-audit event, no change to the release predicate.
