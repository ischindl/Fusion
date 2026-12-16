---
"@runfusion/fusion": patch
---

summary: Duplicate spec sections are repaired before the planning refusal; every park now names the operator's fix.
category: fix
dev: A planning card whose PROMPT.md quoted a section heading (e.g. an operator `## File Scope` spliced into the Original Description region) was refused by the spec lock forever and parked `failed` with no recovery owner (RUFU-489 shape). The transfer now demotes copied headings one level (prevention), and two finalization/refusal seams run one core helper (`collapseDuplicateSpecSections`) that re-binds the operator region and merges repeated exact lock aliases, re-proven with `canonicalizePlan` and `inspectPromptDocument` before any write. A granted repair never spends the shared `recoveryRetryCount` budget (its own capped episode on `sourceMetadata.specShapeRepairEpisode`); the spent-episode terminal and every remaining park arm name the operator's remedy in History. New audit event `task:planning-spec-shape-repaired` (prose in docs/run-audit.md, outside the curated catalogue). The resolved operator region is protected from the merge: a heading inside a marked, resolvable region is never a merge participant.