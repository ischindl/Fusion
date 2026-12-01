---
"@runfusion/fusion": patch
---

summary: A "DUPLICATE:" card pointing at a still-open task is now closed instead of re-planning forever.
category: fix
dev: Both consumers of the marker (triage's prompt arm, self-healing's explicit-duplicate sweep) call one closure primitive that writes `DUPLICATE_CLOSED:` through a fenced `updateTaskAtomic` guarded by its own admission predicate (`buildDuplicateClosureAdmission`, never `isTaskStillInPlanningStage`). Emits new run-audit event `task:duplicate-closed` (ids/fixed enums only, outside the curated catalogue). Reciprocal marker pairs stay withheld with the existing `duplicate-decision-required` decision; inactive/delete/keep dispositions are unchanged.
