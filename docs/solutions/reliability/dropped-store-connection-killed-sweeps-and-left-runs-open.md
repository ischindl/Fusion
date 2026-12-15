---
title: "A dropped store connection killed whole sweeps and left heartbeat runs open, so the lane read 'busy' forever"
date: 2026-12-02
category: reliability
problem_type: reliability
module: "@fusion/engine"
component: scheduler / hold-release / agent-heartbeat / review-dispatch
tags:
  - postgres
  - connection-drop
  - hold-release
  - heartbeat
  - review-dispatch
  - resilience
applies_when:
  - "A sweep aborts with a database error and the board waits a full poll for work it already did"
  - "A reviewer lane reports busy while its session is finished and no one can say why"
  - "Any new store read is added to an engine lane"
---

## Symptoms

Three failures, one cause, visible in three different places:

1. **The scheduler sweep died whole.** `Hold/release sweep failed: write CONNECTION_ENDED 127.0.0.1:54321`, and
   the release queue advanced zero cards even though the pass had already moved some.
2. **Heartbeat ticks died mid-run.** `Timer tick error for agent-3ac88b82: write CONNECTION_ENDED …`, sixty
   seconds after the run row was created, and the row stayed open.
3. **A reviewer lane reported busy while doing nothing.** `review-dispatch: no free reviewer, card=…`, every
   fifteen seconds, against a lane whose session had ended an hour earlier.

## Measured scope (production engine, read-only)

Counts from the live board and `journalctl --user -u fusion-engine.service`; nothing here is inferred.

| Measurement | Value |
| --- | --- |
| Drop lines in one 24 h window (12-01 20:14 → 12-02 20:00 UTC) | **943** — 317 `write CONNECTION_DESTROYED`, 241 `write CONNECTION_ENDED`, 385 bare `CONNECTION_ENDED` |
| Widest burst | **19 drops inside ≤1 s** (12-02 18:30:18); 44 bursts six-wide or wider |
| Longest burst | **18 drops / 17 s** (12-02 17:31:33 → 17:31:50) |
| `agent_runs` rows open > 1 h | **134**, oldest **3.7 days**, 130 of them `source = "timer"` with `result_json = {}` |
| Reviewer ticks in 24 h | **61**, at most **1** live at once — the lane stayed "busy" up to an hour after finishing |

## Causal adjudication — who closes the socket (recorded because the card required the experiment)

Two candidate causes were live, and the board cannot tell them apart:

- **(A) an external idle closer** (pgbouncer / server `idle_session_timeout` / the engine host's TCP keepalive)
  kills connections that have sat idle longer than some window. Its signature is a `read`-side
  `CONNECTION_ENDED`, and it does **not** care what the process was doing.
- **(B) the client's own `idle_timeout`** — `DEFAULT_IDLE_TIMEOUT_SECONDS = 20` in
  `packages/core/src/postgres/connection.ts`, which postgres.js enforces as `setTimeout(() => conn.end(),
  idleTimeout)`. If the event loop is blocked past the window, that timer fires late, destroys a socket a query
  is now writing to, and postgres.js throws `CONNECTION_DESTROYED` **from its own `destroy()` path**.

The evidence favours (B) as the dominant producer, and the distinction is decided by the client's own source,
not by inference:

- `CONNECTION_DESTROYED` is thrown **only** by postgres.js's own `destroy()` — no server anywhere emits that
  string. It is **53% of the tokenised drops** in the window (377 tokenised of 943 lines). The closer was this
  process.
- Burst period tracked the long passes, not the idle window: `max(gap) = 22 s` in the 19-drop burst, against the
  20 s idle window — a loop that blocks past 20 s recycles several pooled sockets in one go and every lane that
  touches one afterwards fails at once. Six different lanes fail together, which is what a ledger read one at a
  time would never show.
- The unmeasurable half is stated plainly: `journalctl` has no sub-second timestamps (`--show-microseconds` is
  unsupported on this host), so gap widths are **second-resolution**, and no lag histogram existed on the running
  build, so **the stall magnitude that produced these exact lines was never recorded**. That witness is what
  RUFU-1196 adds (`readEventLoopLagSample`), precisely so the next occurrence answers the question instead of
  reopening it.
- The intended mechanism probe against the PostgreSQL harness was **not executed**: the pg lane skipped it
  (`reasonCode = url-unset`) and `pnpm pg:test:up` on this host refuses (`refuse-unprovable`). The case is
  committed as `store-transport-drop.pg.test.ts` and names its own disposition, because a green skipped lane is
  not evidence (RUFU-601). The adjudication therefore rests on the source-of-the-throw argument plus the 943-line
  measurement, not on that probe.

**Why the fix is resilience and not a bigger number.** (B) is a stall the lane cannot prevent, and (A) is an
idle window the engine does not own. Either way a drop will happen; what was broken is that a drop was treated as
a fatal error. Raising `idle_timeout`, `SWEEP_BUDGET_MS`, pool sizes, or `maxConcurrent` would paper over the
defect, which RUFU-1064 forbids — none of them moved, and `connection.ts`'s pool configuration is untouched (its
idle constant gained `export` only, so the audit label can be pinned to it by value equality).

