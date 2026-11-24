---
"@runfusion/fusion": patch
---

summary: Vanished-work alerts count only commits whose content is undelivered, so a squash-landed card stops paging.
category: fix
dev: `unmergedCommitCount` keeps its key and its tri-state (`null` = never probed, `0` = proven delivered) but is produced per branch by `git merge-base --is-ancestor`, `git cherry` patch-equivalence, and a net-delta patch-id match against a bounded 200-commit landing scan instead of `git rev-list --count`. `vanishedFindingRequiresOperatorNotice` gained a required `unmergedCommitCount` argument and answers `false` for a proven `0`; a proven `0` writes its run-audit row and sends no mailbox notice. No reason value, event name, or metadata key changed.
