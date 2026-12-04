---
"@runfusion/fusion": minor
---

summary: Settings > Memory can now find a project's Stash scope from the server instead of you pasting a UUID.
category: feature
dev: Adds `discoverStashScope` (POST /api/memory/stash/scope with no `apply` key) and the `StashScopeDiscover` row under `stashScopeUserId`. The button only fills the field; the write stays with Save, and it never sends `op: "provision"`.
