---
title: "A best-effort audit emit that kept its own contract still lost every row to the dead-letter file"
date: 2026-11-30
category: reliability
module: "@fusion/engine"
component: createTaskPromptWriteTool + emitBoundedRunAudit + run-audit sink writer
problem_type: reliability
resolution_type: bugfix
severity: medium
applies_when:
  - "A mutation type has zero rows in `run_audit_events` although its emitter demonstrably runs"
  - "`.fusion/logs/run-audit-dead-letter.jsonl` accumulates rows whose reason starts with `batch-refused:`"
  - "Adding or reviewing any `emitBoundedRunAudit` call site and deciding what proves the row is durable"
  - "A required column is missing from an event object and nothing in the toolchain reports it"
symptoms:
  - "The charset warning in `fn_task_prompt_write` returns its WARNING sentence and records an audit event, yet the live store holds zero rows of mutation type `task:agent-text-charset-warned` (measured 2026-11-30: 2,905,434 rows spanning 2026-07-04 to 2026-11-30, none of this type)."
  - "The same file's sibling emit site, which passes a run id, works, so the emitter looks healthy and the defect is invisible in review."
  - "`pnpm lint`, `pnpm typecheck`, `pnpm build`, and the emitter's own test file are all green throughout the whole lifetime of the defect."
  - "The spill population is not one row per defect: each refused row takes up to `RUN_AUDIT_SINK_BATCH_MAX = 50` with it."
root_cause: emit_bounded_run_audit_declares_a_loose_event_arm_so_a_missing_not_null_run_id_passes_typecheck_and_both_write_lanes_pass_the_field_through_with_no_default_so_the_server_refuses_the_row_and_the_sink_spills_it_along_with_its_batch
tags:
  - run-audit
  - telemetry
  - dead-letter
  - not-null
  - emit-shape
  - pg-harness
---

## What the class looks like

A best-effort telemetry emit can satisfy every contract it claims for itself — never throw, never block,
never alter the caller's result, bounded by `RUN_AUDIT_EMIT_TIMEOUT_MS` — and still deliver nothing.
The charset guard in `fn_task_prompt_write` is the worked example: it warns the planner, records one
audit row naming the offending code points, and has never once produced a queryable row.

Nothing about that failure reaches the caller. The seam swallows the sink's opinion by design, so the
emit site returns normally; the row lands in `.fusion/logs/run-audit-dead-letter.jsonl`, which is a
file no board surface reads; and the emitter reads correctly in review, because a `metadata` block
full of the right ids and counts is exactly what a healthy audit call looks like. The observable
signature of the class is therefore not an error but an absence: a mutation type with zero rows.

## Why typecheck cannot see it

`packages/engine/src/util/emit-bounded-run-audit.ts` declares its event as
`RunAuditEventInput | { mutationType: string; domain?: RunAuditDomain; [key: string]: unknown }`. The
loose arm exists so test doubles can hand the seam a partial event, and its own comment says the blunt
truth: a required column is enforced by the store, and only an emit-shape test catches that. So an
event literal missing `runId` is not a type error. It is a runtime shape that only the database
objects to.

## Why a green targeted test run cannot see it either

The emitter's existing test drives the real `execute` over an object-literal store double that supplies
`recordRunAuditEvent` and asserts the metadata exactly. That is the right test for the payload and the
wrong test for durability: a double has no `NOT NULL` column to violate, so it accepts any shape. The
pre-existing assertions stayed green for the whole life of the defect and were never wrong about
anything they claimed.

## The mechanism, end to end

`project.run_audit_events` declares `runId: text("run_id").notNull()`. Neither write lane supplies a
default:

- buffered lane (every production store and the pg harness): the sink writer passes
  `runId: event.runId` into `insertRunAuditEventsBatched`;
- direct lane (doubles, `FUSION_RUN_AUDIT_BUFFERED=0`, no async backend):
  `recordRunAuditEventWithinTransaction` passes `input.runId`.

Both call `applyRunAuditRunIdCap`, which returns its **input untouched** whenever nothing was
truncated, so the `"unknown"` absent-placeholder inside that module never reaches the row — it is
discarded on the untruncated path. The column arrives `undefined`, Drizzle omits it, and the server
refuses the statement.

## The blast radius is a batch, not a row

`RUN_AUDIT_SINK_BATCH_MAX = 50` and one multi-row insert per batch, so a single run-id-less row aborts
the statement and the sink spills the whole batch with reason `batch-refused:...`. One defective
emitter therefore destroys up to 49 rows that belong to unrelated lanes, and dead-letter replay is
bounded the same way (`RUN_AUDIT_DEAD_LETTER_REPLAY_BATCH_MAX = 50`), so the poisoned row keeps
blocking the recovery of its neighbours on every replay pass. That is why a hygiene fix at one field is
worth a card: the value being restored is other people's telemetry.

## The two-part test pattern that catches it

1. **Emit-shape assertion** on the event object the seam was handed, in the emitter's own existing
   test file, in every run-context shape the callers actually use — the caller's id wins when the lane
   passes one, and a generated synthetic id is used when it does not. This is the assertion that is red
   on the unfixed tree and it costs nothing: the run context is a positional argument.
2. **Real-store delivery proof** in a `pgDescribe` file over the shared harness: run the real tool,
   drain with the store's own `flushRunAuditSink()`, then assert one row exists for the target with a
   non-empty `run_id` **and** that the harness-scoped spill file gained nothing for that target. Pair it
   with a negative control that submits the pre-fix shape directly and asserts the server refused it —
   table empty, `spilledToDeadLetter` grew, one spilled row with a `batch-refused:` reason — because
   without that control a green delivery case cannot distinguish "the row landed" from "no insert ran".

A row is proven, not assumed: a `Test Files 1 passed` line proves nothing about which lane ran, so the
delivery case must be quoted as a non-skipped summary.

## Traps met while building the proof

- `pgDescribe` becomes `describe.skip` and **exits 0** when the probe target refuses the handshake. The
  harness default `postgresql://localhost:5432` carries no password, so on a host whose server needs one
  the suite reports `3 skipped` with a green exit. `FUSION_PG_TEST_URL_BASE` must name the base URL
  *without* a database path — the harness appends `/<dbName>` itself.
- The spill file is shared for a whole harness root and receives rows from other suites. Count by
  `target` plus `mutation_type`; never by file length.
- `runAuditDeadLetterPath(rootDir)` has no env override, so assert the store's `getRootDir()` is the
  harness temp root *before* trusting any file assertion. A store rooted at the repository would append
  into the operator's real pile and every assertion would read that pile instead of its own evidence.
- Reverting the fix to prove the red is only honest if the reverted commit is checked. Reverting onto a
  commit that already carries the fix yields a green run that proves nothing and is easy to misread as
  the expected red.
- A shell pipeline ending in `tail` reports the tail's exit code, so a red suite can look like a
  green command. Read the summary line, not the exit status of the pipe.

## Durable rule for the next emit site

`run_id` is not optional, no writer defaults it, and the type system will not tell you. Pass the run
context's own id when the caller has one and `generateSyntheticRunId("<site>", taskId)` when the lane
has none — the suppression answer (`emitGoalRetrievalAudit` returns early without a context) is right
for a diagnostic and wrong for a warning the operator is owed. Lock the emit and its emit-shape test
together in review, and if the row matters, pay for the real-store delivery proof rather than trusting
the double.
