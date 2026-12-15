---
"@runfusion/fusion": patch
---

summary: Expired-claim sweep no longer cancels a planning claim while its planner agent-log is still active.
category: fix
dev: Adds the live-planner-log outcome and a planner-log freshness leg to reconcile-expired-work-item-claims, sharing the RUFU-470 40-minute silence floor constant.