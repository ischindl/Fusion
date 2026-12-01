---
"@runfusion/fusion": patch
---

summary: A refused `fn task close-outside` now keeps its refusal record instead of losing it when the command exits.
category: fix
dev: Both refusal paths in `runTaskCloseOutside` used a bare `process.exit(1)` inside `withBoardWrite`, whose `finally` is what drains the buffered audit sink — a refused attempt printed `sink accepted=1 written=0 queued=1`. They now use `closeBoardContextAndExit`, and the CLI test pins the ORDER (drain before exit), which is the only assertion a throwing mocked exit cannot fake.
