---
"@runfusion/fusion": patch
---

summary: A worktree cleanup can no longer delete a checkout under a live verification, and one card cannot run two legs at once.
category: fix
dev: Adds a durable verification-leg record (one per worktree path under the .fusion-verification-legs container) claimed by withVerificationLeg before any verification spawn; removeWorktree and every reclaim/prune pass defer to a live recorded leg; new run-audit rows verification:leg-refused, worktree:removal-refused-verification-leg, worktree:removal-forced-over-verification-leg plus the verification-leg reason on branch:stale-active-reclaim-deferred. Docs: docs/run-audit.md and docs/architecture.md invariants.