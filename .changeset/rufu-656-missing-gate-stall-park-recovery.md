---
"@runfusion/fusion": patch
---

summary: Cards parked by the engine's own stall deadlock with a never-ran review gate now recover automatically.
category: fix
dev: Adds one strictly-behind admission arm to classifyUnrunGatePark (new UnrunGateParkShape value "stall-deadlock") so a bare in-review-stall-deadlock error sentence with a zero-row required gate is repaired by the existing never-ran-gate hall; the reconcile refusal surfaces now name the never-ran gate through findUnrunRequiredPreMergeStepIds.