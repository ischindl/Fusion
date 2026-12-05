---
title: "Heartbeat lane lost its only release lever: AgentStore built without a TaskStore mount"
date: "2026-11-20"
category: integration-issues
module: "packages/cli dashboard composition root + packages/core AgentStore + packages/engine agent-heartbeat"
problem_type: integration_issue
component: tooling
symptoms:
  - "fn_task_handoff_to_workflow_executor returns the raw tool_error {\"text\":\"TaskStore not configured for task-handoff operations\"}"
  - "An executor-class card bound to a durable heartbeat session sits in ready_todo for days with zero execution log entries"
  - "Auto-claim logs 'Auto-claim scan failed for <agent>: TaskStore not configured for task-claim operations' instead of claiming backlog"
  - "Repeated heartbeat ticks press the same lever and nothing about the card changes"
root_cause: configuration_error
resolution_type: code_fix
severity: high
last_updated: "2026-11-20"
related_components:
  - engine
  - cli
  - core
tags:
  - agent-store
  - task-store
  - composition-root
  - heartbeat
  - durable-executor-handoff
  - fn-9474
  - regression
---

## Symptom

On 2026-10-10 the heartbeat lane of a durable engineer agent (agent-5683bf15) pressed its only
documented release lever twice and got an infrastructure error both times. Card `RUFU-366`'s agent
log recorded:

```
[2026-10-10T18:34:58Z] tool_error fn_task_handoff_to_workflow_executor
[2026-10-10T18:49:26.459Z] tool_error fn_task_handoff_to_workflow_executor — {"text":"TaskStore not configured for task-handoff operations"}
```

The card satisfied every handoff precondition the tool documents — `column=todo`, `status=queued`,
no pause, no checkout, no active session — so this was not a card-state refusal. The card had no
other path to execution: the heartbeat procedure forbids the heartbeat lane from implementing
executor-class work, and admission cannot take a card whose ownership the heartbeat lane still
holds. It sat in `ready_todo` without a single execution log entry since 2026-09-27.

The same defect had a silent second half: auto-claim calls `claimTaskForAgent` inside a `try/catch`,
so the missing mount degraded to one warning line, `Auto-claim scan failed for <agent>: TaskStore not
configured for task-claim operations`, and the lane simply never claimed anything.

## Root cause

`AgentStore` accepts its `TaskStore` **only in its constructor** (`AgentStoreOptions.taskStore`). No
setter exists, and none may be added: every task-ownership operation on that store is guarded by a
mount check that throws rather than guessing at a store it was never given —
`handoffTaskToWorkflowExecutor`, `claimTaskForAgent`, `checkoutTask`, `releaseTask`,
`forceReleaseTask`, and `getCheckedOutBy`.

A composition root therefore has exactly one chance to be correct, and the one that broke built the
process-long store as `new AgentStore({ rootDir, asyncLayer })` and passed that same instance to
`HeartbeatMonitor` as its `agentStore`. The monitor received its own `taskStore`, so nothing looked
obviously unwired at the call site: the failure was one object deeper, inside a store the heartbeat
lane could not repair. That is why the symptom reads as "the tool is broken" rather than "this
process is misconfigured".

The measured drift worth recording: the UI-only (`--no-engine`) `HeartbeatMonitor` composition named
in the original spec had by then been removed by the `FNXC:HeartbeatOwnership 2026-11-11-00:07`
process-split rollback — an `--no-engine` host owns no agent runtime at all, which
`packages/cli/src/commands/__tests__/dashboard-supervise.test.ts` pins. The surviving dashboard
composition root still builds the process `AgentStore` that the runtime hands to the monitor, so the
invariant moved rather than disappeared.

## Fix

1. **Mount it correctly at the root.** `packages/cli/src/commands/dashboard.ts` now builds the
   process store through an exported factory, `createDashboardAgentStore({ rootDir, asyncLayer,
   taskStore })`, and the call site passes `taskStore: store`. `store.init()` completes one line
   earlier, so the ordering is safe. Deliberately deferred parity: `claimStore`/`nodeId` (the
   cross-node checkout mutex) are still not mounted on this root; that parity is separate work.
2. **Fail loudly at the boundary.** `AgentStore` gained a null-safe diagnostic getter
   `taskStoreConfigured` (a capability read, never a lifecycle authority — there is still no
   setter). `HeartbeatMonitor.start()` warns once when it was handed a task-capable `taskStore` but
   an `AgentStore` constructed without one, naming the composition root as the owner of the repair.
