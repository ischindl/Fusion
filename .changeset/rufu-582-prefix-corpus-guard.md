---
"@runfusion/fusion": minor
---

summary: Project registration now refuses a task prefix its own cards contradict.
category: feature
dev: Adds the `declared_prefix_conflicts_with_corpus` taskIdIntegrity anomaly kind, which separates a project whose declared `taskPrefix` disagrees with its own stored card ids from `task_row_outside_known_prefix` (ids not minted against allocator state this board owns). Registration (`POST /api/projects`, `fn project add`) reads the project's id corpus via `readTaskIdPrefixCorpus` before persisting a prefix: an explicitly chosen contradicted prefix is refused and nothing is written, a contradicted name-derived or inherited prefix adopts a unanimous corpus prefix, and a mixed corpus persists no prefix. `PUT /api/settings` remains the unrefused remediation path.
