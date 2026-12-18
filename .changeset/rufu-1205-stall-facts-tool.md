---
"@runfusion/fusion": minor
---

summary: Add a read-only stall-facts tool so agents can ask why a card is standing still without leaving the session.
category: feature
dev: New `fn_task_stall_facts` projection-only read in `packages/engine/src/agent-tools.ts`, mounted via `createTaskReadTools` on the shared heartbeat work-tools surface and the post-merge evidence lane (delivery section requires the lane's resolved project root). It renders withheld-admission episodes, the hydrated stall code, required pre-merge gate states, the merge blocker, and opt-in capacity (one bounded pool sample through the safe wrapper) and delivery (tri-state git probes) sections, all read through the existing authorities with honest absence. Deliberately not registered on the pi/CLI extension or dashboard-chat surfaces. Also repairs a pre-existing RUFU-1089 mock-completeness gate drift in four cli/dashboard test fixtures.