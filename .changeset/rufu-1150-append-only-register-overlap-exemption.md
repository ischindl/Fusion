---
"@runfusion/fusion": patch
---

summary: Queue overlap no longer serializes cards that share only an append-only registration doc.
category: fix
dev: A code-owned closed list (docs/run-audit.md, docs/architecture.md, docs/testing.md, docs/settings-reference.md, docs/storage.md) is exempted pairwise in both overlap matchers via isAppendOnlyRegisterOnlyMatch, mirroring the RUFU-226 barrel exemption. Pattern sides, different docs, and any packages/ path stay strict; merge-time guards keep counting register docs. overlapIgnorePaths is unchanged.