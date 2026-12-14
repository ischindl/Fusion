---
"@runfusion/fusion": patch
---

summary: CLI board tools no longer report a database failure as "card not found" - only a genuine miss answers that way.
category: fix
dev: fn_task_update, fn_task_retry and fn_feature_link_task in packages/cli/src/extension.ts no longer discard the thrown store.getTask error. The byte-identical miss answer is gated on fusionCore.isTaskNotFoundError (structural: instanceof OR name OR code) and every other error rethrows so wrapExtensionToolExecute renders it cause-first via summarizeErrorForOperator (RUFU-947). No new TASK_LOOKUP_FAILED result shape was added; the wrapper remains the single render authority.