import { describe, it, expect, afterEach, afterAll } from "vitest";
import {
  createConnectionSet,
  createConnectionSetFromUrl,
  verifyConnection,
  DatabaseConnectionError,
  resolvePoolMax,
  DEFAULT_POOL_MAX,
  FUSION_PROJECT_ID_GUC,
  FUSION_PROJECT_BYPASS_GUC,
  PROJECT_ISOLATION_BINDING_PROBE_BUDGET_MS,
  probeProjectIsolationBinding,
  formatProjectIsolationBindingNotice,
  type ProjectIsolationBindingHandle,
  type ProjectIsolationBindingState,
  type ResolvedBackend,
} from "../../postgres/connection.js";
import { resolveBackendWithOptions } from "../../postgres/backend-resolver.js";
import { redactConnectionString } from "../../postgres/credential-redact.js";
import { DEFAULT_PROJECT_SETTINGS } from "../../config/settings-schema.js";

// FNXC:PgTestAuthFix 2026-07-14-07:35:
// Use FUSION_PG_TEST_URL_BASE (which includes credentials on CI) instead of the
// bare FUSION_PG_TEST_URL default that omits user/password, causing postgres.js
// to fall back to the OS user ('runner' on GitHub Actions) and fail auth.
// FNXC:PgTestReservedPorts 2026-12-09-22:50 (RUFU-848): the fallback is the harness's
// code-owned default (25432), never the global PostgreSQL port 5432.
import { DEFAULT_PG_TEST_URL_BASE } from "../../__test-utils__/pg-test-defaults.js";
const PG_TEST_URL =
  process.env.FUSION_PG_TEST_URL ??
  `${process.env.FUSION_PG_TEST_URL_BASE ?? DEFAULT_PG_TEST_URL_BASE}/postgres`;

const PG_AVAILABLE =
  process.env.FUSION_PG_TEST_SKIP !== "1" && Boolean(PG_TEST_URL);

/*
FNXC:PostgresPool 2026-11-06-21:23 (RUFU-483):
`resolvePoolMax` deliberately falls through to `process.env` when `options.env` does not carry the key
(`options.env?.[KEY] ?? process.env[KEY]`), so every assertion in this file about the SHIPPED default is
only meaningful with an ambient value out of the way. A deployment that already exports
`FUSION_PG_POOL_MAX` — the production RunFusion host does, at 8 — would otherwise turn "no override
resolves to the default" into "no override resolves to whatever this operator happened to set", which is
exactly the vacuous-guard shape RUFU-483's regression must not inherit. Snapshot, clear for this file,
restore in `afterAll` so no sibling file inherits the mutation.
*/
const AMBIENT_POOL_MAX = process.env.FUSION_PG_POOL_MAX;
delete process.env.FUSION_PG_POOL_MAX;
afterAll(() => {
  if (AMBIENT_POOL_MAX !== undefined) process.env.FUSION_PG_POOL_MAX = AMBIENT_POOL_MAX;
});

/**
 * Helper: skip tests when no PostgreSQL is reachable. The existing Homebrew
 * instance on localhost:5432 is the default; set FUSION_PG_TEST_URL to point
 * elsewhere, or FUSION_PG_TEST_SKIP=1 to skip integration tests.
 */
const pgDescribe = PG_AVAILABLE ? describe : describe.skip;

