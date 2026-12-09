---
"@runfusion/fusion": patch
---

summary: Stop paused or backoff-held cards from being re-admitted into planning from a stale admission snapshot.
category: fix
dev: specifyTask's entry guard now re-reads the live task row (getTask) and refuses admission on paused, userPaused, operator-closure fence, terminal status, recovery backoff, vanished row, or unreadable row — the cheap half of couldBeCandidate, mirrored at the chokepoint. Previously the admission coordinator's refresh re-filtered the poll's captured snapshot on every slot release, so a long-lived admitNext handed a card whose row had changed after capture straight into a planner session; a userPaused card was re-specified every ~5 minutes for 40+ minutes and `fn task pause` could not stop it. Regression: packages/engine/src/__tests__/planning-admission-live-row-guard.test.ts.
