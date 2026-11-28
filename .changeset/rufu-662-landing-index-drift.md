---
"@runfusion/fusion": patch
---

summary: Merges blocked by leftover staging name the checkout, its staged file count, and whether clearing discards work.
category: fix
dev: Adds the `merge:landing-index-drift` run-audit event (git domain) and one deduped card History line, emitted by the two landing lanes that hold a card. `driftSign` is measured from `git diff --cached --numstat HEAD` and closed to `rewinds-durable-content | carries-new-work | mixed | content-neutral | unmeasurable`, so an operator can tell whether the repair the refusal prints deletes content that survives in HEAD or deletes the only copy of someone's work. The landing gate itself is unchanged: same refusal, same sentence, same retry budgets, and no automated `reset`, `clean`, `restore`, or discard is introduced. Staged paths, diff text, tree hashes, and line totals never enter the row. Documented in `docs/run-audit.md` → Abandoned staging in the landing checkout.
