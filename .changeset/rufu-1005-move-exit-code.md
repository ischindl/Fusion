---
"@runfusion/fusion": patch
---

summary: A saved `fn task move` now exits 0 and reports a failed History read as a separate fact.
category: fix
dev: New `classifyStoreQueryFailure` in `@fusion/core` owns the SQLSTATE classes (mirrored into both core barrels); post-commit task-log reads degrade with a classified, non-enumerable carrier instead of throwing, so committed writes keep their exit code.