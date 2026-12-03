---
"@runfusion/fusion": patch
---

summary: Locate-on-board finds the card again: a search result with no workflow now reveals in the lane that holds it.
category: fix
dev: The reveal addressed lanes by `data-workflow-id=""`, which no rendered lane carries, so every reveal started from a search result returned the "cannot be shown on the board" warning. Unknown workflow now means "any lane of this column that owns the card", and a lane pages its own backlog for it only when it is that column's sole lane.