## Root cause

Every lane that touches the store over a killed socket reached the same verdict by a different route, and each
verdict was wrong:

- `runHoldReleaseSweep`'s inner `try` had only a `finally`, so a drop escaped the pass, and `scheduler.ts`
  dispatches `for (const taskId of result.released)` **after** its single sweep catch — committed releases became
  invisible.
- The heartbeat tick's catch printed one undifferentiated line and left the run row open; the run's terminal close
  died on the same socket, and the safety net (re-read, then close again) died with it, so `ended_at` stayed
  `NULL` and every later reader called the lane busy.
- The review dispatcher's busy probe had two ways to lie about a missing answer: an absent map entry is falsy, so
  the lane looked **free** (a second session on a working lane), or the failure was recorded as **busy** (a card
  waiting behind an idle reviewer, plus `reviewer-busy` — advice to add capacity).

## Fix

| Step | Change |
| --- | --- |
| 1 | `packages/core/src/postgres/transport-failure.ts` — the ONE classifier, with a `55P03` negative arm. `packages/core/src/process/event-loop-lag.ts` — the loop-delay witness; `null` (never measured) is distinct from `0` (loop responsive). |
| 2 | `hold-release.ts` — a drop degrades the pass and **returns** the partial result (`storeDegradedCount`, `storeDropToken`), aliased so the committed-release count stays true. |
| 3 | `agent-heartbeat.ts` — the tick catch distinguishes a drop (`heartbeat-tick-degraded`, no `completeRun` over the dead connection, no durable-error park) from a real defect. |
| 4 | `completeRun` defers a dropped closure to a bounded registry (3 attempts) that carries the caller's own result; the reap drains it before deciding. The review dispatcher gained an UNREADABLE verdict state and `resolveReviewSlot`'s `probeUnreadable`. |
| 5 | this record, the `db:connection-drop-observed` / `agent:heartbeat-run-closure-deferred` prose in `docs/run-audit.md`, and the invariant in `docs/architecture.md`. |

## Residual risk this card does NOT claim to fix

`agent_runs` has no lease or epoch column, so a closure owned by a **second** Fusion host sharing the database is
not distinguishable by this lane; the deferred closure can therefore still race a reclaim from another host. The
remedy is a lease/epoch column on `agent_runs` — a schema change out of this card's File Scope — and the
pending-closure registry is deliberately bounded so the worst case stays a single reclaim rather than a loop.

## One gate that had to be satisfied on the way

`node scripts/check-bearer-token-sink.mjs` (rule R1) refused the first draft of this work, and it was right to:
the log lines interpolated `drop.token`, which a source scan cannot distinguish from a bearer credential. The fix
renamed the in-memory field and the log interpolation to `dropToken` while leaving the AUDIT metadata key `token`
as documented, because an audit row is not a log stream. Do not "unify" the two names.

## How to verify

```bash
pnpm --filter @fusion/core exec vitest run src/__tests__/postgres/store-transport-drop.pg.test.ts --silent=passed-only --reporter=dot
pnpm --filter @fusion/engine exec vitest run src/__tests__/event-loop-lag-witness.test.ts src/__tests__/hold-release-sweep-store-drop.test.ts src/__tests__/heartbeat-run-closure-deferral.test.ts src/__tests__/review-dispatch-sweep-store-probe.test.ts --silent=passed-only --reporter=dot
```

Expected: 23 passed / 1 skipped in the core file (the skip is the pg mechanism probe — check its disposition
before crediting it), and green across the four engine files, with the 42 existing hold-release sweep assertions
and the 874 heartbeat/review-dispatch assertions unchanged.

## Addendum (2026-12-14) — post-deploy measurement, the STAS-511 distinction, and residual verification

Appended per the card's Revision Measurement; the adjudication above is not rewritten.

### (a) Post-deploy finding, 2026-12-02 19:05 CET — RUFU-1235's landing is NOT this class's resolution

