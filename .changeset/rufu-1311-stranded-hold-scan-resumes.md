---
"@runfusion/fusion": patch
---

summary: The stranded Plan-Review sweep now finishes large boards instead of restarting every pass.
category: fix
dev: `reconcile-stranded-hold-continuations` stops re-reading each card it already holds and settings per card, keeps a card-granular resume position when its scan bound expires, and reports `truncated=`/`resumedFrom=`/`scanMs=` on its summary line. Test fixtures must now pass the page row to the sweep's pre-decision read.
dev: A hold-release pass that dies before the board read no longer reports `unevaluated=0` (the number an empty board prints); it reports `unevaluated=unknown(lastScanned=N)` and `preambleBeforeBoardRead`, so "nothing waiting" and "we never looked" are different log lines.
