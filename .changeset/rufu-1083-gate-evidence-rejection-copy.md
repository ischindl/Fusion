---
"@runfusion/fusion": patch
---

summary: A refused card move always explains itself instead of showing an internal identifier.
category: fix
dev: `translateRejectionKey` (the drag pre-check) gained the gate-evidence case that `translateRejection` already had, plus its extractor-anchor entry. `Column.rejection-copy-catalog.test.tsx` now holds a 21-key refusal census covering every reason the board can be handed; it compares both resolvers under a `t()` that answers from the code default only, so a reason added to one resolver and forgotten in the other fails the census.
