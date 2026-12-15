---
"@runfusion/fusion": minor
---

summary: Board health names the cards behind a breach; the task-list column/limit filter works on every surface.
category: feature
dev: Breached board-health floors carry up to BOARD_HEALTH_SUBJECT_CAP subject ids plus an explicit remainder on BoardHealthFloorReport (subjectIds/subjectsOmitted), inherited by `fn board health --json` and fn_board_health details.floors. New pure core helper applyTaskListNarrowing (packages/core/src/tasks/task-list-filter.ts) is executed by the engine heartbeat, triage, and planning-board fn_task_list copies, which now declare column and limit; the pi copy is unchanged. fn_task_search narrows by query/limit only and its oversized-output marker says so via TASK_SEARCH_TRUNCATION_HINT; the default TRUNCATION_HINT literal is byte-identical. Cross-surface ratchet: packages/engine/src/__tests__/board-read-tool-parameter-schemas.test.ts.