describe("connection: runtime pool configuration", () => {
  /*
   * FNXC:PostgresPool 2026-11-06-21:23 (RUFU-483): the shipped default used to be 3, which put every
   * dashboard HTTP read in the same three-connection queue the engine lanes occupy. The production
   * measurement is in `connection.ts`; this is the part of it that must NEVER depend on PostgreSQL,
   * because a pg-only guard is skipped into vacuity wherever the pg suite is skipped. The headroom
   * bound is derived from the settings-schema executor default plus the four documented extra lane
   * families, so raising `maxConcurrent` widens the requirement instead of silently invalidating it.
   */
  it("ships a default above the legacy 3 and above the documented engine-lane footprint", () => {
    /** The value that caused the 10.8-17.1 s / 26-32 s board paints reported in RUFU-483. */
    const LEGACY_DEFAULT_POOL_MAX = 3;
    // (a) the constant really moved off the buggy value.
    expect(DEFAULT_POOL_MAX).toBeGreaterThan(LEGACY_DEFAULT_POOL_MAX);
    // (b) at least 3 slots of dashboard-read headroom over the legacy ceiling — the margin the
    // measured relief (limit=1 13.1 s -> 0.5-3.0 s) is attributable to.
    expect(DEFAULT_POOL_MAX).toBeGreaterThanOrEqual(LEGACY_DEFAULT_POOL_MAX + 3);
    // (c) the default covers the documented lane footprint it was sized against:
    //   - `maxConcurrent` executor lanes (settings-schema default 2),
    //   - the planning lane,
    //   - the plan-review lane,
    //   - the code-review lane,
    //   - the merge lane,
    //   - scheduler + heartbeat housekeeping queries.
    const documentedLaneFootprint =
      DEFAULT_PROJECT_SETTINGS.maxConcurrent /* executor lanes */ +
      1 /* planning */ +
      1 /* plan-review */ +
      1 /* code-review */ +
      1 /* merge */ +
      1 /* scheduler/heartbeat housekeeping */;
    expect(DEFAULT_POOL_MAX).toBeGreaterThanOrEqual(documentedLaneFootprint + 3);
    // The headroom is what the guard is about; state it so a future trim to the bare footprint
    // (which reintroduces dashboard queueing) fails here rather than in a slow dashboard.
    expect(DEFAULT_POOL_MAX - documentedLaneFootprint).toBeGreaterThanOrEqual(3);
  });

  it("uses default, valid environment, and explicit override precedence", () => {
    expect(resolvePoolMax({ env: {} })).toBe(DEFAULT_POOL_MAX);
    expect(resolvePoolMax({ env: { FUSION_PG_POOL_MAX: "12" } })).toBe(12);
    expect(resolvePoolMax({ poolMax: 7, env: { FUSION_PG_POOL_MAX: "12" } })).toBe(7);
  });

  it.each(["", "1.5", "nope", "0", "-1", "501"])("warns and falls back for invalid environment value %j", (value) => {
    const warnings: string[] = [];
    expect(resolvePoolMax({ env: { FUSION_PG_POOL_MAX: value }, onWarning: (message) => warnings.push(message) }))
      .toBe(DEFAULT_POOL_MAX);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("FUSION_PG_POOL_MAX");
  });
});

describe("connection: createConnectionSet (embedded mode guard)", () => {
  it("throws in embedded mode without a resolved URL", async () => {
    await expect(createConnectionSet({})).rejects.toThrow(/embedded mode/);
  });
});

describe("connection: DatabaseConnectionError credential redaction (VAL-CONN-004, VAL-CONN-005)", () => {
  it("error message redacts the password from the URL", () => {
    const url = "postgresql://admin:s3cr3tP@ss@badhost.invalid:5432/fusion";
    const err = new DatabaseConnectionError(url, new Error("ECONNREFUSED"));
    expect(err.message).not.toContain("s3cr3tP@ss");
    expect(err.message).toContain("********");
    expect(err.message).toContain("ECONNREFUSED");
    expect(err.message).toContain("badhost.invalid");
  });

  it("error message redacts passwords from the cause message too", () => {
    const url = "postgresql://admin:hunter2@10.0.0.99:5432/db";
    const cause = new Error("Connection to postgresql://admin:hunter2@10.0.0.99:5432/db refused");
    const err = new DatabaseConnectionError(url, cause);
    expect(err.message).not.toContain("hunter2");
    expect(err.message).toContain("refused");
  });

  it("safeUrl property is redacted", () => {
    const url = "postgresql://admin:pw@host:5432/db";
    const err = new DatabaseConnectionError(url, new Error("fail"));
    expect(err.safeUrl).not.toContain(":pw@");
    expect(err.safeUrl).toContain("********");
  });
});

describe("connection: verifyConnection fails loudly for unreachable URLs (VAL-CONN-004)", () => {
  it("throws DatabaseConnectionError for an unreachable host", async () => {
    const badUrl = "postgresql://nobody:nobody@127.0.0.1:1/nonexistent";
    await expect(verifyConnection(badUrl, 2)).rejects.toThrow(DatabaseConnectionError);
  });

  it("the thrown error does not contain the password", async () => {
    const password = "superSecretPassword123";
    const badUrl = `postgresql://nobody:${password}@127.0.0.1:1/nonexistent`;
    try {
      await verifyConnection(badUrl, 2);
      expect.fail("Should have thrown");
    } catch (error) {
      const err = error as Error;
      expect(err.message).not.toContain(password);
    }
  });
});

