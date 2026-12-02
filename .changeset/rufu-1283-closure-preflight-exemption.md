---
"@runfusion/fusion": patch
---

summary: Closing a card delivered outside the workflow now works from any lane, not only from one already next to Done.
category: fix
dev: The adjacency exemption an outside-workflow closure earns is stated once as
`isOutsideWorkflowClosureCrossing` (`packages/core/src/workflows/workflow-transitions.ts`) and imported by
BOTH halves of the move — `moveTaskInternalImpl` (`packages/core/src/task-store/moves.ts`) and
`prepareWorkflowMovePolicyPreflightImpl` (`packages/core/src/task-store/workflow-task-create-ops.ts`).
Before, only the mover exempted it: the preflight bailed on its own adjacency test, stamped no signature,
and the mover's comparison threw `workflow move policy preflight is stale` — a refusal naming a stale
cache for a missing exemption, so a card found in `todo` could never be closed (`todo → done` is not an
adjacent edge). The predicate reads its column facts through `columnHasFlag` from the lifecycle-traits
module this file already depended on; two fresh import edges there broke the consumer several hops away
with `TypeError: … is not a function`. Proven both directions against a provisioned PostgreSQL in
`packages/core/src/__tests__/closure-preflight-adjacency.pg.test.ts` over every non-terminal lane.
