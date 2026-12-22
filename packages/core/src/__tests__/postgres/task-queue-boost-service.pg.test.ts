/*
FNXC:QueueBoostService 2026-12-18-06:35 (RUFU-1089):
The shared agent-surface boost service against a REAL PostgreSQL database. The writer's refusal
vocabulary, the sequence allocator and the audit row all live behind real transactions, so none of
the invariants this file pins ("refusals burn no sequence", "exactly one audit row per attempt")
exist in an in-memory double. The grant path is the SAME code path the dashboard route and the
three agent surfaces use: `applyQueueBoostAsAgent` -> `store.boostTask` -> `boostTaskImpl`.
*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { applyQueueBoostAsAgent } from "../../task-store/queue-boost-service.js";

const pgTest = pgDescribe;

const AUDIT_MUTATION = "task:queue-boost-attempt";

/** The fixed vocabulary an audit row's metadata may carry - ids/counts/fixed enums only. */
const ALLOWED_METADATA_KEYS = new Set([
  "taskId",
  "outcome",
  "principalKind",
  "bound",
  "refusalReason",
  "located",
  "cardsAhead",
  "cardsBehind",
]);

type HarnessStore = ReturnType<SharedPgTaskStoreHarness["store"]>;

async function auditRows(store: HarnessStore, taskId: string) {
  // An accepted emit is not yet a durable row: the sink drains below the bounded seam, so anything
  // counting rows a same-process producer just emitted must flush first (the shared convention).
  await store.flushRunAuditSink({ timeoutMs: 5000 });
  const events = await store.getRunAuditEventsAsync({ taskId });
  return events.filter((event) => event.mutationType === AUDIT_MUTATION);
}

