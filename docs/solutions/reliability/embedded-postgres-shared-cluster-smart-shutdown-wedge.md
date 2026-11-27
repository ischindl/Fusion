---
title: "An exiting process stopped an embedded cluster a live process still held"
date: 2026-11-24
category: reliability
problem_type: reliability
module: "@fusion/core"
component: postgres / embedded-cluster-lifecycle
tags:
  - embedded-postgres
  - shutdown
  - smart-shutdown
  - pg_stat_activity
  - 57P03
  - shared-data-directory
  - ownership-claim
  - process-supervisor
  - watchdog
  - rufu-929
symptoms:
  - "every new database connection fails with `FATAL: the database system is shutting down` for hours and never recovers"
  - "`postmaster.pid` status field reads `stopping` with a modification time hours in the past"
  - "the board is unreadable, `/api/health` is degraded, and the run-audit sink has spilled, all at once"
  - "one process log shows `ready to accept connections`, `shutting down`, `shut down`, `was shut down`, `ready to accept connections` inside a third of a second"
  - "a SIGTERMed dashboard is still writing to the shared cluster many minutes after its successor finished booting"
applies_when:
  - "two Fusion processes can reach one embedded PostgreSQL data directory (a restart that overlaps, a supervisor, a watchdog, a one-shot CLI, a capacity probe)"
  - "a teardown is deciding whether to signal a postmaster it did spawn"
  - "an embedded cluster's shutdown wait is unbounded, or its refusal class is being mistaken for a startup retry"
---

## What happened, in the order the clocks recorded it

A watchdog decided the production board was unhealthy and sent SIGTERM to the dashboard. The board did not
die: teardown continued, and 22 minutes after the signal the process finally reached embedded-postgres
`stop()`. By then its successor had long since booted and opened its pooled backends. The old process
therefore signalled a shared postmaster whose only remaining clients belonged to the **surviving** dashboard.

PostgreSQL's chosen shutdown class was **smart**. Smart shutdown waits for every client backend to leave on its
own. Those backends belonged to a healthy process that had no idea it was being asked to leave and never did,
so the shutdown never completed. `postmaster.pid` status became `stopping` (file mtime 2026-11-10 06:35:03)
and stayed there for 4 h 28 m. Every connection attempt in that window was refused with
`FATAL: the database system is shutting down` — 47 209 occurrences in 2 h 40 m of log — the run-audit sink
spilled, `/api/health` degraded, and both operator safety nets were blind because both read the same database.

The same defect at a faster clock needs no outage to show itself. One ordinary boot logged:

```
ready to accept connections   11:03:39.529
shutting down                 11:03:39.826
shut down                     11:03:39.838
was shut down                 11:03:39.871
ready to accept connections   11:03:39.876
```

Two concurrent startup-factory runs started and stopped one postmaster within 350 ms. The outage above is
simply the case where nobody restarted the cluster in time.

## The guard that existed was reasoning about the wrong axis

The protection against this was real and had a name: *do not let embedded-postgres stop a process it never
started*, expressed as an early return on `ownsProcess`. It is a correct rule and it stayed. It is also
decidedly not enough, and the reason is a single fact about the mechanism:

> `pg_ctl stop` and `postmaster.pid` both resolve their target **through the shared data directory**.

A boolean about which process called `spawn` cannot see who is *connected*. `ownsProcess: true` and
`ownsProcess: false` are the two ends of the failure pair, and the guard only answers one of them:

| `ownsProcess` | Live clients held by another process | Old answer | Damage |
| --- | --- | --- | --- |
| `true` | yes | signal it | **the 4 h 28 m blackout** — a smart shutdown waiting forever on a survivor's backends |
| `false` | no | leave it | a postmaster nobody stops; recovered by the next boot's probe |

So the outage row is not "a joiner stopped a cluster". It is "an owner stopped a cluster *somebody else was
still using*", and no flag about process ancestry can distinguish that from a normal shutdown.

