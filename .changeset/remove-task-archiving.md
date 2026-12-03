---
"@runfusion/fusion": patch
---

summary: Remove task archiving; completed history now remains in the paginated Done column.
category: breaking
dev: Removes archive and unarchive commands, task tools, routes, settings, and the Archived workflow role.
This removal was a misapplied upstream change on this product line and is reverted by RUFU-564; see
`rufu-564-restore-archiving.md`. The entry stays because pre-mode keeps consumed changesets so the stable
release can aggregate them.