pgTest("queue boost agent-surface service (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_queue_boost_service",
  });
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const operatorInput = (requestId: string, taskId: string) => ({
    taskId,
    requestId,
    principal: { kind: "operator" as const },
  });

  it("grants through the same code path the route uses and persists a durable rank with one audit row", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "Service grant target" });

    const result = await applyQueueBoostAsAgent(store, operatorInput("req-grant", task.id));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome).toBe("granted");
    expect(result.boost.sequence).toMatch(/^\d+$/);
    expect(result.rank.measured).toBe(true);

    // The durable rank survived the write, exactly like the route's write.
    const reread = await store.getTask(task.id);
    expect(reread.queueBoost?.sequence).toBe(result.boost.sequence);

    // Exactly one audit row, metadata restricted to ids/counts/fixed enums.
    const rows = await auditRows(store, task.id);
    expect(rows).toHaveLength(1);
    const metadata = rows[0]?.metadata as Record<string, unknown>;
    expect(Object.keys(metadata).every((key) => ALLOWED_METADATA_KEYS.has(key))).toBe(true);
    expect(metadata.taskId).toBe(task.id);
    expect(metadata.outcome).toBe("granted");
    expect(metadata.principalKind).toBe("operator");
    expect(metadata.bound).toBe(false);
  });

  it("inherits every writer refusal verbatim, burns no sequence, and writes exactly one refused audit row", async () => {
    const store = h.store();

    // Initialize the sequence so `last_value` is comparable across the refusals.
    await h.adminDb().execute(sql`SELECT nextval('project.task_queue_boost_seq')`);
    const sequenceAfterInit = await h.adminDb().execute(
      sql`SELECT last_value FROM project.task_queue_boost_seq`,
    );
    const baseline = (sequenceAfterInit[0] as { last_value: string }).last_value;

    // not-found: the service checks existence before the gate.
    const missing = await applyQueueBoostAsAgent(store, operatorInput("req-missing", "FN-does-not-exist"));
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.reason).toBe("not-found");

    // deleted: a soft-deleted card refuses with the writer's own vocabulary.
    const doomed = await store.createTask({ description: "Deleted boost target" });
    await store.deleteTask(doomed.id);
    const deleted = await applyQueueBoostAsAgent(store, operatorInput("req-deleted", doomed.id));
    expect(deleted.ok).toBe(false);
    if (deleted.ok) return;
    expect(deleted.reason).toBe("deleted");

    // no-queue: a Complete-role lane has no automatic queue for a rank to mean anything in.
    const done = await store.createTask({ description: "Complete lane target", column: "done" });
    const noQueue = await applyQueueBoostAsAgent(store, operatorInput("req-noqueue", done.id));
    expect(noQueue.ok).toBe(false);
    if (noQueue.ok) return;
    expect(noQueue.reason).toBe("no-queue");

    // No refusal persisted a rank and none burned a sequence value.
    expect((await store.getTask(doomed.id, { includeDeleted: true }))?.queueBoost ?? null).toBeNull();
    expect((await store.getTask(done.id))?.queueBoost ?? null).toBeNull();
    const sequenceAfterRefusals = await h.adminDb().execute(
      sql`SELECT last_value FROM project.task_queue_boost_seq`,
    );
    expect((sequenceAfterRefusals[0] as { last_value: string }).last_value).toBe(baseline);

    // Each refusal leaves exactly one refused audit row with its closed reason.
    for (const [taskId, reason] of [
      [missing.taskId, "not-found"],
      [doomed.id, "deleted"],
      [done.id, "no-queue"],
    ] as const) {
      const rows = await auditRows(store, taskId);
      expect(rows, `audit rows for ${reason}`).toHaveLength(1);
      const metadata = rows[0]?.metadata as Record<string, unknown>;
      expect(metadata.outcome).toBe("refused");
      expect(metadata.refusalReason).toBe(reason);
      expect(Object.keys(metadata).every((key) => ALLOWED_METADATA_KEYS.has(key))).toBe(true);
    }
  });

  it("inherits the writer's active and scope-changed refusals verbatim without inventing a second verdict", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "Writer refusal inheritance" });

    /*
    The two remaining writer refusals depend on options the service deliberately does not set
    (liveness and stay preconditions are the writer's own domain), so inheritance is proven by
    driving the writer's answer through the service: whatever reason the writer returns, the
    service returns it verbatim with one refused audit row.
    */
    for (const reason of ["active", "scope-changed"] as const) {
      const spy = vi
        .spyOn(store, "boostTask")
        .mockImplementation(async () => ({ ok: false as const, reason, task }));
      try {
        const result = await applyQueueBoostAsAgent(store, operatorInput(`req-${reason}`, task.id));
        expect(result.ok).toBe(false);
        if (result.ok) continue;
        expect(result.reason).toBe(reason);
      } finally {
        spy.mockRestore();
      }
      const rows = await auditRows(store, task.id);
      const refused = rows.filter((row) => (row.metadata as Record<string, unknown>).refusalReason === reason);
      expect(refused, `refused rows for ${reason}`).toHaveLength(1);
    }
  });

  it("replays a repeated requestId as idempotent without minting a new sequence", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "Idempotent replay target" });

    const first = await applyQueueBoostAsAgent(store, operatorInput("req-replay", task.id));
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const replay = await applyQueueBoostAsAgent(store, operatorInput("req-replay", task.id));
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.outcome).toBe("idempotent");
    expect(replay.boost.sequence).toBe(first.boost.sequence);
    expect((await store.getTask(task.id)).queueBoost?.sequence).toBe(first.boost.sequence);

    // A genuinely new click still mints a new sequence.
    const fresh = await applyQueueBoostAsAgent(store, operatorInput("req-fresh", task.id));
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    expect(fresh.boost.sequence).not.toBe(first.boost.sequence);
  });

  it("repairs a double-encoded same-request boost without minting another sequence", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "Service encoding repair" });
    const first = await applyQueueBoostAsAgent(store, operatorInput("req-encoding-repair", task.id));
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    await h.adminDb().execute(sql`
      UPDATE project.tasks SET queue_boost = to_jsonb(queue_boost::text) WHERE id = ${task.id}
    `);
    const [poisoned] = await h.adminDb().execute(sql`
      SELECT jsonb_typeof(queue_boost) AS kind FROM project.tasks WHERE id = ${task.id}
    `);
    expect(poisoned.kind).toBe("string");

    const replay = await applyQueueBoostAsAgent(store, operatorInput("req-encoding-repair", task.id));
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.outcome).toBe("repaired-encoding");
    expect(replay.boost.sequence).toBe(first.boost.sequence);
    const [current] = await h.adminDb().execute(sql`
      SELECT jsonb_typeof(queue_boost) AS kind FROM project.tasks WHERE id = ${task.id}
    `);
    expect(current.kind).toBe("object");
    const rows = await auditRows(store, task.id);
    expect(rows.map((row) => row.metadata.outcome).sort()).toEqual(["granted", "repaired-encoding"]);
  });

  it("refuses a bound agent principal on a foreign card with zero rank writes; unbound and operator succeed", async () => {
    const store = h.store();
    const own = await store.createTask({ description: "Bound agent own card" });
    const foreign = await store.createTask({ description: "Bound agent foreign card" });

    const refused = await applyQueueBoostAsAgent(store, {
      taskId: foreign.id,
      requestId: "req-foreign",
      principal: { kind: "agent", boundTaskId: own.id, agentId: "agent-bound" },
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.reason).toBe("foreign-card");
    expect((await store.getTask(foreign.id))?.queueBoost ?? null).toBeNull();

    // The same principal on its own card succeeds.
    const ownResult = await applyQueueBoostAsAgent(store, {
      taskId: own.id,
      requestId: "req-own",
      principal: { kind: "agent", boundTaskId: own.id, agentId: "agent-bound" },
    });
    expect(ownResult.ok).toBe(true);

    // An unbound coordination principal and an operator principal both succeed on any eligible card.
    const unbound = await applyQueueBoostAsAgent(store, {
      taskId: foreign.id,
      requestId: "req-unbound",
      principal: { kind: "agent", agentId: "agent-coord" },
    });
    expect(unbound.ok).toBe(true);

    // Foreign-card refusal wrote exactly one refused row with the fixed reason.
    const rows = await auditRows(store, foreign.id);
    const foreignRow = rows.find((row) => (row.metadata as Record<string, unknown>).refusalReason === "foreign-card");
    expect(foreignRow).toBeDefined();
    const metadata = foreignRow?.metadata as Record<string, unknown>;
    expect(metadata.outcome).toBe("refused");
    expect(metadata.bound).toBe(true);
    expect(metadata.principalKind).toBe("agent");
  });
});