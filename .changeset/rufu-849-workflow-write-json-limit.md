---
"@runfusion/fusion": patch
---

summary: Workflow imports of built-in-lane-sized graphs work again, and JSON size refusals name the limit and route.
category: fix
dev: The workflow write routes (POST /api/workflows, /import, /validate, and single-segment PATCH /api/workflows/:id) now use a 2 MiB JSON body tier selected by exact method plus query-free path; the central 413 body gained limitBytes, route, and message keys. All other parser tiers are byte-for-byte unchanged, and the default stays 100 KiB.
