---
"@runfusion/fusion": patch
---

summary: Reviewer-reap "nothing to do" reports now name which project's lane they describe, so one project can no longer mute the others for six hours.
category: fix
dev: The `task:reconcile-stranded-reviewer-runs-no-action` dedupe key and metadata gained `projectId`; the journal pass line prints `project=` alongside the counts.
