---
title: "A work-item claim/settle metronome looks like progress; a reclaim oscillation does not"
date: 2026-11-22
category: reliability
problem_type: reliability
module: "@fusion/engine"
component: runtimes / planning-continuation drain
tags:
  - workflow-work-items
  - continuation-drain
  - run-audit
  - cadence
  - backoff
  - self-healing
---

## Symptom

One `kind: "task"` work item writes thousands of `workflowWorkItem:transition` audit rows and gets
nothing done. The board says it is working. Its `attempt` never leaves `0`, so nothing that reads
attempts notices, and the audit rows are all *real* transitions, so nothing looks like a retry.

## How to tell the two shapes apart

Both shapes look like a card that will not converge, and they have different owners, so the first
query decides who is called. Group that card's transition rows by `(fromState, toState)` and read
which pair dominates:

| | claim/settle metronome (RUFU-642) | reclaim oscillation |
|---|---|---|
| dominant pair | `runnable -> running` AND `running -> runnable`, near-equal counts | same-state rows: `runnable -> runnable`, `held -> held`, `running -> running` |
| author | the continuation drain: one claim CAS, one release CAS, per cycle | `self-healing.ts`'s settle/defer/reveal/converge sites, which pass `item.state` as the target |
| `attempt` | pinned at `0` forever - the claim CAS increments it only when a claim is taken *after* a failure, and a cycle that ends by releasing returns through the same CAS | usually grows, or is pinned while `leaseOwner`/`deferredSince` churn |
| the row at rest | `runnable`, lease free, `waitReason` kept from the suspend, `blockedReason` NULL | whatever lane the sweep parked it in |
| owner to fix it | the release seam (`settlePlanningContinuationDispatch`) - bound the release, not the repair | the sweep that wrote the same-state row |

The same-state trio is NOT noise to be deleted: `transitionWorkflowWorkItem` audits a same-state
UPDATE whenever it is not a CAS loss, on the async path and the sync mirror, and four
`self-healing.ts` sites deliberately settle, defer, reveal, and converge through it. A "same-state
writes nothing" invariant would be both false and destructive.

SELECT-only, host-wide (one shared `project.run_audit_events`, `metadata` is `jsonb` so group on
`(metadata->>'fromState')` with parentheses around any cast):

```sql
select coalesce(p.name,'?') proj,
       e.metadata->>'fromState' fs, e.metadata->>'toState' ts,
       count(*) rows, count(distinct e.target) items
from project.run_audit_events e
left join central.projects p on p.id = e.project_id
where e.mutation_type = 'workflowWorkItem:transition'
group by 1,2,3 order by rows desc limit 12;
```

Totals mislead: `RunFusion` carries ~108 500 claims over ~6 500 distinct targets, which is ordinary
churn, while `skeny` carries 16 239 over 62. Always re-ask per single `target` before naming a
metronome:

```sql
select proj, target, rows, first_seen, last_seen from (
  select coalesce(p.name,'?') proj, e.target, count(*) rows,
         min(e.timestamp) first_seen, max(e.timestamp) last_seen,
         row_number() over (partition by coalesce(p.name,'?') order by count(*) desc) rn
  from project.run_audit_events e
  left join central.projects p on p.id = e.project_id
  where e.mutation_type = 'workflowWorkItem:transition'
    and e.metadata->>'fromState' = 'runnable' and e.metadata->>'toState' = 'running'
  group by 1,2) t
where rn <= 3 order by rows desc;
```

## It is a board-family defect, not one card's quirk

Measured 2026-11-22 with those two queries over the retained window. The per-item counts below are
single-`target` totals of `runnable -> running`, each with a near-equal release count and
`distinct(attempt) = 1`:

| project | item | claims | window |
|---|---|---|---|
| skeny | `de529412-…` (task SKEN-007, node `parse`, `todo -> in-progress`) | 16 154 | ~40 h |
| stash | `0d991bf9-…` | 14 479 | ~10 d |
| stash | `52e9b926-…` | 11 546 | ~2 d |
| gedapp | `54f13668-…` | 5 063 | ~7 d |
| rozvrh | `29a07008-…` | 4 690 | ~3 d |
| RunFusion | `c9ad7d0d-…` (212 `scheduler-owned-seam` suspensions at `parse`, still live the hour it was measured) | 2 308 | ~10 d |

Five boards, same pair, same pinned `attempt`, several nodes and both suspension reasons
(`capacity` and `scheduler-owned-seam`). One card's fix had to be a release-seam contract, not a
patch for one work item.

The `gedapp` item is the instructive one for reading the table above: its largest bucket is actually
`runnable -> runnable` at 8 440 rows, with the metronome pair (5 063 / 5 062) underneath. Both shapes
can stand on one row at once - a self-healing sweep revealing it and the drain claiming it are two
seams reading the same table - so the pairing test is not "which bucket is biggest" but "does a
`runnable -> running` have a matching `running -> runnable` at the same `attempt`". Counted that way,
the two counts are within two rows of each other on every item in the table.

## Why bounding the notice does not bound this

RUFU-442 bounds how often a wait may be *restated*, and on the worst card it did its job: 449
`task:workflow-run-suspended` notices against ~32 300 transition rows, about 72 : 1. Those two
numbers are the count of cycles the notice bound was never meant to stop, because it counts records
and the loop counts runs. The practical consequence for anyone reading these rows after the fix: a
falling `task:workflow-run-suspended` rate on a card that is still stuck means the release bound is
working, not that the stall ended. Read the card's History line - one line per 15-minute window,
naming the current bound - to tell the two apart.

The fix, its ceiling arithmetic, and which owner may lift a stamp per `waitReason` tag are in
`docs/architecture.md` under "No-progress release bound invariant (RUFU-642)".
