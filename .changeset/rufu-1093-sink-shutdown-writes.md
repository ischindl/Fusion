---
"@runfusion/fusion": patch
---

summary: A one-shot `fn task comment`/`fn task steer` now writes its audit row at exit instead of spilling it unread.
category: fix
dev: The run-audit sink's `stop()` gives still-queued rows one bounded write before spilling (write slice + spill reserve), claims a mid-write batch so it never issues a second insert, and prints a terminal `sink exit ... status=clean|LOSSY reason=close` line; the sink-host names `reason=shutdown-deadline` when it abandons the drain.
