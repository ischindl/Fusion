import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import {
  insertRunAuditEventsBatched,
  recordRunAuditEvent,
  recordRunAuditEventWithinTransaction,
  type RunAuditEventBatchRow,
} from "../../postgres/data-layer.js";
import { neutralizeOverlongRunAuditRunIdsAsync } from "../../task-store/async/async-maintenance.js";
import { queryRunAuditEvents } from "../../task-store/async/async-audit.js";
import {
  RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY,
  RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY,
  RUN_AUDIT_RUN_ID_MAX_CHARS,
  RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS,
} from "../../run-audit/run-id-cap.js";

/*
FNXC:RunAuditRunIdCap 2026-11-26-20:15 (RUFU-881):
These are the tests that make the read/write/legacy guarantees real, because everything above the database is
an opinion about them. A unit test can only assert what a function returned; only a real PostgreSQL can say
what the COLUMN holds. Each test therefore asserts the stored bytes through raw SQL — a read-side projection
can hide an over-long value that is still in the table, and an unprojected write can hide a value the read
projection then trims, so neither side may vouch for the other.

The arm separation asserted here is the load guarantee, not a nicety: the scheduled probe must never be able
to reach the historical rows, and the only way to prove that is to plant a row outside its window in the same
project and show the windowed pass leaves it alone while the explicit open-window pass takes it. A resolver
unit test cannot show that, because the resolver never touches a row.

Harness note that decides the project binding: the shared pg harness binds NO project, so the write trigger
stamps rows with the `__legacy_unscoped__` sentinel, and `neutralizeOverlongRunAuditRunIdsAsync` normalises a
missing `layer.projectId` to that same sentinel — so the store-shaped path below is proven against the project
the harness really uses. The FOREIGN-project arm is planted with an explicit project id through raw SQL, which
is the only way to put a row in a project this connection does not bind.
*/

/** The project the unbound harness writes into, via the same trigger the production writer relies on. */
const HARNESS_PROJECT = "__legacy_unscoped__";
/** A project this test connection never binds, used to prove the pass is project-scoped. */
const FOREIGN_PROJECT = "proj-rufu881-foreign";

const pgHarness: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
  prefix: "fusion_run_audit_run_id_cap",
});

/** Code points, not UTF-16 units — the unit the cap is stated in. */
const codePoints = (value: string): number => Array.from(value).length;

const storedRunId = async (id: string): Promise<string | null> => {
  const rows = await pgHarness.adminSql()<Array<{ run_id: string | null }>>`
    select run_id from project.run_audit_events where id = ${id}
  `;
  return rows[0]?.run_id ?? null;
};

const storedMetadata = async (id: string): Promise<Record<string, unknown> | null> => {
  const rows = await pgHarness.adminSql()<Array<{ metadata: Record<string, unknown> | null }>>`
    select metadata from project.run_audit_events where id = ${id}
  `;
  return rows[0]?.metadata ?? null;
};

/** Plant a row directly, bypassing every cap, to represent a value an older build already stored. */
const plantRow = async (opts: {
  id: string;
  runId: string;
  projectId?: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}): Promise<void> => {
  await pgHarness.adminSql()`
    insert into project.run_audit_events (id, "timestamp", agent_id, run_id, domain, mutation_type, target, project_id, metadata)
    values (${opts.id}, ${opts.timestamp}, ${"executor"}, ${opts.runId}, ${"task"}, ${"task:update"}, ${"target"}, ${opts.projectId ?? HARNESS_PROJECT},
            ${opts.metadata ? JSON.stringify(opts.metadata) : null}::jsonb)
  `;
  const planted = await storedRunId(opts.id);
  // Fail loudly rather than let an RLS or trigger refusal read as "the pass correctly ignored this row".
  expect(planted, `planted row ${opts.id} did not land in project ${opts.projectId ?? HARNESS_PROJECT}`).not.toBeNull();
  expect(planted).toBe(opts.runId);
};

