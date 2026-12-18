---
"@runfusion/fusion": patch
---

summary: A task update that could not persist its row change now fails loudly instead of reporting success.
category: fix
dev: atomicWriteTaskJsonWithAudit proves its row write. An UPDATE touching zero rows outside a fencing compare-and-set raises a distinct TaskRowPersistProofError, so PATCH /api/tasks/:id can no longer answer 200 over an unchanged row.