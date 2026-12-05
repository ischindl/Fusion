---
"@runfusion/fusion": minor
---

summary: See which step a card in a WIP column is running right now, plus its execution-step count.
category: feature
dev: The WIP card face now names the running step and states its fraction as `N/M execution steps`, counting only `task.steps` — the pipeline figure survives on the disclosure that opens all rows, and a card with no steps renders nothing at all. A step's age appears only where a start is provable from the `Step N (…) → in-progress` task-log line, which the board feed strips, so a lane card shows no clock rather than a guessed one. A re-planned step list reads `Steps re-planned · 0/7` instead of a silently shrinking number. Pure projection in `app/utils/taskStepProgress.ts`, rendered by `TaskStepProgress`; the detail's Progress counter gains the same tagged subtotal. No new route, fetch, column, or write path — steps already ride the task payload.
