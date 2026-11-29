/*
FNXC:WorkItemClaimLease 2026-11-26-10:40 (RUFU-1222):
`task_reviewer_runs` recorded an attempt with NO attribution: no owner, no lease, no claiming run id. That
is why 15 rows sat `running` for more than six hours and no lane could say who was supposed to be behind
them — `reconcile-stranded-reviewer-runs` could only apply an age floor plus an in-process liveness triple,
and an unattributable row can be neither closed honestly nor re-driven by an owner.

THE SHAPE ADDED, and the shape deliberately NOT added:
- `claim_run_id`     — the run that opened the attempt, when the caller had one. Attribution, not proof.
- `lease_owner`      — WHO holds the attempt (defaults to the routed reviewer lane's agent id).
- `lease_expires_at` — TEXT ISO-8601 like every other time column on this table, armed at open to
  `started_at + REVIEWER_RUN_CLAIM_LEASE_MS`.
A lease is meaningful only while a holder renews it, and a review attempt has no independent heartbeat of
its own to renew from, so this column is an ATTRIBUTION plus the reap's own floor made explicit — it is
NOT a second authority to kill a live attempt. The closer stays the proof of death (the in-process
liveness triple); expiry alone never closes a row. Writing it anyway is what lets a row be answered at
all when the process that opened it is gone and nothing in memory survives to say so.

Existing rows are NOT invalidated by this migration: a pre-migration row simply carries NULLs and reads
as unattributed, which the reconciliation sweep classifies by the same proofs it uses today.
*/
ALTER TABLE project.task_reviewer_runs
  ADD COLUMN IF NOT EXISTS claim_run_id text,
  ADD COLUMN IF NOT EXISTS lease_owner text,
  ADD COLUMN IF NOT EXISTS lease_expires_at text;

/*
The reap's own scan: live attempts whose lease has lapsed. Predicated like `task_reviewer_runs_live_unique`
(so settled attempts are never indexed for reaping) and keyed on the lease so a scan does not degrade into
a full scan of the attempt history, which grows with every rework round on every card.
*/
CREATE INDEX IF NOT EXISTS idx_reviewer_runs_live_lease_expires
  ON project.task_reviewer_runs (lease_expires_at)
  WHERE completed_at IS NULL AND invalidated_at IS NULL;
