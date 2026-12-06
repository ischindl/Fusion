---
"@runfusion/fusion": minor
---

summary: A Stash-backed project now indexes its whole memory corpus, not only files written after the flip.
category: feature
dev: New maintenance pass `reconcile-stash-memory-index-coverage` (batch 1) reconciles `.fusion/memory/**` against `.fusion/memory-index/manifest.json`, publishing up to 40 files per pass under a 30 s wall budget, stopping at the first transport failure. Projects on another memory backend cost one settings read and send no requests.
