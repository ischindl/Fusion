---
"@runfusion/fusion": patch
---

summary: Fantómny reviewer run s expirovaným lease už donekonečna neblokuje re-seed merge brány.
category: fix
dev: `isLiveReviewerAttempt` (packages/engine/src/merge/pre-merge-gate-reroute-bound.ts) vyžaduje okrem troch ledger stĺpcov aj obhajobu lease cez shared predicate `isReviewerRunLeaseDefended` (RUFU-1222), takže re-seed guard a stranded-run reaper odpovedajú na tú istú otázku. Merané na RUFU-402 2026-12-08: phantom riadok s expirovaným lease a cero sessions zdržal re-seed ~3 h do operátorového bypassu.
