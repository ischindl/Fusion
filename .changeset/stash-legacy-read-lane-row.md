---
"@runfusion/fusion": minor
---

summary: Settings → Memory can now retire the Stash legacy personal read lane, the last step of the Stash cutover.
category: feature
dev: New row for the `stashLegacyPersonalReadLane` project setting, rendered only when `memoryBackendType` is `stash` and bound to the RESOLVED value (`!== false`), so an unset project shows the lane as active instead of looking off. Setting it to `false` drops each Stash search from two requests (scoped + unscoped personal) to one.
