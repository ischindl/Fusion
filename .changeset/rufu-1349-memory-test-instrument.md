---
"@runfusion/fusion": minor
---

summary: Memory test endpoint now reports the resolved vector flag, semantic-lane verdict, and pre-merge lane counts.
category: feature
dev: Adds `stashVectorSearch`, `semanticLane` (closed reason set attempted/flag-off/empty-query/single-token/capability-cached plus matched/kept/dropped counts), and `lanes` (remoteCount/fileCount/mergedCount/limit) to the POST /api/memory/test response, plus core exports `getStashVectorLaneState`, `STASH_VECTOR_LANE_REASONS`, `isStashVectorSearchEnabled` and the `MemorySearchOptions.onSearchLaneCounts` out-param. No new run-audit event and no settings write; the payload carries counts, booleans and enum strings only.