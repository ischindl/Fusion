---
"@runfusion/fusion": patch
---

summary: Closing a landed card now works over an engine freeze; it used to refuse with "task is paused".
category: fix
dev: `closeTaskOutsideWorkflow` discharges the `externalBlock` freeze it admits (RUFU-1273) before the crossing, in both write shapes.
