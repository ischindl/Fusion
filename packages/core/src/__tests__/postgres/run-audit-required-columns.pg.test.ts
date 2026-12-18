/**
 * RUFU-765 — the run-audit insert rejects a NULL identity column on every lane that
 * bypasses the sink writer's submit-time repair.
 *
 * Measured 2026-10-21 17:26:34 UTC on rtm3 (image 33118e21a), forwarded through the
 * embedded-PostgreSQL stderr lane: `ERROR: null value in column "run_id" of relation
 * "run_audit_events" violates not-null constraint`. The audit row was lost, the emitting
 * lane kept running as if it had recorded, and nothing named which lane or event type was
 * dropped. This file is the symptom fixture for the residual class: the awaited funnel
 * (`recordRunAuditEvent` / `recordRunAuditEventWithinTransaction`), the batched statement
 * (`insertRunAuditEventsBatched`, whose direct callers include the dead-letter replay),
 * and the sibling NOT NULL columns (`agent_id`, `domain`).
 *
 * Cases A, B, E and F are red on the pre-fix tree for exactly the reported reason and turn
 * green when the insert-level normaliser lands (Step 4). Case C pins that a supplied value
 * is never rewritten and the RUFU-881 truncation still applies. Case D is a REGRESSION
 * CONTROL, green before AND after: it proves RUFU-969's submit-time repair on the buffered
 * lane is not disturbed by this card's changes.
 *
 * Bounded on purpose (no-slow-tests rule): one shared harness, no polling loops, no real
 * sleeps; every read goes through the admin connection after an explicit sink drain where
 * the buffered lane is involved (an accepted emit is not yet a durable row).
 */
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import {
  insertRunAuditEventsBatched,
  recordRunAuditEvent,
  type RunAuditEventBatchRow,
} from "../../postgres/data-layer.js";
import { emitBoundedRunAudit } from "../../run-audit/emit-bounded-run-audit.js";
import {
  RUN_AUDIT_UNATTRIBUTED_AGENT_ID,
  RUN_AUDIT_UNATTRIBUTED_RUN_ID,
  RUN_AUDIT_UNSPECIFIED_DOMAIN,
} from "../../run-audit/audit-sink-writer.js";
import {
  RUN_AUDIT_RUN_ID_ABSENT_PLACEHOLDER,
  RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY,
  RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY,
  RUN_AUDIT_RUN_ID_MAX_CHARS,
} from "../../run-audit/run-id-cap.js";
import type { RunAuditEventInput } from "../../types.js";

const pgHarness: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
  prefix: "fusion_rufu765_required_columns",
  poolMax: 2,
});

type StoredRunAuditRow = {
  agent_id: string;
  run_id: string;
  domain: string;
  mutation_type: string;
  target: string;
  metadata: Record<string, unknown> | null;
};

/** Reads rows through the harness's own admin connection, keyed by the test's mutation type. */
async function rowsFor(mutationType: string): Promise<StoredRunAuditRow[]> {
  const admin = pgHarness.adminSql();
  const rows = await admin`
    SELECT agent_id, run_id, domain, mutation_type, target, metadata
    FROM project.run_audit_events
    WHERE mutation_type = ${mutationType}
  `;
  return rows as unknown as StoredRunAuditRow[];
}

/*
FNXC:RunAuditRequiredColumns 2026-12-18-14:10 (RUFU-765):
The incomplete-event builders below cast through `unknown` on purpose. The compiler is about
to be narrowed (Step 3) so an event missing a required identity field no longer type-checks;
these fixtures intentionally model the DYNAMIC shapes the compiler cannot see (a JSONL replay
row, an untyped JS emitter), which is exactly the population the insert-level guarantee and
RUFU-969's submit-time repair exist for. The cast lives here, at the fixture, never in
product code.
*/
function incompleteEvent(omit: readonly (keyof RunAuditEventInput)[], overrides: Record<string, unknown> = {}): RunAuditEventInput {
  const base: Record<string, unknown> = {
    agentId: "self-healing",
    runId: `synthetic:rufu765-control:${Math.random().toString(36).slice(2, 8)}`,
    domain: "database",
    mutationType: "test:rufu765-required-columns",
    target: "RUFU-765",
    ...overrides,
  };
  for (const key of omit) delete base[key as string];
  return base as unknown as RunAuditEventInput;
}

