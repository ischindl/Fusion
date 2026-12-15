---
"@runfusion/fusion": minor
---

summary: Card comments and steering now refuse text containing non-Latin letters.
category: feature
dev: New shared rule file packages/core/src/text-integrity/non-latin-rule.json feeds the tracked-file sentinel, the runtime stored-text guard (STORED_TEXT_CHARSET_POLICY: authored comment/steering/rewrite text and new memory appends REFUSE; title/description, external-import, engine-lifecycle and whole-file memory rewrites REPORT; review verdicts and History lines are census-only), and a report-only census (scripts/stored-text-nonlatin-census.mjs plus the engine sweep report-stored-text-nonlatin-census). fn task comment and fn task steer print the rejection on stderr, exit non-zero, and print neither success line; dashboard comment/steer routes answer 400 instead of 500. Already-stored records are never rewritten or deleted. New static gate member scripts/check-nonlatin-stored-text-policy.mjs joins test:gate:static only.