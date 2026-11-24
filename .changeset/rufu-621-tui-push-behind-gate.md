---
"@runfusion/fusion": patch
---

summary: The TUI Git view no longer offers push when the branch is behind; it explains the block and names `git pull --rebase`.
category: fix
dev: One guarded push path — `runPush` is the only `git.push` call site, so Enter can no longer dispatch twice from two mounted `useInput` hooks. New copy keys `tui.gitFooterPushBlocked`, `tui.gitPushBlockedTitle_one`/`_other` and `tui.gitPushBlockedRemedy` are registered in all seven `cli.json` catalogs by hand because `i18n:extract` scans the dashboard only. Both push overlays now bound their own width; the confirmation previously threw a NaN width out of yoga whenever it had commits to list.
