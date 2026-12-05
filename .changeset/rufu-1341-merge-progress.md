---
"@runfusion/fusion": minor
---

summary: See which merge phase a card is in, its age, the tip review ran against, and review passes a rebuild discarded.
category: feature
dev: Adds read-only `GET /api/tasks/:id/merge-progress`, a projection over the `run_audit_events` rows the merge lane already writes — no new event, column, or write path. Rendered by `MergeProgressPanel` in `TaskDetailContent` (modal, mobile host, pop-out) and by the lane-card indicator fed from a module store that `Board` fans out once. Copy keys are in `packages/i18n/locales/en/app.json`.
