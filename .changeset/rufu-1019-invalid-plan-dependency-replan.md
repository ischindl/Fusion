---
"@runfusion/fusion": patch
---

summary: Plans refused for invalid step dependencies return to the planning lane instead of stalling in the execution lane.
category: fix
dev: The `invalid-plan-dependency:` disposition in handle-graph-failure.ts now reuses the RUFU-693 rebound helper and moves the card to its workflow planning lane via `moveTaskToReplanColumn` with the new registered reason `plan-invalid-step-dependencies` (wip -> hold), covering both the parse-steps and foreach producers. In-place `needs-replan` fallbacks (review containment, no planning lane, capacity refusal) keep their History sentence; `failed` is never written on this path.
