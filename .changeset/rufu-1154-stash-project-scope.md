---
"@runfusion/fusion": minor
---

summary: Optional per-project Stash scope sends `X-Stash-Scope` on every memory request, with its own refusal code.
category: feature
dev: New project setting `stashScopeUserId` (Settings → Memory → "Stash project scope (workspace UUID)"). Reads/writes/deletes all carry the header from one seam; unset keeps requests byte-identical. New read-outcome code `refused-scope` (403 on a scoped request, never retried, never falls back); `StashReadOutcome` gains `scopeIsolation` and `scopeRefusal`, and the memory panel names the configured scope beside them. Stash does not migrate pre-scope history — memory written before you set it stops appearing in scoped reads.
