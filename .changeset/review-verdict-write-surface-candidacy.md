---
"@runfusion/fusion": patch
---

summary: A reviewer woken to judge a card can now always record its ruling, or the card says why not.
category: fix
dev: Review-lane candidacy for `fn_record_review_verdict` is decided by one classifier
  (`packages/engine/src/review/review-verdict-surface.ts`) consumed by both the heartbeat offer and the
  write path's gate guard, widened onto RUFU-657's owed-verdict `skipped` class. A withheld surface now
  writes one bounded History line naming the class and its owning lane plus one
  `task:review-verdict-surface-withheld` run-audit row carrying the burned attempt round, and the dispatch
  sweep names the same class on the card when a card's three review attempts are spent; cards that excluded
  code review or declare `No commits expected` stay silent, and so does any wake that is not a review wake
  (no live reviewer-run row and the card not in a review-class lane of its own workflow), so an executor
  wake never writes a review-lane sentence onto a card that never entered review. Docs corrected: `docs/architecture.md` and
  `in-review-stall.ts` no longer name a purged card id as the owner of already-shipped work.
