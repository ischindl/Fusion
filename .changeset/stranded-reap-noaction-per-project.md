---
"@runfusion/fusion": patch
---

summary: Reviewer-reap "nothing to do" reports now name the project they measured, so one project cannot mute the others.
category: fix
dev: The `task:reconcile-stranded-reviewer-runs-no-action` dedupe key and metadata gained `projectId`; the journal pass line prints `project=` alongside the counts.
