---
"@runfusion/fusion": patch
---

summary: Stopped heartbeat sessions can no longer write thousands of empty log rows into agent activity history.
category: fix
dev: Terminal-run log fence — `appendRunLog` in `@fusion/core` drops rows for a run whose row is already terminal, and the engine's per-run event fence refuses them one level up. Each fence grants one code-owned post-terminal allowance so a healthy run is not truncated at its own closing call (`RUN_LOG_TERMINAL_TAIL_ROWS` = 6 rows in core, seeded on a `completed` close only; `RUN_LOG_TERMINAL_TAIL_CALLBACKS` = 1 in the engine, admitted only for that run's own accepted `fn_heartbeat_done` result callback), and the fence's one predicate is `hasAcceptedHeartbeatDone` on the run row — a repeat call on an acknowledged row answers the bounded refusal instead of `Heartbeat complete.`. `fn_heartbeat_done` is bounded per run (repeat cap + drain grace force-stop), unresponsive recovery proves the previous execution settled before re-dispatching (held episode + one `agent:unresponsive-recovery` audit row), and `lastSeen` is refreshed by every admitted provider callback instead of only tool results.
