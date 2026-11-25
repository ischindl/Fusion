---
"@runfusion/fusion": patch
---

summary: A file-overlap wait no longer releases when the board lanes of its holder could not be read.
category: fix
dev: `overlapPredecessorRelease` now takes `OverlapReleaseLanes | undefined` as a required argument and refuses the `complete`, `delivered`, and `vacant` faces on an absent bag; `reset`, `missing`, and `deleted` still answer because they read no lane. Both reconciler call sites key their lane lookup on the ids they actually resolved (`refs.has(id)`), so `?? emptyLanes` survives only as the honest answer for a board that declares no such lane. Measured need: a holder id first appearing inside the release transaction was released behind an empty WIP set, which is the guard — not the missing evidence — for a card standing in `in-progress` with a concrete delivery and no checkout. The refusal costs at most one reconciliation pass.
