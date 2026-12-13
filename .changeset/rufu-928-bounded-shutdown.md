---
"@runfusion/fusion": patch
---

summary: Bounded shutdown: a hung process exits within FUSION_SHUTDOWN_BUDGET_MS and records its pending steps durably.
category: fix
dev: Replaces the FUSION_DEBUG_SHUTDOWN-gated watchdog with a shared core orchestrator (packages/core/src/process/bounded-shutdown.ts) across all four launch shapes; supervisors escalate SIGTERM to SIGKILL after FUSION_SHUTDOWN_KILL_GRACE_MS (default 15000, always raised above FUSION_SHUTDOWN_BUDGET_MS, default 10000); the pending-step census is written unconditionally to <rootDir>/.fusion/logs/shutdown-journal.jsonl and mirrored by the best-effort runtime:shutdown-ceiling-engaged audit row.