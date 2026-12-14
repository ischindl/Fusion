---
"@runfusion/fusion": patch
---

summary: Commit ownership now names a marker that points at another card instead of shrugging.
category: fix
dev: `getCommitTaskOwnership` gains `foreign-subject` and `unknown-task-id` reasons, plus `markerSite`; attribution trailer names come from the proof context sourced from `settings.taskAttributionTrailerNames`. The PR conflict resolver's commit subjects now carry the running card's own full id instead of a hardcoded foreign one.