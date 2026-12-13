---
"@runfusion/fusion": patch
---

summary: Merge lane no longer drops committed files that match an ignore rule out of squash commits.
category: fix
dev: filterStagedGitignoredPaths now protects any staged path present in HEAD (diff-filter MDT) from the git reset that removes gitignored additions, so a tracked test baseline under the *.snap rule can no longer be silently unstaged out of a landing commit. The engine snapshot baseline gets a scoped .gitignore negation as defense in depth. Fixes the RUFU-1179 finding from the RUFU-705 review.