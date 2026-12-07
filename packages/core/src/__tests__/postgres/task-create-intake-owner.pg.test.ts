/**
 * FNXC:AgentCharter 2026-12-05-18:40 (RUFU-353) — PostgreSQL-backed end-to-end intake wiring.
 *
 * The pure resolver suite (`task-intake-owner-resolver.test.ts`) proves the predicate decides correctly.
 * This file proves the two facts only a store-backed run can prove:
 *   1. The real `createTask` path actually CONSULTS the charter through the durable agent backend it reads
 *      via `getIntakeOwnerAgentStore()` — i.e. the gate is wired into the writer that bound all four
 *      sighting cards (RUFU-277/350/351/352), not just into a helper nobody calls.
 *   2. A refusal PERSISTS a null owner rather than the charter lane, so the card is genuinely
 *      operator-pending instead of quietly owned.
 *
 * Agents are created through the real durable-agent backend so `runtimeConfig.auditOnly` makes the
 * round-trip through the row, exactly as the dashboard's settings save writes it. If the column dropped
 * the key, or a read path stripped it, the first assertion would fail while the pure suite stayed green.
 *
 * The unowned outcome is the pre-existing `no-eligible-executor` path, so it emits the already-audited
 * `task:intake-owner-unresolved` row and writes no new schema state.
 *
 * Skip behaviour: `pgDescribe` self-skips when no PostgreSQL lane is reachable, and this file's name
 * declares that dependency per the PG-naming contract. A green run here must therefore state which of
 * the three states it measured — see the run log for this task.
 */
import { it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

const pgTest = pgDescribe;

pgTest("Task intake owner honours the audit-only charter (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_audit_only_intake",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /** Seed a durable agent the way the dashboard does: an executor role tag plus `runtimeConfig`. */
  async function seedAgent(name: string, runtimeConfig?: Record<string, unknown>) {
    const agent = await h.store().getIntakeOwnerAgentStore().createAgent({
      name,
      roles: ["executor"],
      ...(runtimeConfig ? { runtimeConfig } : {}),
    });
    // Read it back: the assertion below is about what a later createTask sees, not what create wrote.
    const roundTrip = await h.store().getIntakeOwnerAgentStore().getAgent(agent.id);
    expect(roundTrip?.runtimeConfig?.auditOnly).toBe(runtimeConfig?.auditOnly);
    return agent;
  }

  it("never names an audit-only executor as the automatic owner of a new implementation card", async () => {
    const audit = await seedAgent("audit-executor", { auditOnly: true });
    const ordinary = await seedAgent("engineer-executor");

    // `workflowId: null` is the public pool-only path — the shape of a card created from a heartbeat with
    // no selected workflow. The charter lane is OLDER, so it would win the pool tie-break unpatched.
    const created = await h.store().createTask({
      title: "RUFU-353 intake owner: audit lane must not own this",
      description: "Implementation card created without an explicit assignee.",
      workflowId: null,
    });

    expect(created.assignedAgentId).not.toBe(audit.id);
    // CONTROL: ordinary routing still works, so the fix is an exclusion and not a blanket refusal.
    expect(created.assignedAgentId).toBe(ordinary.id);
  });

  it("persists a null owner when every executor in the project is audit-only", async () => {
    const audit = await seedAgent("audit-executor", { auditOnly: true });

    const created = await h.store().createTask({
      title: "RUFU-353 intake owner: nobody eligible",
      description: "Implementation card with only a charter lane available.",
      workflowId: null,
    });

    // Unowned and operator-pending, and specifically NOT the charter lane. The create path leaves the
    // column unset rather than writing an explicit null, so normalise before asserting.
    expect(created.assignedAgentId ?? null).toBeNull();
    expect(created.assignedAgentId).not.toBe(audit.id);
    // The persisted row agrees — a refusal that only looks unowned in the return value is the defect.
    const reread = await h.store().getTask(created.id);
    expect(reread?.assignedAgentId ?? null).toBeNull();
    expect(reread?.assignedAgentId).not.toBe(audit.id);
  });

  it("still honours an explicit human assignment to an audit-only executor", async () => {
    const audit = await seedAgent("audit-executor", { auditOnly: true });

    // Explicit routing is the operator's door: the charter must not shut it (task Out-of-Scope).
    const created = await h.store().createTask({
      title: "RUFU-353 intake owner: deliberately routed to the audit lane",
      description: "Implementation card a human assigned to the charter lane.",
      workflowId: null,
      assignedAgentId: audit.id,
    });

    expect(created.assignedAgentId).toBe(audit.id);
  });
});
