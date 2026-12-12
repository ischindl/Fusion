---
"@runfusion/fusion": patch
---

summary: A refused plan parse keeps the card's existing step list instead of emptying it.
category: fix
dev: parse-steps now decides missing-implementation-steps before the empty-list write; every refusal outcome returns without replacing Task.steps[], while committed writes (parsed plan, Fast synthetic step, no-steps) are unchanged.