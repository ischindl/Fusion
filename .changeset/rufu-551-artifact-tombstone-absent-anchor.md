---
"@runfusion/fusion": patch
---

summary: Fix a startup crash on databases that did not yet have the artifact table the schema check expected.
category: fix
dev: The 0097 artifact-retraction step now gates its DDL on `project.artifacts` actually existing and leaves its migration marker unrecorded while it defers, so a partial database boots and receives the tombstone columns on a later start instead of failing inside `applySchemaBaseline` with 42P01.
