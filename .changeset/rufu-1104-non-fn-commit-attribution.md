---
"@runfusion/fusion": patch
---

summary: Cards on a non-FN task prefix are now credited for their own landed commits and completed steps.
category: fix
dev: Two commit-message readers (`classifyOwnedLandedEvidence`'s subject arm, and the executor's complete-step reconciliation) hardcoded an `FN-\d+` task-id token and matched nothing on boards whose `settings.taskPrefix` differs, so delivered work was reported as never landed and completed steps were re-run. Both compose core's shared `TASK_ID_TOKEN_SOURCE`; sites that gate a git deletion stay narrow by the RUFU-352 ruling and are now recorded in a tree-wide ratchet test.
