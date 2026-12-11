---
"@runfusion/fusion": patch
---

summary: An approved plan no longer renders as "(not yet specified)" when PROMPT.md is transiently file-less.
category: fix
dev: getTaskImpl's prompt hydration in packages/core/src/task-store/reads.ts now falls back to the authoritative `plan` task document when the on-disk PROMPT.md yields no usable content (absent, empty, or unreadable). File bytes win when present and non-empty; a failing document read degrades to "" and never rejects the detail load; file-based planning consumers are untouched. RUFU-367 incident: passed plan-review gate + 7 persisted steps + rev-7 plan document rendered as "(not yet specified)" at all three agent show surfaces.