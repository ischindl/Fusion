---
"@runfusion/fusion": minor
---

summary: In Review cards show their merge phases: k/M done, each phase's record span, its repeats, and tip-move exposure.
category: feature
dev: Adds `app/utils/mergePhaseProgress.ts` and `TaskMergePhasePoints` over the payload half 1 already returns — no new route, event, or column. The denominator is the phases this card wrote, not a fixed pipeline; per-phase repeats come from `merge:ai-tip-advance-rebuild` rows inside the phase window, never from `rowCount`; tip sensitivity is the current run's standing time over `MAIN_TIP_CADENCE` and is refused for phases a bounce never re-runs. The In Progress step fraction is untouched.