/** A complete batch row (the shape the sink writer and the replay pass produce). */
function completeBatchRow(overrides: Partial<RunAuditEventBatchRow> = {}): RunAuditEventBatchRow {
  return {
    id: `rufu765-${Math.random().toString(36).slice(2, 10)}`,
    timestamp: new Date().toISOString(),
    taskId: null,
    agentId: "self-healing",
    runId: `synthetic:rufu765-control:${Math.random().toString(36).slice(2, 8)}`,
    domain: "database",
    mutationType: "test:rufu765-required-columns",
    target: "RUFU-765",
    metadata: null,
    ...overrides,
  };
}

pgDescribe("run-audit required columns (PostgreSQL) — RUFU-765", () => {
  beforeAll(pgHarness.beforeAll);
  beforeEach(pgHarness.beforeEach);
  afterAll(pgHarness.afterAll);

  it("Case A (awaited funnel): a missing runId is repaired with the unattributed sentinel instead of rejecting the insert", async () => {
    const event = incompleteEvent(["runId"], { mutationType: "test:rufu765-case-a" });

    // Pre-fix this rejects with `null value in column "run_id" ... violates not-null constraint`.
    await expect(recordRunAuditEvent(pgHarness.layer(), event)).resolves.toBeDefined();

    const rows = await rowsFor("test:rufu765-case-a");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.run_id).toBe(RUN_AUDIT_UNATTRIBUTED_RUN_ID);
    // The emitter's own facts survive the repair: the mutation type is preserved verbatim.
    expect(rows[0]!.mutation_type).toBe("test:rufu765-case-a");
    expect(rows[0]!.agent_id).toBe("self-healing");
  });

  it("Case B (sibling columns): a missing agentId and a missing domain are each repaired with their exported sentinel", async () => {
    await expect(
      recordRunAuditEvent(pgHarness.layer(), incompleteEvent(["agentId"], { mutationType: "test:rufu765-case-b-agent" })),
    ).resolves.toBeDefined();
    await expect(
      recordRunAuditEvent(pgHarness.layer(), incompleteEvent(["domain"], { mutationType: "test:rufu765-case-b-domain" })),
    ).resolves.toBeDefined();

    const agentRows = await rowsFor("test:rufu765-case-b-agent");
    expect(agentRows).toHaveLength(1);
    expect(agentRows[0]!.agent_id).toBe(RUN_AUDIT_UNATTRIBUTED_AGENT_ID);
    expect(agentRows[0]!.run_id).not.toBe(RUN_AUDIT_UNATTRIBUTED_RUN_ID);

    const domainRows = await rowsFor("test:rufu765-case-b-domain");
    expect(domainRows).toHaveLength(1);
    expect(domainRows[0]!.domain).toBe(RUN_AUDIT_UNSPECIFIED_DOMAIN);
    expect(domainRows[0]!.run_id).not.toBe(RUN_AUDIT_UNATTRIBUTED_RUN_ID);
  });

  it("Case C (no rewrite of healthy rows): supplied values, the legacy placeholder, and an over-cap id all store their expected values", async () => {
    const realRunId = `run:rufu765-case-c:${Date.now()}`;
    const overCapRunId = `run:rufu765-overcap:${"x".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS)}`;

    await recordRunAuditEvent(pgHarness.layer(), incompleteEvent([], {
      mutationType: "test:rufu765-case-c",
      runId: realRunId,
    }));
    await recordRunAuditEvent(pgHarness.layer(), incompleteEvent([], {
      mutationType: "test:rufu765-case-c",
      runId: RUN_AUDIT_RUN_ID_ABSENT_PLACEHOLDER,
    }));
    await recordRunAuditEvent(pgHarness.layer(), incompleteEvent([], {
      mutationType: "test:rufu765-case-c",
      runId: RUN_AUDIT_UNATTRIBUTED_RUN_ID,
    }));
    await recordRunAuditEvent(pgHarness.layer(), incompleteEvent([], {
      mutationType: "test:rufu765-case-c",
      runId: overCapRunId,
    }));

    const rows = await rowsFor("test:rufu765-case-c");
    expect(rows).toHaveLength(4);
    const byRunId = new Map(rows.map((row) => [row.run_id, row]));

    // A real run id is stored verbatim and still answers an equality lookup.
    expect(byRunId.has(realRunId)).toBe(true);
    // The pre-existing RUFU-881 placeholder and the RUFU-969 sentinel are never overwritten.
    expect(byRunId.has(RUN_AUDIT_RUN_ID_ABSENT_PLACEHOLDER)).toBe(true);
    expect(byRunId.has(RUN_AUDIT_UNATTRIBUTED_RUN_ID)).toBe(true);

    // The over-cap id is still truncated per RUFU-881, WITH its evidence keys.
    const overCapRow = rows.find((row) => row.run_id === overCapRunId.slice(0, RUN_AUDIT_RUN_ID_MAX_CHARS));
    expect(overCapRow).toBeDefined();
    expect(overCapRow!.run_id).toHaveLength(RUN_AUDIT_RUN_ID_MAX_CHARS);
    expect(overCapRow!.metadata?.[RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]).toBe(overCapRunId.length);
    expect(typeof overCapRow!.metadata?.[RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY]).toBe("string");
  });

  it("Case D (CONTROL, green before and after): the buffered lane keeps repairing a missing runId at submit time", async () => {
    const store = pgHarness.store();
    const event = incompleteEvent(["runId"], { mutationType: "test:rufu765-case-d" });

    const statsBefore = store.getRunAuditSinkStats();
    await emitBoundedRunAudit(store, event, { log: { warn: () => {} } });
    // An accepted buffered emit is NOT yet a durable row: drain before any read.
    await store.flushRunAuditSink();

    const rows = await rowsFor("test:rufu765-case-d");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.run_id).toBe(RUN_AUDIT_UNATTRIBUTED_RUN_ID);
    expect(rows[0]!.mutation_type).toBe("test:rufu765-case-d");

    const statsAfter = store.getRunAuditSinkStats();
    expect((statsAfter?.identityRepaired ?? 0)).toBeGreaterThan(statsBefore?.identityRepaired ?? 0);
  });

  it("Case E (batch collateral): one incomplete row no longer poisons its whole coalesced batch", async () => {
    const rows = [
      completeBatchRow({ mutationType: "test:rufu765-case-e", runId: "" }),
      completeBatchRow({ mutationType: "test:rufu765-case-e" }),
      completeBatchRow({ mutationType: "test:rufu765-case-e" }),
      completeBatchRow({ mutationType: "test:rufu765-case-e" }),
    ];

    // Pre-fix the WHOLE batch rejects on the single blank run_id; post-fix all four land.
    const landed = await insertRunAuditEventsBatched(pgHarness.layer(), rows);
    expect(landed).toBe(rows.length);

    const stored = await rowsFor("test:rufu765-case-e");
    expect(stored).toHaveLength(rows.length);
    expect(stored.filter((row) => row.run_id === RUN_AUDIT_UNATTRIBUTED_RUN_ID)).toHaveLength(1);
    // The innocent rows keep their own identities — the normaliser never rewrites a supplied value.
    expect(stored.filter((row) => row.run_id !== RUN_AUDIT_UNATTRIBUTED_RUN_ID)).toHaveLength(rows.length - 1);
  });

  it("Case F (replay shape): a row object that literally has no runId key is accepted by the batched insert", async () => {
    // The dead-letter replay feeds rows read from JSONL through a cast; a spilled row from a
    // build without the identity repair can be missing the key entirely.
    const rowWithoutKey = completeBatchRow({ mutationType: "test:rufu765-case-f" }) as
      Omit<RunAuditEventBatchRow, "runId"> & Record<string, unknown>;
    delete (rowWithoutKey as { runId?: string }).runId;
    const healthy = completeBatchRow({ mutationType: "test:rufu765-case-f" });

    const landed = await insertRunAuditEventsBatched(pgHarness.layer(), [
      rowWithoutKey as unknown as RunAuditEventBatchRow,
      healthy,
    ]);
    expect(landed).toBe(2);

    const stored = await rowsFor("test:rufu765-case-f");
    expect(stored).toHaveLength(2);
    expect(stored.filter((row) => row.run_id === RUN_AUDIT_UNATTRIBUTED_RUN_ID)).toHaveLength(1);
    // The row's own id is the (project_id, id) idempotency key and is never rewritten.
    expect(stored.some((row) => row.target === "RUFU-765")).toBe(true);
  });
});