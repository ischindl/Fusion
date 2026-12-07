---
"@runfusion/fusion": patch
---

summary: The run-audit spill file now drains: recoverable rows go back, uninsertable rows are named and set aside.
category: fix
dev: replayRunAuditDeadLetter accounts per row (replayed / already durable / quarantined / retained, plus malformed lines) and removes a line only on a durability proof, bounded by a per-pass row ceiling; a file of only uninsertable rows reaches an empty canonical file instead of warning on every boot and every CLI call. The archive-and-rebuild uses an O_EXCL create that refuses to truncate a file a sibling process created (`rewriteRefused`). No operator-callable replay route was added — that remains RUFU-900's surface.
