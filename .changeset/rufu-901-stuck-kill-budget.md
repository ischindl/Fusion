---
"@runfusion/fusion": patch
---

summary: Stuck-detector kills charge the bounded budget on every lane; in-flight generations are never scored inactive.
category: fix
dev: New shared charge seam (`packages/engine/src/healing/stuck-kill-budget.ts`) and run-audit event `task:stuck-kill-charged` (prose in docs/run-audit.md, outside the curated catalogue); exhaustion parks the card in place with `STUCK_LOOP_EXHAUSTED:` and the shared pause reason, released by operator Retry.
