// @vitest-environment node

import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { AsyncDataLayer, Settings, TaskStore } from "@fusion/core";

/*
Route-level contract lock for RUFU-302: the published `database` health object
carries ONLY measured fields, so no future store-snapshot member can leak onto
the wire the way the always-false `isRunning` probe-in-progress flag once did.
Assertions bind to the served JSON over BOTH published routes, not to the
`buildHealthPayload` return value — the pair-invariant test already covers the
pure function, and only the served body proves the seam cannot reopen.
*/

const healthMocks = vi.hoisted(() => ({
  checkPostgresHealth: vi.fn(),
  detectTaskIdIntegrityAnomaliesAsync: vi.fn(),
  getSqliteMigrationState: vi.fn(),
}));

/*
Registry double for the RUFU-1185 engine-presence contract: the manager-free evaluation reads
`listRegisteredProjectStores()` to build liveness candidates, so the live-heartbeat case registers a
store whose getRootDir() names a real temp directory holding a fresh heartbeat record.
*/
const registryMocks = vi.hoisted(() => ({
  entries: [] as Array<{ projectId: string; store: unknown }>,
}));

vi.mock("../../project-store-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../project-store-resolver.js")>();
  return {
    ...actual,
    listRegisteredProjectStores: vi.fn(() => registryMocks.entries),
  };
});

// Spread @fusion/core (it also exports `isRunning`) and override only the three
// functions the health evaluator awaits, so connectivity vs. healthy states are
// driven deterministically without a real database.
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  checkPostgresHealth: healthMocks.checkPostgresHealth,
  detectTaskIdIntegrityAnomaliesAsync: healthMocks.detectTaskIdIntegrityAnomaliesAsync,
  getSqliteMigrationState: healthMocks.getSqliteMigrationState,
}));

const { createServer } = await import("../../server.js");
const { request } = await import("../../test-request.js");

/**
 * The exact published key set RUFU-302 locks. Any added/removed key fails.
 *
 * FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
 * `probeMiss` is the member this card adds, and it is published on every payload
 * (`null` when every stage answered) so the key set stays closed and stable — a
 * consumer never has to guess whether an absent key means clean or unmeasured.
 */
const PUBLISHED_DATABASE_KEYS = [
  "corruptionDetected",
  "corruptionErrors",
  "healthy",
  "lastCheckedAt",
  "probeMiss",
];

/**
 * The exact published `engine` key set RUFU-1185 locks, over BOTH publishers. The shape is a closed
 * enumerated pair: `available` plus the evidence `reason` from a fixed vocabulary, and nothing else —
 * `/api/health` is auth-exempt, so no filesystem path, pid, socket string, or tmpdir value may ride it.
 */
const PUBLISHED_ENGINE_KEYS = ["available", "reason"];
const PUBLISHED_ENGINE_REASONS = [
  "in-process",
  "manager",
  "socket",
  "published-address",
  "heartbeat",
  "no-evidence",
  "no-candidates",
];

/** A healthy measurement: connectivity probe clean, integrity clean, no migration marker. */
function mockHealthy(): void {
  healthMocks.checkPostgresHealth.mockResolvedValue({ findings: [], miss: null });
  healthMocks.detectTaskIdIntegrityAnomaliesAsync.mockResolvedValue({
    status: "ok",
    checkedAt: "2026-10-15T13:28:00.000Z",
    anomalies: [],
  });
  healthMocks.getSqliteMigrationState.mockResolvedValue(null);
}

/**
 * A dead backend: `checkPostgresHealth` RESOLVES a non-empty finding list (its
 * real contract) rather than rejecting, which the evaluator classifies as an
 * `unreachable` connectivity failure and surfaces as degraded health.
 */
function mockUnreachable(): void {
  healthMocks.checkPostgresHealth.mockResolvedValue({
    findings: ["PostgreSQL backend unreachable: connect ECONNREFUSED 127.0.0.1:5432"],
    miss: null,
  });
  healthMocks.detectTaskIdIntegrityAnomaliesAsync.mockResolvedValue({
    status: "ok",
    checkedAt: "2026-10-15T13:28:00.000Z",
    anomalies: [],
  });
  healthMocks.getSqliteMigrationState.mockResolvedValue(null);
}

/*
FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
The third state driven through the REAL route: core's probe reports a read the
server cancelled at its own cap, which is a stage that produced no verdict. This is
the payload that answered `corruptionDetected: true` on 2026-12-05 while a second
board on the same database answered `ok` in the same minute.
*/
/** A measurement that could not be completed: no findings, and a cancelled stage. */
function mockProbeMiss(): void {
  healthMocks.checkPostgresHealth.mockResolvedValue({
    findings: [],
    miss: { stage: "server-health", reason: "probe-aborted", elapsedMs: 4122, budgetMs: 4750 },
  });
  healthMocks.getSqliteMigrationState.mockResolvedValue(null);
}

/** Minimal store double (mirrors the app-level route test fixtures). */
class MockStore extends EventEmitter {
  getRootDir(): string {
    return "/repo";
  }
  getFusionDir(): string {
    return "/repo/.fusion";
  }
  getAsyncLayer = vi.fn(
    () =>
      ({
        db: {
          update: vi.fn(() => ({
            set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn(async () => []) })) })),
          })),
        },
        healthDb: {},
      }) as unknown as AsyncDataLayer,
  );
  getSettings = vi.fn(async () => this.getSettingsFast());
  getSettingsFast = vi.fn(async (): Promise<Settings> => ({} as Settings));
  getTaskWorkflowSelection = vi.fn(() => undefined);
  getWorkflowDefinition = vi.fn(async () => undefined);
  getWorkflowSettingValues = vi.fn(() => ({}));
  getWorkflowSettingsProjectId = vi.fn(() => "default");
  getProjectScopedPluginMcpServers = vi.fn().mockResolvedValue([]);
  recordRunAuditEvent = vi.fn();
}

