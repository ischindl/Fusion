---
"@runfusion/fusion": minor
---

summary: Add a global Platform project setting that files Fusion platform-defect cards into it at creation time.
category: feature
dev: New global setting `platformProjectId` (empty = today's behavior). Every `fn_task_create` registration surface (dashboard tool factory, planner/triage tool, heartbeat lane, pi extension) accepts `platformDefect: true`; when set and a platform project is configured, the card is copied into that project through the relocated `transferTaskToProject` core in `@fusion/core` (new `packages/core/src/handoff/`), the source card stays parked with a `keep-transferred` disposition (never auto-done), and both sides carry the handoff pointers. Unresolvable or cross-node targets refuse with a named reason and zero cross-project writes. Executor prompt guidance tells the one lane that cannot file cards to record Fusion defects in its task log and completion summary instead of working around them.