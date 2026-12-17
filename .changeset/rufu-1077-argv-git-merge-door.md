---
"@runfusion/fusion": patch
---

summary: Git commands in the merge door run without a shell; stored values can no longer execute as commands.
category: security
dev: Adds runArgvCommandAsync/TaskStore.runGitArgvCommand to the run-command contract; migrates all 27 core + 2 engine interpolated git call sites to argv; deletes the three shell-quoting helpers; name-checks mergeTarget.branch at the door; pins the invariant with a multi-line call-site inventory ratchet and a real-git data-boundary suite.