---
"@runfusion/fusion": patch
---

summary: Finished or deleted cards stop holding other cards hostage to a file-scope wait they can never answer.
category: fix
dev: `reconcileTaskOverlapWaits` gains a terminal-discharge arm (`overlapTerminalObligationDischarge` in `packages/core/src/tasks/overlap-wait-release.ts`) for the two forever-pending classes between the existing cancel arm (terminal holder, no delivery named) and the RUFU-1132 retirement arm (concrete, settled delivery): a holder whose row is deleted or gone, and a complete-lane obligation held open only by an unattributed legacy aggregate receipt. It discharges to `ready` when concrete evidence can be retained and `cancelled` otherwise, never sets `paused`/`userPaused`, and reports one deduped History line per episode plus one `task:overlap-wait-released` row with `source: "terminal-discharge"`. It refuses a complete-lane holder with concrete-but-unsettled evidence — that question needs the waiter's own git ancestry (RUFU-1079's execution gate), not a checkout-free pass — and refuses live work items, retained single or workspace checkouts, and outstanding reviewer revalidation. An `observed` wait with no claim owner is now named on the waiting card after `UNOWNED_OVERLAP_OBSERVATION_HORIZON_MS` (6 h) instead of ageing silently; naming is the action, it releases nothing.
