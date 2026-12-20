---
"@runfusion/fusion": patch
---

summary: Stuck-session recovery keeps a card in its lane with its branch and working folder intact.
category: fix
dev: Tightened the move authority (resolved moveSource reaches the in-lock validator, undeclared automatic backward moves are refused), converted the stuck-session rebound family to in-place retention, gated unwind teardown on a tri-state unmerged-work proof, and made the overseer's progressing signal require provable session liveness (RUFU-1131).
