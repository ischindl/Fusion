---
"@runfusion/fusion": patch
---

summary: Merge-queue watchdog defers actively-progressing merges; a 25-min silent pass still aborts with the same disposition.
category: fix
dev: runGuardedPass gains opt-in deadlineProgressAware (staleness-measured deadline on a 60s tick, one deferral line per pass); the merge drain marks progress from onAgentTool/onProgress seams and the queue-item boundary. All bound values and the abort vocabulary are unchanged.