---
"@runfusion/fusion": minor
---

summary: Settings → Memory now has a "Stash semantic recall" switch for Stash-backed projects (RUFU-1313).
category: feature
dev: `stashVectorSearch` was schema-only since RUFU-126 while the read path already consumed it (`memory-backend.ts:2095`); the setting moved out of the settings-guard allow-list, so the docs that called it unreachable were corrected in the same change. No server, schema, or migration change.
