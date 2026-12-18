---
title: "A project whose engine never started looked connected: the start failure now has a durable carrier both processes can read"
date: 2026-12-18
category: reliability
problem_type: reliability
module: "@fusion/engine / @fusion/dashboard / @fusion/core"
component: project-engine-manager / engine status payload / operator notice
tags:
  - engine-start
  - start-failure
  - central-table
  - cross-process-visibility
  - operator-notice
  - liveness-precedence
symptoms:
  - "`GET /api/engine/status` answers `connected: true` for a project whose engine.start() aborted"
  - "EngineStatusBanner renders nothing while the project has no scheduling and no heartbeats"
  - "`fn project info` prints `Status: active` over the same outage"
  - "the only evidence of the failure is a warn line in the engine process's journal"
root_cause: "the failure record (`lastStartFailures`) lived only in the memory of the process that attempted the start; the board process (`fn dashboard --no-engine`) had no channel to it, and `lanesRunning` is derived from task rows whose very presence (`merging` / `merging-pr` leftovers) could abort the start - so the outage evidence answered `connected: true`"
resolution_type: product-fix
applies_when: "changing the engine status payload, the start-attempt machinery in ProjectEngineManager, or any surface that reads engine liveness"
---

## The shape (RUFU-1268, carved out of RUFU-1004)

RUFU-1004 fixed the crash (a startup sweep writing through a frozen shared task row aborted
`engine.start()`); this card fixes the blindness that let the outage hide, and both mechanisms it
measured are still standing in the sibling doc:

1. `lastStartFailures` was an in-memory map in the engine process. The board runs as a separate
   process, so a start failure was unreachable from that surface by construction - not stale, not
   lagging, unrepresentable.
2. `lanesRunning` is derived from task rows via `runningAgentTaskHoldReasons`, whose
   `review-merge-lane` arm fires on exactly `status in {merging, merging-pr}`. The leftover row
   that caused the outage is also what made the status read answer `connected: true`, and
   `EngineStatusBanner` returns `null` for a connected project - the outage evidence hid itself.

## The resolution

**A durable carrier in the shared central database, not a widened field.** A new central table
`central.project_engine_start_failure` (migration `0106`, one row per project, `project_id`
PRIMARY KEY with `ON DELETE CASCADE` to `central.projects`) carries the last recorded start
failure: `failed_at`, `first_failed_at`, `updated_at` (text ISO-8601), `stage`, `message` (bounded
to 500 code points at the write seam), `timed_out`, `failure_count`, `host`, `pid`. The shape
mirrors `project_health`: the central PostgreSQL database is the one store both processes already
read and write, the FK gives deletion cleanup for free, and a task-row carrier was a named refusal
condition. `ProjectEngineManager.recordStartFailure` - the single choke point - mirrors the
in-memory record to the table as a `void` best-effort side effect; the first successful start and
an intentional pause both clear it. `EngineAlreadyRunningError` records nothing, which is the
invariant that keeps a live engine from ever being reported dead.

**Precedence, not a second opinion.** A new dashboard helper
(`engine-status-start-failure.ts`) owns the ladder both status arms pass their payload through:
a held handle, a live singleton, or an in-flight attempt keeps its verdict and gains the failure
as context; otherwise a recorded failure forces `connected: false`, `reason: "start-failed"`, and
removes the lane-derived liveness claim; an absent record returns the payload byte-identical. The
manager arm additionally falls its `failure` read back to the durable row, so a board that watched
a DIFFERENT engine process fail still says so. `runningAgentTaskHoldReasons` - a capacity
authority - is read-only here; the demotion happens on the dashboard's derived `lanesRunning`
term, never on the predicate.

**Existing channels only.** One bounded run-audit row per distinct `(projectId, failedAt)` per
process (`project:engine-start-failed`, ids/counts/fixed enums only, prose excluded, outside the
curated delivery-pipeline catalogue - prose in `docs/run-audit.md`) plus one Mailbox item per UTC
day via the idempotent `sendMessageOnce` seam with a deterministic daily key, modeled on the
RUFU-462 heap-ceiling notice. No wedge descriptor and no reuse of the generic `terminal-failed`
key (RUFU-485 / RUFU-288 record what that costs). `fn project info` prints one `Engine start
failure` line from the same record when present.

## The honest case stays honest

No record means today's behavior byte-for-byte: idle, paused, dashboard-only, and
externally-owned projects are silent, page no one, and render no banner. An unreadable central
read answers `null` and falls back to the pre-existing ladder - absence of evidence is never a
claim, in either direction. Every new seam (write, read, notice, audit) is best-effort and
swallowed; hostile sinks and never-settling writes are covered by tests.

## What is deliberately not fixed here

Stale `agent_runs` rows reading `active` for a never-started project still have no reclaimer,
because `SelfHealingManager.recoverStaleHeartbeatRuns()` runs inside a started engine; a reaper
that runs where no engine exists first needs a lifecycle answer about who may close runs owned by
a live engine elsewhere. What this card changes for that fact: the stale count can no longer be
used to claim liveness while a failure is recorded.
