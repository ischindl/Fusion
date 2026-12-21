---
"@runfusion/fusion": patch
---

summary: Merge-lane File Scope auto-widen now reads the shared declaration reader; widened work is no longer silently stripped.
category: fix
dev: appendAutoWidenedScopeToPrompt delegates section location to locateFileScopeSection and the already-declared set to extractFileScopeTokens; the private H2-only heading matcher and whole-section backtick dedupe scan are removed.
