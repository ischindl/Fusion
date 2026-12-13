---
"@runfusion/fusion": patch
---

summary: Overlap-blocker repair refuses with a named clause; dryRun and the real release now answer one predicate.
category: fix
dev: `repairOverlapBlocker` results carry `releaseRefusalClause` from a closed union; the catch-all "changed while its speculative claim was being released" sentence left the release arm and `overlap-blocker-changed` stays reserved for the follower-marker compare-and-set. Emptiness proof is per repository outside the transaction; archived columns count as terminal for the repair's dependency readiness again (parity with `isTerminalColumnRole`).
