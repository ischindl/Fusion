---
"@runfusion/fusion": patch
---

summary: A Stash-backed project no longer reports its memory backend as QMD in agent instructions (RUFU-1314).
category: fix
dev: `resolveMemoryInstructionContext` now derives type, name, and capabilities from `resolveMemoryBackend` instead of a parallel switch; the reported `qmd` name changes to the registered backend's own name.
