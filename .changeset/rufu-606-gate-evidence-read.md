---
"@runfusion/fusion": minor
---

summary: Task detail views now report gate statuses, waivers, and merge proof on cards of any size.
category: feature
dev: Adds `projectTaskGateEvidence` / `renderTaskGateEvidenceSection` in `@fusion/core`
(`packages/core/src/tasks/task-gate-evidence.ts`), a single bounded projection rendered by all five agent
read surfaces (pi extension `fn_task_show`, the engine shared read-tool factory, the triage tool, the
planning-board tool) and by `fn task show`. The block prints before prompt, step, and log content so it
survives the tool-read tail cut; merge keys are read only from `task.mergeDetails`; `enabled, no-result` is
distinguished from `enabledGates: unknown`; a row carrying `supersededAt` is marked
`superseded (not current evidence)` ahead of its status and can never print as a bare approval; bypass tokens
appear only on a genuinely bypassed row, and an automatic remediation archive never renders as a waiver.
