---
"@runfusion/fusion": minor
---

summary: Rescue RUFU-342: one diff base per review proof, engine releases its own stale-content parks, card face names the park.
category: feature
dev: Ports tag rescue/rufu-342 onto main as four layer commits. Layer 1 routes every content-proof caller through the landed resolveDiffBaseRefWithProvenance authority (RUFU-734) with a new parity guard. Layer 2 keeps reviewInputBaseSha as part of the content proof with the regression-guard suite. Layer 3 ships the park-release acceptance test on trunk's already-absorbed release lane. Layer 4 adds packages/dashboard/app/utils/staleContentParkCopy.ts wired through stallReason/inReviewStallCopy/stalePausedReviewCopy/TaskCard/TaskDetailModal, plus two browser-safe core leaves (merge/stale-content-blocker.ts, tasks/task-pause-reasons.ts) so the park vocabulary reaches the dashboard bundle.