pgDescribe("connection: external PostgreSQL integration (VAL-CONN-002)", () => {
  let connections: Awaited<ReturnType<typeof createConnectionSetFromUrl>> | null = null;

  afterEach(async () => {
    if (connections) {
      await connections.close();
      connections = null;
    }
  });

  it("connects to the external PostgreSQL and ping succeeds", async () => {
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: false,
    };
    connections = await createConnectionSetFromUrl(backend, { poolMax: 2, connectTimeoutSeconds: 5 });
    await connections.ping();
  });

  it("runtime and migration Drizzle instances are usable", async () => {
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: false,
    };
    connections = await createConnectionSetFromUrl(backend, { poolMax: 2, connectTimeoutSeconds: 5 });
    // Execute a simple query via the Drizzle runtime instance.
    const result = await connections.runtime.execute("SELECT 1 as val");
    expect(result).toBeDefined();
  });

  it("reserves dedicated health and migration work outside the runtime pool", async () => {
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: false,
    };
    connections = await createConnectionSetFromUrl(backend, { poolMax: 1, connectTimeoutSeconds: 5 });
    const runtimeRows = await connections.runtime.execute("SELECT pg_backend_pid() AS pid") as unknown as Array<{ pid: number }>;
    const healthRows = await connections.health.execute("SELECT pg_backend_pid() AS pid") as unknown as Array<{ pid: number }>;
    const migrationRows = await connections.migration.execute("SELECT pg_backend_pid() AS pid") as unknown as Array<{ pid: number }>;
    expect(new Set([runtimeRows[0]?.pid, healthRows[0]?.pid, migrationRows[0]?.pid]).size).toBe(3);
  });

  it("keeps health probes available while the one-slot runtime pool is busy", async () => {
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: false,
    };
    connections = await createConnectionSetFromUrl(backend, { poolMax: 1, connectTimeoutSeconds: 5 });
    const heldRuntime = connections.runtime.execute("SELECT pg_sleep(0.2)");
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(connections.ping()).resolves.toBeUndefined();
    await expect(connections.health.execute("SELECT 1")).resolves.toBeDefined();
    await heldRuntime;
  });

  it("reserves migration work on a session separate from the runtime pool", async () => {
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: false,
    };
    connections = await createConnectionSetFromUrl(backend, { poolMax: 3, connectTimeoutSeconds: 5 });
    const runtimeRows = await connections.runtime.execute("SELECT pg_backend_pid() AS pid") as unknown as Array<{ pid: number }>;
    const migrationRows = await connections.migration.execute("SELECT pg_backend_pid() AS pid") as unknown as Array<{ pid: number }>;
    expect(migrationRows[0]?.pid).not.toBe(runtimeRows[0]?.pid);
  });

  it("close() cleanly shuts down the pool without error", async () => {
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: false,
    };
    connections = await createConnectionSetFromUrl(backend, { poolMax: 1, connectTimeoutSeconds: 5 });
    await connections.close();
    connections = null; // prevent double-close in afterEach
  });

  it("exposes the resolved runtime pool ceiling on the connection set (RUFU-483)", async () => {
    /*
     * FNXC:PostgresPool 2026-11-06-21:23 (RUFU-483): `/metrics` renders this number as
     * `fusion_postgres_pool_max`, so the occupancy gauge's denominator comes from the pool that was
     * actually built rather than from a re-derivation of the resolution order. The dedicated
     * health/migration sessions stay `max: 1` and are excluded from it.
     */
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: false,
    };
    connections = await createConnectionSetFromUrl(backend, { connectTimeoutSeconds: 5 });
    expect(connections.poolMax).toBe(DEFAULT_POOL_MAX);
    await connections.close();
    connections = null;

    connections = await createConnectionSetFromUrl(backend, {
      env: { FUSION_PG_POOL_MAX: "4" },
      connectTimeoutSeconds: 5,
    });
    expect(connections.poolMax).toBe(4);
  });

  it("binds runtime sessions to one project while migration sessions retain explicit bypass", async () => {
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: false,
    };
    const bootstrap = await createConnectionSetFromUrl(backend, {
      poolMax: 1,
      connectTimeoutSeconds: 5,
    });
    await bootstrap.migration.execute(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fusion_runtime') THEN
          CREATE ROLE fusion_runtime NOLOGIN NOSUPERUSER;
        END IF;
        EXECUTE format('GRANT fusion_runtime TO %I', current_user);
      END $$
    `);
    await bootstrap.close();
    connections = await createConnectionSetFromUrl(backend, {
      poolMax: 1,
      connectTimeoutSeconds: 5,
      projectId: "project-a",
      useRuntimeRole: true,
    });
    const runtime = await connections.runtime.execute(
      "SELECT current_user AS current_user, current_setting('fusion.project_id', true) AS project_id, current_setting('fusion.project_bypass', true) AS bypass",
    ) as unknown as Array<{ current_user: string; project_id: string; bypass: string | null }>;
    const migration = await connections.migration.execute(
      "SELECT current_setting('fusion.project_bypass', true) AS bypass",
    ) as unknown as Array<{ bypass: string }>;
    expect(runtime[0]).toEqual({ current_user: "fusion_runtime", project_id: "project-a", bypass: null });
    expect(migration[0]).toEqual({ bypass: "on" });
  });

  it("wires the binding readback to the warning channel and names the one unsafe stance a real backend can produce (RUFU-930)", async () => {
    /*
    FNXC:ProjectIsolationGucContract 2026-11-23-06:20 (RUFU-930):
    This call site is the card's only new product behavior, and no pure-unit seam can reach it: the fakes
    in the binding-readback block prove the classification and the sentence, not that `createConnectionSet-
    FromUrl` hands the sentence to `onWarning`.

    FNXC:ProjectIsolationGucContract 2026-11-25-10:31 (RUFU-930 code review):
    The first version of this test proved only silence, and its bound leg omitted `useRuntimeRole` for
    convenience — which meant it had connected as the harness's SUPERUSER login role and been told
    `bound` for it. That convenience was the reviewer's finding in miniature, so this file now proves the
    positive half against a real backend instead of declaring it unreachable:
      - project-bound AND assuming the non-superuser `fusion_runtime` role -> `bound`, silence;
      - the SAME project-bound URL with `useRuntimeRole` off, i.e. connected as the provisioning
        superuser -> `rls-exempt` AND one notice on the warning channel, because that node really does
        read every tenant's rows whatever `fusion.project_id` says;
      - the two administrative shapes (explicit-bypass default, `bypassProjectIsolation: false`) stay silent.
    What a server that HONORS its startup parameters still cannot produce is an `unbound` or `mismatch`
    binding, so those two stay covered at the fake-handle seam — the only seam where such a handle can be
    constructed at all — and that limit is stated here rather than silently left unproven.
    */
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: false,
    };
    /** An isolation notice always names at least one of the two parameters; the pooler warning never does. */
    const isolationNotices = (messages: string[]) =>
      messages.filter(
        (m) => m.includes(FUSION_PROJECT_ID_GUC) || m.includes(FUSION_PROJECT_BYPASS_GUC),
      );

    /*
    Self-contained role bootstrap: the bound leg below needs `fusion_runtime` to exist and to be
    grantable to the login role, and this test must not inherit that from a sibling's execution order.
    */
    const bootstrap = await createConnectionSetFromUrl(backend, {
      poolMax: 1,
      connectTimeoutSeconds: 5,
    });
    await bootstrap.migration.execute(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fusion_runtime') THEN
          CREATE ROLE fusion_runtime NOLOGIN NOSUPERUSER;
        END IF;
        EXECUTE format('GRANT fusion_runtime TO %I', current_user);
      END $$
    `);
    await bootstrap.close();

    const boundWarnings: string[] = [];
    connections = await createConnectionSetFromUrl(backend, {
      poolMax: 1,
      connectTimeoutSeconds: 5,
      projectId: "project-a",
      useRuntimeRole: true,
      onWarning: (message) => boundWarnings.push(message),
    });
    const binding = await probeProjectIsolationBinding(
      connections.health as unknown as ProjectIsolationBindingHandle,
      "project-a",
    );
    expect(binding).toMatchObject({
      state: "bound",
      sessionProjectId: "project-a",
      sessionSuperuser: false,
      sessionBypassrls: false,
    });
    expect(isolationNotices(boundWarnings)).toEqual([]);
    await connections.close();
    connections = null;

    /*
    The over-visible stance a real backend will hand a project-bound node for free: the right
    `fusion.project_id`, delivered to a role that row-level security does not reach. Printed rather than
    only asserted, so a run of this file shows the sentence an operator gets.
    */
    const exemptWarnings: string[] = [];
    connections = await createConnectionSetFromUrl(backend, {
      poolMax: 1,
      connectTimeoutSeconds: 5,
      projectId: "project-a",
      onWarning: (message) => exemptWarnings.push(message),
    });
    const exempt = await probeProjectIsolationBinding(
      connections.health as unknown as ProjectIsolationBindingHandle,
      "project-a",
    );
    expect(exempt).toMatchObject({ state: "rls-exempt", sessionSuperuser: true });
    const exemptNotices = isolationNotices(exemptWarnings);
    expect(exemptNotices, "an exempt identity is not a healthy binding").toHaveLength(1);
    expect(exemptNotices[0]).toContain("[project-isolation-rls-exempt]");
    console.log(`[RUFU-930 startup notice] ${exemptNotices[0]}`);
    await connections.close();
    connections = null;

    const bypassWarnings: string[] = [];
    connections = await createConnectionSetFromUrl(backend, {
      poolMax: 1,
      connectTimeoutSeconds: 5,
      onWarning: (message) => bypassWarnings.push(message),
    });
    expect(isolationNotices(bypassWarnings)).toEqual([]);
    await connections.close();
    connections = null;

    const unboundWarnings: string[] = [];
    connections = await createConnectionSetFromUrl(backend, {
      poolMax: 1,
      connectTimeoutSeconds: 5,
      bypassProjectIsolation: false,
      onWarning: (message) => unboundWarnings.push(message),
    });
    expect(isolationNotices(unboundWarnings)).toEqual([]);
  });
});

