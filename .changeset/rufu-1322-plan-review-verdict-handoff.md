---
"@runfusion/fusion": patch
---

summary: A Plan Review verdict can no longer be published and lost, so plans stop releasing with zero gate rows.
category: fix
dev: The Plan Review round gets a durable verdict hand-off consumed by the release seam, the stranded-planning classifier admits the whole planning lane, and the pass report now tallies bail reasons per arm (`silent-bails=N (classifier:<arm>=N)`). Sweep cursor advancement is NOT in this change and is owned by RUFU-1394.
