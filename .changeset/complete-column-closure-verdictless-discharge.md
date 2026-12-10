---
"@runfusion/fusion": patch
---

summary: Outside-workflow closure now discharges an ownerless verdict-less skipped review gate at the complete-column guard.
category: fix
dev: `complete-column-gate-evidence.ts` case "skipped" consumes the merge door's own exported predicate `isVerdictLessSkippedOwedVerdictRow` under a validated closure record, mirroring the merge blocker's `owedVerdictSkip` arm (651d22354f). `in-flight`, `not-approved`, and every skip shape carrying a verdict, waiver actor, archive stamp, or arbitration decision still refuse with a closure present; without one nothing changed. Removes the two-doors self-block that made RUFU-1405 closeable by nobody.
