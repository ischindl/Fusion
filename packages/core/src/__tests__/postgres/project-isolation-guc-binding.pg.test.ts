import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import postgres, { type Sql } from "postgres";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import {
  FUSION_PROJECT_BYPASS_GUC,
  FUSION_PROJECT_ID_GUC,
  formatProjectIsolationBindingNotice,
  probeProjectIsolationBinding,
} from "../../postgres/connection.js";

/*
FNXC:ProjectIsolationGucContract 2026-11-23-05:42 (RUFU-930):
Characterization test for the session contract every reader outside Fusion has to satisfy.

The operator's report: standing up a second node against an external PostgreSQL 18.6 container
(external `DATABASE_URL` mode, the topology `docs/multi-project.md` names as the only supported
multi-node shape), a role granted `USAGE` on the schema plus `SELECT` on every table returned
`tasks=0` and `audit=0` with NO error and NO hint, which reads as an empty or wrongly-restored
database. Setting `fusion.project_bypass = on` returned all 3217 cards; setting `fusion.project_id`
to one project returned that project only.

Every claim in this file is about behavior that exists today by design. It is a characterization
pin, not a fix: it exists so the documentation added in Step 4 can never drift from the database's
actual answer, and so a future reader of `docs/multi-project.md` has an executable witness.

THE ONE FACT THAT DECIDES WHETHER ANY ZERO HERE MEANS ANYTHING: RLS does not apply to a superuser,
and `FORCE ROW LEVEL SECURITY` does not change that — FORCE subjects the table OWNER, not a
superuser. The role `pnpm pg:test:up` provisions is created `WITH SUPERUSER LOGIN`
(`scripts/pg-test-server.mjs:283`), so a raw client opened on `h.testUrl()` inherits an
RLS-EXEMPT identity and would read every row of every project table under every leg, turning the
whole reproduction into a vacuous pass. The reported reader was an ordinary role granted USAGE plus
SELECT, so every leg here runs `SET ROLE fusion_runtime` — the session-level equivalent of the
`role: "fusion_runtime"` start parameter the production runtime pool uses
(`packages/core/src/postgres/connection.ts`) — and asserts `is_superuser = 'off'` BEFORE it trusts a
single count. A red zero-row leg whose session answered `is_superuser = 'on'` is a harness-identity
error, never a product finding.
*/

const RUNTIME_ROLE = "fusion_runtime";
/*
The GUC names are IMPORTED from the shipped connection module rather than restated here, so a rename in
the product code cannot leave this characterization file describing a parameter that no longer exists.
*/
const PROJECT_ID_GUC = FUSION_PROJECT_ID_GUC;
const PROJECT_BYPASS_GUC = FUSION_PROJECT_BYPASS_GUC;
const POLICY_NAME = "fusion_project_isolation";

/** Project fixture identities. Synthetic ids so no registered project can collide with them. */
const PROJECT_A = "rufu-930-project-a";
const PROJECT_B = "rufu-930-project-b";
/** The quarantine partition the `fusion_assign_project_id` trigger stamps when no project is named. */
const LEGACY_PARTITION = "__legacy_unscoped__";

const STAMP = "2026-11-23T05:42:00.000Z";
const WORKFLOW_IR = { nodes: [], edges: [] } as const;

