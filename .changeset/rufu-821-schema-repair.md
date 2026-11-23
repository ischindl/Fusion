---
"@runfusion/fusion": minor
---

summary: `fn db schema` reports schema drift and prints the repair command for your install method.
category: feature
dev: New core authority `classifySchemaDrift()` / `planSchemaRepair()` in `@fusion/core` (exported from both barrels) now backs the store-boot stale-schema guard, `fn db schema`, the dashboard update refusal, and the CLI Homebrew hint, so every surface recommends one repair. Read-only `fn db schema` exits 0 aligned/database-behind, 2 database-ahead, 1 unreadable; `--json` emits a machine report. `fn update`'s Homebrew collision hint is now `brew upgrade fusion` instead of the uninstall-and-reinstall line.
