/**
 * FNXC:BuiltinAgentOwnership 2026-12-03-04:10 (RUFU-701):
 * PostgreSQL proof for the ownership column and migration 0101 — the layer the bug actually lived in.
 *
 * Why this needs real PostgreSQL and not an in-memory fake: the invariant that stops a duplicate built-in
 * set is a PARTIAL UNIQUE INDEX. A fake cannot refuse what only the database refuses, so a fake-only suite
 * would leave this card's central claim — "a second owner for one (project, role) is unrepresentable" —
 * asserted by the same code that is supposed to enforce it.
 *
 * The three facts pinned per half:
 *  - the index refuses a second owner, and does NOT refuse a same-NAMED ordinary agent (partial, so NULLs
 *    never conflict — an operator naming their own agent "Workflow Reviewer" must stay legal);
 *  - the column survives a metadata write that drops the jsonb mirrors, and is not clobbered by a writer
 *    that carries no ownership claim (the exact `undefined` rule that stops an ordinary write from
 *    re-creating the loss);
 *  - migration 0101 backfills, collapses to ONE owner before the index exists, refuses to launder an
 *    arbitrary string into a role token, and converges on a re-run.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { AgentStore } from "../agent-store.js";
import { asBuiltinAgentRole } from "../workflow-role-agent-defaults.js";
import {
  listAgentRows,
  mergeAgentRow,
  writeAgent,
} from "../../async-stores/async-agent-store.js";
import * as schema from "../../postgres/schema/index.js";
import type { AsyncDataLayer } from "../../postgres/data-layer.js";
import type { Agent } from "../../types.js";

const PROJECT_ID = "proj_builtin_role";
const bind = (layer: AsyncDataLayer): AsyncDataLayer => ({ ...layer, projectId: PROJECT_ID });

const baseAgent = (over: Partial<Agent> & { id: string }): Agent => ({
  name: over.name ?? over.id,
  role: "custom",
  roles: ["custom"],
  description: "",
  soul: "",
  metadata: {},
  state: "idle",
  taskId: null,
  reportsTo: null,
  maxConcurrentRuns: 1,
  maxWorkflowSessions: 1,
  heartbeatIntervalMs: 60_000,
  heartbeatTimeoutMs: 60_000,
  messageResponseMode: "immediate",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastHeartbeatAt: null,
  ...over,
} as Agent);

const rawBuiltinRole = async (layer: AsyncDataLayer, agentId: string): Promise<string | null> => {
  const rows = await layer.db
    .select({ builtinRole: schema.project.agents.builtinRole })
    .from(schema.project.agents)
    .where(and(eq(schema.project.agents.projectId, PROJECT_ID), eq(schema.project.agents.id, agentId)));
  return rows[0]?.builtinRole ?? null;
};

const rawMetadata = async (layer: AsyncDataLayer, agentId: string): Promise<Record<string, unknown>> => {
  const rows = await layer.db
    .select({ metadata: schema.project.agents.metadata })
    .from(schema.project.agents)
    .where(and(eq(schema.project.agents.projectId, PROJECT_ID), eq(schema.project.agents.id, agentId)));
  return (rows[0]?.metadata ?? {}) as Record<string, unknown>;
};

pgDescribe("agents.builtin_role ownership column (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_builtin_role_col",
  });

  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);

  it("refuses a second owner for one (project, role) while allowing a same-NAMED ordinary agent", async () => {
    const layer = bind(h.layer());

    await writeAgent(layer.db, baseAgent({
      id: "owner-reviewer",
      name: "Workflow Reviewer",
      role: "reviewer",
      roles: ["reviewer"],
      builtinRole: "reviewer",
    }), PROJECT_ID);

    /*
    The invariant this card exists for. Drizzle wraps the driver error, so the assertion reaches the CAUSE:
    code 23505 (unique_violation) named by `uq_agents_project_builtin_role`. A refusal from some other
    constraint (a primary key, a NOT NULL) would also reject and would prove nothing about ownership.
    */
    const secondOwner = await writeAgent(layer.db, baseAgent({
      id: "second-reviewer",
      name: "Workflow Reviewer",
      role: "reviewer",
      roles: ["reviewer"],
      builtinRole: "reviewer",
      createdAt: "2026-02-01T00:00:00.000Z",
    }), PROJECT_ID).then(() => null, (error: unknown) => error);
    expect(secondOwner).toBeInstanceOf(Error);
    expect(secondOwner).toMatchObject({ cause: { code: "23505" } });
    expect(String((secondOwner as { cause?: Error }).cause?.message ?? secondOwner))
      .toMatch(/uq_agents_project_builtin_role/);

    /*
    And the partial half: two ordinary agents sharing the built-in display name must stay legal, because
    `builtin_role IS NOT NULL` keeps every NULL out of the unique set. A plain unique index on
    (project_id, builtin_role) would pass the assertion above and break THIS one.
    */
    await writeAgent(layer.db, baseAgent({
      id: "operator-one",
      name: "Workflow Reviewer",
    }), PROJECT_ID);
    await writeAgent(layer.db, baseAgent({
      id: "operator-two",
      name: "Workflow Reviewer",
      createdAt: "2026-03-01T00:00:00.000Z",
    }), PROJECT_ID);

    const sameName = (await listAgentRows(layer.db, undefined, PROJECT_ID))
      .filter((row) => row.name === "Workflow Reviewer");
    expect(sameName.map((row) => row.id).sort())
      .toEqual(["operator-one", "operator-two", "owner-reviewer"]);
    expect(sameName.filter((row) => row.builtinRole === "reviewer").map((row) => row.id))
      .toEqual(["owner-reviewer"]);
  });

  it("keeps ownership authoritative when a metadata write drops the jsonb mirrors", async () => {
    const layer = bind(h.layer());
    await writeAgent(layer.db, baseAgent({
      id: "owner-triage",
      name: "Triage",
      role: "triage",
      roles: ["triage"],
      builtinRole: "triage",
      metadata: { builtInWorkflowRole: true, workflowRole: "triage" },
    }), PROJECT_ID);

    // The loss event, replayed on purpose: a bare-metadata UPDATE with no provenance keys at all.
    await layer.db
      .update(schema.project.agents)
      .set({ metadata: { note: "rewritten by an ordinary edit" } })
      .where(and(eq(schema.project.agents.projectId, PROJECT_ID), eq(schema.project.agents.id, "owner-triage")));

    expect(await rawBuiltinRole(layer, "owner-triage")).toBe("triage");
    const metadata = await rawMetadata(layer, "owner-triage");
    expect(metadata.builtInWorkflowRole).toBeUndefined();
    expect(metadata.workflowRole).toBeUndefined();

    /*
    The merged read still claims the role from the COLUMN with no metadata help. This is the exact read
    provisioning uses, so a project whose mirrors were wholesale deleted still reports one owner and never
    creates a second built-in — the saneca symptom, in one assertion.
    */
    const [row] = await listAgentRows(layer.db, undefined, PROJECT_ID);
    expect(mergeAgentRow(row).builtinRole).toBe("triage");
  });

  it("does not clobber ownership for a writer that carries no claim, and clears it only on an explicit null", async () => {
    const layer = bind(h.layer());
    const owner = baseAgent({
      id: "owner-merger",
      name: "Merger",
      role: "merger",
      roles: ["merger"],
      builtinRole: "merger",
    });
    await writeAgent(layer.db, owner, PROJECT_ID);

    // `builtinRole: undefined` — an ordinary edit that never mentions built-in roles.
    await writeAgent(layer.db, { ...owner, name: "Merger Renamed", builtinRole: undefined }, PROJECT_ID);
    expect(await rawBuiltinRole(layer, "owner-merger")).toBe("merger");

    // `builtinRole: null` — the explicit demotion, which must still be able to clear.
    await writeAgent(layer.db, { ...owner, builtinRole: null }, PROJECT_ID);
    expect(await rawBuiltinRole(layer, "owner-merger")).toBeNull();

    // And the demotion must free the slot: a new owner can now claim the role.
    await writeAgent(layer.db, baseAgent({
      id: "successor-merger",
      name: "Merger",
      role: "merger",
      roles: ["merger"],
      builtinRole: "merger",
      createdAt: "2026-04-01T00:00:00.000Z",
    }), PROJECT_ID);
    expect(await rawBuiltinRole(layer, "successor-merger")).toBe("merger");
  });

  it("reads the column as authority over a stale copy nested in the row payload", async () => {
    const layer = bind(h.layer());
    await writeAgent(layer.db, baseAgent({
      id: "drift-owner",
      name: "Workflow Executor",
      role: "executor",
      roles: ["executor"],
      builtinRole: "executor",
    }), PROJECT_ID);

    // Force the two halves to disagree: the jsonb copy says nothing while the column still owns the role.
    await layer.db
      .update(schema.project.agents)
      .set({ data: { id: "drift-owner", name: "Workflow Executor", builtinRole: null } as never })
      .where(and(eq(schema.project.agents.projectId, PROJECT_ID), eq(schema.project.agents.id, "drift-owner")));

    const [row] = await listAgentRows(layer.db, undefined, PROJECT_ID);
    expect(mergeAgentRow(row).builtinRole).toBe("executor");
    // The vocabulary is closed: a token outside it can never survive the read.
    expect(asBuiltinAgentRole("executor-extra")).toBeUndefined();
  });

  it("survives the AgentStore read path that re-parses rows (listAgents keeps builtinRole)", async () => {
    const layer = bind(h.layer());
    const store = new AgentStore({ rootDir: h.rootDir(), asyncLayer: layer });
    await store.createAgent({
      name: "Memory Keeper",
      roles: ["custom"],
      builtinRole: "memory-keeper",
    } as never);

    const listed = await store.listAgents();
    const keeper = listed.find((agent) => agent.name === "Memory Keeper");
    /*
    `listAgents()` routes rows through `parseAgent()`, whose whitelist silently dropped `builtinRole` while
    this was being built. A dropped field there re-creates the whole bug from the read side — provisioning
    would see zero owners on a project whose column is correct — so it gets pinned at the public surface
    rather than at the row merger alone.
    */
    expect(keeper?.builtinRole).toBe("memory-keeper");
  });

  it("refuses a direct authoring of the provenance mirrors through updateAgent", async () => {
    const layer = bind(h.layer());
    const store = new AgentStore({ rootDir: h.rootDir(), asyncLayer: layer });
    const created = await store.createAgent({ name: "Custom Bot", roles: ["custom"] } as never);

    await expect(store.updateAgent(created.id, {
      metadata: { builtInWorkflowRole: true, workflowRole: "reviewer" },
    } as never)).rejects.toThrow();

    // `builtinRole` is the sanctioned field, and it derives the mirrors rather than accepting them.
    await store.updateAgent(created.id, { builtinRole: "reviewer" });
    expect(await rawBuiltinRole(layer, created.id)).toBe("reviewer");
    const metadata = await rawMetadata(layer, created.id);
    expect(metadata).toMatchObject({ builtInWorkflowRole: true, workflowRole: "reviewer" });
  });
});

