---
"@runfusion/fusion": patch
---

summary: Freeze the review diff base with the approval so one head can no longer carry two fingerprints.
category: fix
dev: The review/merge input base now resolves through one authority (the configured integration branch, task.baseBranch first) and is recorded on the approval row as reviewInputBaseSha; the merge door measures the same head from the recorded base. A recorded-vs-resolved base disagreement emits one deduped task:review-input-base-drift row plus one History line and never blocks a merge.