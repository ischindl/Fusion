---
"@runfusion/fusion": patch
---

summary: Stalled capacity diagnostics now name which phase lost the time budget instead of one unanswerable timeout label.
category: fix
dev: `capacityStoreOutcome` gains `unreached`; `task:workflow-run-suspended` gains optional `capacityStallPhase`; seam suspensions forward the boundary's IR so the bounded snapshot skips a duplicate store read.