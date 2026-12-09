---
"@runfusion/fusion": patch
---

summary: The post-merge evidence status line now describes the board you are editing.
category: fix
dev: `usePostMergeEvidenceContract` takes an optional projectId, sends it as `?projectId=` through `withProjectId`, and refetches on project switch; an absent projectId keeps the daemon launch-project fallback.