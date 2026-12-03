---
"@runfusion/fusion": minor
---

summary: Bring task archiving back: Archive/Unarchive actions, `fn task archive`, and a durable archive lane.
category: feature
dev: Restores the `archived` column trait as an opt-in, renameable role resolved through
`resolveArchivedLanes`/`resolveTaskLifecycleColumns` instead of the literal; no schema migration — the
`archived_tasks` cold-storage tables and the `archived` soft-delete sentinel are unchanged. The store-open
reintegration pass now skips any project that declares an archive lane, so an archived card is never
rehomed to Done.
