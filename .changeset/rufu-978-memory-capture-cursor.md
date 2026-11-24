---
"@runfusion/fusion": patch
---

summary: Task transcripts reach the memory backend once per engine restart instead of once per process.
category: fix
dev: `triggerTaskMemoryCapture` now advances a per-task cursor stored at key level in `task.sourceMetadata.memoryCaptureCursor`; a capture sends only agent-log entries past the recorded position and records the position only over content the backend confirmed.
