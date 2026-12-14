---
"@runfusion/fusion": patch
---

summary: Fix the packaged CLI failing on a clean install because its schema package was not installed.
category: fix
dev: Moves `typebox` from the CLI devDependencies/optional-peer to runtime dependencies and refreshes only the matching pnpm-lock importer metadata. Cherry-pick of upstream PR #3711 (RUFU-1470).