---
"@runfusion/fusion": patch
---

summary: Config rollback no longer desynchronizes built-in agent provenance mirrors from the authority column.
category: fix
dev: AgentStore.rollbackConfig re-derives the three built-in provenance metadata mirrors from the surviving agents.builtin_role column via applyBuiltinOwnershipMirrors before writing; regression suite packages/core/src/agents/__tests__/rollback-config-metadata-mirrors.pg.test.ts.