pgDescribe("run-audit run-id cap against PostgreSQL", () => {
  beforeAll(pgHarness.beforeAll);
  afterAll(pgHarness.afterAll);
  beforeEach(pgHarness.beforeEach);
  afterEach(pgHarness.afterEach);

  it("stores an over-long run id at exactly the cap, with the original length as evidence", async () => {
    const original = "RUFU-881:".repeat(400);
    const event = await recordRunAuditEvent(pgHarness.layer(), {
      agentId: "executor",
      runId: original,
      domain: "task",
      mutationType: "task:update",
      target: "target",
    });

    expect(codePoints(event.runId)).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);

    const stored = await storedRunId(event.id);
    expect(stored).not.toBeNull();
    expect(codePoints(stored!)).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
    // The stored value is the head prefix, not a re-encoding of it: a reader can still match it against the
    // prefix of the id its caller held.
    expect(stored!).toBe(Array.from(original).slice(0, RUN_AUDIT_RUN_ID_MAX_CHARS).join(""));

    const metadata = await storedMetadata(event.id);
    expect(metadata?.[RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]).toBe(codePoints(original));
    expect(String(metadata?.[RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY])).toMatch(/^[0-9a-f]{16}$/);
  });

  it("leaves a run id of exactly the cap byte-identical and adds no evidence keys", async () => {
    const atCap = Array.from({ length: RUN_AUDIT_RUN_ID_MAX_CHARS }, (_, i) =>
      String.fromCharCode(97 + (i % 26)),
    ).join("");
    const event = await recordRunAuditEvent(pgHarness.layer(), {
      agentId: "executor",
      runId: atCap,
      domain: "task",
      mutationType: "task:update",
      target: "target",
      metadata: { keep: "me" },
    });

    expect(await storedRunId(event.id)).toBe(atCap);
    // Evidence means "this value lost bytes". Emitting it on a value that lost nothing would make the key
    // useless as the one flag that says a row was shortened.
    expect(await storedMetadata(event.id)).toEqual({ keep: "me" });
  });

  it("caps every seam that can name the column, not just the convenience helper", async () => {
    /*
    The invariant is per-seam, not per-helper. Three writers reach this column besides the single-row helper
    the test above exercises: the transaction-paired writer every lane runs inside its real mutation
    transaction, the batched insert the sink drain and the dead-letter replay share, and the buffered sink one
    level above that. A regression in any ONE of them refills the table exactly as FN-8869 did, and a test
    that only exercised `recordRunAuditEvent` would stay green while it happened. Each arm asserts the
    COLUMN, because a projection can hide an over-long value that is still stored.
    */
    const over = (marker: string): string => `${marker}${"x".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS * 3)}`;

    // 1. The transaction-paired writer — the seam where a refusal would roll back a caller's real mutation.
    const txEventId = await pgHarness.layer().transactionImmediate(async (tx) =>
      recordRunAuditEventWithinTransaction(tx, {
        agentId: "executor",
        runId: over("tx-"),
        domain: "task",
        mutationType: "task:update",
        target: "target",
      }),
    ).then((event) => event.id);
    expect(codePoints((await storedRunId(txEventId))!)).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
    expect((await storedMetadata(txEventId))?.[RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]).toBe(
      codePoints(over("tx-")),
    );

    // 2. The batched insert, which is also what a dead-letter replay writes through.
    const batchId = randomUUID();
    const batchRow: RunAuditEventBatchRow = {
      id: batchId,
      timestamp: new Date().toISOString(),
      taskId: null,
      agentId: "self-healing",
      runId: over("batch-"),
      domain: "database",
      mutationType: "database:insert",
      target: "target",
      metadata: { keep: "me" },
    };
    expect(await insertRunAuditEventsBatched(pgHarness.layer(), [batchRow])).toBe(1);
    expect(codePoints((await storedRunId(batchId))!)).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
    expect((await storedMetadata(batchId))?.[RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]).toBe(
      codePoints(over("batch-")),
    );

    // 3. The buffered sink: the drain must shape the row before it reaches either the batch or the spill.
    const store = pgHarness.store();
    expect(
      store.recordRunAuditEventBuffered({
        agentId: "executor",
        runId: over("sink-"),
        domain: "task",
        mutationType: "task:update",
        target: "sink-seam-target",
      }).accepted,
    ).toBe(true);
    await store.flushRunAuditSink();
    // The drain mints its own ids, so locate the landed row by the target this test alone uses.
    const [sinkRow] = await pgHarness.adminSql()<Array<{ run_id: string }>>`
      select run_id from project.run_audit_events where target = ${"sink-seam-target"}
    `;
    expect(sinkRow?.run_id, "the buffered row must have reached the table through the drain").toBeDefined();
    expect(codePoints(sinkRow!.run_id)).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
  });

  it("never splits a supplementary-plane character at the cut", async () => {
    // 🔂 is one code point held as two UTF-16 units. The filler is 1023 BMP characters, so the cut lands
    // exactly where a UTF-16-based slice would split the first pair.
    const astral = "🔂".repeat(6);
    const original = `${"x".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS - 1)}${astral}`;
    const event = await recordRunAuditEvent(pgHarness.layer(), {
      agentId: "executor",
      runId: original,
      domain: "task",
      mutationType: "task:update",
      target: "target",
    });

    const stored = await storedRunId(event.id);
    expect(stored).not.toBeNull();
    expect(codePoints(stored!)).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
    // A lone surrogate cannot be serialised and would be replaced or refused downstream.
    expect(stored!).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(stored!).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

    // PostgreSQL's char_length counts code points too, so the write cap and the SQL predicate agree on where
    // the boundary is for a non-ASCII id.
    const [len] = await pgHarness.adminSql()<Array<{ len: number }>>`
      select char_length(run_id) as len from project.run_audit_events where id = ${event.id}
    `;
    expect(len!.len).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
  });

  it("projects at most the cap on the read path for a row an older build stored over-long", async () => {
    const overLong = "RUFU-881-read:".repeat(300);
    await plantRow({
      id: "row-read-projection",
      runId: overLong,
      timestamp: new Date().toISOString(),
    });

    const events = await queryRunAuditEvents(pgHarness.layer().db, {}, HARNESS_PROJECT);
    const projected = events.find((event) => event.id === "row-read-projection");

    expect(projected, "the planted row must be readable through the production read seam").toBeDefined();
    for (const event of events) {
      expect(codePoints(event.runId)).toBeLessThanOrEqual(RUN_AUDIT_RUN_ID_MAX_CHARS);
    }
    expect(codePoints(projected!.runId)).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
    expect(projected!.runIdTruncated).toBe(true);
    // The value in the table is untouched by a read: the read guarantee and the neutralisation pass are
    // separate arms and neither may stand in for the other.
    expect(codePoints((await storedRunId("row-read-projection"))!)).toBe(codePoints(overLong));
  });

  it("neutralises only the in-project rows inside the window on a probe pass, and the rest on a backfill pass", async () => {
    const overLong = (seed: string): string => seed.repeat(600);
    const now = new Date().toISOString();
    // Outside the probe window but inside every backfill window. The exact day count only has to exceed the
    // window the resolver picks; asserting the delta rather than the constant keeps this honest if it changes.
    const outsideWindow = new Date(
      Date.now() - (RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS + 60_000),
    ).toISOString();
    expect(Date.parse(outsideWindow)).toBeLessThan(Date.parse(now) - RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS);
    expect(RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS).toBeGreaterThan(0);
    expect(RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS).toBeLessThan(24 * 60 * 60 * 1000 * 365);

    await plantRow({
      id: "row-in-window",
      runId: overLong("in"),
      timestamp: now,
      // A pre-existing metadata key: the trim must add its evidence without evicting anything that was there.
      metadata: { keep: "me", unrelated: 7 },
    });
    await plantRow({ id: "row-outside-window", runId: overLong("out"), timestamp: outsideWindow });
    await plantRow({
      id: "row-foreign-project",
      runId: overLong("foreign"),
      projectId: FOREIGN_PROJECT,
      timestamp: now,
    });
    const atCap = "a".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS);
    await plantRow({ id: "row-at-cap", runId: atCap, timestamp: now });

    // --- scheduled probe arm: windowed -------------------------------------------------
    const probe = await neutralizeOverlongRunAuditRunIdsAsync(pgHarness.layer());
    expect(probe.windowMs).toBe(RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS);
    expect(probe.neutralizedCount).toBe(1);
    expect(probe.hitRowBudget).toBe(false);
    expect(await storedRunId("row-in-window")).toBe(Array.from(overLong("in")).slice(0, RUN_AUDIT_RUN_ID_MAX_CHARS).join(""));
    // The arm separation this card's whole load argument rests on.
    expect(codePoints((await storedRunId("row-outside-window"))!)).toBe(codePoints(overLong("out")));
    expect(codePoints((await storedRunId("row-foreign-project"))!)).toBe(codePoints(overLong("foreign")));
    expect(await storedRunId("row-at-cap")).toBe(atCap);

    // Evidence written, evidence that was already there preserved.
    const trimmed = await storedMetadata("row-in-window");
    expect(trimmed?.keep).toBe("me");
    expect(trimmed?.unrelated).toBe(7);
    expect(trimmed?.[RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]).toBe(codePoints(overLong("in")));
    expect(String(trimmed?.[RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY])).toMatch(/^[0-9a-f]{16}$/);

    // --- explicit backfill arm: open window ---------------------------------------------
    const backfill = await neutralizeOverlongRunAuditRunIdsAsync(pgHarness.layer(), {
      windowMs: null,
      maxRows: 100,
    });
    expect(backfill.windowMs).toBeNull();
    expect(backfill.neutralizedCount).toBe(1);
    expect(codePoints((await storedRunId("row-outside-window"))!)).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
    /*
    The `metadata IS NULL` data state. This row was planted with no metadata at all, so its evidence bag is
    produced by `coalesce(metadata, '{}'::jsonb)` in the update; if that coalesce were missing, the merge
    would yield NULL and the row would be shortened with nothing left to answer "which run was this?".
    Asserting the whole object rather than the two keys also proves the merge invented no third key.
    */
    const fromNullMetadata = await storedMetadata("row-outside-window");
    expect(Object.keys(fromNullMetadata ?? {}).sort()).toEqual([
      RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY,
      RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY,
    ]);
    expect(fromNullMetadata?.[RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]).toBe(codePoints(overLong("out")));
    // Still untouched after BOTH arms: a pass never widens its own scope.
    expect(codePoints((await storedRunId("row-foreign-project"))!)).toBe(codePoints(overLong("foreign")));
    expect(await storedRunId("row-at-cap")).toBe(atCap);

    // --- convergence: the predicate is stable, so a drained table answers zero ----------
    const drained = await neutralizeOverlongRunAuditRunIdsAsync(pgHarness.layer(), { windowMs: null });
    expect(drained.neutralizedCount).toBe(0);
    expect(drained.hitRowBudget).toBe(false);
  });

  it("reports a budget stop as a budget stop rather than as convergence", async () => {
    const overLong = (seed: string): string => seed.repeat(600);
    const now = new Date().toISOString();
    for (const id of ["row-budget-a", "row-budget-b", "row-budget-c"]) {
      await plantRow({ id, runId: overLong(id), timestamp: now });
    }

    const capped = await neutralizeOverlongRunAuditRunIdsAsync(pgHarness.layer(), {
      windowMs: null,
      maxRows: 2,
    });
    expect(capped.neutralizedCount).toBe(2);
    expect(capped.hitRowBudget).toBe(true);

    const rest = await neutralizeOverlongRunAuditRunIdsAsync(pgHarness.layer(), { windowMs: null });
    expect(rest.neutralizedCount).toBe(1);
    expect(rest.hitRowBudget).toBe(false);
    for (const id of ["row-budget-a", "row-budget-b", "row-budget-c"]) {
      expect(codePoints((await storedRunId(id))!)).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
    }
  });
});