Two smaller facts made it worse. The shutdown hook is registered during `start()` with
`process.once("SIGTERM"/"SIGINT"/"beforeExit")`, so it runs **before** any of the application's own teardown
handlers — which means this process's own pooled backends are still open at the moment the stop decides, and
any client census would count them as foreign users. And nothing serialized concurrent boot/teardown sequences
against one data directory, which is the flap: the transient capacity probes boot a scoped store and shut it
down a few hundred milliseconds later, sometimes twice in one tick.

## The rule that replaced it

One pure function over two measurements, and its default answer is "issue no signal":

```
mode === never            -> no signal
!ownsProcess              -> no signal        (necessary condition, still first)
claim not mine            -> no signal / detach-leave-running
cluster shutting down     -> no signal        (a signal is already in flight; a second one corrupts PGDATA)
cluster unreachable       -> stop fast        (nothing is listening: that IS proof of zero clients)
peer census live          -> no signal        (two teardowns deciding at once is the flap's shape)
foreign clients > 0       -> detach-leave-running   <-- the outage row
otherwise                 -> stop FAST (or immediate, only if the operator pinned it)
```

Three things make it work rather than merely read well:

1. **The evidence comes from PostgreSQL, not from Fusion's bookkeeping.** `pg_stat_activity` reports every
   client backend attached to the postmaster regardless of which OS process opened it, and it must be counted
   **cluster-wide across every database** — a smart shutdown waits on clients in all databases, so a
   `current_database()` filter under-counts exactly the outage shape. The read rides its own `max: 1` session
   with a connect timeout and a server-side statement timeout, because a census that rides the runtime pool is
   blind exactly when it matters.
2. **Quiesce before measuring.** The lifecycle is handed a client-quiescer seam by `startup-factory.ts`, which
   closes this process's own pools first. Without it, every honest shutdown declines itself, because the
   census cannot tell "my pool" from "your session" — those are the same rows.
3. **Other probes are subtracted.** The census session carries its own `application_name`
   (`fusion-cluster-census`), outside the closed role set the metrics sampler parses, and the query excludes
   *both* its own backend (`pid <> pg_backend_pid()`) *and* every other process's probe by name. Skip the
   sibling exclusion and two concurrent censuses each wait forever on the other — the outage reproduced at the
   scale of one query.
4. **"We could not look" is never "nobody is there."** `cluster unreachable -> stop fast` above is the only row
   where an absent read authorises a signal, so the class feeding it must mean *nothing is listening* and
   nothing weaker. `ECONNREFUSED` and a missing socket file say that. A connect timeout, a reset mid-flight, a
   permission denial (`EACCES` names a socket that exists), or a routing refusal say only *this probe got no
   answer*, which on a host sick enough to stall a loopback connect is exactly what a cluster with fourteen
   live backends looks like from outside. Those classify as `unknown` and decide as no signal. Collapsing them
   into `unreachable` is the same wrong-axis mistake one level down: it would deliver the fast shutdown this
   card exists to refuse, through a timing hole instead of a logic one.

## Smart mode is what made the wait unbounded, and it was nobody's decision

The module header documented `stop()` as stopping postgres "via SIGINT (pg_ctl semantics)", which reads like a
fact of nature. It is a library default: `embedded-postgres`'s `stop()` issues `process.kill(pid, "SIGINT")`,
and SIGINT is PostgreSQL's **smart** class. Smart means "wait for every client to leave on its own", which is
unbounded by construction. Nobody selected it; the wait was inherited.

The replacement names the mode at the call site: fast (SIGTERM) terminates client connections instead of
awaiting their exit. Smart is not offered by any path and a test asserts its signal is never delivered.
Immediate (SIGQUIT) is reachable only by an explicit operator pin, is a dirty shutdown requiring crash recovery
of the WAL, and — the part worth stating twice — is **never** chosen because a fast stop is taking long: a slow
fast-stop is evidence something is still using the cluster, which is the reason *not* to signal harder. A stop
that leaves the postmaster alive reports `postmaster-alive` and delivers no second signal.