/*
FNXC:BuiltinAgentOwnership 2026-12-03-04:10 (RUFU-701):
Migration 0101 replay. This lives in its own describe because it performs DDL: it drops the column and the
index to rebuild the PRE-migration shape, then re-runs the migration file itself. The re-run is what restores
head state, and the final assertion is that the index exists again — so a failure here cannot silently leave
the shared test database behind at a schema older than the rest of the suite expects.
*/
const migrationSql = await readFile(
  fileURLToPath(new URL("../../postgres/migrations/0101_rufu_701_agent_builtin_ownership.sql", import.meta.url)),
  "utf8",
);

pgDescribe("migration 0101 backfill and collapse (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_builtin_role_mig",
  });

  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);

  it("backfills from the jsonb keys, collapses to the oldest owner, then builds the index", async () => {
    const layer = bind(h.layer());
    const { db } = layer;

    // Rebuild the pre-0101 shape: no column, no index, duplicates carried only in jsonb.
    await h.adminSql()`DROP INDEX IF EXISTS project.uq_agents_project_builtin_role`;
    await h.adminSql()`ALTER TABLE project.agents DROP COLUMN IF EXISTS builtin_role`;

    const seed = async (id: string, name: string, createdAt: string, metadata: Record<string, unknown>) => {
      /*
      Raw SQL, not Drizzle: the Drizzle table declaration includes `builtin_role`, so ANY Drizzle insert
      names that column and fails with 42703 against the deliberately pre-migration shape this test builds.
      */
      await h.adminSql()`
        INSERT INTO project.agents
          (project_id, id, name, role, roles, state, task_id, created_at, updated_at, last_heartbeat_at, metadata, data)
        VALUES (
          ${PROJECT_ID}, ${id}, ${name}, 'reviewer', '["reviewer"]'::jsonb, 'idle', NULL,
          ${createdAt}, ${createdAt}, NULL, ${JSON.stringify(metadata)}::jsonb, '{}'::jsonb
        )
      `;
    };

    await seed("dup-old", "Workflow Reviewer", "2026-01-01T00:00:00.000Z", { builtInWorkflowRole: true, workflowRole: "reviewer" });
    await seed("dup-new", "Workflow Reviewer", "2026-05-01T00:00:00.000Z", { builtInWorkflowRole: true, workflowRole: "reviewer" });
    await seed("keeper", "Memory Keeper", "2026-01-02T00:00:00.000Z", { builtInMemoryAgent: true });
    // An arbitrary string in the old key must never become a durable ownership token.
    await seed("bogus", "Bogus", "2026-01-03T00:00:00.000Z", { builtInWorkflowRole: true, workflowRole: "supervisor" });
    // The operator's own same-named agent with no keys at all: outside the unique set, before and after.
    await seed("operator-copy", "Workflow Reviewer", "2026-01-04T00:00:00.000Z", {});

    await h.adminSql().unsafe(migrationSql);

    const roles = Object.fromEntries(
      (await db
        .select({ id: schema.project.agents.id, builtinRole: schema.project.agents.builtinRole })
        .from(schema.project.agents)
        .where(eq(schema.project.agents.projectId, PROJECT_ID))
        .orderBy(schema.project.agents.id))
        .map((row) => [row.id, row.builtinRole]),
    );
    expect(roles).toEqual({
      "bogus": null,
      "dup-new": null,
      "dup-old": "reviewer",
      "keeper": "memory-keeper",
      "operator-copy": null,
    });

    /*
    The loser loses BOTH halves. A row that kept `builtInWorkflowRole = true` while owning nothing would
    still read as a built-in through `isBuiltinWorkflowRoleAgent` — the disagreement the runtime demotion
    path already avoids, which is why the migration applies the same rule.
    */
    const loser = await rawMetadata(layer, "dup-new");
    expect(loser.builtInWorkflowRole).toBeUndefined();
    expect(loser.workflowRole).toBeUndefined();

    // The index now exists, which is the only reason the collapse had to precede it.
    const indexes = await h.adminSql()`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'project' AND tablename = 'agents'
        AND indexname = 'uq_agents_project_builtin_role'
    `;
    expect(indexes.length).toBe(1);
    const lateOwner = await db.insert(schema.project.agents).values({
      projectId: PROJECT_ID,
      id: "late-second-owner",
      name: "Workflow Reviewer",
      role: "reviewer",
      roles: ["reviewer"],
      state: "idle",
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
      builtinRole: "reviewer",
      metadata: {} as never,
      data: {} as never,
    }).then(() => null, (error: unknown) => error);
    expect(lateOwner).toMatchObject({ cause: { code: "23505" } });
  });

  it("converges on a re-run rather than re-collapsing or failing", async () => {
    const layer = bind(h.layer());
    await h.adminSql()`DROP INDEX IF EXISTS project.uq_agents_project_builtin_role`;
    await h.adminSql()`ALTER TABLE project.agents DROP COLUMN IF EXISTS builtin_role`;
    await h.adminSql()`
      INSERT INTO project.agents
        (project_id, id, name, role, roles, state, task_id, created_at, updated_at, last_heartbeat_at, metadata, data)
      VALUES (
        ${PROJECT_ID}, 'converge-owner', 'Workflow Reviewer', 'reviewer', '["reviewer"]'::jsonb, 'idle', NULL,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL,
        '{"builtInWorkflowRole":true,"workflowRole":"reviewer"}'::jsonb, '{}'::jsonb
      )
    `;

    await h.adminSql().unsafe(migrationSql);
    const first = await rawBuiltinRole(layer, "converge-owner");
    await h.adminSql().unsafe(migrationSql);

    /*
    Idempotence is load-bearing: an upgrade that re-applies migrations must not resurrect the jsonb mirrors
    or re-run the collapse against rows the first pass already cleared.
    */
    expect(await rawBuiltinRole(layer, "converge-owner")).toBe(first);
    expect(first).toBe("reviewer");

    const indexes = await h.adminSql()`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'project' AND tablename = 'agents'
        AND indexname = 'uq_agents_project_builtin_role'
    `;
    expect(indexes.length).toBe(1);
  });
});
