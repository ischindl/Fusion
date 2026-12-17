---
"@runfusion/fusion": patch
---

summary: Engine marker sweeps read projected log signals instead of the raw log column; board reads stay log-free.
category: internal
dev: Envelope v2 adds the three surfacing code+stamp slots (with an explicit truncation flag), the done-marker timestamp, and the verification-buffer failure kind to the existing write-time projection. Migration 0105 upgrades both envelope authors (row author recomputed wholesale through the SQL twin; rollup author keeps its v1 fields and recomputes only the v2 signals from the merged candidate set). readTaskLogMarkerSignals is the one batched reader (two key-range statements per pass); the three DELIBERATELY FULL engine board reads flipped to excludeLog, signal-first with a raw-scan fallback, and the merge-queue drain keeps its single-row hydrated reader. No behavior change in which cards surface or auto-heal.