---
"@runfusion/fusion": minor
---

summary: Already-delivered cards can be parked as Blocked so they stop being re-planned and re-dispatched.
category: feature
dev: New `externalBlock.origin: "operator-closure"` (code `OPERATOR_CLOSE_REQUIRED`) is the fence; `paused`/`status`/`userPaused` are mirrors of it, so guards ask a presence predicate and never the `status === "blocked"` conjunction: `isOperatorClosureDisposition` at planning admission, durable-agent selection (hold filter and WIP branch), scheduler capacity, the heartbeat wake, and every refusal door (`fn task unpause`/`retry`, the agent tools, restart-stage), while `isTaskParkedAgainstRediscovery` covers the self-healing sweeps, the graph-failure execution-resume router, and the dashboard stall projection so the FN-209 family stays covered there too. Authored by the `fn_task_park_for_operator` tool or `fn_task_done` with `operatorClose: true`. A park releases its running-agent planning-admission slot, is never cleared by `pauseTask`-style unpauses (the store refuses and narrates), and only operator Retry on the Blocked panel or a human lane move clears it. No engine path writes `userPaused` and no lane records a `done` verdict.
