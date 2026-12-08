---
"@runfusion/fusion": patch
---

summary: Planning badge now lights while a planner writes the spec, even when the planning status write never landed.
category: fix
dev: isTaskPlanningActive's fresh-planner-log arm (5-min window, planner-role log rows, intake/hold lanes only) now accepts a NULL status, not just needs-replan. Defect measured on RUFU-1403 2026-12-08: triage's dispatch status:"planning" write never landed because the planning lifecycle lock timed out (PLANNING_FENCE_UNAVAILABLE) while the plan work item ran with a live lease, so the card rendered Ready while its planner worked. TaskCard/ListView mount the badge on that shape; the agent-active glow discipline (2026-08-01 rule) is unchanged — the badge is static, no pulsing.
