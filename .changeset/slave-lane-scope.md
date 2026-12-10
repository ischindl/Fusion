---
"@runfusion/fusion": patch
---

summary: Slave nodes act only on tasks routed to them across planning, review dispatch, and resume recovery.
category: fix
dev: New packages/engine/src/node-task-scope.ts predicate (isTaskRoutedToThisNode / setSlaveTaskScope); InProcessRuntime.start installs the slave context after registry identity resolution; guards added to triage couldBeCandidate, ReviewDispatchSweep candidate filter, and dispatchUnpauseResume entry. Measured 2026-12-10 on the shared DB: the slave competed with central for unrouted cards through these three scheduler-bypassing lanes (planning claims, review attempt 4 on RUFU-677, resume attempts on RUFU-905). Master behavior unchanged. Pinned by slave-lane-scope.test.ts.
