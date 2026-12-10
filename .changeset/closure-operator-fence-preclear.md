---
"@runfusion/fusion": patch
---

summary: Operator-parked cards in a review lane can now be closed as delivered outside the workflow.
category: fix
dev: closeTaskOutsideWorkflow pre-clears the OPERATOR_CLOSE_REQUIRED fence before the lane crossing. The review→done merge blocker reads `paused` first, and both fence clears ran after the move, so the crossing threw `Cannot move ... task is paused` with no audit row (measured on RUFU-1405; todo→done crossings were unaffected, which is why the bug survived). Regression test pins the ordering: clearing update recorded before the move.