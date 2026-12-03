---
"@runfusion/fusion": patch
---

summary: Closing a delivered card outside the workflow no longer measures a stale remote branch.
category: fix
dev: The closure checkout proof resolves its integration base from the local integration ref (`refs/heads/<branch>`) before any `origin/*` candidate, records which ref decided on the closure record (`proof[].basis`), and refuses a base that does not resolve to a hex commit.