pgDescribe("connection: DATABASE_MIGRATION_URL split integration (VAL-CONN-003)", () => {
  let connections: Awaited<ReturnType<typeof createConnectionSetFromUrl>> | null = null;

  afterEach(async () => {
    if (connections) {
      await connections.close();
      connections = null;
    }
  });

  it("uses separate runtime and migration connections when split is configured", async () => {
    // Both point at the same test DB, but the resolver records the split.
    const backend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: PG_TEST_URL,
      migrationUrl: PG_TEST_URL,
      migrationUrlOverridden: true,
    };
    connections = await createConnectionSetFromUrl(backend, { poolMax: 1, connectTimeoutSeconds: 5 });
    // Both instances should work.
    await connections.runtime.execute("SELECT 1");
    await connections.migration.execute("SELECT 1");
  });
});

describe("connection: pooler URL disables prepared statements and warns (VAL-CONN-008)", () => {
  it("emits the prepared-statement warning for a pooler URL without migration URL", async () => {
    // We don't connect (the pooler URL is fake); we verify the warning is emitted
    // at connection creation time. Use a custom onWarning to capture it.
    // FNXC:PostgresCutover 2026-07-05-15:50: collect ALL warnings — external
    // mode also emits the fixed-schema isolation warning (2026-06-27-10:35)
    // after the pooler warning, so capturing only the last message misses the
    // prepared-statement one.
    const capturedWarnings: string[] = [];
    const backend = resolveBackendWithOptions({
      databaseUrl: "postgresql://user:pw@xyz.pooler.supabase.com:6543/db",
    });

    // Attempt to create — this will fail to connect, but the warning is emitted
    // before the connection attempt.
    try {
      await createConnectionSetFromUrl(backend, {
        poolMax: 1,
        connectTimeoutSeconds: 2,
        onWarning: (msg) => {
          capturedWarnings.push(msg);
        },
      });
    } catch {
      // Connection failure expected (fake host)
    }
    expect(capturedWarnings.length).toBeGreaterThan(0);
    expect(capturedWarnings.some((msg) => /prepared statement/i.test(msg))).toBe(true);
  });
});

