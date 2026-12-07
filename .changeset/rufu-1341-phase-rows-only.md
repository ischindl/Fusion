---
"@runfusion/fusion": patch
---

summary: A merge stuck in an early phase now shows its phase points and its recorded tip in In Review.
category: fix
dev: Two fixes on the RUFU-1341 surface, both measured on card RUFU-1380. (1) `MergeProgressTipBasis` gained `phase-rows-only`, so a pass that wrote phase rows but never reached a verdict is no longer reported as `no-merge-rows` — the value the card face reads as "nothing to show", which withheld a tip its own clean-room row had recorded. (2) The merge-progress fan-out now reads the whole review lane: lane-owned cards every pass, the rest on a lane sweep bounded to `MERGE_PROGRESS_LANE_SWEEP_MIN_INTERVAL_MS` (45 s) and the same 8-card ceiling. New copy key `mergeProgress.liveTipUnknown`; secondary locales are empty placeholders.
