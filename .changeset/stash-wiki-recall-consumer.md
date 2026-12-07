---
"@runfusion/fusion": minor
---

summary: Memory search now reads the Stash curator's pages, project-attributed, beside the file rows.
category: feature
dev: `fn_memory_search` calls the new core lane `searchProjectMemoryWikiPages` (folder resolved read-only by `external_key = fusion-<projectId>`), appends a labelled "Curator pages" block, and reports `details.wiki`. A project whose folder cannot be resolved is refused rather than answered owner-wide. The durable-read outcome registry is untouched by this lane.
