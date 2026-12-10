---
"@runfusion/fusion": patch
---

summary: A delivered card re-parked by the engine's review-stall sweep can now be closed outside the workflow.
category: fix
dev: The closure ladder now pre-clears an admitted engine park before the lane crossing (moveTask reads `paused` first, so a post-crossing clear could never land — measured on RUFU-1405 at 12:57Z), and the failed-status discharge keys on the durable closure record instead of the park's error sentence (the stall sweep overwrites `error`, which defeated the prefix matcher on the exact card it was authored for).
