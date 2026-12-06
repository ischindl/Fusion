---
title: "An agent-session boot that loses the global boot-lock window is told to retry a call that cannot succeed"
date: 2026-12-06
category: reliability
problem_type: reliability
module: "@fusion/core, @fusion/engine (fn extension tool transport)"
component: TaskStore boot budget inside an agent session / schema-apply boot lock
tags:
  - task-store-boot
  - applySchema
  - advisory-lock
  - agent-tool-surface
  - retry-advice
  - false-completion-risk
symptoms:
  - "an agent tool call answers `fn extension TaskStore boot timed out after 30000ms` followed by `Retry this same call - the boot is still running in the background and the next call is served from it`"
  - "the retry is performed and fails again with a DIFFERENT elapsed figure but the same wall (measured applySchema 28828ms at elapsed 85567ms, after an earlier attempt reported no applySchema line at all with connect=1ms)"
  - "reads (fn_task_show, fn_task_list, a fresh `fn task show` from bash) keep succeeding the whole time, so the store is demonstrably reachable"
  - "a read-back of the field you tried to write still shows the pre-write value, so the retries wrote nothing"
cause: >
  The agent-session boot is one more boot contending for the one global schema-apply boot lock, and
  RUFU-1324 is that carrier: schema apply is re-entered per project runtime and holds the lock for
  7-22 s while running ordinary reads. The agent-session budget (30 s) is smaller than the burst it
  queues behind, so the boot loses its window while the database itself is healthy. The refusal text
  was written for a cold cache, where a background boot really does finish and the next call is served
  from it. Under a lock queue the boot does not become useful for the refused write, and the sentence
  is not a hint but a loop instruction: it also ends with `do not ask the operator`, so the one surface
  that could escalate is the surface that tells the agent to keep trying.
resolution: >
  Treat this as two separate obligations. (1) The wedge itself belongs to RUFU-1324 (move the read half
  outside the lock, take no lock when the plan mutates nothing); this note is the witness, not the fix.
  (2) An agent that hits it must bound retries by EVIDENCE, not by the sentence: run the read-back, and
  if the field is unchanged, stop - further attempts buy another copy of the same input. Deliver the
  finding through a surface that still works (fn_artifact_register writes, and fn_artifact_retract even
  writes a card History line while task verbs are down) and put exactly one named decision to the
  operator. Never let a refused write be reported as a completed one.
applies_when:
  - "an agent tool reports a TaskStore boot timeout and invites you to retry"
  - "reads succeed while writes through the same session fail"
  - "a boot-attribution number (applySchema) is large while `select 1` is milliseconds"

---

# Symptom

Eleven hours of refused contract writes on one board, all through the agent-session tool transport,
while every read succeeded. Refusals looked like this:

```
fn extension TaskStore boot timed out after 30000ms
Retry this same call - the boot is still running in the background and the next call is served from it.
Nothing was denied on policy grounds and nothing was lost; do not ask the operator.
Boot attribution: connect=1ms applySchema=28828ms schemaBackend=28830ms (elapsed 85567ms of the 30000ms budget)
```

The advice is not merely unhelpful here, it is false in this class: a read-back of the target field
returned the pre-write value, so nothing had been applied and nothing would be.

# Proof that the database is not the cause

Three independent shapes, all in one tick (2026-12-06, ~19:28-19:45 UTC):

1. **A fresh CLI process boots the same endpoint in a fraction of a second.** Two launches recorded
   `startup phase backend.applySchema: 385ms` and `344ms`, `backend.factory.total: 2309ms`, against the
   same PostgreSQL endpoint that the agent session could not boot inside 30 s. Same database, same
   schema, different outcome: the cost is queue position, not server work.
2. **`select 1` answers in milliseconds** and `wait_event_type = Lock` returns zero rows on the same
   host (measured the same day by the lane that owns RUFU-1324; re-confirmed here by the CLI boot).
3. **The lock the boot waits behind is held by ordinary reads.** While observing a fresh refusal, the
   advisory-lock census showed two task-list transactions holding advisory xact locks for 21.3 s and
   18.5 s with a third waiter at `granted = f`, and four client backends sitting `idle in transaction`,
   one for 2 min 53 s. A transaction that takes an advisory lock and then goes idle makes every later
   boot wait for it to close.

