/**
 * FNXC:BuiltinAgentOwnership 2026-12-18-13:45 (RUFU-1510):
 * PostgreSQL proof that `AgentStore.rollbackConfig` never lets a historical metadata snapshot outrank the
 * `agents.builtin_role` authority column.
 *
 * Symptom repro (census section "Metadata-write census (RUFU-1319)", REPLACES (UNGUARDED) row):
 * `rollbackConfig` restored a revision's `before` snapshot through the private `writeAgent`, bypassing
 * `updateAgent`'s `assertBuiltinProvenanceMirrorsUnchanged` guard AND the `applyBuiltinOwnershipMirrors`
 * re-derivation. Because `snapshotToAgentConfig` deliberately does not carry `builtinRole`, the column
 * survived a rollback while its three jsonb mirrors were replaced by the stale snapshot object — so the
 * persisted row could silently disagree with its own authority column, desynchronizing every mirror-keyed
 * reader (`agent-role-policy.ts`, `ai/agent-effective-model.ts`, dashboard badges) with no guarded door
 * able to repair it (the guard refuses authored mirror changes).
 *
 * The invariant this suite pins, across every enumerated snapshot state: after ANY rollback the persisted
 * mirrors equal the derivation of the surviving `builtin_role` column — re-derived when the column names a
 * role, stripped when it is NULL — while every NON-mirror metadata key still restores history verbatim (the
 * rollback contract is untouched).
 *
 * The .pg.test.ts suffix is required by the PG test naming contract: this file reaches PostgreSQL through
 * the shared pg harness.
 */

