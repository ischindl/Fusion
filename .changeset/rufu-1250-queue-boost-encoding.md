---
"@runfusion/fusion": patch
---

summary: Repair double-encoded queue boosts so operator priority reaches the execution queue.
category: fix
dev: Registers queueBoost in the jsonb write registry, preserves existing ranks during generic writes, and adds bounded project-scoped shape repair.
