/**
 * FNXC:AgentConfigActorAttribution 2026-12-13-19:57 (RUFU-1116):
 * Persisted-row proofs for agent config revision attribution (AC1/AC2/AC3 of RUFU-1116).
 *
 * Symptom repro: before RUFU-1116 every row in project.agent_config_revisions carried
 * data->>'source' = 'user' (one hardcoded literal in AgentStore.updateAgent) and a
 * whole-object runtimeConfig diff entry, so an engine idle touch, an agent tool write and
 * a human dashboard save were byte-identical and a clobbered sibling key was invisible.
 * This suite reads the persisted jsonb back (raw harness SQL + getConfigRevisions), never
 * a mock's call arguments, mirroring settings-revision-attribution.test.ts's discipline of
 * composing only immutable, test-owned ids.
 *
 * The .pg.test.ts suffix is required by the PG test naming contract: this file reaches
 * PostgreSQL through the shared pg harness.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { AgentStore } from "../../agents/agent-store.js";
import {
  AGENT_CONFIG_ACTOR_CORE_INTERNAL,
  AGENT_CONFIG_ACTOR_DASHBOARD,
  AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT,
  AGENT_CONFIG_ACTOR_SEED,
  agentConfigActorForAgentTool,
  type AgentConfigRevision,
} from "../../types.js";

const pgTest = pgDescribe;

pgTest("AgentStore config revision actor attribution (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_agent_rev_actor",
    projectId: "proj_agent_rev_actor",
  });

  let agentStore: AgentStore;
  let subjectAgentId: string;
  /** The agent's persisted runtimeConfig AS CREATED: createAgent seeds default keys, so the
   *  tests must spread from this read-back rather than from a hand-written literal. Rows
   *  identified by their recorded actor, never by write order. */
  let baseRuntimeConfig: Record<string, unknown>;

  beforeAll(h.beforeAll);

  beforeEach(async () => {
    await h.beforeEach();
    agentStore = new AgentStore({
      rootDir: h.rootDir(),
      asyncLayer: h.layer(),
    });
    await agentStore.init();
    const agent = await agentStore.createAgent({
      name: "rev-actor-subject",
      roles: ["custom"],
      runtimeConfig: { enabled: true, heartbeatIntervalMs: 3600000, heartbeatIdleStreak: 93 },
    });
    subjectAgentId = agent.id;
    baseRuntimeConfig = { ...((await agentStore.getAgent(agent.id))!.runtimeConfig ?? {}) } as Record<string, unknown>;
    // Pin the knobs the assertions name, so seeded defaults cannot mask them.
    baseRuntimeConfig.enabled = true;
    baseRuntimeConfig.heartbeatIntervalMs = 3600000;
    baseRuntimeConfig.heartbeatIdleStreak = 93;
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

  /** Raw persisted rows for the subject agent, oldest first, straight from the jsonb column. */
  async function persistedRows() {
    const rows = await h.adminDb().execute(sql`
      SELECT data
      FROM project.agent_config_revisions
      WHERE agent_id = ${subjectAgentId}
      ORDER BY created_at ASC, id ASC
    `) as Array<{ data: AgentConfigRevision }>;
    return rows.map((row) => row.data);
  }

  it("AC1: engine touch, agent tool write and dashboard save persist three distinct sources with machine-readable actors", async () => {
    const base = baseRuntimeConfig;

    // (a) engine idle-ladder-equivalent touch
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...base, heartbeatIdleStreak: 94, heartbeatLastNoWorkAt: "2026-11-19T23:57:16.935Z" },
    }, { ...AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT, sessionId: "run-ac1-engine" });

    // (b) agent tool write by a manager acting on the subject
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...base, heartbeatIntervalMs: 600000 },
    }, agentConfigActorForAgentTool("agent-manager-ac1"));

    // (c) human dashboard save
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...base, heartbeatIntervalMs: 900000, enabled: true },
    }, AGENT_CONFIG_ACTOR_DASHBOARD);

    const rows = await persistedRows();
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const engineRow = rows.find((row) => row.actor?.sessionId === "run-ac1-engine")!;
    const agentToolRow = rows.find((row) => row.actor?.agentId === "agent-manager-ac1")!;
    const dashboardRow = rows.find((row) => row.source === "user" && row.actor?.surface === "dashboard")!;

    // The engine touch is never labelled with the human source value.
    expect(engineRow.source).toBe("engine");
    expect(engineRow.actor?.surface).toBe("engine-heartbeat");
    expect(engineRow.actor?.sessionId).toBe("run-ac1-engine");

    expect(agentToolRow.source).toBe("agent");
    expect(agentToolRow.actor?.surface).toBe("agent-tool");
    expect(agentToolRow.actor?.agentId).toBe("agent-manager-ac1");

    expect(dashboardRow.source).toBe("user");
    expect(dashboardRow.actor?.surface).toBe("dashboard");

    // Three distinct source values across the three rows.
    expect(new Set([engineRow.source, agentToolRow.source, dashboardRow.source]).size).toBe(3);
  });

  it("AC2: a single-knob change names the key with two scalars and no untouched sibling appears in any entry", async () => {
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...baseRuntimeConfig, heartbeatIntervalMs: 600000 },
    }, agentConfigActorForAgentTool("agent-manager-ac2"));

    const rows = await persistedRows();
    const row = rows.find((revision) => revision.actor?.agentId === "agent-manager-ac2")!;
    // Exactly one entry: the moved knob, with two scalars. Every other key (seeded defaults,
    // `enabled`, ...) is untouched and absent from the row.
    expect(row.diffs).toEqual([
      { field: "runtimeConfig.heartbeatIntervalMs", oldValue: 3600000, newValue: 600000 },
    ]);
    const serialized = JSON.stringify(row.diffs);
    expect(serialized).not.toContain("enabled");
    expect(row.diffs.some((diff) => diff.field === "runtimeConfig")).toBe(false);
  });

  it("AC3: a stale-read race names the clobbered sibling from the two rows alone", async () => {
    const preLadder = { ...baseRuntimeConfig };

    // (1) engine ladder advances the streak.
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...preLadder, heartbeatIdleStreak: 94 },
    }, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT);

    // (2) agent tool write built from the PRE-ladder snapshot with a new interval: it silently
    // restores heartbeatIdleStreak 94 -> 93 (the measured clobber shape).
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...preLadder, heartbeatIntervalMs: 600000 },
    }, agentConfigActorForAgentTool("agent-manager-ac3"));

    const rows = await persistedRows();
    // Identify rows by their recorded actor, never by write order: same-millisecond created_at
    // values would make positional reads nondeterministic.
    const ladderRow = rows.find((row) => row.actor?.surface === "engine-heartbeat")!;
    const toolRow = rows.find((row) => row.actor?.agentId === "agent-manager-ac3")!;

    // The tool row names the forward interval move AND the backwards streak clobber, each by
    // its own key-level entry.
    expect(toolRow.diffs).toContainEqual({
      field: "runtimeConfig.heartbeatIntervalMs",
      oldValue: 3600000,
      newValue: 600000,
    });
    expect(toolRow.diffs).toContainEqual({
      field: "runtimeConfig.heartbeatIdleStreak",
      oldValue: 94,
      newValue: 93,
    });

    // The untouched sibling never appears, and no row carries the whole-object parent entry.
    for (const row of [ladderRow, toolRow]) {
      expect(row.diffs.some((diff) => diff.field === "runtimeConfig")).toBe(false);
      expect(JSON.stringify(row.diffs)).not.toContain("enabled");
    }
  });

  it("a bare updateAgent with no actor defaults to source system, never user (fail-closed)", async () => {
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...baseRuntimeConfig, heartbeatIntervalMs: 120000 },
    });

    const rows = await persistedRows();
    const row = rows.find((revision) => revision.actor?.surface === "unknown")!;
    expect(row.source).toBe("system");
    expect(row.actor?.surface).toBe("unknown");
  });

  it("AC4: the core-internal and seed surfaces persist system source with their named actor", async () => {
    // The internal bundle/migrate callers and the bulk import/seed paths each name their own
    // surface; both derive system, so they can never masquerade as human or agent writes.
    // Each surface names a distinct entry, and both writes carry the SAME interval so the
    // chain is order-proof: the second write's interval is unchanged from the first, so its
    // diff names only its own knob. Same-millisecond rows can persist in either order, so
    // rows are identified by their recorded actor (the AC3 lesson).
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...baseRuntimeConfig, heartbeatIntervalMs: 300000 },
    }, AGENT_CONFIG_ACTOR_CORE_INTERNAL);
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...baseRuntimeConfig, heartbeatIntervalMs: 300000, heartbeatIdleStreak: 94 },
    }, AGENT_CONFIG_ACTOR_SEED);

    const rows = await persistedRows();
    const coreInternalRow = rows.find((revision) => revision.actor?.surface === "core-internal")!;
    const seedRow = rows.find((revision) => revision.actor?.surface === "seed")!;
    expect(coreInternalRow.source).toBe("system");
    expect(seedRow.source).toBe("system");
    expect(coreInternalRow.diffs).toEqual([
      { field: "runtimeConfig.heartbeatIntervalMs", oldValue: 3600000, newValue: 300000 },
    ]);
    expect(seedRow.diffs).toEqual([
      { field: "runtimeConfig.heartbeatIdleStreak", oldValue: 93, newValue: 94 },
    ]);
  });

  it("a rollback keeps source rollback AND records its actor", async () => {
    await agentStore.updateAgent(subjectAgentId, {
      runtimeConfig: { ...baseRuntimeConfig, heartbeatIntervalMs: 600000 },
    }, AGENT_CONFIG_ACTOR_DASHBOARD);

    const revisions = await agentStore.getConfigRevisions(subjectAgentId);
    const target = revisions.find((revision) => revision.source === "user")!;

    const result = await agentStore.rollbackConfig(subjectAgentId, target.id, agentConfigActorForAgentTool("agent-manager-rollback"));
    expect(result.revision.source).toBe("rollback");
    expect(result.revision.actor?.surface).toBe("agent-tool");
    expect(result.revision.actor?.agentId).toBe("agent-manager-rollback");

    const persisted = await agentStore.getConfigRevisions(subjectAgentId);
    const persistedRollback = persisted.find((revision) => revision.id === result.revision.id)!;
    expect(persistedRollback.actor?.agentId).toBe("agent-manager-rollback");
  });

  it("a pre-fix row shape (no actor, whole-object diff) is tolerated by the readers", async () => {
    // Legacy row shape: readers must not infer anything about the actor from absence.
    const projectIdRows = await h.adminDb().execute(sql`
      SELECT project_id FROM project.agents WHERE id = ${subjectAgentId} LIMIT 1
    `) as Array<{ project_id: string }>;
    await h.adminDb().execute(sql`
      INSERT INTO project.agent_config_revisions (project_id, id, agent_id, data, created_at)
      VALUES (
        ${projectIdRows[0]!.project_id},
        ${`revision-legacy-${Date.now()}`},
        ${subjectAgentId},
        ${JSON.stringify({
          id: "revision-legacy",
          agentId: subjectAgentId,
          createdAt: "2026-11-19T18:28:19.107Z",
          before: { name: "rev-actor-subject", roles: ["custom"], role: "custom", runtimeConfig: { enabled: true, heartbeatIntervalMs: 3600000 }, metadata: {} },
          after: { name: "rev-actor-subject", roles: ["custom"], role: "custom", runtimeConfig: { enabled: true, heartbeatIntervalMs: 900000 }, metadata: {} },
          diffs: [{ field: "runtimeConfig", oldValue: { enabled: true, heartbeatIntervalMs: 3600000 }, newValue: { enabled: true, heartbeatIntervalMs: 900000 } }],
          summary: "Updated runtimeConfig",
          source: "user",
        })}::jsonb,
        '2026-11-19T18:28:19.107Z'
      )
    `);

    const legacy = await agentStore.getConfigRevision(subjectAgentId, "revision-legacy");
    expect(legacy).not.toBeNull();
    expect(legacy!.source).toBe("user");
    expect(legacy!.actor).toBeUndefined();
    expect(legacy!.diffs).toEqual([
      { field: "runtimeConfig", oldValue: { enabled: true, heartbeatIntervalMs: 3600000 }, newValue: { enabled: true, heartbeatIntervalMs: 900000 } },
    ]);
  });
});