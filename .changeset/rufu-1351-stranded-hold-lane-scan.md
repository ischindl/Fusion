---
"@runfusion/fusion": patch
---

summary: A stranded Plan Review continuation is re-seeded again on large boards, where the sweep never reached its cards.
category: fix
dev: `reconcile-stranded-hold-continuations` now SELECTs only the lanes its vocabulary marks `hold`, reads a 100-row page instead of 500, and consults its wall bound BEFORE issuing a page read (priced by the last page's measured duration) — measured `examined=0 … scanMs=337164` per pass on a 1 112-card project. The scan cursor is now counted per page: `offset + examinedInPass` double-counted finished pages and made the next pass resume that many cards late.
