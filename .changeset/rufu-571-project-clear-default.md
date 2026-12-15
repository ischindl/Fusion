---
"@runfusion/fusion": minor
---

summary: Add `fn project clear-default` to unset the global default project from the CLI, naming what it removed.
category: feature
dev: Idempotent - clearing with nothing set is a success. The clear now deletes `defaultProjectId` via the settings store's null-as-delete sentinel instead of re-writing it.