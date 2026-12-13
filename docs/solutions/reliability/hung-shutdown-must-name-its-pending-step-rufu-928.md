---
title: "A hung shutdown must name its own pending step, with no debug flag set in advance"
date: 2026-11-23
category: reliability
problem_type: reliability
module: "@fusion/core"
component: process-shutdown
task: RUFU-928
tags:
  - shutdown
  - sigterm
  - supervisor
  - process-supervision
  - observability
applies_when:
  - "Fusion needs a bounded teardown for a process that owns children or shared backends"
  - "A shutdown hang has to be diagnosed after the fact, from files left on disk"
  - "A supervisor escalates SIGTERM to SIGKILL and the record of what hung must survive it"
---

# The hung shutdown that could not say what it was waiting for

## The failure

Three production shutdowns on 2026-11-10 exceeded their graceful window and needed `SIGKILL`:

| Measured outage | Process |
| --- | --- |
| 22 min | `fn dashboard` |
| >150 s | `fn serve` |
| >90 s | `fn dashboard` |

None of the three could say **which step was still running**. The operator was left with a systemd log
line reading `Shutdown timeout, forcing exit` and nothing else. The one diagnostic that could answer the
question — the pending-step census — was reachable only through `FUSION_DEBUG_SHUTDOWN`, a flag that has
to be set **before** the hang you are trying to diagnose. On a hang, that is never.

## The invariant

**A shutdown that gives up must name what it gave up on, unconditionally.** A diagnostic gated on a debug
flag is not a diagnostic, because the condition it describes is exactly the condition under which nobody
thought to set it. The failure is therefore only fixed if there is no gate to set and no flag to remember.

Four properties carry that:

1. **One global ceiling, not a per-step budget.** A per-step timeout bounds one step and leaves the
   sequence as a whole unbounded: eight steps at 2 s each still permit a 16 s teardown. The global ceiling
   is what the supervisor's escalation must fit inside. Per-step budgets are kept, but they are clamped to
   what the ceiling has left, so the two bounds can never add up past the ceiling.
2. **A durable append-only journal, not a log line.** `SIGKILL` gives the process no turn at all, so
   anything written at exit time is lost. The ceiling record is written synchronously, immediately before
   the process leaves. `SIGKILL` can destroy the process; it cannot destroy the record.
3. **The ceiling must also cover a step that finishes late.** A step that settles in 30 s under a 2 s
   budget releases its own bound and the shutdown proceeds normally — the ceiling must still be armed for
   the *rest* of the sequence, and must not be re-armed per step or it becomes two authorities racing.
4. **A supervisor that escalates must not destroy the only evidence of what hung.** The kill grace must be
   strictly greater than the child's own ceiling, so the child always records its own ceiling first.

## The two sets are different questions

The ceiling record splits unfinished work into `pendingSteps` and `abandonedSteps`, and they must not be
merged:

- **`pendingSteps`** — started, never seen to finish. These are still *running* somewhere.
- **`abandonedSteps`** — never started, because the ceiling was already spent. Nothing is running for them.

Merged, they answer neither question. The useful follow-up is "what is still running", and only the first
set says it.

A step that exceeded its own budget also does **not** abort the sequence. `engineManager.stopAll` hanging
is precisely the reason engines outlive their shared PostgreSQL backend, so skipping every later step would
make that leak worse. Later steps still run inside what the ceiling has left.

## What a census probe may be

The handle/session/heap census is taken at the ceiling, which is the last synchronous moment a process
has. A probe is therefore only admissible if it is a **synchronous counter**. `CentralCore.getLiveRunningAgentCounts()`
is `async` and DB-backed; awaiting it on the ceiling path is unreachable by construction and is exactly the
mistake this would be. A probe that throws, or returns a non-number, becomes `null` — never a propagated
error and never a `NaN` field.

## Why the journal is not a run-audit row

Run-audit is buffered one level below its seam (RUFU-453): an accepted emit may still be sitting in a
25 ms coalescing window. The shutdown journal's whole contract is that a `SIGKILL` cannot erase the record
of a SIGTERM-time failure, so the journal is the authoritative artifact and the run-audit row
(`runtime:shutdown-ceiling-engaged`) is best-effort. It is also deliberately **outside** the curated
delivery-pipeline catalogue: a ceiling is a process-lifecycle event, not a delivery-pipeline event, and
adding it there would lock its key set against a table it does not belong to.

## Ownership is not a timeout problem

A teardown ordering bug is **not** fixable by lowering a timeout. The embedded PostgreSQL backend is shared
by several engines; stopping it while an engine still holds a handle leaves that engine unstopable. The fix
for that is ownership, tracked separately (RUFU-929). RUFU-928 bounds the **wait** on the stop — it changes
no ownership decision and no stop mode, and `stopMode` stays operator-chosen, because an unowned stop mode
is what lets the backend outlive the engines.

## The restart path must stay reachable

A shutdown ceiling that fires on a restart request must keep the restart working: the exit code is read at
ceiling time rather than hardcoded, so a restart exit code, a non-retryable exit code, and the respawn
paths all survive the ceiling engaging. Two shutdown authorities in one process is the shape that breaks
this — the old local watchdog is replaced, not left running beside the new one.

## Where it lives

| Concern | Location |
| --- | --- |
| Orchestrator | `packages/core/src/process/bounded-shutdown.ts` |
| Budget knobs and ordering invariant | `packages/core/src/process/shutdown-budget.ts` |
| Durable journal | `packages/core/src/process/shutdown-journal.ts` |
| Supervisor escalation | `packages/cli/src/commands/dashboard.ts`, `scripts/docker-entrypoint.sh` |
| Operator record | `<rootDir>/.fusion/logs/shutdown-journal.jsonl` |

The journal is byte-capped and line-capped **from the bytes actually on disk**, not from an assumed
initial length, so a restart loop cannot grow it without bound. It never throws: an unwritable target is
counted as a write failure and the teardown continues.

## Verification that actually proves it

Unit tests over injected budgets are not sufficient, because the failure is about whether **real elapsed
time** and **real process death** line up. The symptom fixtures spawn a real child, install a handler that
starts a teardown which never completes, send a real `SIGTERM`, and assert on real elapsed ms:

- a handler that never completes is force-exited at most `budgetMs + 150 ms`, and the journal names the
  pending step and the launch shape (the 22-minute case);
- a handler awaiting a late-resolved promise that resolves *after* the ceiling exits in ≤ `budgetMs + 150 ms`
  (the >150 s case);
- an in-process supervisor and a shell supervisor each escalate within their configured grace and leave
  their journal line naming the pid, cause, and kill decision (the >90 s case).

## Changeset

`.changeset/rufu-928-bounded-shutdown.md` — `patch`, category `fix`, with the `summary` / `category` /
`dev` labeled body. The dashboard, `fn serve`, and `fn daemon` shutdown paths now end at a 10 s ceiling by
default and record what was still pending; `FUSION_SHUTDOWN_BUDGET_MS` and
`FUSION_SHUTDOWN_KILL_GRACE_MS` widen the pair, with `killGraceMs` derived as `max(configured, budgetMs + 2000)`
when a written value squeezes it.
