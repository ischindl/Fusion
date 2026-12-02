---
category: test-failures
module: testing
problem_type: lane-misrouting-masquerading-as-flakiness
applies_when: A quarantined or flaky test file reaches PostgreSQL but its filename does not say so, or a quarantine about to expire names a database-backed suite.
tags: [postgresql, vitest, quarantine, deletion-ratchet, test-naming, rufu-869]
---

# A PostgreSQL suite under a plain filename gets deleted as a flake

A file that opens a PostgreSQL connection under a name that does not declare it is not an unreliable
test. It is a test sitting in a lane that never gives it a database. The tree had no way to tell those
two states apart, so the second one was recorded as the first, and the flaky-test deletion ratchet then
scheduled real coverage for destruction.

This is the mechanism, the measurements that pinned it, and the four surfaces that now refuse the shape.

## The mechanism

Quarantine in this repository is a whole-file decision recorded in two places at once: a row in
`scripts/lib/test-quarantine.json` and a per-file `exclude` entry in that package's
`packages/<pkg>/vitest.config.ts`. `scripts/check-quarantine-ledger.mjs` enforces that pair and prints
each row's deletion deadline as `quarantinedAt + 14d`. Whoever touches the suite next deletes the file.

Every step above keys on the **file**, never on the hook inside it. So a file that mixes a database-free
suite with a PostgreSQL suite has exactly one automated fate once its database half misbehaves: the whole
file goes, assertions and all. Nothing in the tree recorded which lane a file belonged to, and the
filename was the only available statement. It was silent.

## The reproduction the register already held

Register record 17 of
[suite-only-flakes-observed-register.md](suite-only-flakes-observed-register.md) booked
`packages/engine/src/__tests__/agent-activity-writers.test.ts` as an assertion flake on 2026-09-29, after
a second sighting, with a deletion deadline of 2026-10-13.

What that file actually contained was two suites. Six cases ran against `mockInMemoryStore`. Five cases
ran inside a `pgDescribe` block that opens a real database. The recorded failing case,
`engine agent activity durable writer > persists a terminal graph gate through the production TaskStore
outbox facade`, is a `pgDescribe` case, so it cannot execute without a database at all.

The reported symptom for the same shape on a host without a reachable PostgreSQL server is a file-level
connection failure while the assertions are intact - a `PostgresError: password authentication failed`
thrown from the connection attempt inside the `beforeAll` hook Vitest registers for the file. That is a
lane verdict, not a test failure, and it was entered as a test failure.

RUFU-956 later rescued the row on 2026-11-14 and recorded the honest half-measurement: the 6 mocked cases
pass under load, and the 5 database cases were **unobservable** on that host because `pnpm pg:test:status`
reported `admin-ddl-denied`, so `pgDescribe` skipped them. It also named this card's subject and declined
to act on it, because renaming would have changed no engine lane while drifting record 17 off its
documented case.

## What a green run does not prove here

The PG lane on a host whose server demands a password **skips everything and still exits 0**. RUFU-601
measured exactly that against the core gate: with the default configured URL the lane reported all 13
cases skipped and a zero exit code, and nothing in the tracked tree asserts the lane executed.

So a passing PostgreSQL lane is not evidence that the database ran, and a skipped file is not evidence
that it is broken. Both states look like success in a summary line. Any claim about a PostgreSQL suite
must state which of the three states it measured: executed, skipped for want of a database, or refused by
provisioning.

## What now refuses the shape

1. **`scripts/check-pg-test-naming.mjs`**, inside the blocking `test:gate:static` chain, refuses a test
   file that reaches PostgreSQL under a non-PostgreSQL-bearing filename. Detection runs over masked
   source - comments, regex-literal bodies, and string and template text are blanked - so the two
   meta-tests that name `pg-test-harness` and `pgDescribe` as *prohibited text* are not flagged. Three
   paths are consulted: a `postgres` or `drizzle-orm/postgres-js` module specifier, any
   `pg-test-harness` specifier spelling including the `@fusion/test-utils` alias, and identifier use of
   the harness API in code position, which is the only path that catches a plugin's own re-export.
2. **`mis-scheduled-pg`** in `scripts/check-quarantine-ledger.mjs` `findLockstepViolations`: a
   quarantined path that is not PostgreSQL-bearing while its content says it is, reported with the suffix
   as the remedy and the ledger row as the consequence. It reads PostgreSQL evidence through the same
   library the gate validator uses, so a quarantine decision and a merge decision cannot disagree.
3. **The shrink-only allowlist** `scripts/lib/pg-test-naming-allowlist.json` carries the 154 pre-existing
   files with dated reasons and a stated remedy. The validator reports an entry whose file stopped
   violating, or stopped existing, as a violation of its own kind, so the list cannot absorb new work and
   cannot silently keep a paid-off debt. Splitting the motivating file retired its own entry on the
   commit that split it.
4. **The fixture suites** carry the reproduction as an automated test rather than a manual lane run:
   the same content is refused under the plain name and clears under the suffix, on the seam and once on
   the real CLI over a throwaway git repo.

## The one false claim worth recording

The natural remedy looks like "route `.pg.test.ts` out of the default lane". **No engine lane selects by
that suffix.** `engine-default` discovers every engine test file by the `.test.ts` ending, which already
contained 48 engine PostgreSQL files when this was measured (2026-11-23; the count grows with every file the
contract adds, so treat it as the measurement it was, not the current total), and each of them self-skips
through `pgDescribe` when no database URL
is configured. The only config that selects by suffix is `packages/core/vitest.pg.config.ts`, invoked with
three named core canary files. And `scripts/__tests__/engine-vitest-gate-policy.test.mjs` asserts that the
default core config must keep discovering PostgreSQL tests.

So an exclusion is both ineffective and contract-breaking, and renaming alone would have moved nothing.
The suffix is a naming contract, and the enforceable remedy is the introducing commit. A test now pins
this measurement so it cannot drift back into a comment.

## Consequences for anyone else who hits this

- Never resolve a mis-scheduled PostgreSQL file with an exclusion. Fix the name.
- A `PostgresError`, `connection refused`, or `ECONNREFUSED` from a `beforeAll` is a lane finding. Record
  it as one; do not open a quarantine row, which is a claim about reliability and starts a deletion clock.
- When a quarantined file turns out to be database-backed, `--strict` reports `mis-scheduled-pg`. The
  repair is the filename, after which the row is unnecessary rather than expired.
- If you split a mixed file, the case inventory is the check: count the case descriptions before and
  after and require the totals to be equal. The split of record 17's file held 11 before and 6 + 5 after.
