---
"@runfusion/fusion": patch
---

summary: Cap audit run IDs at 1024 characters on read and write, and shorten the overlong historical ones.
category: fix
dev: One code-owned constant, `RUN_AUDIT_RUN_ID_MAX_CHARS` (1024 code points), bounds `run_audit_events.run_id` in three places. Reads project it in SQL (`left(run_id, cap)`) so over-long text never crosses the database-to-V8 boundary, and return a separate `runIdTruncated` flag. Writes normalise before insert at every seam; a shortened value records `metadata.runIdChars` (original length) and `metadata.runIdFingerprint` (16 hex of its SHA-256), so a row still answers which run it came from. Existing rows are brought under the cap by `store.neutralizeOverlongRunAuditRunIds()`: the maintenance probe is windowed and cadence-bound, while the open-window pass over the historical tail is invoked, finite, and idempotent. Consequence to know: `runId` is still an exact-match filter on the stored column, so after neutralisation a query for a row's original long id stops matching it — filter by `taskId`, timestamp range, or `metadata.runIdFingerprint` instead. The rewrite leaves dead tuples, so the table's on-disk size does not shrink until you run `VACUUM`; that is intentionally left to the operator.