import { it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { AgentStore } from "../agent-store.js";
import { BUILTIN_MEMORY_AGENT_PROVENANCE_KEY } from "../memory-agent-defaults.js";

const pgTest = pgDescribe;

pgTest("AgentStore rollbackConfig provenance mirror re-derivation (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_agent_rollback_mirrors",
    projectId: "proj_agent_rollback_mirrors",
  });

  let agentStore: AgentStore;
  let agentId: string;

  beforeAll(h.beforeAll);

  beforeEach(async () => {
    await h.beforeEach();
    agentStore = new AgentStore({
      rootDir: h.rootDir(),
      asyncLayer: h.layer(),
    });
    await agentStore.init();
    /*
    FNXC:BuiltinAgentOwnership 2026-12-18-13:45 (RUFU-1510):
    init() runs built-in role provisioning, which claims all five built-in roles through the partial
    unique index on (project_id, builtin_role). Release those claims in this test-owned fixture so
    the subject agent can exercise the sanctioned column door; the suite never reads the provisioned
    rows, only the unique index they occupy.
    */
    await h.adminDb().execute(sql`UPDATE project.agents SET builtin_role = NULL`);
    const agent = await agentStore.createAgent({
      name: "rollback-mirror-subject",
      roles: ["custom"],
    });
    agentId = agent.id;
  });

  afterEach(async () => {
    try {
      await agentStore.close();
    } catch {
      // best-effort
    }
    await h.afterEach();
  });

  afterAll(h.afterAll);

  /** The persisted metadata jsonb column, read raw — never a mock's call arguments. */
  async function persistedMetadata(): Promise<Record<string, unknown>> {
    const rows = await h.adminDb().execute(sql`
      SELECT metadata
      FROM project.agents
      WHERE id = ${agentId}
    `) as Array<{ metadata: Record<string, unknown> }>;
    return rows[0]!.metadata ?? {};
  }

  /** Find the subject agent's revision by its AFTER snapshot content — revision rows share a
   *  millisecond-granular createdAt and ASC ordering ties are nondeterministic, so rows are
   *  identified by what they record, never by position (the actor-suite lesson). */
  async function revisionWithAfter(predicate: (snapshot: Record<string, unknown>) => boolean): Promise<{ id: string }> {
    const revisions = await agentStore.getConfigRevisions(agentId);
    const found = revisions.find((revision) => predicate(revision.after as unknown as Record<string, unknown>));
    expect(found, "no revision matches the expected after-snapshot").toBeDefined();
    return found!;
  }

  it("(a) rollback to a pre-promotion revision keeps the column and re-derives the mirrors", async () => {
    // R1: an ordinary config change while the agent has NO provenance keys; its `before` snapshot is
    // therefore the creation-era metadata without mirrors. At this point it is the only revision.
    await agentStore.updateAgent(agentId, {
      runtimeConfig: { heartbeatIntervalMs: 600_000 },
    });
    const r1 = await revisionWithAfter(
      (snapshot) => (snapshot.runtimeConfig as Record<string, unknown>)?.heartbeatIntervalMs === 600_000,
    );

    // R2: promote through the sanctioned column door; mirrors are re-derived to "executor".
    await agentStore.updateAgent(agentId, { builtinRole: "executor" });

    // Roll back to R1: the snapshot carries no mirrors, the column still says "executor".
    const result = await agentStore.rollbackConfig(agentId, r1.id);

    // The authority column survives the rollback (snapshotToAgentConfig never carries it)...
    expect(result.agent.builtinRole).toBe("executor");
    expect((await agentStore.getAgent(agentId))!.builtinRole).toBe("executor");

    // ...and the persisted mirrors are re-derived from it, not replaced by the stale snapshot object.
    const persisted = await persistedMetadata();
    expect(persisted.builtInWorkflowRole).toBe(true);
    expect(persisted.workflowRole).toBe("executor");
    expect(persisted[BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]).toBeUndefined();

    // The read-back through the store agrees with the raw column.
    const agent = (await agentStore.getAgent(agentId))!;
    expect(agent.metadata.builtInWorkflowRole).toBe(true);
    expect(agent.metadata.workflowRole).toBe("executor");
  });

  it("(b) a snapshot carrying STALE mirrors for a different role never wins over the current column", async () => {
    // Engineer era, then a revision whose `before` snapshot carries the EXECUTOR mirrors...
    await agentStore.updateAgent(agentId, { builtinRole: "executor" });
    await agentStore.updateAgent(agentId, { title: "stale-mirror-probe" });
    const staleMirrorRevision = await revisionWithAfter((snapshot) => snapshot.title === "stale-mirror-probe");

    // ...then reassign the column to memory-keeper (its era mirror is `builtInMemoryAgent`).
    await agentStore.updateAgent(agentId, { builtinRole: "memory-keeper" });

    // Roll back to the executor-era revision: the stale snapshot mirrors must lose to the column.
    await agentStore.rollbackConfig(agentId, staleMirrorRevision.id);

    const agent = (await agentStore.getAgent(agentId))!;
    expect(agent.builtinRole).toBe("memory-keeper");

    const persisted = await persistedMetadata();
    expect(persisted[BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]).toBe(true);
    expect(persisted.builtInWorkflowRole).toBeUndefined();
    expect(persisted.workflowRole).toBeUndefined();
  });

  it("(c) the rollback contract is intact: non-mirror keys still restore history verbatim", async () => {
    // History era: customKey = "old" (R1's `after` carries "old"; R2's `before` carries it too).
    await agentStore.updateAgent(agentId, { metadata: { customKey: "old" } });

    // Later era: customKey = "new" (R2's `before` carries "old").
    await agentStore.updateAgent(agentId, { metadata: { customKey: "new" } });
    const laterRevision = await revisionWithAfter(
      (snapshot) => (snapshot.metadata as Record<string, unknown>)?.customKey === "new",
    );

    // Roll back to R2: everything except derived mirrors restores the history.
    await agentStore.rollbackConfig(agentId, laterRevision.id);

    const persisted = await persistedMetadata();
    expect(persisted.customKey).toBe("old");
  });

  it("(d) a NULL column strips mirrors that a stale snapshot carries; they are never resurrected", async () => {
    // Executor era, then a revision whose `before` snapshot carries the executor mirrors...
    await agentStore.updateAgent(agentId, { builtinRole: "executor" });
    await agentStore.updateAgent(agentId, { title: "null-column-probe" });
    const mirrorBearingRevision = await revisionWithAfter((snapshot) => snapshot.title === "null-column-probe");

    // ...then demote: the column goes NULL and the current mirrors are stripped.
    await agentStore.updateAgent(agentId, { builtinRole: null });

    // Roll back to the mirror-bearing revision: the snapshot resurrects executor mirrors, but the
    // column is NULL, so the derivation strips them (applyBuiltinOwnershipMirrors returns `rest`).
    await agentStore.rollbackConfig(agentId, mirrorBearingRevision.id);

    const agent = (await agentStore.getAgent(agentId))!;
    // The persisted column is NULL: read the raw column, not the parsed projection.
    const columns = await h.adminDb().execute(sql`
      SELECT builtin_role
      FROM project.agents
      WHERE id = ${agentId}
    `) as Array<{ builtin_role: string | null }>;
    expect(columns[0]!.builtin_role).toBeNull();
    expect(agent.builtinRole ?? null).toBeNull();

    const persisted = await persistedMetadata();
    expect(persisted.builtInWorkflowRole).toBeUndefined();
    expect(persisted.workflowRole).toBeUndefined();
    expect(persisted[BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]).toBeUndefined();
  });
});