3. **Answer fairly at the tool surface.** The handoff tool catches the mount-guard throws
   (`TaskStore not configured for task-handoff operations`, `TaskStore handoff requires PostgreSQL
   persistence`) and returns a structured tool error — `isError` plus outcome
   `infrastructure_unavailable` — that says the host is misconfigured and that retrying cannot help.
   The tick completes instead of dying. Any other throw keeps its previous loud behavior, and
   `AgentStore`'s own guard still throws, because self-healing and the scheduler reason about
   exceptions differently than a tool boundary does.
4. **Make a state refusal read as guidance.** `already_released` now states that the lane no longer
   owns the card and that admission decides its next step, and `assigned_to_other` says the release
   belongs to the other owner. Neither reads as "call me again", because re-pressing a released
   lever is a dueling claim.
5. **Keep the auto-claim failure distinguishable.** The auto-claim `catch` classifies the message
   through the same shared predicate, so a missing mount is named as a composition error and every
   other scan error keeps its exact prior warning shape. Meaningful failures stay audible; the
   guard was never silenced into "no candidates".

No run-audit event was added — the curated catalogue is locked table-for-table by
`run-audit-catalogue.test.ts`. Cleaning a stale `agent.taskId` link after an `already_released`
answer remains the job of the self-healing sweep `recoverDriftedAgentTaskLinks` (registered as
`recover-drifted-agent-task-links` in startup recovery and maintenance batch 1), which decides with
`evaluateParkedAgentTaskLink` and clears the mirror through `syncExecutionTaskLink(agent.id,
undefined)` — not of the tool: a second deletion path inside the tool would be a competing writer.
Its sibling `recoverUnavailableQueuedAgentOwnership` is the sweep that *calls* the handoff for an
unavailable queued owner, which is why the two names must not be conflated (the original spec's
`reconcileDriftedDurableAgentTaskLink` names no code that exists).

## How it is tested

- `packages/engine/src/__tests__/heartbeat-executor.test.ts`, `describe("durable executor handoff
  tool")`: a store whose `handoffTaskToWorkflowExecutor` rejects with the exact mount sentence must
  produce a structured `isError` result naming the composition cause while `executeHeartbeat` still
  returns `status: "completed"` — the symptom gate, because the original condition no longer reaches
  the surface as a raw `tool_error`. A second test asserts the `already_released` text announces
  finished ownership plus admission as the next actor and contains no "try again". Two more tests
  pin the startup warning in both directions (unmounted warns, mounted stays silent).
- `packages/cli/src/commands/__tests__/dashboard-supervise.test.ts`: the composition-root invariant.
  It asserts the root builds through `createDashboardAgentStore` with `taskStore: store`, and that a
  real `AgentStore` built by that factory reports `taskStoreConfigured === true` and reaches the
  *PostgreSQL persistence* guard instead of the mount guard — proof the mount took, one guard deeper.
- Re-run untouched as regression witnesses and green: the two engine sweeps that own the adjacent
  ownership seams (`self-healing-agent-link-drift.test.ts`, `agent-task-read-tools.test.ts`), and the
  heartbeat tool-surface inventory inside `heartbeat-executor.test.ts` (exact tool count and name
  list), which this fix deliberately did not change.
- `packages/core/src/__tests__/agent-store-routing-policy.test.ts` — the handoff-reason vocabulary
  this fix must not disturb — is likewise untouched, and 40 of its 45 cases pass. Its five
  PostgreSQL-gated `durable executor handoff > recovers the exact executor instance inside <shape>`
  cases fail on a PG-reachable host and are not this card's: the test file and every code path they
  exercise are byte-identical to the base, this card's only `@fusion/core` delta is a 17-line
  additive diagnostic getter, the file is in neither core gate-selection list, and the same five
  failures were reproduced on the pre-change base during Step 3 of this card.

## Related

- `docs/architecture.md` — "Durable executor handoff (FN-9474)" carries the composition-root
  invariant in the lifecycle section.
- `docs/agents.md` — "Default Procedure: Bound-Task Scope Discipline" documents what each handoff
  answer means for the lane's next action.
- `docs/solutions/integration-issues/engine-already-running-is-not-no-engine.md` — when a UI-only
  host owns an engine or an agent runtime at all.
