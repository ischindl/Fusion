---
"@runfusion/fusion": patch
---

summary: Repeat store-boot waiters no longer pay a second full budget for the same abandoned boot.
category: fix
dev: getStore refuses a caller that would join an in-flight boot whose deadline was already reported, naming the boot id, its age, its budget, and the caller's own wait. The cooldown answer reports the abandoned boot's real budget instead of the module constant. buildStoreBootStallResult adds optional detail keys bootId/bootAgeMs/bootBudgetMs/callerWaitMs/joinedExistingBoot/bootDeadlineReported and a repeat-refused console outcome; synthesized stall answers render byte-identically.