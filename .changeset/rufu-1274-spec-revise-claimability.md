---
"@runfusion/fusion": patch
---

summary: A spec-revision request now reaches the planner or says why it cannot.
category: fix
dev: The spec-revise route and the reject-plan legacy arm decide the replanning column with the shared engine resolver (resolveReplanTargetColumn, now exported from @fusion/engine), refuse with spec-revision-no-planning-column when the workflow declares none, and clear approval carriers on both arms via buildPreservedPlanRespecifyPatch. The engine plan-revision seam states intent before the move and writes one named measured line when the move does not land; the attempt-counter grammar is untouched.