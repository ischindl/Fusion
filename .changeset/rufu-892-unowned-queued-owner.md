---
"@runfusion/fusion": patch
---

summary: Cards stuck waiting for a planner now show why and get re-offered automatically.
category: fix
dev: `status: "queued"` is treated as a scheduling receipt, not ownership. A queued card that names no predecessor is now surfaced by the planning/WIP stall badge and reconciled by a new self-healing pass `reconcile-unowned-queued-markers` (startup + maintenance batch 2) after the column's staleness window, clearing only `status`. New audit pair `task:reconcile-unowned-queued-marker` / `-no-action`; no new setting, status value, stall code or UI string.
