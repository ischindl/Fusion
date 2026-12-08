---
"@runfusion/fusion": patch
---

summary: Re-arm merge cards parked by the integration-tip rebuild ceiling once its counting window expires.
category: fix
dev: Adds the `reconcileTipAdvanceExhaustionParks` self-healing sweep (RUFU-1374) — the named recovery owner the `AiMergeIntegrationTipAdvanceExhaustedError` park had none of — plus `task:reconcile-tip-advance-exhaustion-park` / `-no-action` run-audit rows. The clear is in place (`{status:null, error:null, mergeRetries:0}`), never a column move.