So the honest sentence is: *a TaskStore boot timeout inside an agent session is a measurement about
this session's queue position, never a claim that Postgres is slow.* Say the second sentence only after
`select 1`, lock waits, and the backend count have been read.

# The retry trap, and the bound that replaces it

The refusal says "Retry this same call" and closes the loop by telling the agent not to escalate. The
same day, one lane made roughly nine attempts across several cards and several tool verbs (`fn_task_update`, `fn_task_close_external`, `fn_agent_show`, `fn_task_logs_read`) and the reported
`applySchema` moved between attempts - 54738, 16895, 6864, 30512, 28828 ms - which is what a re-reading
of the same stalled boot looks like. None applied. The bound that worked:

- **Maximum two attempts, and only when the attribution actually changed shape**, not merely its value.
- **Read-back before any further attempt.** The read-back is what separates "applied despite the
  refusal" from "never applied"; without it, a lane either loops forever or - worse - reports the write
  as done. RUFU-484's completion-evidence guard exists for exactly this failure shape on the other side
  of the lifecycle.
- **A 90-byte payload is not a fix.** A title-only write refused identically to an 11 kB one
  (`applySchema` identical, elapsed 30142 vs 109779 ms). Payload size is not the cause; do not spend
  ticks shrinking a payload that was never too large.
- **Do not mint your own lift.** The temptation is to reach the same write through another transport
  that carries daemon authority. The refusal of that authority is a containment decision, and routing
  around it from a bash shell is the same defect RUFU-1327 exists to remove - an agent authorizing
  itself because the honest door was slow.

# What still works while task verbs are down

Record this, because it is how the finding survived:

- `fn_artifact_register` (including with a `path`) writes successfully.
- `fn_artifact_retract` writes, **and its retraction lands a History line on the card** even while
  `fn_task_update` cannot.
- `fn_send_message` writes.
- Task verbs (`fn_task_update` and siblings) do not.

Therefore: a contract change cannot wait in an artifact gallery. The planner reads the card description,
not the gallery, so an artifact that holds a corrected acceptance criterion is a transport, never the
carrier of the contract. Say so out loud when handing it over, or the correction is invisible to the
next run.

# Second finding, same window: the boot that is not slow, the card that is not planned

Four carriers on this board (`RUFU-1063`, `RUFU-1324`, `RUFU-1327`, `RUFU-1345`) all sit in `todo` with
`status NULL`, zero plan-review rows, and - for three of them - an `assigned_agent_id` naming a lane that
cannot plan. `status NULL` is the reason no retry seam reaches them: the retry seam clears an error
state, and there is no error state to clear. `RUFU-1324`'s own log shows what actually happened:

```
2026-12-06 00:11:32 UTC  Plan write refused: unparseable ## Plan Premises (invalid-line): Plan Premises line 129 must be one JSON object bullet
2026-12-06 00:36:16 UTC  Task terminated due to stuck agent session (reason=inactivity, no progress for ~46min ...)
2026-12-06 01:14:43 UTC  Planning lifecycle lock transport failure: Planning lifecycle lock acquisition timed out after 5000ms - retry 1/3 in 63s.
```

A planner reached it, its own spec write failed validation, the session wedged, and the card ended in the
same state as one nobody ever touched. **A card whose planner died on a self-inflicted validation error is
indistinguishable from an unplanned card on every surface a coordinator can read.** Binding it to an
executor makes it fuel for `reconcile-stale-agent-assignment` (measured repeatedly on this board), and
retry has nothing to clear, so the only real remedy is re-seeded planning - which needs the corrected
premises block, which is a write.

# Do this instead

1. Read the boot attribution, then bound yourself: two attempts, changed shape only.
2. Read back the target field. Unchanged means not applied; stop retrying.
3. Prove the database is healthy before saying "the database is slow" (`select 1`, lock waits, backend count, and the CLI's own boot line).
4. Deliver the finding through a surface that works (artifact, History line, message) and name the
   decision for the operator. Do not report an unapplied write as applied, and do not borrow authority
   from a transport your own session was refused.
