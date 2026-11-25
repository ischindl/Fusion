---
"@runfusion/fusion": patch
---

summary: A card waiting for a work-in-progress slot no longer says the column is full when its own numbers show free slots.
category: fix
dev: A WIP-admission gate label inherited across a refresh must be re-proved by the sample that publishes it (`wipAdmissionPoolClaimProven` in `wipAdmissionStallWrite`); no episode field was added, renamed, or removed, so stored episodes stay readable and self-heal on the next accepted refresh.
