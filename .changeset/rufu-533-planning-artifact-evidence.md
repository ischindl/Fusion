---
"@runfusion/fusion": patch
---

summary: Planning no longer terminalizes a card for a PROMPT.md update it demonstrably made.
category: fix
dev: The "Planner did not update the authoritative PROMPT.md" verdict is now computed by one closed three-state classifier (changed | unchanged | unreadable) that re-reads the artifact at disposition time (packages/engine/src/healing/plan-artifact-change-evidence.ts); a proven in-window change suppresses the verdict and continues on the fresh bytes, an unreadable artifact is named as unreadable. The suppressed path stays bounded by the existing RUFU-768 reseed ceiling; no new counter, ceiling, or run-audit event.