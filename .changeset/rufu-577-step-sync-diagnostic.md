---
"@runfusion/fusion": minor
---

summary: Step-plan parse failures are now observable on the card and fail closed at merge.
category: feature
dev: Store reads that cannot parse a card's PROMPT.md into steps now attach a derived stepSyncFailure record (task id, spec path, rule code, 1-based line, offending heading), log it once per card at ERROR level under the stable [FNXC:StepSyncFailure] marker, and re-derive the stall chip from the same authority. getTaskMergeBlocker gains the fail-closed UNPARSABLE_STEP_PLAN_BLOCKER arm keyed only on that derived field; the dashboard names the plan repair instead of the Review tab. New step-grammar-parity test fails if the prompt-taught and parser-enforced grammars drift apart.