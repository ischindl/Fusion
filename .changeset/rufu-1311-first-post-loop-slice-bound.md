---
"@runfusion/fusion": patch
---

summary: Hold-release sweep bounds its first post-loop write slice, so a release pass no longer burns its whole budget.
category: fix
dev: The 2s post-loop allowance was only re-checked between write slices, so the first slice always ran unpriced. Slices are now sized by a carried per-write estimate (EWMA), and an empty selection is no longer paid for.
