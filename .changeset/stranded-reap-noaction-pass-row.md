---
"@runfusion/fusion": patch
---

summary: Idle reviewer-run reap passes now leave an audit row and a journal line, so "nothing to do" is visible.
category: fix
dev: Adds `task:reconcile-stranded-reviewer-runs-no-action` (metadata `scannedCount`, `candidateCount`, `floorMs`, `limit`, closed `outcome`: `no-candidates` / `global-paused` / `engine-paused` / `scan-failed`), emitted once per `(outcome, 6 h window)` by `reconcileStrandedReviewerRuns`, plus an always-on info line per pass. The reap predicate, the 30-minute liveness floor, and the scan limit are unchanged. Documented in `docs/run-audit.md` → The reviewer reap that looked and found nothing.
