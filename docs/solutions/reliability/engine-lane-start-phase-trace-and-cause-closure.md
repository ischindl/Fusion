---
title: "A 600 s lane-start hang and a real lock holder produced the same two lines"
date: 2026-12-18
category: reliability
problem_type: reliability
module: "@fusion/engine, @fusion/core, @fusion/dashboard"
component: engine lane start / startup capacity probe / store boot
tags:
  - diagnostics
  - engine-start
  - advisory-lock
  - startup
  - observability
applies_when:
  - A project lane start hangs or is refused and the operator needs to know which condition it is.
  - You are about to add wording for a start refusal on a new boot path.
---

# Engine lane start: phase trail and cause closure (RUFU-1309)

## The measured evening

Measured 2026-12-02 on the prod engine host (`fn serve --port 4041`, project `stash`):

- A lane start requested through the sanctioned `POST /api/engine/start` path sat `starting:true` for four minutes and then ended as `Engine start for project ... timed out after 600000ms at stage startup-concurrency`. Between `Starting InProcessRuntime for project ...` and that deadline line there was nothing else — two readable lines for a 600 s window.
- In the SAME evening a genuinely different condition — a real `fusion:sqlite-migration-state` advisory-lock holder sitting `idle in transaction` for 72 s — produced the same outward shape. A lane restart was not the remedy for either; the only thing that moved the board was a full engine restart, and six of eleven active projects came up on it.
- The coarse stage was the last surviving fact, and `startup-concurrency` covers the whole store opening: connection, schema pass, project-partition reconciliation, and the settings read, awaited as one `resolveStartupConcurrency` await with no intermediate log.

The defect was never "one sentence per failure" — it was **two different conditions sharing one sentence**, which made the failure undiagnosable from outside the process.

## What the trail and the cause set answer now

`packages/engine/src/project/engine-start-trace.ts` owns one bounded per-attempt phase trail and one closed cause classifier; every boot path that can report this class consumes them:

- **The trail** records each terminal `BootStage` row the store boot already emits (the same `onBootStage` seam the CLI's `[taskstore-boot]` line consumes), plus the engine's own `settings-read` phase. It is per-attempt, keyed by the attempt token (a late event from an abandoned attempt never appends to a successor), bounded at `MAX_START_PHASE_TRAIL_ENTRIES = 24` with drop-oldest eviction, and logged per phase (`debug` healthy, `warn` refused or past the 5 s `ENGINE_START_SLOW_PHASE_MS` reporting threshold — which cancels nothing).
- **The closed cause set** distinguishes the three states the operator could not tell apart, and each sentence is built only from its own evidence. The sentences are asserted pairwise distinct over the WHOLE set (builder-level table walk in `engine-start-trace.test.ts`, emit-site test in `project-engine-manager.test.ts`):
  - `advisory-lock-wait` — names the lock key (`fusion:sqlite-migration-state` in the measured case). A lock timeout proves the transport was alive, so it is never labelled an outage; a transport failure is never labelled a lock wait.
  - `store-open-refused` — names the phase that refused. For the partition refusal it carries the real `refusing project <root>; project partition reconciliation failed ...` text (an RUFU-1326 wording contract this card only reads), never a generic "not found" (the RUFU-604/RUFU-938 discipline).
  - `unproven-deadline` — the deadline with no proof: it names the last phase actually observed with outcome and age, or says `no phase evidence was produced before the deadline` in those words. A deadline is never labelled a store refusal from stale trail evidence, and a phase is never synthesized from the stage name.
  - `runtime-refused` — everything outside the store boot trail (singleton lock, runtime start throwing); its sentence names no store phase, so the store sentence cannot be borrowed for it.
- **The deadline** keeps its positional sentence (`... did not settle within <ms>ms (stuck at stage: <stage>)`) and appends the observed phase and its age. The dashboard's stage mapping is unchanged.
- **The status surface** carries the same facts additively on the manager arm of `GET /api/engine/status?projectId=...`: `lastStartFailure.cause/lockKey/phase/phaseAgeMs` and `startingPhase/startingPhaseAgeMs/startingPhases`. The manager-free payload is byte-unchanged and no `EngineStatusReason` value was added — durable surfacing (badges, Mailbox notices) is RUFU-1268's contract.

## Reading the three states from `journalctl`

1. **Waited on a foreign lock:** the sentence contains `cause=advisory-lock-wait` and the lock key. Check `pg_locks` for the holder; the wait is real and the start was never the problem.
2. **The store refused:** the sentence contains `cause=store-open-refused` and the phase name; for a partition refusal, the reconciling ids follow. This is a data/identity condition, not a lock condition.
3. **Ran out of time with no evidence:** the sentence contains `cause=unproven-deadline` and either the last observed phase with its age or the explicit no-evidence clause. Where the age points (e.g. a phase that completed seconds before the deadline, then silence) is where to look next.

## What this card deliberately does not do

- It does not bound the store-boot boundary (RUFU-1367's contract) and does not fix the socket-teardown root cause (RUFU-1196). The trail and the classification describe what the process was doing, not how long it is allowed to be; they apply unchanged on top of a bounded boundary.
- It does not raise `SCHEMA_MUTATION_LOCK_TIMEOUT_MS` (stays 20 000 on purpose — raising it converts a loud failure into a slower boot and hides every future genuinely stalled holder) and changes no other timing constant.
- It adds no run-audit event (no board surface can read run-audit; the catalogue is locked table-for-table) and no banner text.
- It does not echo raw driver error text into any sentence; the recorded failure message passes through `redactConnectionString`, so credential material cannot ride the log or the payload.

## Related

- `boot-advisory-lock-fanout-shared-per-boot-burst.md` — the sibling fix that removed the per-boot queue behind `fusion:sqlite-migration-state`; this card makes whatever still fails there readable.
- `frozen-shared-task-row-aborts-engine-start.md` — the RUFU-1004/RUFU-1268 boundary this card stops at.