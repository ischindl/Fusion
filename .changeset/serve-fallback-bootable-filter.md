---
"@runfusion/fusion": patch
---

summary: Fix `fn serve` exiting when a registered project is assigned to another node.
category: fix
dev: serve's fallback arm now selects from the engine manager's bootable project list instead of the raw registry list, so project selection and the boot-ownership guard share one predicate. Previously a project assigned to another registered node could be selected as the fallback and then refused by `ensureEngine`, leaving zero servable projects and `process.exit(1)`.
