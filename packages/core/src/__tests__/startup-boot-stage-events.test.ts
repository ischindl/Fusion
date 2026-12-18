import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
FNXC:EngineStartDiagnostics 2026-12-18-17:20 (RUFU-1309):
The partition reconciliation legs of `createTaskStoreForBackend` used to emit NO phase events: a
refused reconciliation (`refusing project ...; project partition reconciliation failed ...`)
surfaced only as the containing phase's ok:false, so the engine start trace could not name the
partition step as the refusal site. These cases prove the `partitionReconciliation` phase events
through mocked connection seams — no database required:
  1. a successful reconciliation emits an ok:true partition event,
  2. a degraded binding (fallback/registered) COMPLETES the decision and stays ok:true while the
     boot continues,
  3. the refusal throw is preceded by an ok:false partition event whose message preserves the
     `project partition reconciliation failed` sentence the engine-side cause classifier reads.
The mock surface is exactly the seams the factory reaches for on a rootDir-only boot: connection
construction, schema verification/applier, the registry lookup + rekey + degraded-decision trio in
migration-stamping, the stale-root guard, the SQLite migrator bridge, the TaskStore, the async
data layer, and the backup-settings migration.
*/

const rekeyFallbackProjectPartition = vi.hoisted(() => vi.fn());
const decidePartitionDegradedBinding = vi.hoisted(() => vi.fn());
const lookupRegisteredProjectIdByPath = vi.hoisted(() => vi.fn());
const isSqliteMigrationComplete = vi.hoisted(() => vi.fn());

vi.mock("../postgres/connection.js", () => {
  const makeConnections = () => ({
    migration: { execute: async () => [{ usable: false }] },
    app: { execute: async () => [] },
    close: async () => undefined,
  });
  return {
    createConnectionSet: vi.fn(async () => makeConnections()),
    createConnectionSetFromUrl: vi.fn(async () => makeConnections()),
  };
});

vi.mock("../postgres/boot-schema-verification.js", () => ({
  deriveBootSchemaEndpointKeyForBackend: () => "test-endpoint-key",
  ensureBootSchemaVerification: vi.fn(async ({ verify }: { verify: () => Promise<void> }) => verify()),
}));

vi.mock("../postgres/schema-applier.js", () => ({
  applySchemaBaseline: vi.fn(async () => undefined),
  MIGRATION_BOOKKEEPING_TABLE: "schema_migrations",
}));

vi.mock("../central/stale-root-guard.js", () => ({
  assertProjectRootNotRelocated: vi.fn(async () => undefined),
}));

vi.mock("../postgres/migration-stamping.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../postgres/migration-stamping.js")>();
  return {
    ...actual,
    lookupRegisteredProjectIdByPath,
    rekeyFallbackProjectPartition,
    decidePartitionDegradedBinding,
    isSqliteMigrationComplete,
  };
});

vi.mock("../postgres/sqlite-migrator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../postgres/sqlite-migrator.js")>();
  return {
    ...actual,
    /* The bridge checks its own completion marker before touching any file; the stub keeps the
       leg side-effect-free for the mocked connection seam. */
    migrateLegacyProjectPluginRows: vi.fn(async () => undefined),
  };
});

vi.mock("../store.js", () => ({
  TaskStore: class FakeTaskStore {
    constructor(_rootDir: string, _globalSettingsDir: string | undefined, _options: unknown) {}
    async init(_options?: unknown): Promise<void> {}
    getAsyncLayer(): unknown {
      return { close: async () => undefined };
    }
    getGlobalSettingsStore(): unknown {
      return { getSettings: async () => ({}) };
    }
    setPluginPostgresSchemaExecutor(_fn: unknown): void {}
    async close(): Promise<void> {}
  },
}));

vi.mock("../postgres/data-layer.js", () => ({
  createAsyncDataLayer: vi.fn(() => ({ close: async () => undefined })),
}));

vi.mock("../backup/backup-settings-migration.js", () => ({
  migrateBackupSettingsToGlobalOnce: vi.fn(async () => undefined),
}));

vi.mock("../process/logger.js", () => ({
  createLogger: () => ({
    log: () => undefined,
    debug: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  }),
}));

import { createTaskStoreForBackend, type BootStage } from "../postgres/index.js";

interface RecordedStage {
  phase: string;
  ok: boolean;
  state?: string;
}