function createApp(store: MockStore) {
  return createServer(store as unknown as TaskStore, { noAuth: true });
}

describe("published health payload database contract (RUFU-302)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registryMocks.entries = [];
  });

  for (const [label, route] of [
    ["GET /api/health", { method: "GET", path: "/api/health" }],
    ["POST /api/health/refresh", { method: "POST", path: "/api/health/refresh" }],
  ] as const) {
    describe(label, () => {
      it("publishes exactly the measured database key set when healthy", async () => {
        mockHealthy();
        const res = await request(createApp(new MockStore()), route.method, route.path);

        expect(res.status).toBe(200);
        const body = res.body as { status: string; database: Record<string, unknown> };
        expect(body.status).toBe("ok");
        // Closed key set — the strongest lock against a future store member leaking.
        expect(Object.keys(body.database).sort()).toEqual(PUBLISHED_DATABASE_KEYS);
        expect(body.database).not.toHaveProperty("isRunning");
      });

      it("keeps the same closed key set when the database is unreachable", async () => {
        mockUnreachable();
        const res = await request(createApp(new MockStore()), route.method, route.path);

        expect(res.status).toBe(200);
        const body = res.body as { status: string; database: Record<string, unknown> };
        expect(body.status).toBe("degraded");
        // The unreachable state really reached the probe (we mocked the real seam).
        expect(healthMocks.checkPostgresHealth).toHaveBeenCalled();
        expect(body.database).not.toHaveProperty("isRunning");
        expect(Object.keys(body.database).sort()).toEqual(PUBLISHED_DATABASE_KEYS);
        // A measured finding stays loud.
        expect(body.database.corruptionDetected).toBe(true);
        expect(body.database.probeMiss).toBeNull();
      });

      /*
      FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
      The served-body version of the reported symptom: an unfinishable stage must
      publish a miss record with its numbers and must NOT claim corruption, while
      the top-level status still says the board is not healthy-looking. Asserted on
      the wire, not on a builder return value, so no route can reopen the seam.
      */
      it("serves a missed probe stage as not-measured with its numbers, never as corruption", async () => {
        mockProbeMiss();
        const res = await request(createApp(new MockStore()), route.method, route.path);

        expect(res.status).toBe(200);
        const body = res.body as {
          status: string;
          database: Record<string, unknown>;
          taskIdIntegrity: Record<string, unknown>;
        };
        expect(body.status).toBe("degraded");
        expect(body.database.corruptionDetected).toBe(false);
        expect(body.database.corruptionErrors).toEqual([]);
        expect(body.database.probeMiss).toMatchObject({
          stage: "server-health",
          reason: "probe-aborted",
          elapsedMs: 4122,
          budgetMs: 4750,
        });
        expect(body.taskIdIntegrity).toMatchObject({ status: "error", failure: "incomplete" });
      });

      /*
      FNXC:EngineHeartbeat 2026-12-13-15:32 (RUFU-1185):
      The `engine` object is a CLOSED key set over both publishers (mirroring the RUFU-302 lock):
      `available` plus the enumerated `reason`, and no host fact (path, pid, socket string, tmpdir)
      on the wire of an auth-exempt route.
      */
      it("publishes exactly the closed engine key set with an enumerated reason", async () => {
        mockHealthy();
        const res = await request(createApp(new MockStore()), route.method, route.path);

        expect(res.status).toBe(200);
        const body = res.body as { engine: Record<string, unknown> };
        expect(Object.keys(body.engine).sort()).toEqual(PUBLISHED_ENGINE_KEYS);
        expect(PUBLISHED_ENGINE_REASONS).toContain(body.engine.reason);
        expect(typeof body.engine.available).toBe("boolean");
      });

      /*
      FNXC:EngineHeartbeat 2026-12-13-15:32 (RUFU-1185):
      The positive wire assertion for the measured 2026-11-23 defect: a manager-free board whose
      project directory holds a fresh engine heartbeat answers available:true with the heartbeat
      reason — and the served body carries no host fact from the evidence (no path, no pid).
      */
      it("answers available:true from a live published heartbeat without leaking host facts", async () => {
        mockHealthy();
        const projectDir = mkdtempSync(join(tmpdir(), "fusion-heartbeat-contract-"));
        try {
          mkdirSync(join(projectDir, ".fusion"), { recursive: true });
          writeFileSync(
            join(projectDir, ".fusion", "engine-heartbeat.json"),
            `${JSON.stringify({
              projectId: "proj_contract",
              pid: 31337,
              socketPath: join(projectDir, "fusion-engine-contract.sock"),
              tmpdir: projectDir,
              at: new Date().toISOString(),
            })}\n`,
          );
          registryMocks.entries = [
            {
              projectId: "proj_contract",
              store: Object.assign(new EventEmitter(), { getRootDir: () => projectDir }),
            },
          ];

          const res = await request(createApp(new MockStore()), route.method, route.path);
          expect(res.status).toBe(200);
          const body = res.body as { engine: Record<string, unknown> };
          expect(body.engine.available).toBe(true);
          expect(body.engine.reason).toBe("heartbeat");
          // The closed key set already excludes host facts; this is the served-body proof.
          expect(Object.keys(body.engine).sort()).toEqual(PUBLISHED_ENGINE_KEYS);
          const serialized = JSON.stringify(body);
          expect(serialized).not.toContain("31337");
          expect(serialized).not.toContain(projectDir);
        } finally {
          rmSync(projectDir, { recursive: true, force: true });
        }
      });
    });
  }
});
