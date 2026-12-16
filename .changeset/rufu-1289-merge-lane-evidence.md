---
"@runfusion/fusion": minor
---

summary: Merge lane shows per-step activity, transcript pointers, bounded tool_error diagnostics, and a no-progress ceiling.
category: feature
dev: New `merge:step` agent-activity event emitted at each merge stage with closed-enum metadata; `mergeDetails.mergeSessionPointers` records the merge agent's session file (or an explicit runtime-absence marker) with a History line; `tool_error` log rows always carry an exit code plus a bounded, redacted command identity or the runtime's explicit unavailability markers; new curated `task:merge-no-progress-terminalized` audit event terminalizes a merge that produced no monotonic work-signature progress at the ceiling, with Manual Retry as the reset door.