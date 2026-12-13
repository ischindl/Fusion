---
"@runfusion/fusion": patch
---

summary: Queued planning waits are no longer assigned to a release sweep that cannot act on them.
category: fix
dev: The unclaimed-graph-work classifier decides a queued planning wait's owner from the work item's verifiable wait evidence instead of the card's status word; without evidence the decision falls through to the row ladder, whose pass redrives the row and kicks the continuation drain, with the spent redrive budget naming the operator on the card. The hold/release refusal sentence stops promising a run for the starved shape. See docs/architecture.md section "Unclaimed graph work invariant".