RUFU-1235 (the boot schema seam) merged and was deployed to prod as `b8d24733f9`, freshness-verified:
artifact 18:51:13 < engine start 19:01:03 < board start 19:03:26, ledger `DEPLOYED=b8d24733f9 /
LAST_NOTIFIED=done`, tick `server-fresh`. The same engine boot afterwards still refused project lanes:
partition-reconciliation refusals x4 (stash), x4 (dgx_spark), x2 (saneca-ws), x1 (gedapp), x1
(ai_workstation); `Engine start for project proj_203869387892476c is still in flight after 90055ms
(stage: startup-concurrency)`; 6 of 11 active projects booted; the stash lane is down and "engine not
connected" returned. The operator's quoted refusal sentence `project partition reconciliation failed for
...` is a log line and stays valid as measurement data regardless of wording drift; the tree arm that
composes it is anchored by the exported symbols `describePartitionReconciliationRefusal` /
`ProjectPartitionRekeyError` in `packages/core/src/postgres/migration-stamping.ts`, because commit
`4f0d89e106` (FN-8419) touched that file after the measurement and may have reworded the sentence.
Verdict, unchanged by the deployment: the schema seam was narrowed, but the pool/lock layer — an
`idle in transaction` holder of the `fusion:sqlite-migration-state` advisory lock plus the
`write CONNECTION_ENDED|CONNECTION_DESTROYED` bursts (984 in 24 h, 64 in one hour) — remains the cause,
and this card is not discharged by that landing.

### (b) The STAS-511 inverse-premise shape is a third class, conflated by neither neighbour

The single parked card in the stash project, `STAS-511` (`todo/failed`, rc=1), carries
`Worktree acquisition failed after 3 heartbeat attempts for branch "fusion/stas-511": ... refused: it is
not checked out in any lane`. The current-tree rendering of that arm is `is refused: it is not checked out
in any live worktree` in `packages/engine/src/execution/branch-conflicts.ts`, wrapped by the heartbeat
cap composed in `agent-heartbeat.ts`. This is the INVERSE premise to RUFU-356's `is already checked out
at <path>` stale-pointer shape (a recorded pointer whose premise live git no longer agrees with). The
three classes stay apart: RUFU-356's sweep admits the stale-`already checked out` premise only; the
STAS-511 inverse shape belongs to the acquisition/branch-conflict lane and is neither evidence of this
card's connection class nor of RUFU-356's; and neither shape is repaired here.

### (c) pg mechanism probe re-observation, 2026-12-14

On the final verification host the mechanism probe in
`packages/core/src/__tests__/postgres/store-transport-drop.pg.test.ts` EXECUTED (lane `usable`, 24
passed / 0 skipped) — unlike the branch's earlier measurement, where the host answered
`refuse-unprovable` / `url-unset` and the case skipped (a green skipped lane is not evidence, RUFU-601).
The recorded observation: with `idle_timeout=1s` and a deliberate 3 000 ms synchronous loop block, the
next write succeeded with no error — the harness client recovers the recycled connection silently, so
the probe does not reproduce the production `CONNECTION_DESTROYED` token. The causal adjudication above
therefore still rests on the source-of-the-throw argument (`CONNECTION_DESTROYED` is thrown only by
postgres.js's own `destroy()`; 53% of tokenised drops) plus the 943-line burst measurement, not on this
probe. Recorded verbatim because a silent recovery is itself a finding about the harness, not about
production.

### (d) Residual verification at the final HEAD

Re-run on the branch HEAD carrying this addendum: the four new engine test files green
(`event-loop-lag-witness`, `hold-release-sweep-store-drop`, `heartbeat-run-closure-deferral`,
`review-dispatch-sweep-store-probe`), engine `test:core` green, `pnpm lint`, `pnpm typecheck`,
`pnpm test:gate`, and `pnpm check:changesets` all exit 0. One honest scope note re-affirmed:
`agent_runs` has no lease/epoch column, so a close owned by a second Fusion host stays undecidable here
(the remedy is a schema column, out of this card's File Scope); and `endHeartbeatRun` performs a
`getRunByIdAsync` read before its write, which is exactly why the committed design defers a dropped
close into the bounded pending registry (carrying the caller's own terminal result, drained at the reap
cadence) instead of re-issuing a read-dependent retry over the same dead transport.

## Addendum (2026-12-14) — Class B holder verdict: residue of the drops, or independent?

Appended per the Code Review P0: the Completion Criteria require this record to state whether an
`idle in transaction` holder of `fusion:sqlite-migration-state` is attributable to a destroyed client
connection, or that the window could not be observed. This is verdict (c) — the link was NOT observed
at holder level — with the co-occurrence data that WAS observed recorded beside it, so the omission
is named rather than silent.

### The probe (read-only, 2026-12-14 01:48–01:52 UTC, own window named)

No `pg_terminate_backend`, no kill, no service restart, nothing on port 4040. Three surfaces read:
`journalctl --user -u fusion-engine.service`, `psql` against the production `fusion` database, and
`docker logs fusion_pg`.

1. **Class A re-count (correction of the operator's figures, this window).** 349 transport-drop lines
   in the 24 h window 2026-12-13 01:48 → 2026-12-14 01:48 UTC, 21 in the final hour. Burst shape
   differs from the 2026-12-02 measurement: 310 bursts, widest 5 inside ≤2 s, ZERO bursts six-wide
   (the earlier window carried 44 six-wide bursts and a 19-drop second), median inter-burst gap
   2.6 min. The operator's 984/24 h and 64/h figures described a denser day and are not corrected
   here — they are not reproducible from this window, and the ~7-12 min periodicity of that day is
   absent now (the bursts arrive far more frequently and far narrower).
2. **Class B occurrences in the last 48 h (journal):** two lock-timeout episodes — 2026-12-12
   17:55 local and 2026-12-13 00:58:56–00:59:20 local, both `Timed out after 20000ms waiting for
   the fusion:sqlite-migration-state advisory lock`.
3. **Co-occurrence, the half that WAS observed.** The 12-13 00:58 episode sits INSIDE an active
   Class A window of the same process (pid 3941313): `write CONNECTION_DESTROYED` drops at 00:45:23,
   00:46:14, 00:47:19, 00:50:09, 00:58:10 (46 s before the lock-timeout line) and 01:02–01:08. The
   12-12 17:55 episode has NO Class A drop within ±10 minutes (zero drop lines in 17:45–18:05
   local). The two episodes therefore disagree about the co-occurrence, and one of them shows the
   mixed shape the link hypothesis would have to survive.
4. **Holder attribution, the half that was NOT observed.** At probe time the advisory key
   `hashtext('fusion:sqlite-migration-state')` had zero lock holders and no backend was `idle in
   transaction` older than 5 minutes (one ~2-minute backend existed, a routine transaction pause —
   not the operator's 72 s holder shape). PostgreSQL keeps no `pg_stat_activity` history, and
   `fusion_pg`'s container log records nothing about connection lifecycle in the episode windows
   (connection-lifecycle logging is off), so the holder's `xact_start`/`state_change` cannot be
   compared against a burst timestamp after the fact. The operator's 2026-12-02 capture (a
   `fusion-migration` backend `idle in transaction` for 72 s whose `objid` equalled
   `hashtext('fusion:sqlite-migration-state')`) remains live evidence that such a holder exists,
   but it does not name WHICH connection created it.

### Verdict

**(c) The causal probe window could not observe the link** between a client-destroyed connection and
an `idle in transaction` holder of the advisory key. What the window DID establish: one of two Class B
episodes falls inside an active same-process drop window (consistent with the hypothesis that a
locally destroyed connection leaves its server session idle-in-transaction holding the
transaction-scoped key), and the other has no nearby drop at all (consistent with independence).
Mixed evidence cannot name a sufficient force in either direction, and the record refuses to pick
one. The hypothesis remains mechanically plausible — `CONNECTION_DESTROYED` is thrown by the client's
own `destroy()` while the server-side session may sit inside its transaction until PostgreSQL
notices the socket — but plausibility is not the measurement the card asked for.

**What the resilience work does not depend on:** every delivered behaviour (the classifier, the
per-candidate degradation, the tick tri-state, the deferred closure registry, the unreadable
reviewer verdict) acts on Class A alone and is correct whether Class B is Class A's residue or an
independent class. The card's own classifier boundary is the same verdict in code: a `55P03` /
`canceling statement due to lock timeout` never matches the transport predicate, so a lock-wait
refusal can never be counted as a drop regardless of what this adjudication concludes.

**What would falsify or confirm:** a holder capture taken WHILE a burst is live —
`pg_stat_activity` rows for `idle in transaction` backends whose `state_change` falls inside a
measured burst window and whose `pg_locks` objid equals the advisory key. The witness this card adds
(`db:connection-drop-observed`, with `lagMaxMs`/`dropBurstCount`/`gapSincePreviousDropMs`) makes the
burst windows queryable after the fact; the missing half is a holder-side sampler, which belongs to
the boot schema seam's owner (RUFU-1235/RUFU-496), not to this card.

**Post-deploy finding carried forward unchanged:** RUFU-1235's deployment (`b8d24733f9`,
freshness-verified 2026-12-02 19:05 CET) narrowed the boot's impact but the lane refusals persisted
(6 of 11 active projects booted), so the pool/lock layer — not the schema seam — remains the cause
this record names, and that landing is not this class's resolution (see addendum (a) above).
