---
"@runfusion/fusion": patch
---

summary: Planning discovery honors the shared queue order, so a Boost decides which waiting card the planner picks up first.
category: fix
dev: discoverReadyPlanningTasks replaced its private createdAt/numeric-id comparator with sortTasksByQueueOrder (the same authority execution admission uses via compareAdmissionCandidates). The eligible set is unchanged; admitNext's re-rank is untouched. The task:plan-admission-throttled report, its History mirror and the planning stall episode now quote the same order the board shows. The RUFU-526 attention ladder stays presentation-only and is not consulted by engine code.