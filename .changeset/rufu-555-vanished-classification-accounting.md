---
"@runfusion/fusion": patch
---

summary: Archived and deleted cards stop firing the "vanished work" alarm; findings now require positive evidence of loss.
category: fix
dev: Surviving reason taxonomy is row-missing-branch-unmerged / row-missing-branch-missing / row-tombstoned-branch-unmerged / state-unresolved; the two tombstone-negative reasons were deleted, the presence read reports the archive fact for tombstoned ids, and unmergedCommitCount null never makes a tombstone an alarm. Consolidates RUFU-437.