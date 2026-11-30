---
"@runfusion/fusion": patch
---

summary: Engine start no longer dies on a leftover "merging" task, so a stuck project gets its automation back.
category: fix
dev: `clearStaleMergingStatuses` returns cleared copies instead of writing through the frozen shared row that `TaskStore.listTasks` hands out; the persisted clear (`{ status: null }`) is unchanged. New ratchet `packages/engine/src/__tests__/no-task-row-mutation.test.ts` refuses any `(row as any).<field> =` write in `packages/engine/src`, and the engine startup test's fake board now freezes rows the way production does.
