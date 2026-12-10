---
"@runfusion/fusion": patch
---

summary: An agent no longer runs two heartbeat sessions at once; runs killed mid-session are now counted.
category: fix
dev: `runtimeConfig.maxConcurrentRuns` is now enforced as the per-agent live-dispatch ceiling (absent means 1; values below 1 clamp to 1). A heartbeat wake arriving while the agent's session is tracked or its pre-track fence is open is refused at the `executeHeartbeat` choke point and hands back the live run's identity instead of terminating it; the startRun safety net no longer clobbers a live row. Sessions-in-window, overlap episodes, and terminated-mid-session average/max durations are derived from durable run rows per `agentId` and surfaced on the agent detail view and in the agent-readable config readout. A new `agent:heartbeat-dispatch-contention` run-audit event records one bounded row per contention episode (ids/counts/fixed enums only), documented as prose in docs/run-audit.md.