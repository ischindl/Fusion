---
"@runfusion/fusion": patch
---

summary: Dashboard and engine memory no longer grow with board size while resolving workflow settings.
category: performance
dev: Board-sized loops now resolve workflow selections and IR through one batched pass
(`createWorkflowResolutionPass`) or a bounded fan-out (`mapWithConcurrency`) instead of awaiting per card,
so a refresh no longer parks one suspended frame — and with it one materialized board batch — per card.
Read shape is guarded by counting store reads (`singles` must stay 0 on batched sweeps). No response
shapes, lane outcomes, or persisted data change.