const REGISTERED_PROJECT_ID = "proj_registered_fixture";

async function bootRecordingStages(rootDir: string, stages: RecordedStage[]): Promise<unknown> {
  const result = await createTaskStoreForBackend({
    rootDir,
    env: { DATABASE_URL: "postgresql://fixture:***@127.0.0.1:5432/fixture_db" },
    backend: {
      mode: "external",
      runtimeUrl: "postgresql://fixture:***@127.0.0.1:5432/fixture_db",
      migrationUrl: null,
      migrationUrlOverridden: false,
    },
    onBootStage: (stage: BootStage) => {
      stages.push({
        phase: stage.phase,
        ok: stage.ok,
        ...(stage.state ? { state: stage.state } : {}),
      });
    },
  });
  return result;
}

describe("startup factory partition reconciliation boot-stage events (RUFU-1309)", () => {
  let rootDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    /* A completed migration marker keeps the first-boot migration block out of the way; the
       partition legs under test sit after it. */
    isSqliteMigrationComplete.mockResolvedValue(true);
    rootDir = await mkdtemp(join(tmpdir(), "rufu-1309-boot-stages-"));
  });

  it("emits an ok:true partitionReconciliation event when reconciliation succeeds", async () => {
    const stages: RecordedStage[] = [];
    lookupRegisteredProjectIdByPath.mockResolvedValue(REGISTERED_PROJECT_ID);
    rekeyFallbackProjectPartition.mockResolvedValue(undefined);

    const result = await bootRecordingStages(rootDir, stages);
    expect(result).not.toBeNull();

    const partitionRows = stages.filter((stage) => stage.phase === "partitionReconciliation");
    expect(partitionRows.length).toBeGreaterThan(0);
    for (const row of partitionRows) {
      expect(row.ok, "a successful reconciliation must never record ok:false").toBe(true);
    }
    /* The partition event must be paired: exactly one announcement per terminal, no dangling start. */
    const starts = partitionRows.filter((row) => row.state === "started").length;
    const terminals = partitionRows.filter((row) => row.state !== "started").length;
    expect(starts).toBe(terminals);
  });

  it("keeps the event ok:true when a degraded binding completes the decision and the boot continues", async () => {
    const stages: RecordedStage[] = [];
    lookupRegisteredProjectIdByPath.mockResolvedValue(REGISTERED_PROJECT_ID);
    /* First promotion fails; the measured ownership decides a fallback binding (a degraded but
       COMPLETED decision — the boot must continue and the phase must read ok:true). */
    rekeyFallbackProjectPartition.mockRejectedValueOnce(new Error("deadlock detected"));
    decidePartitionDegradedBinding.mockResolvedValue({
      target: "fallback",
      causeKind: "lock-contention",
      fallbackRows: "held",
    });

    const result = await bootRecordingStages(rootDir, stages);
    expect(result).not.toBeNull();

    const partitionRows = stages.filter((stage) => stage.phase === "partitionReconciliation" && stage.state !== "started");
    expect(partitionRows.length).toBeGreaterThan(0);
    for (const row of partitionRows) {
      expect(row.ok, "a degraded binding completes the reconciliation decision and must read ok:true").toBe(true);
    }
    expect(decidePartitionDegradedBinding).toHaveBeenCalled();
  });

  it("records an ok:false partitionReconciliation event carrying the refusal sentence before the throw", async () => {
    const stages: RecordedStage[] = [];
    lookupRegisteredProjectIdByPath.mockResolvedValue(REGISTERED_PROJECT_ID);
    rekeyFallbackProjectPartition.mockRejectedValue(new Error("deadlock detected"));
    decidePartitionDegradedBinding.mockResolvedValue({
      target: "refuse",
      causeKind: "lock-contention",
      fallbackRows: "empty",
    });

    let thrown: unknown;
    try {
      await bootRecordingStages(rootDir, stages);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    /* The classifier reads this exact sentence — it must survive the phase record and the throw. */
    expect(message).toContain("project partition reconciliation failed");
    expect(message).toContain(`refusing project ${rootDir}`);

    const refusalRows = stages.filter((stage) => stage.phase === "partitionReconciliation" && stage.state !== "started");
    expect(refusalRows.length).toBeGreaterThan(0);
    expect(refusalRows[0].ok).toBe(false);
  });
});