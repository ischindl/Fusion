---
"@runfusion/fusion": minor
---

summary: New `fn task stale-verdict-census` reports board cards still marked failed although their delivery is proven.
category: feature
dev: Read-only census (only `listTasks`, `getSettings`, `getRootDir`); prints `id | verdict | column | complete column | branch presence | landed evidence | integration branch` with verdicts `false-verdict` / `legitimate-failure` / `undecidable`, and exits 1 when any `false-verdict` row exists. It decides through the same evaluator the merge pump uses, so a card cannot be forgivable at the writer and reportable at the census. It clears nothing: the repair for a reported card is an operator Retry on that card.
