---
"@runfusion/fusion": patch
---

summary: Engine retention bounded: whole-board overseer reads no longer re-hydrate steering history, ending the OOM cycle
category: fix
dev: The capacity-admission snapshot read and the pollPlannerOverseer lane-role reads in packages/engine/src/project-engine.ts now declare their audited consumer field sets (workflowStepResults; +source for the poll), so the unbounded comments family is never re-hydrated per cycle. Invariant pinned by packages/engine/src/__tests__/planner-oversight-retention-bound.test.ts; see docs/architecture.md RUFU-1438 section.
