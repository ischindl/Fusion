---
"@runfusion/fusion": patch
---

summary: Live clean-room merges are no longer falsely flagged ownerless and parked; merge liveness is now measured.
category: fix
dev: The transient-merge arm of the in-review stall classifier is conditioned on measured merge-lane pending state and merger agent-log activity within the shared 45-minute merging-phase silence bound (one constant, core DEFAULT_MERGE_AGENT_LIVENESS_FLOOR_MS, re-exported as the reclaim lane's floor); isMergeLaneOwned consults the broader isMergePending predicate; read-side badge hydration passes the same liveness input. No stall codes, copy, thresholds, or timeouts changed.