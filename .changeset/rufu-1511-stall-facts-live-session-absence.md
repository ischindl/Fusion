---
"@runfusion/fusion": patch
---

summary: Stall-facts read names the live-session absence as not consulted; empty overlap markers no longer count as held.
category: fix
dev: `fn_task_stall_facts` disposition ends with the constant named-absence line `live-session ownership: not consulted (engine liveness registry is outside this read's dependency set)`; the board held filter now requires a non-empty `overlapBlockedBy`, matching the signal renderer's truthy condition (RUFU-1511).
