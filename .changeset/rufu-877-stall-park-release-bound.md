---
"@runfusion/fusion": patch
---

summary: A stalled review card is auto-released once per stall streak; a second is withheld and announced to the operator.
category: fix
dev: New per-card `sourceMetadata.stallParkEpisode` register (`noAttemptParkCount`, authored inside the stall disposition's own fenced write) gates the five automatic arms that lift `pausedReason: "in-review-stall-deadlock"`; at `STALL_PARK_NO_ATTEMPT_PARK_LIMIT` the release is refused and recorded as `task:stall-park-release-withheld` with a card History line and a mailbox notice. Proof-bearing releases (a disproven park, an authored review revision in flight, a workspace land, a proven landing) are exempt, and `fn task retry` nulls the register so one Retry re-arms the release. No migration, no new setting; `inReviewStallDeadlockThreshold: 0` remains the board-wide disarm.
