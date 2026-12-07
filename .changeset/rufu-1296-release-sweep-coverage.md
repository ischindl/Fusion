---
"@runfusion/fusion": patch
---

summary: A card the scheduler's release pass has not reached no longer looks like a capacity problem you caused.
category: fix
dev: The hold-release sweep now keeps a fairness-queue member its position when a pass skips it for a transient reason (paused, backoff, in-flight row, lane moved) instead of pruning and re-appending it, which is what let a queue head cycle forever. Eight hold-release fairness guard tests were admitted into the `engine-core` merge-gate lane (measured +1.42s warm, no cold cost); the starvation chip, detail banner, refusal sentence, CLI admission sentence and wedge remedy now name coverage ("the release pass has not reached this card") instead of blaming a per-pass budget. Localized `headline`/`headlineUnspecified`/`description` for `stall.release-sweep-budget-starved` are emptied in es/fr/ko/pt-BR/zh-CN/zh-TW pending retranslation — the English copy changed mechanism.
