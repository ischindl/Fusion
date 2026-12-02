---
"@runfusion/fusion": minor
---

summary: Project memory now says when its search index is not pointing at your workspace, instead of reporting empty memory.
category: fix
dev: `fn_memory_search` reports a refused project-memory lane alongside any rows it returned (`details.projectLane`), orthogonal to the existing empty-reason codes; `fn_memory_get` returns an explicit refusal naming the cause for an attempted-and-failed read, so `0 total lines` now means the file is genuinely empty. The qmd lane verifies its collection binding with `collection show` before serving rows and repairs only additively (`collection add`); destructive qmd commands are never issued for a collection this engine did not create. The memory status response gains `qmdIndex` (verdict, both directory paths, failure code, `fromCache`) and Settings > Memory renders it beside the existing "qmd is not installed" line. New read-only export `getQmdProjectMemoryIndexStatus`; a status surface that reports never mutates.
