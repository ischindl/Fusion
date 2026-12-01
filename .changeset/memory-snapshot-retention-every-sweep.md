---
"@runfusion/fusion": patch
---

summary: Memory backup retention is enforced on every maintenance sweep, and abandoned partial snapshots are reclaimed.
category: fix
dev: The `reconcile-long-term-memory-budget` sweep now applies `memoryBackupRetention` even when it took no snapshot (rate-limited to once per hour per project), so a project whose memory files sit within budget can no longer freeze its snapshot directory. `MemoryBackupManager.cleanupOldBackups()` also removes staging trees named `memory-YYYY-MM-DD-HHMMSS.tmp` whose `mtime` is older than 6 hours, and a retention below 1 is floored to 1 inside the manager so no configuration can delete a project's newest backup.
