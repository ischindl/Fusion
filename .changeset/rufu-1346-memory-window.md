---
"@runfusion/fusion": patch
---

summary: fn_memory_get now serves the line window it documents and says when it caps the request.
category: fix
dev: `DEFAULT_MEMORY_GET_LINES`, `MAX_MEMORY_GET_LINES`, `resolveMemoryWindow`, and `formatMemoryWindowNotice` are exported from `@fusion/core` (both barrels); `MemoryGetResult` gained optional `requestedLines`, `effectiveLines`, `windowClamped`.