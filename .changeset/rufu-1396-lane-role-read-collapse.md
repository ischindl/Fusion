---
"@runfusion/fusion": patch
---

summary: Engine lane sweeps read the board once per lane group instead of once per column, ending the admission-starvation class.
category: performance
dev: `listTasksInLaneRoles` and seven sibling per-column sweep loops now issue one plural-`columns` read via `util/merged-column-read.ts` (RUFU-1396); `store:read-attribution-window` rows gain `windowMs` and a bounded `topCallers` distribution.
