---
"@runfusion/fusion": minor
---

summary: Opt-in planning recency window: today's cards can be planned before the weeks-old backlog.
category: feature
dev: Two default-off project settings `planningRecencyAdmissionEnabled` and `planningRecencyWindowHours` (clamped 1-168h). The bounded partition is applied in `ProjectAdmissionCoordinator.admitNext` for the caller that passes `recencyPartition`; `compareTasksByQueueOrder` is unchanged, so board and store order cannot drift, and an operator Boost still outranks the window.
