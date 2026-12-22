---
title: "A settings-only capacity read must not consume the engine-start budget"
date: 2026-12-22
category: reliability
problem_type: reliability
module: "@fusion/engine"
component: engine-start / startup-capacity-probe
tags:
  - engine-start
  - capacity-probe
  - startup-boundary
  - fallback
  - operator-visible-diagnostics
symptoms:
  - "Engine start timed out after 600000ms at stage startup-concurrency and repeated about every 11 minutes"
  - "One project had no engine for about two hours while its board still reported status active and runtimeEnabled true"
  - "The dashboard showed a generic disconnected or dashboard-only state instead of the awaited boundary"
root_cause: "ProjectEngineManager, ProjectManager, and the pre-existing HybridExecutor probe opened a project-scoped store and read getSettingsFast without a shared inner bound; a boot or settings read that never settled therefore consumed the outer 600 s attempt deadline"
resolution_type: product-fix
applies_when: "changing engine startup, project capacity resolution, startup store boot, or the project engine status banner"
---
<!--
FNXC:EngineStartBounds 2026-12-22-03:22:
This solution records the measured incident, the shared bounded probe, and the deliberate difference
between the manager and hybrid host defaults. The outer attempt deadline is not a substitute for a
bound on a settings-only read.
-->

## Measured incident

On 2026-12-05 the `stash` project (`proj_203869387892476c`) repeatedly recorded:

```text
Engine start for project proj_203869387892476c timed out after 600000ms at stage startup-concurrency
```

The attempts were about 11 minutes apart and the project had no engine for about two hours while its
board still reported `status: active` and `runtimeEnabled: true`. After an operator-engine restart the
same project took about 19 minutes and recorded one `start-failed` before coming up. The measurement
did not indicate PostgreSQL contention: `pg_locks` reported zero ungranted waits and the longest
transaction was 14 s. The singleton socket was acquired successfully while the start was still in
flight. The awaited settings read, not database lock contention, was the missing bound.

## Three siblings and the shared mechanism

| Host | Before | Now | Bound and fallback |
| --- | --- | --- | --- |
| `ProjectEngineManager` | The capacity probe awaited store boot, `getSettingsFast`, and shutdown inside the outer attempt deadline. | Uses `probeStartupCapacity` and records the boundary and hung/refused outcome on the manager status record. | Default 45,000 ms, clamped to the smaller engine-start attempt deadline; registry snapshot on expiry or refusal. |
| `ProjectManager` | The capacity probe had an unbounded await and a bare catch that recorded no useful failure. | Uses the same probe and preserves its registry snapshot fallback. | Default 45,000 ms; one warning names the project and the boundary or refusal. |
| `HybridExecutor` | Already had a private `settleWithin` probe with late-store cleanup. | Uses the shared probe and the shared `settleWithin` utility without changing its public source field or warning fragments. | Deliberately keeps 2,500 ms because it runs in the serial per-project loop covered by RUFU-322. |

The mechanism is shared; the numbers are not. `DEFAULT_ENGINE_START_TIMEOUT_MS` remains 600,000 ms,
`MIN_ENGINE_START_TIMEOUT_MS` remains 10,000 ms, and `ENGINE_START_STALL_WARN_MS` remains 90,000 ms.
The inner bound is clamped with `min(configuredProbeTimeout, engineStartTimeoutMs)` so it can never
extend the attempt. An expired inner probe does not mark the attempt abandoned and does not create
start backoff.

## Why the defaults differ

RUFU-1324 measured a legitimate boot schema pass holding the global boot lock for 7-22 s. A 45 s
manager bound is above that legitimate cold-boot shape and is only 7.5% of the 600 s attempt budget;
it avoids turning an ordinary contended boot into a stale-capacity fallback. The hybrid host has a
different serial startup constraint: its 2.5 s bound is part of RUFU-322's port-release and serial
per-project behavior. Raising it to the manager number would regress that constraint, while lowering
the manager number to 2.5 s would degrade capacity on legitimate contended boots. A future attempt to
unify the constants therefore has a regression test.

## Boundaries and late results

The closed boundary vocabulary is:

- `shared-store-settings`: a same-project external store's settings read did not settle.
- `store-boot`: `createTaskStoreForBackend` did not settle or refused the boot.
- `settings-read`: the opened store's `getSettingsFast` leg did not settle or refused.
- `store-shutdown`: the probe's shutdown leg did not settle or refused.

A live settings read wins and clears the degradation episode. A missing working directory returns the
registry snapshot without inventing a failure. A refusal and a timeout are distinct records; a timeout
names its millisecond bound. If the probe settles after the fallback was already taken, that late
success does not clear the episode or supply capacity to the current start. Its store is still shut
down exactly once, and a late rejection is consumed rather than becoming an unhandled rejection.

## Operator surface

The manager arm of `GET /api/engine/status` adds `capacityProbe.boundary` and
`capacityProbe.timedOut` additively and remains unmasked by liveness. The manager-free arm is
unchanged. The project banner renders the existing failed-attempt count and next attempt time, plus
one capacity-probe line naming the boundary and whether it hung or refused. The connected early return
is unchanged, so no empty banner shell is introduced on desktop or mobile. The copy is registered in
all seven locale catalogs.

## Verification

The targeted fake-timer cases cover a never-settling boot, no start failure or backoff, late store
shutdown, a clamp smaller than the probe bound, a hanging shared external store, and the intentional
45 s versus 2.5 s host defaults. The symptom test was also falsified by temporarily disabling the
inner bound: it went red, the mutation was reverted, and the same test went green again.

Impacted engine, dashboard, and i18n tests, lint, changed-only tests (which include the merge gate
suite), typecheck, build, and boot smoke all passed. The official `pnpm verify:fast` run stopped at
a pre-existing strict lifecycle-column census rise in `assigned-agent-lane-down.ts` (`0 -> 2`); the
same two guard literals were measured at the task base commit, at HEAD, and on `main`, with an empty
diff against the base, so this change neither caused nor hides that debt. The remaining `verify:fast`
steps were each then run individually and passed: the CLI build, the dist migration-assets check, the
built-artifact guard over `@runfusion/fusion`, and the boot smoke. The unrelated census debt remains
a follow-up rather than being hidden by this change.