pgDescribe("project isolation GUC binding (RUFU-930)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_rls_guc",
  });

  /*
  FNXC:ProjectIsolationGucContract 2026-11-23-05:42 (RUFU-930):
  One client, `max: 1`, created per test. Session-level `SET` and `SET ROLE` are
  non-deterministic on `h.adminSql()`, which is a `max: 2` pool — the leg's session
  state and the statement that reads it back must provably share one backend session,
  which is the entire subject of this file.
  */
  let session: Sql | null = null;

  beforeAll(async () => {
    await h.beforeAll();
    /*
    Defensive role bootstrap, the same DO block `connection.test.ts` uses. Migration
    0006:54-58 already creates `fusion_runtime` and grants membership to the applying
    role WHEN THAT APPLIER IS A SUPERUSER, so the repeat costs one statement and removes
    an order dependency on migration history rather than assuming it.
    */
    await h.adminSql().unsafe(`
      DO $$ BEGIN
        BEGIN
          CREATE ROLE ${RUNTIME_ROLE} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
        EXCEPTION WHEN duplicate_object OR unique_violation THEN
          NULL;
        END;
        EXECUTE format('GRANT ${RUNTIME_ROLE} TO %I', current_user);
      END $$
    `);
  });

  beforeEach(async () => {
    await h.beforeEach();
    session = postgres(h.testUrl(), {
      max: 1,
      prepare: false,
      connect_timeout: 5,
      application_name: "fusion-rls-guc-contract-probe",
      onnotice: () => {},
    });
    // First statement of the measuring session: become the identity RLS actually applies to.
    await session.unsafe(`SET ROLE ${RUNTIME_ROLE}`);
  });

  afterEach(async () => {
    if (session) {
      await session.unsafe("RESET ROLE").catch(() => {});
      await session.end({ timeout: 3 }).catch(() => {});
      session = null;
    }
    await h.afterEach();
  });

  /** The measuring session, non-null outside the lifecycle hooks. */
  const reader = (): Sql => {
    if (!session) throw new Error("measuring session is not open in this lifecycle phase");
    return session;
  };

  /**
   * The preflight every visibility leg runs FIRST. `current_setting('is_superuser')` is the
   * only fact that separates "the data is not there" from "this identity may not see it".
   */
  async function assertRlsSubjectIdentity(): Promise<void> {
    const [row] = await reader()<Array<{ current_user: string; is_superuser: string }>>`
      SELECT current_user AS current_user, current_setting('is_superuser') AS is_superuser
    `;
    /*
    The measurement is PRINTED, not merely asserted, so a run of this file is its own evidence. The
    operator-facing claim in `docs/multi-project.md` is that a zero-row answer only means anything for
    an RLS-subject reader; a reader of this test output therefore sees, beside every leg that reports a
    zero, the identity that zero was counted as. Silence here would force a future verifier to re-derive
    the identity from the source rather than read it from the run.
    */
    console.log(
      `[RUFU-930 identity] measuring session: current_user=${row?.current_user} is_superuser=${row?.is_superuser}`,
    );
    expect(row, "a zero-row count from a superuser session proves nothing about RLS").toEqual({
      current_user: RUNTIME_ROLE,
      is_superuser: "off",
    });
  }

  async function count(qualified: string): Promise<number> {
    const rows = (await reader().unsafe(`SELECT count(*)::text AS n FROM ${qualified}`)) as Array<{
      n: string;
    }>;
    return Number(rows[0]?.n);
  }

  /** Seed one project's rows through the admin session, which RLS does not apply to. */
  async function seedWorkflows(projectId: string, ids: string[]): Promise<void> {
    for (const id of ids) {
      await h.adminSql().unsafe(
        `INSERT INTO project.workflows(project_id, id, name, description, ir, layout, kind, created_at, updated_at)
         VALUES ($1, $2, $3, '', $4::jsonb, '{}'::jsonb, 'workflow', $5, $5)`,
        [projectId, id, `${projectId} workflow ${id}`, JSON.stringify(WORKFLOW_IR), STAMP],
      );
    }
  }

  async function seedRegistry(id: string): Promise<void> {
    await h.adminSql().unsafe(
      `INSERT INTO central.projects(id, name, path, created_at, updated_at)
       VALUES ($1, $2, $1, $3, $3)`,
      [id, `Registry row ${id}`, STAMP],
    );
  }

  /** Seed the two-project fixture plus the un-RLS'd registry rows the asymmetry claim rides on. */
  async function seedFixture(): Promise<void> {
    await seedRegistry(PROJECT_A);
    await seedRegistry(PROJECT_B);
    await seedWorkflows(PROJECT_A, ["WF-A1", "WF-A2"]);
    await seedWorkflows(PROJECT_B, ["WF-B1"]);
  }

  it("names fusion_runtime as the only identity whose zero rows mean anything", async () => {
    /*
    This leg is the reason every other leg in this file can be believed. The harness login role
    that `pnpm pg:test:up` provisions is a superuser, and the counter-fact asserted at the bottom
    is the doc bullet in Step 4: an operator who checks the empty-board behavior with a
    superuser-shaped session concludes the contract does not exist.
    */
    await assertRlsSubjectIdentity();

    const [admin] = await h.adminSql()<Array<{ current_user: string; is_superuser: string }>>`
      SELECT current_user AS current_user, current_setting('is_superuser') AS is_superuser
    `;
    expect(
      admin,
      "the harness provisioning role is RLS-exempt, which is why every leg must SET ROLE",
    ).toEqual(expect.objectContaining({ is_superuser: "on" }));
  });

  it("pins the catalog pair that makes an empty project board look real", async () => {
    const [tasks] = await h.adminSql()<
      Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>
    >`
      SELECT c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'project' AND c.relname = 'tasks'
    `;
    expect(tasks).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    const policies = await h.adminSql()<Array<{ polname: string }>>`
      SELECT polname FROM pg_policy WHERE polrelid = 'project.tasks'::regclass ORDER BY polname
    `;
    expect(policies).toEqual([{ polname: POLICY_NAME }]);

    /*
    The discriminator: `central.projects` carries NO RLS at all, which is exactly why a truncated
    project answer sits beside a truthful registry and reads as "the data is there, the board is
    just empty". Recorded in the FNXC:ProjectRuntimeOff note in async-settings.ts as a production
    measurement; asserted here so the docs sentence cannot drift.
    */
    const [central] = await h.adminSql()<Array<{ relrowsecurity: boolean }>>`
      SELECT c.relrowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'central' AND c.relname = 'projects'
    `;
    expect(central).toEqual({ relrowsecurity: false });
  });

  it("counts the forced-RLS project tables so the documented census is recomputed, not copied", async () => {
    /*
    The operator reported 145 project tables carrying RLS enabled AND forced on a production
    database. What that number IS is schema-version dependent, so the docs carry the query that
    recomputes it rather than a copied figure.

    MEASURED OBSERVATION (this schema version, fresh harness database built from the full
    migration chain, PostgreSQL 15.18 embedded payload): 150 of 150 tables in the `project`
    schema answer `relrowsecurity AND relforcerowsecurity` = true — that is, EVERY project table,
    with no exception to remember. Docs cite 150 as this build's measurement and 145 as the
    reported production count, and give this query so any reader can recompute both.
    */
    const [census] = await h.adminSql()<Array<{ forced: string; all: string }>>`
      SELECT
        count(*) FILTER (WHERE c.relrowsecurity AND c.relforcerowsecurity)::text AS forced,
        count(*)::text AS all
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'project' AND c.relkind = 'r'
    `;
    const forced = Number(census?.forced);
    console.log(
      `[RUFU-930 census] project schema: ${forced} of ${census?.all} tables have relrowsecurity AND relforcerowsecurity`,
    );
    // More than 100: the whole `project` schema, not a handful of tables.
    expect(forced).toBeGreaterThan(100);
    expect(forced).toBe(Number(census?.all));
  });

  it("answers zero rows and no error to an unbound reader while the same data answers truthfully elsewhere", async () => {
    await seedFixture();
    await assertRlsSubjectIdentity();

    // The reported symptom, exactly: zero project rows, no error, no hint.
    expect(await count("project.workflows")).toBe(0);
    expect(await count("project.tasks")).toBe(0);

    /*
    ...while the un-RLS'd registry says the database is not empty, and a bypass-bound session in
    the SAME identity counts the very rows that just answered zero. Both halves are needed: the
    zero alone looks like an empty cluster, and the bypass alone looks like a filtering rule.
    */
    const registry = (await reader()<Array<{ id: string }>>`
      SELECT id FROM central.projects WHERE id IN (${PROJECT_A}, ${PROJECT_B}) ORDER BY id
    `).map((row) => row.id);
    expect(registry).toEqual([PROJECT_A, PROJECT_B]);

    await reader().unsafe(`SET "${PROJECT_BYPASS_GUC}" = 'on'`);
    expect(await count("project.workflows")).toBe(3);
  });

  it("scopes one named project to exactly its own rows and nothing else", async () => {
    await seedFixture();
    await assertRlsSubjectIdentity();

    await reader().unsafe(`SET "${PROJECT_ID_GUC}" = '${PROJECT_A}'`);
    const visible = (await reader()<Array<{ id: string }>>`
      SELECT id FROM project.workflows ORDER BY id
    `).map((row) => row.id);
    expect(visible).toEqual(["WF-A1", "WF-A2"]);
    expect(visible, "project B's row must not leak into project A's session").not.toContain("WF-B1");
  });

  it("exposes every tenant at once when the bypass GUC is set, which is the doc's warning", async () => {
    await seedFixture();
    await assertRlsSubjectIdentity();

    await reader().unsafe(`SET "${PROJECT_BYPASS_GUC}" = 'on'`);
    const visible = (await reader()<Array<{ project_id: string; id: string }>>`
      SELECT project_id, id FROM project.workflows ORDER BY project_id, id
    `).map((row) => `${row.project_id}/${row.id}`);
    expect(visible).toEqual([
      `${PROJECT_A}/WF-A1`,
      `${PROJECT_A}/WF-A2`,
      `${PROJECT_B}/WF-B1`,
    ]);
  });

  it("classifies the GUC-free fusion_runtime handle as unbound, the project-named handle as bound, and a bypassed one as cross-tenant", async () => {
    /*
    The boot-path readback measured against a real backend rather than a fake. The production handle is
    a Drizzle session whose `execute` delegates to the same raw execution used here, so wrapping this
    client preserves the shape `createConnectionSetFromUrl` passes to the probe.

    This is the second half of the symptom. Before the readback, a Fusion boot whose startup parameters
    never reached the backend had NO state anywhere naming that fact, so it served an empty-looking
    board that was indistinguishable from a project with nothing in it.
    */
    await seedFixture();
    await assertRlsSubjectIdentity();
    const handle = { execute: (query: string) => reader().unsafe(query) };

    const unbound = await probeProjectIsolationBinding(handle, PROJECT_A);
    expect(unbound).toEqual({
      state: "unbound",
      requestedProjectId: PROJECT_A,
      sessionProjectId: null,
      sessionBypass: null,
      sessionSuperuser: false,
      sessionBypassrls: false,
    });
    const notice = formatProjectIsolationBindingNotice(unbound);
    // Printed so the delivery evidence shows the sentence an operator actually gets, not just that it exists.
    console.log(`[RUFU-930 startup notice] ${notice ?? "(none)"}`);
    expect(notice, "the unbound state is one Fusion itself can be in, so it must speak").not.toBeNull();
    expect(notice).toContain(PROJECT_ID_GUC);
    expect(notice).toContain(PROJECT_BYPASS_GUC);

    await reader().unsafe(`SET "${PROJECT_ID_GUC}" = '${PROJECT_A}'`);
    const bound = await probeProjectIsolationBinding(handle, PROJECT_A);
    expect(bound).toMatchObject({ state: "bound", sessionSuperuser: false });
    expect(formatProjectIsolationBindingNotice(bound)).toBeNull();

    /*
    FNXC:ProjectIsolationGucContract 2026-11-25-10:31 (RUFU-930 code review):
    The two bypass shapes measured as the identity RLS actually applies to, which is what makes them
    provable rather than argued: the same `fusion_runtime` session that just counted exactly project A's
    rows now counts all three, in both parameter shapes, because the policy predicate is an OR. The
    second shape — project id STILL SET plus bypass — is the one a parameter-only read graded `bound`, so
    the visibility half is measured here beside the classification half.
    */
    for (const projectIdGuc of ["reset", "kept"] as const) {
      if (projectIdGuc === "reset") {
        await reader().unsafe(`RESET "${PROJECT_ID_GUC}"`);
      } else {
        await reader().unsafe(`SET "${PROJECT_ID_GUC}" = '${PROJECT_A}'`);
      }
      await reader().unsafe(`SET "${PROJECT_BYPASS_GUC}" = 'on'`);
      const widened = await probeProjectIsolationBinding(handle, PROJECT_A);
      expect(widened).toMatchObject({
        state: "cross-tenant",
        sessionBypass: "on",
        sessionProjectId: projectIdGuc === "reset" ? null : PROJECT_A,
      });
      const widenedNotice = formatProjectIsolationBindingNotice(widened);
      expect(widenedNotice, "a one-project node reading every tenant must say so").not.toBeNull();
      expect(widenedNotice).toContain("[project-isolation-cross-tenant]");
      expect(widenedNotice).not.toContain("EMPTY");
      console.log(`[RUFU-930 startup notice] fusion_runtime with bypass and project id ${projectIdGuc}: ${widenedNotice}`);
      // The classification is not a paper claim: this session really does see both tenants now.
      expect(await count("project.workflows")).toBe(3);
      await reader().unsafe(`RESET "${PROJECT_BYPASS_GUC}"`);
    }
    await reader().unsafe(`SET "${PROJECT_ID_GUC}" = '${PROJECT_A}'`);
    expect(await count("project.workflows"), "and back to exactly project A's rows").toBe(2);
  });

  it("quarantines a bypass write that names no project into __legacy_unscoped__, readable only under bypass", async () => {
    /*
    The Fusion-side shape this reproduces is the unbound default branch of
    `createConnectionSetFromUrl`: `fusion.project_bypass = on` and NO `fusion.project_id`. The
    `fusion_assign_project_id` trigger therefore stamps the quarantine partition rather than
    refusing, and the resulting row is invisible to every single-project session.
    */
    await reader().unsafe(`SET "${PROJECT_BYPASS_GUC}" = 'on'`);
    await reader().unsafe(
      `INSERT INTO project.workflows(id, name, description, ir, layout, kind, created_at, updated_at)
       VALUES ('WF-QUARANTINE', 'quarantined', '', $1::jsonb, '{}'::jsonb, 'workflow', $2, $2)`,
      [JSON.stringify(WORKFLOW_IR), STAMP],
    );

    const written = (await reader()<Array<{ project_id: string }>>`
      SELECT project_id FROM project.workflows WHERE id = 'WF-QUARANTINE'
    `).map((row) => row.project_id);
    expect(written).toEqual([LEGACY_PARTITION]);

    await reader().unsafe(`RESET "${PROJECT_BYPASS_GUC}"`);
    await reader().unsafe(`SET "${PROJECT_ID_GUC}" = 'rufu-930-project-a'`);
    expect(await count("project.workflows")).toBe(0);
  });
});
