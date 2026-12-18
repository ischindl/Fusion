---
title: A composite PATCH answered 200 while the row was never written (unfenced zero-row UPDATE resolved as success)
date: 2026-12-18
category: database-issues
module: core-task-store
problem_type: database_issue
component: database
symptoms:
  - "PATCH /api/tasks/:id with {title, description, prompt} returned HTTP 200 with the new title echoed in the response body"
  - "PROMPT.md on disk carried the new spec while the PostgreSQL row kept the old title, old description, the previous plan's steps, and the old approvedPlanFingerprint"
  - "Smaller field sets (prompt alone, title + description) persisted correctly, so the failure looked shape-specific rather than seam-specific"
  - "An executor ran an outdated plan under a new title with no error anywhere"
root_cause: missing_persistence_proof
resolution_type: code_fix
severity: high
tags: [task-store, persistence, atomic-write, persist-proof, prompt-write, composite-update, silent-data-loss, pg]
related_components: [dashboard-api-routes, engine-triage, engine-executor]
---

# A composite PATCH answered 200 while the row was never written (unfenced zero-row UPDATE resolved as success)

## Problem

`PATCH /api/tasks/:id` is the sanctioned operator spec-edit transport: the board UI editor and operator automation send one combined save carrying `{title, description, prompt}`, and the route documents itself as the place where the PROMPT.md half and the row half of that save must commit together. Measured on this board 2026-11-23 while re-speccing a card, the combined call answered HTTP 200 with the new title echoed back, `PROMPT.md` on disk became the new document, and the row kept **every** old value: the absent title, the pre-edit intake description, the previous plan's step list, and an `approvedPlanFingerprint` that still matched the OLD spec. Two smaller calls minutes apart (`{title, description}` alone, `{prompt}` alone) both persisted correctly.

The seam that lost the row half is `atomicWriteTaskJsonWithAuditImpl` (`packages/core/src/task-store/project-store-ops.ts`). It computes a changed-column set via `getChangedTaskColumns` and issues a partial `UPDATE ... WHERE id AND project_id (+fence conditions) ... RETURNING id`. The only check that the `UPDATE` actually touched a row was:

```ts
if (persistFence && persisted.length === 0) throw new TaskAtomicPersistGuardRefusedError();
```

Without a `persistFence`, a zero-row `UPDATE` was silent: the function resolved, the caller above it returned the mutated in-memory `task`, and the route answered 200 with it. The sibling hole was the empty changed-column set: `changedColumns.size === 0` skipped the `UPDATE` entirely and the "the row already agrees with the request" claim was never checked against the row.

## Symptoms

- The measured incident (verbatim shape): HTTP 200 on `PATCH /api/tasks/RUFU-313` with `{title, description, prompt}`; response body carried the NEW title; `PROMPT.md` became the new 26 263 B document; the row still held the absent old title, the 3748-char pre-edit description, the previous plan's 7 step names, and `approvedPlanFingerprint` still matching the old spec.
- No error at any layer: the route's catch tail always raises an `ApiError` of 400/500 and classifies lookup misses as 404, so a 200 could only be emitted after the awaited store call **resolved** — meaning the store itself resolved a write that changed nothing.
- The board then displayed the previous plan's steps under a new title, which is exactly the state the RUFU-536 step-single-source invariant forbids (the document is the plan; the board must never show an older plan's steps).

## What Didn't Work

The original report left three candidate mechanisms. Step 1 forensics decided between them with a throwaway PG harness before any code changed:

- **(b) "the route answered 2xx over a rejection" — refuted by the route's own code.** `PATCH /api/tasks/:id` wraps its whole body in `try`/`catch`; every store throw becomes an `ApiError` of 400 or 500, lookup misses are classified 404 via `isTaskLookupMiss`, and `res.json(task)` sits strictly after the awaited `scopedStore.updateTask` resolved. No path emits a 2xx before a rejection, so a 200 proves the store call resolved.
- **(a1) "empty changed-column set" — not the measured incident.** The composite fields (title, description, prompt-derived steps) all differ from the old row, so `getChangedTaskColumns` cannot come out empty for the reported shape. The empty-diff hole is real but is the sibling defect, fixed in the same change.
- **(c) "concurrent writer restored the row" — possible shape, not evidenced.** The board-adjacent evidence for the incident instant (victim card History and agent logs) was unreachable at forensics time through the available tools; recorded as an evidence limit rather than an inference.
- **(a2) "zero-row unfenced UPDATE" — MEASURED.** The reproduction harness ran the discriminating experiment against real PostgreSQL: a composite write through the full `updateTask` seam persists correctly on HEAD, but a probe whose `UPDATE` matched zero rows with no fence present **resolved as success** carrying the mutated in-memory task, with the row unchanged. That is exactly the reported triple — file changed, row unchanged, call resolved. A concurrent hard delete between the in-transaction read and the `UPDATE` is the concrete producer of the zero-row match.

