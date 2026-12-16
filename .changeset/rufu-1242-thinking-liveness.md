---
"@runfusion/fusion": patch
---

summary: Reasoning-first models streaming hidden thinking are no longer killed as stuck-inactive.
category: fix
dev: Adds StuckTaskDetector.recordLiveness (lastActivity refresh plus in-flight bracket close, no loop-volume accounting) and wires it at the planning, executor, and step-session thinking seams; narrows the RUFU-901 step-lane recordActivity(producing) thinking beat to the same liveness-only signal.