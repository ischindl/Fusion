---
category: test-failures
module: testing
date: 2026-12-18
problem_type: inherited-red
component: vitest-and-core-test-suite
severity: medium
applies_when:
  - "A @fusion/core test file fails deterministically on main and is named by no blocking gate lane and carries no quarantine row"
  - "A U+0000 stripping assertion reports a value cut at the NUL byte (e.g. expected 'nul' to be 'nultitle')"
  - "A mocked-resolver test resolves { ok: false } while its sibling non-mocked case stays green"
tags:
  - vitest
  - sqlite
  - nul-sanitize
  - workflow-ir-resolver
  - selection-memo
  - rufu-1317
  - inherited-red
---

# RUFU-1317: Two red @fusion/core files on main — measured dispositions

Filed from RUFU-701's `follow-ups` document (Finding 2). Two `@fusion/core` suites failed
deterministically on `main`, outside every blocking gate lane (`test:pg-gate`,
`test:unit-gate` in `packages/core/package.json` name neither file) and outside the
quarantine ledger (`scripts/lib/test-quarantine.json` carries no entry for either). This
is the exact composition `inherited-red-test-suites.md` documents as ownerless red.

## Measurement environment (both files)

- Tree: worktree `fusion/rufu-1317`, baseline re-measured at `d1c70c108d` after the
  worktree was re-materialized mid-session; delivered commits `269c9230e5` (sqlite-migrator)
  and `a9e8cd9416` (routing-policy).
- Runtime: Node v22.23.5; adapter runtime `node:sqlite` (no Bun on this host).
- PostgreSQL lane: HEALTHY (`pnpm pg:test:status`, localhost:25432, role `schindler`);
  every reported run measured **EXECUTED** — non-zero executed-test counts, nothing
  skipped for want of a database.
- Invocation form (package-scoped, package cwd, `src/__tests__/...` paths — a
  repo-root launch or `packages/core/src/...` path is not a baseline):
  `pnpm --filter @fusion/core exec vitest run <file> --silent=passed-only --reporter=dot`.

## File 1: `src/__tests__/postgres/sqlite-migrator.test.ts` — REAL DEFECT (product code)

### Symptom (baseline, verbatim)

`Tests 2 failed | 44 passed (46)`:

1. `strips U+0000 from legacy text and JSON values so the migration succeeds and verifies`
   — `AssertionError: expected 'nul' to be 'nultitle'` at the `expect(rows[0].title).toBe("nultitle")` assertion.
2. `strips U+0000 from opaque legacy-preservation text cells` — `legacy_row.id.value`
   received `"nul"` expected `"nulid"`, `legacy_row.featureId.value` received `"feat"`
   expected `"feature"`.

### Collection-defect arm (ruled out first)

All failure paths were `src/__tests__/postgres/sqlite-migrator.test.ts` in this checkout —
no `.fusion/worktrees/**`, `.tmp-*`, or other scratch-tree path appeared in any recorded
failure. This is not a collection defect and not flake evidence; both failures were
deterministic across repeated runs.

### Discriminating measurement

The read-back probe settled the layer: a string bound with an embedded U+0000 through
`node:sqlite` on Node v22.x is **truncated at the NUL byte on write** (the driver converts
bound TEXT through NUL-terminated C strings), and — separately — a legacy cell that
*already* contains a raw NUL byte (written by the better-sqlite3 era) is **truncated on
read**. The fixture's bound `"nul\u0000id"` therefore never deposited a NUL in the cell at
all, and any genuinely NUL-bearing legacy cell lost its tail on read. The migrator's
`stripNulChars` / `deepStripNulChars` path was never wrong; it simply never saw a NUL,
because the migrator's own source reads truncated the content first. That is a real
product defect: silent data loss in a first-boot migration whose `verified: true`
checksum can pass on truncated content.

### Repair (commit `269c9230e5`)

- `packages/core/src/postgres/sqlite-migrator.ts`: every migrator source read now casts
  TEXT-affinity columns to BLOB and decodes them in JS, making reads byte-exact on both
  the `bun:sqlite` and `node:sqlite` runtimes so the strip path sees real content.
- Fixture: raw NUL bytes are now deposited through SQL `char(0)` concatenation (the
  bound-parameter form cannot create that state on Node), so the existing product
  assertions run against the state they describe.
- New automated assertion: a `char(0)`-deposited raw NUL survives the write/read
  round-trip through the migrator's NUL-safe BLOB read and is stripped to the expected
  text, pinning the deciding layer (`stripNulChars` receives the real content). A future
  driver bump that changes bind or read behavior announces itself instead of silently
  truncating data.
