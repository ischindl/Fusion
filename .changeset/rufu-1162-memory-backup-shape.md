---
"@runfusion/fusion": minor
---

summary: Memory snapshots now cover only rewritten files, with byte-bounded retention and a free-space preflight.
category: feature
dev: New code-owned constants MEMORY_BACKUP_RETENTION_MAX_BYTES / MEMORY_BACKUP_MIN_FREE_BYTES (no settings knobs); `disk-space` joins the long-term memory consolidation stage set; `fn memory-backup --list` gains a three-part memory health readout, printed even with zero snapshots.