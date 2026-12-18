---
category: test-failures
module: testing
problem_type: loaded-suite-capacity
tags: [postgresql, connection-pool, acquire-timeout, loaded-suite, first-sighting-register]
applies_when:
  - "A PostgreSQL-backed test fails with a connection-pool acquire timeout only during a loaded (many-worker) suite run"
  - "Triage must decide whether a pool-acquire timeout is a test defect, a harness defect, or host capacity"
---

# PostgreSQL connection-pool acquire timeout on a loaded suite run

Reference record for the pool-acquire timeout class, written by RUFU-458 (2026-12). This class is an
established first-sighting register record — NOT a new failure and NOT flake evidence — and this file
deliberately cross-links to the existing evidence instead of restating it.

## The shape

Under high Vitest fork fan-out, a PostgreSQL-backed suite reports a connection-acquire timeout from the
node-postgres pool (the acquire deadline expires before a backend is handed out) instead of an assertion
failure. The failing surface is the harness's connection acquisition, so the report looks like a product
or test defect while the actual condition is server-side capacity contention: concurrent template DDL,
pool construction per participant, and product workload sharing one cluster.

## What the existing evidence already establishes (do not re-derive)

- **Loaded-lane failure population:**
  [postgres-loaded-lane-unrelated-failure-population.md](./postgres-loaded-lane-unrelated-failure-population.md)
  — the loaded PostgreSQL lane fails broadly under fan-out with failures unrelated to the subject.
- **Connection-budget terminal negative:**
  [pg-harness-connection-budget.md](./pg-harness-connection-budget.md) (FN-9131) — the cluster-shared
  admission primitive was built, wired twice, made the loaded run WORSE both times, and was reverted; it
  remains deliberately unwired.
- **First-sighting register:** the active register records
  [suite-only-flakes-observed-register.md](./suite-only-flakes-observed-register.md) — the DDL-admission
  saturation hypothesis (`acquireTimeoutMs` default 10s in `pg-ddl-admission.ts`) and the campaign outcomes
  (FN-9146: reproduced-but-unattributed; no causal lifecycle seam proven).

## Disposition rules for this class

1. **Never appease.** A pool-acquire timeout is not a flake to widen, retry, or quarantine around: no
   raised acquire timeouts, no added retries, no relaxed assertions. The anti-appeasement ratchet in
   `AGENTS.md` applies with full force to harness-level timeouts.
2. **Reproduce narrow first.** Re-run the failing file alone
   (`pnpm --filter @fusion/<pkg> exec vitest run <file>`). A pool-acquire timeout that disappears in a
   single-file run is a capacity observation, not a defect in that file — the file's assertions are the
   evidence, and the loaded run is the measurement environment.
3. **Check the lane's configuration before blaming the host.** A green PG lane is not proof the lane
   executed (a default URL without a password skips every case and still exits 0 — RUFU-601 measured
   this); and the disposable-cluster recipe (`pnpm pg:test:up`, `FUSION_PG_TEST_URL_BASE` pointed at the
   disposable port) exists precisely so lanes do not contend with a shared host database.
4. **A second sighting follows the normal escalation**, recorded against the existing register entry —
   never as a new first-sighting record for a mode that is already registered.