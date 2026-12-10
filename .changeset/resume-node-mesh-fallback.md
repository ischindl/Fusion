---
"@runfusion/fusion": patch
---

summary: Blocked-panel Retry now works for cards parked with a mesh node id frozen into their resume record.
category: fix
dev: resumeExternallyBlockedTask falls back to column-based node resolution when the frozen resume.nodeId is absent from the workflow IR (mesh node ids written by fn_task_park_for_operator for override-routed cards), instead of refusing with 409 "cannot resolve a workflow node".
