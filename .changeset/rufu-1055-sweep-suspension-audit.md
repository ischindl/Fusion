---
"@runfusion/fusion": patch
---

summary: Scheduler refusals recorded by the hold/release sweep now write their diagnostic audit row.
category: fix
dev: `publishWipAdmissionHold` returns the recorder's decision and owns the emit site; the row's `nodeId` discriminator is `hold-release-sweep` or the inherited graph node, and every key the sweep never measured is absent rather than null-filled.
