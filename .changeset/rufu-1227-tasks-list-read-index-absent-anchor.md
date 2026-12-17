---
"@runfusion/fusion": patch
---

summary: Fix a startup crash on databases that did not yet have the task table the schema check expected.
category: fix
dev: The 0098 tasks-list-read-index step now gates its CREATE INDEX on `project.tasks` actually existing and leaves its migration marker unrecorded while it defers, so an anchorless database boots instead of failing inside `applySchemaBaseline` with 42P01; a dedicated blocking pg canary (tasks-list-read-index-anchor.pg.test.ts) now protects the invariant.