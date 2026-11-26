---
"@runfusion/fusion": patch
---

summary: Cards can no longer be filed depending on a card that is itself parked and cannot move.
category: fix
dev: `createTask` refuses a dependency whose every live `task` continuation is `held` with `retry_after` NULL and `lease_owner` NULL (`ImmovableCarrierDependencyError`, code `IMMOVABLE_CARRIER_DEPENDENCY`), naming the holder, its hold reason, and the remedy. Held rows carrying a scheduled wake or a lease owner are still allowed, and admission fails open if the work-item read errors. Classifier: `findImmovableCarrierDependencies` in `@fusion/core`.
