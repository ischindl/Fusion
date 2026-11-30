---
"@runfusion/fusion": patch
---

summary: Cards frozen by the engine can now be closed as delivered; only a human hold still blocks it.
category: fix
dev: `closeTaskOutsideWorkflow` no longer reads the `paused` mirror as an operator decision. It attributes a standing pause through `externalBlock.origin` (`classifyClosurePauseHold`): `userPaused` and the RUFU-648 `operator-closure` park keep refusing with `operator-held`, a pause mirror with no fence fails closed, and a motor-authored FN-209 freeze (e.g. `WORK_ITEM_CLAIM_PROOF_UNAVAILABLE`) no longer blocks the closure. The closure clears no fence — `externalBlock` survives on the row as the evidence that the card was ever frozen.
