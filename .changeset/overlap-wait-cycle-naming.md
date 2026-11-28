---
"@runfusion/fusion": patch
---

summary: Cards waiting on each other now say so - a mutual file-scope wait names its cycle partner in History.
category: fix
dev: `reconcileTaskOverlapWaits` gained `cyclePartnerIds` and writes one `Overlap wait cycle with <partner>` History line per distinct partner set. Detection only: it releases no wait. The breaker (containment proof required) is RUFU-1246.
