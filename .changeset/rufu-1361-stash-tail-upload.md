---
"@runfusion/fusion": patch
---

summary: Stop re-archiving the same task transcript, close finished task sessions, and record where each capture ran.
category: fix
dev: The durable per-session upload cursor at `task.sourceMetadata.memoryCaptureCursor` gains a `sessionEnd` claim alongside RUFU-978's `entries`/`anchorKind`, so a capture tick sends only the transcript tail past the stored position and re-offers a close the backend never confirmed. The cursor now also carries exactly ONE close per task: `event_type="session_end"` (Stash `session_service.CLOSE_EVENT_TYPE`, exported as `STASH_SESSION_END_EVENT_TYPE`) emitted from the graph's `completed` disposition only — never a failed/parked disposition, never a forced session-row write. Per-event metadata is dropped to what the archive reads: `cwd` and `client` (`STASH_CAPTURE_CLIENT`), removing `taskId`/`task_id`, `status`, `line`, `project`, `project_name` and the duplicated `session_id`; `metadata.discriminator` deliberately STAYS because `stashRowIsOwn` uses it as Fusion's own read-time project boundary on an unscoped server. Transcript `created_at` remains the agent-log entry's own timestamp — it is one of Stash's four dedup identity columns, so send-time restamping would mint a fresh identity per copy.