## Solution

The persist-proof invariant: **a resolved task write is a proven write.** In `atomicWriteTaskJsonWithAuditImpl`:

1. **Zero-row `UPDATE` now raises, fenced or not.** The fenced case keeps its existing `TaskAtomicPersistGuardRefusedError` (an expected compare-and-set race with existing recovery semantics). The unfenced zero-row case raises the new `TaskRowPersistProofError`, whose message names the task id and the changed-column count and nothing else.
2. **The new class deliberately does NOT extend `TaskAtomicPersistGuardRefusedError`.** `packages/core/src/task-store/task-mutation-ops.ts` swallows that class inside the atomic retry wrapper (`if (error instanceof TaskAtomicPersistGuardRefusedError) return current;`). A lost write routed through that arm would vanish into a returned stale snapshot — the exact silent-success shape this fix exists to make unrepresentable.
3. **The no-UPDATE-issued case no longer vouches for itself.** When the caller asked to persist fields and `changedColumns.size === 0`, the freshly read in-transaction row is rehydrated through the real read path (`pgRowToTaskRow` -> `rowToTask`) and re-serialized through the descriptors; a round-trip disagreement refuses the write with `TaskRowPersistProofError` instead of trusting the diff's own "already agrees" claim.
4. **The row commit and the file write are NOT reordered.** A PostgreSQL transaction cannot roll back a file. The file write keeps its `verifyLanded` / `compensateOnMismatch` contract; the divergence case (file write fails after the row commit) propagates honestly to the caller, which is the tolerated residue — the caller was told the truth.

No new column, no migration, no change to the operator `promptShrinkAuthorized: true` arm.

## Why This Works

The failure was never in the route or the caller — both faithfully reported whatever the store resolved. The defect was that the store's success was an assumption backed by an in-memory snapshot: the mutated `task` object could vouch for itself. After the fix, success is backed by what PostgreSQL actually reported (`RETURNING id` rows, or a round-trip proof over the freshly read row). The reported evidence triple (file changed, row unchanged, HTTP 200) is now unrepresentable: a zero-row `UPDATE` raises, so the route's catch tail turns it into a non-2xx, and the composite `{title, description, prompt}` save either commits all three plus the re-derived step list or fails loudly.

## Prevention

- **The round-trip regression reads the row through a second store instance over a fresh connection** (`new TaskStore(rootDir, undefined, { asyncLayer: layer })` plus its own `init()`), never the in-memory object a buggy write returned and never a grep of `PROMPT.md` — a file-content assertion passes with the reported bug fully present. See `packages/core/src/__tests__/postgres/task-row-persist-proof.pg.test.ts`: the composite case asserts the fresh-connection row carries the new title, the new description, the steps re-derived from the new spec, and a cleared `approvedPlanFingerprint`; the control cases (`{prompt, description}`, `{prompt, dependencies}`, `{prompt}` alone, `{title}` alone) prove the guard never refuses an honest write; the zero-row case reaches the seam's own contract via a row-lock-holding deleter and asserts the distinct error class.
- **Verify red before the fix.** The composite/zero-row cases were observed failing against the pre-guard implementation (with the guard file temporarily reverted, never through the shared stash), which is the only proof the test actually guards the invariant.
- **Never accept an in-memory `task` object as evidence that a write landed.** Any new seam below `updateTask` that claims persistence must read what the database holds or changed.
- **A new error class on a swallowed-retry seam must check every `instanceof` arm** that could consume it before it is added; `TaskAtomicPersistGuardRefusedError` is consumed by the retry wrapper, which is why the persist-proof class sits beside it, not under it.

## Related

- `docs/solutions/database-issues/task-field-silently-dropped-without-sqlite-column-mapping.md` — the sibling silent-loss class (a field with no descriptor never reaches the row). This card's Step 4 drift guard now pins that every field the PATCH route accepts and the prompt branch mutates carries a `TASK_COLUMN_DESCRIPTORS` entry.
- RUFU-536 — PROMPT.md is the plan and the only step authority; this card makes its "the board must not show an older plan's steps" guarantee unbreakable by a silently-lost row write.
- RUFU-534 — the refuse-don't-mutate contract the divergence case preserves (a refused write leaves the previous document byte-identical).