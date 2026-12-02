---
"@runfusion/fusion": patch
---

summary: `fn task close-outside` now closes a card found in any column, not only one next to Done.
category: fix
dev: The move-policy preflight and the mover now share one exported adjacency-exemption predicate (`isOutsideWorkflowClosureCrossing` in `packages/core/src/workflows/workflow-transitions.ts`). The exemption existed only in the mover, so a closure aimed at the complete lane from a non-adjacent lane (`todo`, `triage`) threw `workflow move policy preflight is stale` and the board recorded nothing.
