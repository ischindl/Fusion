---
"@runfusion/fusion": patch
---

summary: A card whose work already landed no longer gets stuck in review over a shortened file path in its completion summary.
category: fix
dev: Rung 4 of the completion-claim evidence door (`packages/engine/src/merge/completion-claim-evidence-guard.ts`) de-duplicates its proof list, so a deliverable recorded by both `mergeDetails.landedFiles` and the landed commit's file list counts as ONE file instead of reading as an ambiguous citation (`path-suffix-ambiguous`) that blocks finalization. A citation whose trailing segments name two genuinely distinct landed files still refuses.
