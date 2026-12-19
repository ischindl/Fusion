---
"@runfusion/fusion": patch
---

summary: Agents are now told whenever part of their memory was left out of the prompt.
category: fix
dev: Memory index, search-snippet, and per-turn recall truncation now announce kept vs omitted counts plus the fn_memory_search / fn_memory_get path; `memory:long-term-over-budget` gains `renderSurface`, per-section index counts, and the joined-index counts measured with the same fit the renderer uses. Budgets unchanged.
