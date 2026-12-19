---
"@runfusion/fusion": patch
---

summary: Fusion shutdowns name every audit record they could not save instead of reporting a clean exit.
category: fix
dev: The run-audit sink's `stop()` now bounds its whole write cycle by one deadline, enforces the spill reserve as a ceiling on its appends, leaves a row it never reached countable so `sink exit` prints a non-zero `queued` with `status=LOSSY`, and returns immediately from `flush()` once stopped.
