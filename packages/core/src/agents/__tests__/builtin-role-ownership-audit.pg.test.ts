/**
 * FNXC:BuiltinAgentOwnership 2026-12-03-05:10 (RUFU-701):
 * The symptom verification for RUFU-701, run against real PostgreSQL.
 *
 * The measured production defect: saneca's `Workflow Reviewer` appeared 15 times and 14 complete built-in
 * sets were created in ~15 batches between 2026-10-03 and 2026-10-06, because provisioning answered
 * "who owns this role?" from two `metadata` jsonb keys that its own loser-demoting step DELETED. Once a
 * whole project lost those keys, every store init saw zero owners and created another set — and a
 * run-audit query over that window for agent creation returned NOTHING while no log line named the create,
 * which is why the board looked healthy for eight weeks.
 *
 * So this file asserts BOTH halves of the fix, and the second half is what makes the first half checkable:
 *  1. the failure mode is closed — wholesale provenance loss no longer creates a single new row;
 *  2. the action is observable — every create, heal, demotion, and refusal writes a durable row whose
 *     metadata states which of the four paths ran and the same-name counts that justify it.
 *
 * Rows are read from `project.run_audit_events` directly rather than through a filter API, because the
 * claim being tested is "the row EXISTS in the durable store", not "a reader can find it".
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { AgentStore } from "../agent-store.js";
import { BUILTIN_WORKFLOW_ROLE_AGENT_DEFAULT_LIST as ROLE_DEFAULTS } from "../workflow-role-agent-defaults.js";
import type { AsyncDataLayer } from "../../postgres/data-layer.js";

const PROJECT_ID = "proj_builtin_audit";

interface AuditRow {
  mutationType: string;
  agentId: string;
  runId: string;
  target: string;
  metadata: Record<string, string | number | null>;
}

pgDescribe("built-in ownership provisioning audit (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_builtin_role_audit",
  });

  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);

  const layer = (): AsyncDataLayer => ({ ...h.layer(), projectId: PROJECT_ID });
  const store = (taskStore: ReturnType<SharedPgTaskStoreHarness["store"]> | "none" = h.store()) =>
    new AgentStore({
      rootDir: h.rootDir(),
      asyncLayer: layer(),
      // "none" OMITS the key: passing `undefined` explicitly would re-trigger this default parameter value.
      ...(taskStore === "none" ? {} : { taskStore }),
    });

  const readAudit = async (): Promise<AuditRow[]> => {
    /*
    The bounded best-effort sink buffers accepted rows one level below the emit seam (RUFU-453's drain
    coalesces a 25ms window into one batched insert), so an accepted emit is NOT yet a durable row. Any
    assertion that counts rows a same-process producer just wrote has to drain first — otherwise this file
    would read a real emit as a missing one, which is the opposite of what it exists to prove.
    */
    await h.store().flushRunAuditSink();
    const rows = await h.adminSql()`
      SELECT mutation_type AS "mutationType", agent_id AS "agentId", run_id AS "runId",
             target, metadata
      FROM project.run_audit_events
      WHERE mutation_type IN ('agent:builtin-provisioned', 'agent:builtin-ownership-repair')
      ORDER BY timestamp ASC, id ASC
    `;
    return rows as AuditRow[];
  };

  /*
  Drain, THEN clear — in that order, and both halves are load-bearing. The harness's own reset runs before
  this file's code, so a row accepted late in the previous test can still be sitting in the sink drain and
  lands during THIS test (measured: the create-count assertion saw 9 rows where exactly 5 had been emitted).
  Flushing first converts those stragglers into visible rows; only then can a clear produce a clean slate.
  */
  const beginCleanAuditLog = async () => {
    await h.store().flushRunAuditSink();
    await h.adminSql()`DELETE FROM project.run_audit_events`;
  };

  const countAgentRows = async (name: string): Promise<number> => {
    const rows = await h.adminSql()`
      SELECT count(*)::int AS count FROM project.agents
      WHERE project_id = ${PROJECT_ID} AND name = ${name}
    `;
    return Number(rows[0]?.count ?? 0);
  };

  const ownerCount = async (role: string): Promise<number> => {
    const rows = await h.adminSql()`
      SELECT count(*)::int AS count FROM project.agents
      WHERE project_id = ${PROJECT_ID} AND builtin_role = ${role}
    `;
    return Number(rows[0]?.count ?? 0);
  };

  /** Wholesale provenance loss: strip BOTH jsonb keys from every row, leaving the column untouched. */
  const stripAllProvenanceMirrors = async () => {
    await h.adminSql()`
      UPDATE project.agents
      SET metadata = COALESCE(metadata, '{}'::jsonb)
        - 'builtInWorkflowRole' - 'workflowRole' - 'builtInMemoryAgent'
      WHERE project_id = ${PROJECT_ID}
    `;
  };

  const provisionAll = async (agentStore: AgentStore) => {
    await agentStore.provisionBuiltinWorkflowRoleAgents();
    await agentStore.provisionBuiltinMemoryAgent();
  };

  it("records every create, and heals a wholesale provenance loss WITHOUT creating a row", async () => {
    await beginCleanAuditLog();
    const agentStore = store();
    await provisionAll(agentStore);

    const created = await readAudit();
    const roleNames = ROLE_DEFAULTS.map((definition) => definition.role);
    /*
    One `agent:builtin-provisioned` row per role plus the Memory Keeper: five roles, and this is the ONLY
    event that means "a new agent object exists". Before this card the answer was zero rows for 14 batches.
    */
    expect(created).toHaveLength(5);
    expect(created.map((row) => row.target).sort()).toEqual([...roleNames, "memory-keeper"].sort());
    for (const row of created) {
      expect(row.mutationType).toBe("agent:builtin-provisioned");
      expect(row.agentId).toBe("builtin-provisioning");
      // Synthetic and deterministic: a real agent id would misattribute the decision, and "system" authenticates real mutations.
      expect(row.runId).toBe(`${row.mutationType}:${PROJECT_ID}:${row.target}`);
      expect(row.metadata.ownershipSource).toBe("created");
      expect(row.metadata.outcome).toBeUndefined();
      // The count that justifies a create: nothing shared the name, which the old `findAgentByName` probe could not see.
      expect(Number(row.metadata.sameNameRowCount)).toBe(0);
    }

    // ---- the symptom, replayed ----
    await stripAllProvenanceMirrors();
    await provisionAll(agentStore);

    /*
    The original failure mode asserted gone. With the jsonb keys gone wholesale, the pre-fix store counted
    zero owners for all five identities and created a fresh set under the same display names. Here the
    column still answers the ownership question, so no additional CREATE row and no additional agent row
    exist. Repairs ARE recorded — re-deriving the stripped mirrors onto the surviving owner is a heal worth
    logging — so the invariant is stated over creates and rows, which is what "did not duplicate" means.
    */
    const afterRecovery = await readAudit();
    expect(afterRecovery.filter((row) => row.mutationType === "agent:builtin-provisioned"))
      .toHaveLength(5);
    const repairs = afterRecovery.filter((row) => row.mutationType === "agent:builtin-ownership-repair");
    expect(repairs).toHaveLength(4);
    for (const repair of repairs) {
      expect(repair.metadata.outcome).toBe("re-adopted");
      expect(Number(repair.metadata.sameNameRowCount)).toBe(1);
    }
    for (const role of [...roleNames, "memory-keeper"]) {
      expect(await ownerCount(role)).toBe(1);
    }
    expect(await countAgentRows("Workflow Reviewer")).toBe(1);
  });

  it("re-adopts a provably demoted built-in in place and records the heal", async () => {
    await beginCleanAuditLog();
    const agentStore = store();
    await provisionAll(agentStore);

    // Demote exactly the way the old code could: the column cleared and both mirrors stripped.
    await h.adminSql()`
      UPDATE project.agents
      SET builtin_role = NULL,
          metadata = COALESCE(metadata, '{}'::jsonb)
            - 'builtInWorkflowRole' - 'workflowRole' - 'builtInMemoryAgent'
      WHERE project_id = ${PROJECT_ID} AND builtin_role = 'reviewer'
    `;
    expect(await ownerCount("reviewer")).toBe(0);

    await agentStore.provisionBuiltinWorkflowRoleAgents();

    expect(await ownerCount("reviewer")).toBe(1);
    // The heal must NOT create a second row — that distinction is the whole point of the repair event.
    expect(await countAgentRows("Workflow Reviewer")).toBe(1);

    const repairs = (await readAudit()).filter((row) => row.mutationType === "agent:builtin-ownership-repair");
    expect(repairs.map((row) => row.target)).toContain("reviewer");
    const heal = repairs.find((row) => row.target === "reviewer");
    expect(heal?.metadata.outcome).toBe("re-adopted");
    expect(heal?.metadata.ownershipSource).toBe("re-adopted");
    expect(heal?.metadata.path).toBe("workflow-role");
    // The refusal-shaped counts are written for heals too: the counts are the evidence.
    expect(Number(heal?.metadata.sameNameRowCount)).toBe(1);
    expect(Number(heal?.metadata.sameNameWithoutOwnershipCount)).toBe(1);
  });

  it("refuses an operator-owned same-name collision, records why, and leaves the role unowned", async () => {
    await beginCleanAuditLog();
    /*
    The operator's own agent carries the built-in's display name but none of its identity: no title, no
    managed bundle. Adopting it would conscript the operator's agent into workflow-role routing; creating
    a second same-named row is what made saneca's agent list unreadable. Refusing and RECORDING is the
    only disposition that keeps both the operator's work and the audit trail.
    */
    const agentStore = store();
    await agentStore.createAgent({ name: "Workflow Reviewer", roles: ["custom"] } as never);

    await agentStore.provisionBuiltinWorkflowRoleAgents();

    expect(await ownerCount("reviewer")).toBe(0);
    expect(await countAgentRows("Workflow Reviewer")).toBe(1);

    const refusal = (await readAudit()).find((row) => row.target === "reviewer");
    expect(refusal?.mutationType).toBe("agent:builtin-ownership-repair");
    expect(refusal?.metadata.outcome).toBe("refused-operator-owned");
    expect(Number(refusal?.metadata.sameNameRowCount)).toBe(1);
    expect(Number(refusal?.metadata.sameNameNonEphemeralCount)).toBe(1);
    // The role's own id is the target, so an unowned role is still queryable by role.
    expect(refusal?.target).toBe("reviewer");
  });

  it("demotes a duplicate mirror-claimant and records the loser", async () => {
    await beginCleanAuditLog();
    const agentStore = store();
    await provisionAll(agentStore);

    /*
    Two rows both CLAIM the role through the jsonb mirror while the column stays NULL, which is the shape
    migration 0101 repairs and the runtime must also survive for a database that skipped it. Built with raw
    SQL on purpose: the unique index makes the column-shaped duplicate unrepresentable, so a mirror-only
    duplicate is the only way this state can legitimately exist.

    The claimant is stamped YOUNGER than the live owner on purpose: the collapse rule is `oldest created_at
    wins`, shared by the migration and the store, so the loser is decided by the documented rule rather than
    by whichever row happens to sort first.
    */
    const winner = await h.adminSql()`
      SELECT id FROM project.agents
      WHERE project_id = ${PROJECT_ID} AND builtin_role = 'reviewer' LIMIT 1
    `;
    await h.adminSql()`
      INSERT INTO project.agents
        (project_id, id, name, role, roles, state, created_at, updated_at, metadata, data)
      VALUES (
        ${PROJECT_ID}, 'mirror-claimant', 'Workflow Reviewer', 'reviewer', '["reviewer"]'::jsonb, 'idle',
        '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z',
        '{"builtInWorkflowRole":true,"workflowRole":"reviewer"}'::jsonb, '{}'::jsonb
      )
    `;

    await agentStore.provisionBuiltinWorkflowRoleAgents();

    expect(await ownerCount("reviewer")).toBe(1);
    const demoted = await h.adminSql()`
      SELECT builtin_role AS "builtinRole", metadata FROM project.agents
      WHERE project_id = ${PROJECT_ID} AND id = 'mirror-claimant'
    `;
    expect(demoted[0].builtinRole).toBeNull();
    // The loser loses BOTH halves, so it can no longer read as a built-in that owns nothing.
    expect(demoted[0].metadata.builtInWorkflowRole).toBeUndefined();

    const demotion = (await readAudit()).find(
      (row) => row.metadata.outcome === "demoted-duplicate" && row.metadata.agentId === "mirror-claimant",
    );
    expect(demotion, "the demotion of a duplicate owner must be durable").toBeDefined();
    expect(demotion?.mutationType).toBe("agent:builtin-ownership-repair");
    expect(demotion?.target).toBe("reviewer");
    expect(Number(demotion?.metadata.sameNameRowCount)).toBeGreaterThanOrEqual(2);
    // The surviving owner is named, so "which row won" is answerable without guessing by age.
    expect(demotion?.metadata.ownerAgentId).toBe(winner[0].id);
  });

  it("still provisions when the audit host is absent, so telemetry is never a lifecycle dependency", async () => {
    /*
    The FN-9177 bounded seam is what lets this card's telemetry be added at all. A provisioning path that
    could be stopped by a missing, throwing, or hanging sink would make observability the new outage, so
    the no-audit-store branch must still produce a complete built-in set.
    */
    const agentStore = store("none");
    await beginCleanAuditLog();
    await provisionAll(agentStore);

    for (const role of [...ROLE_DEFAULTS.map((definition) => definition.role), "memory-keeper"]) {
      expect(await ownerCount(role)).toBe(1);
    }
    expect(await readAudit()).toEqual([]);
  });
});
