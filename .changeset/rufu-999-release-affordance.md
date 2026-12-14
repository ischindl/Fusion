---
"@runfusion/fusion": minor
---

summary: Held cards now offer an operator "Release from hold" action in the task menu on every board and list host.
category: feature
dev: New `release-from-hold` descriptor in the shared `buildTaskActionMenuModel` (TaskContextMenu.tsx), gated by the pure `resolveReleaseAffordance` read of the server `releaseGate` verdict; new `promoteTask` operation in `useTasks` calling the existing POST /tasks/:id/promote route. Refusal copy resolves `board.rejection.promoteRejected` (new case in both Column.tsx translators, all seven locale catalogs). No engine, store, or route changes.