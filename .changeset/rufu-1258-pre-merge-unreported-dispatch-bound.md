---
"@runfusion/fusion": patch
---

summary: Stop re-running a review gate that keeps dying before it reports, after three attempts per retry.
category: fix
dev: New refusal reason `unreported-dispatch-budget-exhausted` on the pre-merge unrun-gate re-seed lane, bounded by `MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES`. Only dispatches the re-seed lane itself created that died terminally with no gate report afterwards are charged; a gate that answered (including a REVISE) is charged nothing. Operator Retry reopens the episode.
