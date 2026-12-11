---
"@runfusion/fusion": patch
---

summary: Fix the dashboard auth recovery wall staying open after a valid token authenticated.
category: fix
dev: A cold-start ?token= race latched a daemon-auth 401 that no later success cleared; a token-bearing ok same-origin /api response now resolves the latch, and the new fn:auth-token-recovery-resolved event lets the recovery page close itself without a reload.
