---
"@runfusion/fusion": patch
---

summary: Cards closed by Plan Review no longer get re-seeded into a review gate that can never run.
category: fix
dev: The unrun-gate seed lane now refuses a card whose latest Plan Review row is an accepted terminal close (passed + CLOSE_NO_OP + leading sentinel) with the named refusal plan-review-terminal-no-op, mirrored in evaluateUnrunGateHoldExhaustion as plan-review-terminal-close. The refusal joins UNRUN_GATE_PARK_REFUSAL_REASONS; the shipped RUFU-958/RUFU-588/RUFU-1258 bounds are untouched.