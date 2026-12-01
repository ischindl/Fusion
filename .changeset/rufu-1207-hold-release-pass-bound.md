---
"@runfusion/fusion": patch
---

summary: Hold/release sweeps stop running for minutes without releasing cards, and say why when they do.
category: fix
dev: The five post-loop write phases are named and bounded (2 s allowance, 400 awaited writes per pass, per-phase `post-loop-skipped=` reporting); a pass now gets one board read (the scheduler tick hands the sweep its rows at `SWEEP_READ_FIELDS`, so the sweep's `reads(tasks=…)` reports 0 on that path); the fairness queue's own arrival order is authoritative at the evaluation front, so the card a pass never reached is the next pass's first evaluation; and every truncated or overrunning pass writes a durable `scheduler:hold-release-pass` row with per-phase buckets, budget truncation, unevaluated count, board reads, and post-loop write/withheld counts. No budget or limit was raised: `SWEEP_BUDGET_MS`, `wipLimit`, and `maxConcurrent` are untouched.
