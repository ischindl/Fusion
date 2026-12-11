---
"@runfusion/fusion": patch
---

summary: Pre-merge "never ran" refusals now distinguish a destroyed gate record (evidence-wiped) from a gate that never ran.
category: fix
dev: The move seam writes a durable structural witness under sourceMetadata["gate-evidence-wiped"] when a reopen clear destroys workflowStepResults. The merge door, classifier and seed predicates refuse exactly as before; only sentences and reporting gained the evidenceState class (stall reason, withheld notice, seed History lines, park-repair audit metadata). Witnessed pin contradictions write status "needs-replan" in place instead of re-homing past the destroyed gate.