describe("connection: redactConnectionString re-export", () => {
  it("is accessible and works", () => {
    expect(redactConnectionString("postgresql://u:p@h/db")).not.toContain(":p@");
  });
});

/*
FNXC:ProjectIsolationGucContract 2026-11-23-06:05 (RUFU-930):
Pure (no-PostgreSQL) coverage of the startup readback. This block must stay pg-free on purpose: the
`*.pg.test.ts` file that measures the same classification against a real backend SKIPS wherever the
pg suite is skipped, and "the probe cannot hang boot" is a guarantee that has to survive that skip.
The whole decision table is exercised against a structurally-typed fake handle.
*/
describe("connection: project isolation binding readback (RUFU-930)", () => {
  const REQUESTED = "project-a";

  /** A handle whose single round trip answers with whatever row shape the case needs. */
  const handleAnswering = (rows: unknown): ProjectIsolationBindingHandle => ({
    execute: async () => rows,
  });
  /*
  One round trip's row in the shape the backend actually answers: GUC values are text (`on`/`off`), a
  catalog `bool` arrives as a real boolean, and the identity columns are NOT optional — the probe now
  asks PostgreSQL for four columns, so a two-key row is a shape it never sent and classifies `unknown`.
  */
  const rows = (
    projectId: string | null,
    bypass: string | null,
    identity: { is_superuser?: unknown; bypassrls?: unknown } = {},
  ) => [
    {
      project_id: projectId,
      bypass,
      is_superuser: identity.is_superuser === undefined ? "off" : identity.is_superuser,
      bypassrls: identity.bypassrls === undefined ? false : identity.bypassrls,
    },
  ];

  it("reports bound and stays silent when an RLS-subject session names the requested project", async () => {
    const binding = await probeProjectIsolationBinding(
      handleAnswering(rows(REQUESTED, null)),
      REQUESTED,
    );
    expect(binding).toEqual({
      state: "bound",
      requestedProjectId: REQUESTED,
      sessionProjectId: REQUESTED,
      sessionBypass: null,
      sessionSuperuser: false,
      sessionBypassrls: false,
    });
    expect(formatProjectIsolationBindingNotice(binding)).toBeNull();
  });

  it("reports unbound and warns when the session names no project and bypass is off", async () => {
    const binding = await probeProjectIsolationBinding(
      handleAnswering(rows(null, null)),
      REQUESTED,
    );
    expect(binding).toEqual({
      state: "unbound",
      requestedProjectId: REQUESTED,
      sessionProjectId: null,
      sessionBypass: null,
      sessionSuperuser: false,
      sessionBypassrls: false,
    });
    const notice = formatProjectIsolationBindingNotice(binding);
    expect(notice).not.toBeNull();
    expect(notice).toContain(REQUESTED);
    /*
    The empty-string case is not hypothetical: `RESET` of a previously-set custom GUC leaves a
    placeholder whose value is '' rather than removing it, which is what `current_setting(..., true)`
    answers after a reset in a live session. An empty name must never read as a binding.
    */
    expect(
      (await probeProjectIsolationBinding(handleAnswering(rows("", "  ")), REQUESTED)).state,
    ).toBe("unbound");
  });

  it("reports mismatch and names both projects when the session bound a different one", async () => {
    const binding = await probeProjectIsolationBinding(
      handleAnswering(rows("project-b", null)),
      REQUESTED,
    );
    expect(binding).toEqual({
      state: "mismatch",
      requestedProjectId: REQUESTED,
      sessionProjectId: "project-b",
      sessionBypass: null,
      sessionSuperuser: false,
      sessionBypassrls: false,
    });
    const notice = formatProjectIsolationBindingNotice(binding);
    expect(notice).toContain(REQUESTED);
    expect(notice).toContain("project-b");
  });

  /*
  FNXC:ProjectIsolationGucContract 2026-11-25-10:31 (RUFU-930 code review):
  The first cut of the classifier tested bypass FIRST and answered `bound`, which on this call site is a
  contradiction: the probe only ever runs where `options.projectId` is set, so a session carrying
  `fusion.project_bypass = on` was NOT allowed to be in that state, and under the OR predicate it reads
  every tenant while looking healthy. Both bypass shapes are pinned now — the one the first cut's table
  held (no project id) and the one nothing ever held (project id MATCHING, bypass also on), which is the
  more dangerous of the two because it also satisfies a naive "did the binding land" reading.
  */
  it.each([
    ["no project id at all", null],
    ["the requested project id as well", REQUESTED],
  ] as const)(
    "reports cross-tenant and warns when a one-project session carries the bypass, with %s",
    async (_label, projectId) => {
      const binding = await probeProjectIsolationBinding(
        handleAnswering(rows(projectId, "on")),
        REQUESTED,
      );
      expect(binding.state).toBe("cross-tenant");
      expect(binding.sessionBypass).toBe("on");
      const notice = formatProjectIsolationBindingNotice(binding);
      expect(notice, "bypass on a bound session is a silent cross-tenant reader").not.toBeNull();
      expect(notice).toContain(REQUESTED);
      expect(notice).toContain(FUSION_PROJECT_BYPASS_GUC);
      expect(notice).toContain(FUSION_PROJECT_ID_GUC);
      // The claim is over-visibility, never the empty-board claim.
      expect(notice).toContain("EVERY project");
      expect(notice).not.toContain("EMPTY");
      if (projectId === REQUESTED) expect(notice).toContain(`"${REQUESTED}"`);
    },
  );

  /*
  The second half of the same review finding: a parameter read is not a visibility read. This card's own
  characterization file refuses to trust a row count before asserting `is_superuser = 'off'`; a boot probe
  that read only the two GUCs would have called a superuser node "bound" while it read every tenant.
  */
  it.each([
    ["superuser", { is_superuser: "on" }],
    ["BYPASSRLS", { bypassrls: true }],
    ["both at once", { is_superuser: true, bypassrls: "t" }],
  ] as const)(
    "reports rls-exempt and warns when the requested project is held by a %s-shaped session",
    async (_label, identity) => {
      const binding = await probeProjectIsolationBinding(
        handleAnswering(rows(REQUESTED, null, identity)),
        REQUESTED,
      );
      expect(binding.state).toBe("rls-exempt");
      const notice = formatProjectIsolationBindingNotice(binding);
      expect(notice, "an exempt node believes it is isolated and is not").not.toBeNull();
      expect(notice).toContain(REQUESTED);
      expect(notice).toContain(FUSION_PROJECT_ID_GUC);
      expect(notice).toContain(FUSION_PROJECT_BYPASS_GUC);
      expect(notice).toContain("EVERY project");
      expect(notice).not.toContain("EMPTY");
    },
  );

  it("classifies identity ahead of parameters: an exempt session reporting bypass is still rls-exempt", async () => {
    /*
    One row that is defective in both directions at once. The identity verdict dominates because it says
    the parameters are not the filter at all, and it is the shape whose notice must not tell the operator
    to go remove a server-side bypass while their role is a superuser.
    */
    const binding = await probeProjectIsolationBinding(
      handleAnswering(rows(REQUESTED, "on", { is_superuser: "on" })),
      REQUESTED,
    );
    expect(binding.state).toBe("rls-exempt");
  });

  it("reports unknown and stays silent for a row-shaped surprise or a throwing handle", async () => {
    const cases: ProjectIsolationBindingHandle[] = [
      handleAnswering([]),
      handleAnswering({}),
      handleAnswering({ project_id: "project-a" }),
      handleAnswering(["project-a"]),
      handleAnswering([[{ project_id: "project-a" }]]),
      handleAnswering([{ 0: "project-a", 1: null }]),
      /*
      The identity half is not decoration: a row that answers the two GUCs but not the role class is a
      read that cannot say whether RLS filters anything, and "unbound" from it would be a warning about an
      empty board that a superuser session would never see.
      */
      handleAnswering([{ project_id: null, bypass: null, is_superuser: "off" }]),
      handleAnswering([{ project_id: null, bypass: null, bypassrls: false }]),
      handleAnswering(rows(null, null, { is_superuser: null })),
      handleAnswering(rows(null, null, { is_superuser: "maybe" })),
      handleAnswering(rows(null, null, { bypassrls: null })),
      { execute: async () => { throw new Error("connection reset by peer"); } },
      { execute: () => Promise.reject(new Error("schema gone")) } as ProjectIsolationBindingHandle,
    ];
    /*
    A row that carries all four columns with the honest "nothing set, not exempt" answers is NOT in this
    list: `current_setting(..., true)` answers NULL for an absent parameter, so that shape is the genuine
    "session names nothing" answer and classifies `unbound`. Only shapes a real driver cannot produce, and
    identity flags it cannot interpret, are `unknown`.
    */
    expect(
      (await probeProjectIsolationBinding(handleAnswering(rows(null, null)), REQUESTED)).state,
    ).toBe("unbound");
    for (const handle of cases) {
      const binding = await probeProjectIsolationBinding(handle, REQUESTED);
      expect(binding.state).toBe("unknown");
      // "Could not look" must never be reported as "not bound", or a transient failure becomes a warning that lies.
      expect(formatProjectIsolationBindingNotice(binding)).toBeNull();
    }
  });

  it("cannot hold the boot open: a never-settling handle resolves to unknown inside its own bound", async () => {
    const budgetMs = 40;
    const startedAt = Date.now();
    const binding = await probeProjectIsolationBinding(
      { execute: () => new Promise(() => {}) } as ProjectIsolationBindingHandle,
      REQUESTED,
      budgetMs,
    );
    const elapsedMs = Date.now() - startedAt;
    expect(binding.state).toBe("unknown");
    expect(formatProjectIsolationBindingNotice(binding)).toBeNull();
    // Generous ceiling: the assertion is "bounded", not a timing claim.
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("names both GUCs and the remedy for the state measured in every notice, and never a credential", () => {
    /*
    FNXC:ProjectIsolationGucContract 2026-11-25-10:31 (RUFU-930 code review):
    The four warning states split by direction, and the assertion has to follow that split: a sentence
    that tells an operator their tables read EMPTY is true for `unbound`/`mismatch` and FALSE for
    `cross-tenant`/`rls-exempt`, where the node is already reading every tenant. Pinning one blanket
    sentence for all four is how a future edit would end up reassuring a cross-tenant node.
    */
    const filtered: ProjectIsolationBindingState[] = ["unbound", "mismatch"];
    const overVisible: ProjectIsolationBindingState[] = ["cross-tenant", "rls-exempt"];
    const noticeFor = (state: ProjectIsolationBindingState) =>
      formatProjectIsolationBindingNotice({
        state,
        requestedProjectId: REQUESTED,
        sessionProjectId: state === "mismatch" ? "project-b" : state === "cross-tenant" ? REQUESTED : null,
        sessionBypass: state === "cross-tenant" ? "on" : null,
        sessionSuperuser: state === "rls-exempt",
        sessionBypassrls: false,
      });
    const all = [...filtered, ...overVisible].map(noticeFor);
    expect(all).toHaveLength(4);
    for (const notice of all) {
      expect(notice, "every non-bound state must speak").not.toBeNull();
      const text = notice as string;
      // Greppable per-state tag, so one startup log answers which of the four fired.
      expect(text.startsWith("[project-isolation-")).toBe(true);
      // Both parameters, so the reader can act without reading this file.
      expect(text).toContain(FUSION_PROJECT_ID_GUC);
      expect(text).toContain(FUSION_PROJECT_BYPASS_GUC);
      // The project the node asked for, so the sentence is about THIS deployment.
      expect(text).toContain(REQUESTED);
      // No transport material of any kind in an operator-facing startup line.
      expect(text).not.toContain("@");
      expect(text.toLowerCase()).not.toContain("password");
      expect(text).not.toMatch(/postgres(ql)?:\/\//);
    }
    for (const state of filtered) {
      const text = noticeFor(state) as string;
      // Both remedies: bind the one project, or set the bypass deliberately.
      expect(text).toContain(`${FUSION_PROJECT_ID_GUC} = '${REQUESTED}'`);
      expect(text).toContain(`${FUSION_PROJECT_BYPASS_GUC} = 'on'`);
      // The empty-board-not-an-error rule is the part an operator otherwise cannot infer.
      expect(text).toMatch(/EMPTY/);
    }
    for (const state of overVisible) {
      const text = noticeFor(state) as string;
      expect(text).toContain("EVERY project");
      // The empty-board sentence would be the opposite of the truth here.
      expect(text).not.toMatch(/EMPTY/);
    }
    // Each over-visible state names its own repair, not the other one's.
    expect(noticeFor("cross-tenant")).toContain("ALTER ROLE");
    expect(noticeFor("rls-exempt")).toContain("fusion_runtime");
    expect(noticeFor("bound")).toBeNull();
    expect(noticeFor("unknown")).toBeNull();
  });

  it("keeps the GUC names single-sourced and reachable from both barrels", async () => {
    /*
    The names exist once. A second literal spelling in this module would let the shipped parameters and
    the operator documentation disagree without anything failing.
    */
    expect(FUSION_PROJECT_ID_GUC).toBe("fusion.project_id");
    expect(FUSION_PROJECT_BYPASS_GUC).toBe("fusion.project_bypass");
    const postgresBarrel = await import("../../postgres/index.js");
    expect(postgresBarrel.FUSION_PROJECT_ID_GUC).toBe(FUSION_PROJECT_ID_GUC);
    expect(postgresBarrel.formatProjectIsolationBindingNotice).toBe(formatProjectIsolationBindingNotice);
    const coreBarrel = await import("../../index.js");
    expect(coreBarrel.FUSION_PROJECT_BYPASS_GUC).toBe(FUSION_PROJECT_BYPASS_GUC);
    expect(coreBarrel.probeProjectIsolationBinding).toBe(probeProjectIsolationBinding);
    expect(coreBarrel.PROJECT_ISOLATION_BINDING_PROBE_BUDGET_MS).toBe(
      PROJECT_ISOLATION_BINDING_PROBE_BUDGET_MS,
    );
  });
});
