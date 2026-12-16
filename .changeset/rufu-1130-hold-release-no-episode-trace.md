---
"@runfusion/fusion": patch
---

summary: Hold-release refusals outside the closed episode vocabulary now leave a bounded History line instead of silence.
category: fix
dev: Narration seam `HOLD_RELEASE_ARM_TRACING` in `packages/engine/src/execution/wip-admission-park.ts` classifies every authored held reason as episode / narrated / ordinary-wait; the two structural arms `release-config-unrecognized` and `no-release-target` are announced through the `logEntryOnce` once-seam from the post-loop drain of `runHoldReleaseSweep`. No new run-audit row, no new stall code, no episode authored by the narration seam.