`57P03` deserves its own warning. SQLSTATE `cannot_connect_now` covers `the database system is starting up`,
`... is in recovery mode`, **and** `... is shutting down`. The pre-existing predicate `isClusterStartingUpError`
returns true for all three, which is harmless for a readiness wait and fatal for a stop decision: a cluster that
is shutting down is already shutting down. The discriminator is therefore the **message text**, not the
SQLSTATE, and the two classes are separate reach states (`starting-up` refuses a signal; `shutting-down` refuses
a *second* signal).

## Where the durable state lives, and where it must not

The ownership claim is a JSON record written **beside** the data directory, never inside it. Two readers must
keep seeing an untouched `PGDATA`: `isDataDirInitialized()`, which decides whether to run `initdb` from the
presence of `PG_VERSION`, and PostgreSQL's own startup reclaim of a stale `postmaster.pid`. A file in PGDATA
would also ride along with `pg_basebackup` as if it were cluster state, which it is not — it is process state
with a lifetime shorter than one boot.

- **Create is an exclusive `wx`**, never a read-modify-write: a concurrent loser gets `EEXIST` rather than a
  half-merged view of a file it did not write.
- **Takeover needs one of exactly two proofs**: the recorded holder is *provably* dead, or the recorded
  postmaster generation (pid + its own start time) is provably not the generation on disk now. `EPERM` from the
  signal-0 probe means alive-but-foreign; any other errno means nothing at all and forbids takeover just as
  firmly. Collapsing "unknown" into "dead" is how a reclaim steals a claim from a healthy owner.
- **Release is token-fenced**: an exiting process can never delete a claim a newer boot wrote after it decided
  to stop.
- **A refused claim does not fail the boot.** The process has physically started a postmaster; no file can undo
  that, and refusing to boot over a stale record would convert a bookkeeping conflict into an outage. What the
  refusal changes is the stop decision: no claim, no entitlement to signal. Boot through, decline to signal.

The crash/kill path — SIGKILL, power loss, nothing runs `stop()` — is the case a durable record is most likely
to poison, and it is bounded by the same probe: a claim naming a dead pid is reclaimed by the next boot, which
**joins the postmaster still running instead of starting a second one**, and issues no signal doing it.

## The transferable rule

> **Ownership of a shared resource is not a fact about who created it. It is a fact about who is still using
> it, and the authority that knows that is the resource itself.**

When a teardown is about to make an irreversible change to something reachable through a shared path — a data
directory, a socket, a lock file, a port — a flag recording who *started* it cannot answer who is *holding* it.
Ask the resource (here: `pg_stat_activity`), and when the resource cannot answer, the default must be the
action that is recoverable: leave it running and say so in a greppable line, rather than act on an assumption
that happens to be right most of the time.

Two corollaries that kept this card honest:

- **An unbounded wait on the exit path is a defect on its own**, independent of who caused it. The fix was
  never "wait longer" or "wait less" — it was "wait for a class of event that terminates".
- **Every refusal needs a surface.** 47 209 refused connections and zero audit rows is a system that could
  describe its own failure only as an aggregate. One row with a fixed `reason` enum per refusal is what made
  both the incident and its fix countable.

## Verification constraints this fix had to respect

The PG test lane runs **one** postmaster per port for the whole lane, isolated by `CREATE DATABASE` /
`DROP DATABASE ... WITH (FORCE)` only. That forbids the obvious test:

- A real smart shutdown against it **is** the outage — it would raise the same `57P03` refusal at every
  concurrent test and, the moment the held backend released, take the rest of the lane down. So the
  `shutting-down` class is proven with faithful synthesized error fixtures, and the census leg is read-only
  over `pg_stat_activity` plus its own sessions.
- Because the lane's cluster is shared, `pg_stat_activity` also reports every concurrent worker's backends, so
  real-server assertions are **presence and lower bounds** (`>=`), never exact totals.
- Every decision-path assertion is made at an injected recording stop-delivery seam, so a regressed
  implementation cannot reach a real postmaster either. The flap and crash-orphan legs use the mocked
  lifecycle constructor over a temp data directory.