- No existing NUL assertion was weakened, widened, or deleted; all five observable
  expectations (`"nultitle"`, `"description"`, `{keynul:"valuenul", nested:["ab"]}`,
  `"not-jsontail"`, `legacy_row {id:"nulid", featureId:"feature"}`) are unchanged.

### Verification

`Tests 47 passed (47)` (baseline 44 passed + 2 red + 1 new round-trip assertion),
EXECUTED lane state. Sibling consumers of the migrator and `nul-sanitize.ts`
(`startup-factory-integration`, `sqlite-migration-state`,
`sqlite-production-reader-inventory`, `nul-sanitize`, `boot-schema-verification`) re-run
green: 71/71 passed. The shared sanitizer `nul-sanitize.ts` itself was **not** modified,
so the chat-ingest consumers need no re-run beyond that.

## File 2: `src/__tests__/agent-store-routing-policy.test.ts` — STALE EXPECTATION (test-only)

### Symptom (baseline, verbatim)

`Tests 5 failed | 41 passed (46)`: the `durable executor handoff` group, cases
`recovers the exact executor instance inside {direct, optional, nested-optional, nested-foreach, multiple-templates} without changing its cursor`.
All five errors were the identical shape
`AssertionError: expected { ok: false, …(2) } to match object { ok: true }` at the
`handoffTaskToWorkflowExecutor(..., allowIdleWipPrincipalHold: true)` call.

### Classification from the error shape

Per the step-4 discriminator, identical `expected { ok: false } to match { ok: true }`
on all five cases with the adjacent non-mocked handoff case staying green points at the
**second class**: the mocked IR no longer reached the handoff. It was not a
`TypeError`-shaped failure (the test's `getBuiltinWorkflow(...)!.ir` assumptions were
sound) and not per-shape `nodeInstanceId` mismatches (the hand-written instance strings
match the canonical composition; production's instance-id composition did not move).

### Discriminating measurement

The RUFU-871 selection memo (`workflow-ir-resolver.ts`, 500 ms TTL) legitimately
bypasses the `getTaskWorkflowSelectionAsync` / `getWorkflowDefinition` store reads the
test spies on: the setup path (task moves plus work-item upserts) populates the memo
with the task's real absent selection within the TTL, so the spies were never consulted,
the resolver fell back to `defaultCodingWorkflowIr()` instead of the mocked `ir`, and
every shape case resolved `{ ok: false }`. The fix is test-only: each case disables the
memo through the resolver's own documented seam `setSelectionMemoTtlMsForTests(0)`
(live-per-call reads), with the prior TTL captured and restored in a `finally` so no
sibling case or later file inherits the change. No production code changed for this
file; `allowIdleWipPrincipalHold` behavior is untouched and no `toMatchObject` was
widened.

### Verification

`Tests 46 passed (46)` — all five parametrized shape cases plus the adjacent non-mocked
handoff, `not_queued` first-call, and owner-eligibility cases, EXECUTED lane state.

## Dispositions summary

| File | Disposition | Seam repaired | Product change |
|---|---|---|---|
| `postgres/sqlite-migrator.test.ts` | Real defect | `sqlite-migrator.ts` source reads (BLOB cast + JS decode) + fixture deposit via `char(0)` + new round-trip assertion | Yes |
| `agent-store-routing-policy.test.ts` | Stale expectation | Test fixture: disable selection memo via documented test seam | No |

Quarantine was not available and not used for either file: both are PostgreSQL-backed
under non-PG names (grandfathered in `scripts/lib/pg-test-naming-allowlist.json`), so
`--strict` would report `mis-scheduled-pg`. No quarantine row and no `exclude` entry was
introduced. The expired-quarantine population (RUFU-1197/RUFU-1137) is untouched.

## Residual risk

- `node:sqlite` bind/read NUL behavior is a runtime-dependent contract; the new
  round-trip assertion is the tripwire. A future Node or `node:sqlite` change that
  restores or re-breaks NUL-terminated conversion will fail that assertion, not migrate
  truncated data silently.
- The routing-policy fixture depends on the resolver exporting
  `setSelectionMemoTtlMsForTests`; if that seam is ever removed the five cases fail
  loudly at import, not silently green.
- Pre-existing violations of `check:quarantine-ledger --strict` (expired rows owned by
  RUFU-1197/RUFU-1137) still exit 1 at the root script; that is a different population
  and must not be read as this card's verdict.