/*
FNXC:SchemaDriftRepair 2026-11-23-03:45 (RUFU-821):
`fn db schema` is the discoverable repair path for the "installed binary is behind its database schema"
state, and its whole value is a promise: it tells you the truth about drift and changes nothing. These
cases pin the three things an operator and an orchestrator depend on — the exit code is the verdict, the
printed command is core's sanctioned repair for the detected install method, and the read path never
boots, migrates, starts a postmaster, or executes.

`@fusion/core` is substituted the way `update.test.ts` does it: the modules whose logic the command
delegates to are loaded ACTUAL (so the drift verdict and the plan are the real ones), and only the I/O
seams are faked. A hand-written fake of `classifySchemaDrift` here would test nothing but the mock.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const {
  createConnectionSetFromUrlMock,
  getAppliedMigrationsMock,
  readEmbeddedClusterTargetMock,
  appliedMarkers,
  resultSpy,
  connections,
} = vi.hoisted(() => ({
  createConnectionSetFromUrlMock: vi.fn(),
  getAppliedMigrationsMock: vi.fn(),
  readEmbeddedClusterTargetMock: vi.fn(),
  appliedMarkers: { current: [] as string[] },
  resultSpy: vi.fn<(text: string) => void>(),
  connections: {
    health: { tag: "health" },
    migration: { tag: "migration" },
    execute: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  },
}));

/*
`--json` must reach the operator's pipe even under quiet mode, so the command writes through `result()`.
Substituting that seam (the way `update.test.ts` does) lets these cases assert the machine payload
without capturing real stdout.
*/
vi.mock("../output.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../output.js")>();
  return { ...actual, result: (text: string) => resultSpy(text) };
});

vi.mock("@fusion/core", async () => {
  const schemaRepair = await vi.importActual<Record<string, unknown>>("../../../core/src/config/schema-repair.js");
  const backendResolver = await vi.importActual<Record<string, unknown>>("../../../core/src/postgres/backend-resolver.js");
  const updateManagement = await vi.importActual<Record<string, unknown>>("../../../core/src/config/update-management.js");
  const credentialRedact = await vi.importActual<Record<string, unknown>>("../../../core/src/postgres/credential-redact.js");
  return {
    ...schemaRepair,
    ...backendResolver,
    ...updateManagement,
    ...credentialRedact,
    // Resolved inside the factory: a `vi.mock` factory is hoisted above top-level bindings, so the
    // ceiling comes from the real module rather than a literal that could age out.
    SCHEMA_BASELINE_VERSION: (await vi.importActual<{ SCHEMA_BASELINE_VERSION: string }>(
      "../../../core/src/postgres/schema-applier.js",
    )).SCHEMA_BASELINE_VERSION,
    createConnectionSetFromUrl: createConnectionSetFromUrlMock,
    getAppliedMigrations: getAppliedMigrationsMock,
    readEmbeddedClusterTarget: readEmbeddedClusterTargetMock,
    // The remaining names are imported by db.ts for other subcommands; absent from the substitute they
    // would throw "no export defined on the mock" at import time.
    createAsyncDataLayer: vi.fn(),
    vacuumAnalyze: vi.fn(),
    migrateSqliteToPostgres: vi.fn(),
    formatMigrationProgress: vi.fn(),
    completeSqliteMigration: vi.fn(),
    defaultMigrationSources: vi.fn(),
    stampMigratedProjectRows: vi.fn(),
    lookupRegisteredProjectIdByPath: vi.fn(),
    resolveGlobalDir: vi.fn(() => "/tmp/fn-db-schema-test"),
    DatabaseSync: vi.fn(),
  };
});

import { runDbSchema } from "../commands/db.js";

const REAL_BASELINE = (await import("../../../core/src/postgres/schema-applier.js")).SCHEMA_BASELINE_VERSION;
const CEILING = Number(REAL_BASELINE);
const marker = (offset: number): string => String(CEILING + offset).padStart(4, "0");
const NPM_GLOBAL_ARGV = "/home/dev/.nvm/versions/node/v22.1.0/lib/node_modules/@runfusion/fusion/bin/fn";

function stubArgv(binaryPath: string): () => void {
  const spy = vi.spyOn(process, "argv", "get").mockReturnValue(["node", binaryPath]);
  return () => spy.mockRestore();
}

function embeddedTarget(overrides: Record<string, unknown> = {}) {
  return {
    dataDir: "/home/dev/.fusion/embedded-postgres/default",
    pid: 4242,
    port: 55432,
    runtimeUrl: "postgresql://postgres:password@localhost:55432/fusion",
    ...overrides,
  };
}

interface RunOutcome {
  /** Lines the human face printed. */
  lines: string[];
  /** Parsed `--json` payload, or null when the run was the human face. */
  report: Record<string, unknown> | null;
  /** Raw machine payload, for "this text must never appear" assertions over both faces. */
  json: string | null;
  exitCode: number;
}

async function runHuman(): Promise<RunOutcome> {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  resultSpy.mockClear();
  process.exitCode = 0;
  await runDbSchema();
  return {
    lines: logSpy.mock.calls.map((call) => call.map(String).join(" ")),
    report: null,
    json: null,
    exitCode: process.exitCode as number,
  };
}

async function runJson(): Promise<RunOutcome> {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  resultSpy.mockClear();
  process.exitCode = 0;
  await runDbSchema({ json: true });
  const payload = resultSpy.mock.calls.map((call) => String(call[0])).join("");
  return {
    lines: logSpy.mock.calls.map((call) => call.map(String).join(" ")),
    report: payload ? (JSON.parse(payload) as Record<string, unknown>) : null,
    json: payload || null,
    exitCode: process.exitCode as number,
  };
}

describe("fn db schema — read-only drift report and repair plan", () => {
  let restoreArgv: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    createConnectionSetFromUrlMock.mockResolvedValue(connections);
    getAppliedMigrationsMock.mockImplementation(async () => appliedMarkers.current);
    readEmbeddedClusterTargetMock.mockReturnValue(embeddedTarget());
    delete process.env.DATABASE_URL;
    delete process.env.FUSION_UPDATES_EXTERNALLY_MANAGED;
    restoreArgv = stubArgv(NPM_GLOBAL_ARGV);
  });

  afterEach(() => {
    restoreArgv();
    vi.restoreAllMocks();
  });

  describe("never changes anything", () => {
    it("opens one throwaway connection, reads the markers, and closes it", async () => {
      appliedMarkers.current = ["0000", REAL_BASELINE];
      await runHuman();
      expect(createConnectionSetFromUrlMock).toHaveBeenCalledTimes(1);
      const [backendArg, optionsArg] = createConnectionSetFromUrlMock.mock.calls[0] ?? [];
      expect(optionsArg).toMatchObject({ poolMax: 1 });
      expect(backendArg.mode).toBe("embedded");
      expect(getAppliedMigrationsMock).toHaveBeenCalledTimes(1);
      expect(connections.close).toHaveBeenCalledTimes(1);
      // The only read seam is the marker reader; the command issues no statement of its own.
      expect(connections.execute).not.toHaveBeenCalled();
    });

    it("closes the connection even when the read fails", async () => {
      getAppliedMigrationsMock.mockRejectedValue(new Error("connection refused"));
      await runHuman();
      expect(connections.close).toHaveBeenCalledTimes(1);
    });

    it("boots no store, applies no migration, and starts no postmaster", async () => {
      // No cluster at all: the honest answer is "no evidence", and the command must not create one.
      readEmbeddedClusterTargetMock.mockReturnValue(embeddedTarget({ pid: null, port: null, runtimeUrl: null }));
      appliedMarkers.current = [marker(3)];
      const result = await runJson();
      expect(createConnectionSetFromUrlMock).not.toHaveBeenCalled();
      expect(getAppliedMigrationsMock).not.toHaveBeenCalled();
      expect(result.report?.drift).toBe("unreadable");
      expect(result.exitCode).toBe(1);
      // The plan still prints when the measurement is unavailable.
      expect(result.json).toContain("repairSteps");
    });

    it("imports no shell surface at all, so nothing can be executed from this command", () => {
      const source = readFileSync(fileURLToPath(new URL("../commands/db.ts", import.meta.url)), "utf8");
      const start = source.indexOf("export async function runDbSchema");
      const end = source.indexOf("export async function runDbMigrate", start);
      const callSite = source.slice(start, end === -1 ? undefined : end);
      expect(start).toBeGreaterThan(-1);
      expect(callSite.length).toBeGreaterThan(1000);
      expect(callSite).not.toMatch(/child_process|execSync|spawnSync|\bbun\(|require\(/);
      // The repair is printed, never run: no exec-shaped call may appear in this command's body.
      expect(callSite).not.toMatch(/\bexec[A-Za-z]*\(/);
    });
  });

  describe("verdict and exit code", () => {
    it("reports aligned with exit 0 and prints both numbers", async () => {
      appliedMarkers.current = ["0000", REAL_BASELINE];
      const human = await runHuman();
      expect(human.exitCode).toBe(0);
      expect(human.lines.join("\n")).toContain(REAL_BASELINE);
      expect((await runJson()).report?.drift).toBe("aligned");
    });

    it("reports the database ahead by one slot with exit 2", async () => {
      appliedMarkers.current = [REAL_BASELINE, marker(1)];
      const result = await runJson();
      expect(result.report?.drift).toBe("database-ahead");
      expect(result.report?.databaseVersion).toBe(marker(1));
      expect(result.exitCode).toBe(2);
    });

    it("reports the database ahead by many slots, naming the markers this build never saw", async () => {
      appliedMarkers.current = ["0000", marker(1), marker(22)];
      const human = await runHuman();
      expect(human.exitCode).toBe(2);
      const printed = human.lines.join("\n");
      expect(printed).toContain("22 migration slots ahead");
      expect(printed).toContain(marker(22));
      // The direction is spoken, not left as two numbers the reader must subtract.
      expect(printed).toMatch(/database is newer/i);
      expect((await runJson()).report?.markersUnknownToBinary).toEqual([marker(22), marker(1)]);
    });

    it("reports the database behind with exit 0, because the next store open repairs it", async () => {
      appliedMarkers.current = ["0000", "0018"];
      const result = await runJson();
      expect(result.report?.drift).toBe("database-behind");
      expect(result.exitCode).toBe(0);
    });

    it("never reads a non-numeric marker as a newer database", async () => {
      appliedMarkers.current = ["plugin-roadmap-001", "legacy-adoption-drained"];
      const result = await runJson();
      expect(result.report?.drift).toBe("aligned");
      expect(result.exitCode).toBe(0);
    });

    it("keeps a short marker in its own form instead of re-padding it", async () => {
      appliedMarkers.current = ["9"];
      expect((await runJson()).report?.databaseVersion).toBe("9");
    });
  });

  describe("the repair plan", () => {
    it("names one repair command for the install method it detected", async () => {
      appliedMarkers.current = [marker(4)];
      const human = await runHuman();
      expect(human.lines.join("\n")).toContain("npm install -g @runfusion/fusion@latest");
      const machine = await runJson();
      expect(machine.report?.installMethod).toBe("npm-global");
      expect(machine.report?.repairCommand).toBe("npm install -g @runfusion/fusion@latest");
    });

    it("plans Homebrew for a Homebrew install, and prints it once", async () => {
      restoreArgv();
      restoreArgv = stubArgv("/opt/homebrew/bin/fn");
      appliedMarkers.current = [marker(4)];
      const printed = (await runHuman()).lines.join("\n");
      expect(printed.match(/\bbrew upgrade\b/g)).toEqual(["brew upgrade"]);
      expect(printed).not.toMatch(/brew uninstall|runfusion\/tap/);
      const machine = await runJson();
      expect(machine.report?.installMethod).toBe("homebrew");
      expect(machine.report?.repairCommand).toBe("brew upgrade fusion");
    });

    it("escalates to a human for an externally managed deployment instead of naming a package command", async () => {
      process.env.FUSION_UPDATES_EXTERNALLY_MANAGED = "1";
      appliedMarkers.current = [marker(4)];
      const machine = await runJson();
      expect(machine.report?.installMethod).toBe("externally-managed");
      expect(machine.report?.repairCommand).toBeNull();
      expect(machine.json).not.toMatch(/npm install -g|brew upgrade|curl /);
    });

    it("lists the fixed prohibitions, naming the bookkeeping table and hand-written SQL as never-a-repair", async () => {
      appliedMarkers.current = ["0000", REAL_BASELINE];
      const printed = (await runHuman()).lines.join("\n");
      expect(printed).toContain("fusion_schema_migrations");
      expect(printed.toLowerCase()).toContain("patch sql");
      expect(printed.toLowerCase()).toContain("down-migration");
      // The command never proposes writing the ledger itself.
      expect(printed).not.toMatch(/(INSERT INTO|DELETE FROM|UPDATE)\s+fusion_schema_migrations/i);
    });

    it("tells the operator to restart Fusion so the running process is the upgraded artifact", async () => {
      appliedMarkers.current = ["0000", REAL_BASELINE];
      expect((await runHuman()).lines.join("\n")).toMatch(/[Rr]estart Fusion/);
    });
  });

  describe("output contract", () => {
    it("--json emits the pinned key set through result() and nothing on the human channel", async () => {
      appliedMarkers.current = [REAL_BASELINE, marker(1)];
      const result = await runJson();
      expect(Object.keys(result.report ?? {}).sort()).toEqual([
        "backend",
        "backendDetail",
        "binaryVersion",
        "databaseVersion",
        "drift",
        "embeddedPid",
        "embeddedPort",
        "exitCode",
        "installMethod",
        "markersUnknownToBinary",
        "prohibitions",
        "readError",
        "repairCommand",
        "repairSteps",
      ]);
      expect(result.lines).toEqual([]);
      expect(result.report?.backend).toBe("embedded");
      expect(result.exitCode).toBe(2);
    });

    it("never prints a credential, only the redaction placeholder", async () => {
      // The password is the secret; host, port and user are deliberately preserved by core's redactor
      // because a diagnostic that cannot name the host is not actionable. The command may not add any
      // credential of its own, so the assertion is on the secret material plus the placeholder.
      getAppliedMigrationsMock.mockRejectedValue(
        new Error("connect ECONNREFUSED postgresql://postgres:sup3rs3cret@localhost:55432/fusion"),
      );
      const human = await runHuman();
      expect(human.lines.join("\n")).not.toContain("sup3rs3cret");
      expect(human.lines.join("\n")).toContain("********");
      const machine = await runJson();
      expect(machine.json).not.toContain("sup3rs3cret");
      expect(machine.report?.readError).toContain("ECONNREFUSED");
      expect(machine.report?.readError).toContain("********");
      expect(human.exitCode).toBe(1);
    });

    it("says which evidence is missing when no embedded cluster is running", async () => {
      readEmbeddedClusterTargetMock.mockReturnValue(embeddedTarget({ pid: null, port: null, runtimeUrl: null }));
      const human = await runHuman();
      expect(human.lines.join("\n")).toContain("no embedded PostgreSQL cluster is running");
      const machine = await runJson();
      expect(machine.report?.embeddedPort).toBeNull();
      expect(machine.report?.embeddedPid).toBeNull();
    });

    it("reads an external backend from DATABASE_URL and describes it without the URL", async () => {
      process.env.DATABASE_URL = "postgresql://user:topsecret@db.internal:5432/fusion";
      appliedMarkers.current = ["0000", REAL_BASELINE];
      const human = await runHuman();
      expect(human.lines.join("\n")).toContain("external (DATABASE_URL)");
      expect(human.lines.join("\n")).not.toContain("topsecret");
      const machine = await runJson();
      expect(machine.report?.backend).toBe("external");
      expect(machine.json).not.toContain("topsecret");
      expect(machine.json).not.toContain("db.internal");
    });
  });
});

/*
FNXC:SchemaDriftRepair 2026-11-23-04:10 (RUFU-821):
For a build too old to contain `fn db schema`, the docs ARE the repair path, so a doc that disagrees with
the command is the same defect the card was opened for. These cases quote the strings the CODE emits -
the sanctioned repair constants and the prohibitions core prints - rather than retyping them, so a
command renamed in one place fails everywhere it is quoted.
*/
describe("fn db schema — the docs quote the same repair the code prints", () => {
  const workspaceRoot = resolve(import.meta.dirname, "../../../..");
  const doc = (relativePath: string) => readFileSync(resolve(workspaceRoot, relativePath), "utf8");
  const cliReference = doc("docs/cli-reference.md");
  const gettingStarted = doc("docs/getting-started.md");
  const storage = doc("docs/storage.md");
  const runbook = doc("docs/solutions/database-issues/schema-drift-repair-runbook.md");
  const docs = [cliReference, gettingStarted, storage, runbook];

  it("documents the command on every operator-facing channel", () => {
    for (const surface of docs) {
      expect(surface).toContain("fn db schema");
    }
  });

  it("quotes the sanctioned repair commands exactly as core emits them", async () => {
    const { SCHEMA_REPAIR_BREW_UPGRADE, planSchemaRepair } = await import(
      "../../../core/src/config/schema-repair.js"
    );
    // The Homebrew recommendation is one string shared by code and prose, and the destructive
    // uninstall-and-reinstall line is no longer anyone's first move.
    expect(SCHEMA_REPAIR_BREW_UPGRADE).toBe("brew upgrade fusion");
    for (const surface of [cliReference, gettingStarted, runbook]) {
      expect(surface).toContain(SCHEMA_REPAIR_BREW_UPGRADE);
    }
    const npmCommand = planSchemaRepair({ installMethod: "npm-global" }).steps[0]?.command;
    expect(npmCommand).toBeTruthy();
    expect(runbook).toContain(npmCommand as string);
    expect(runbook).toContain("FUSION_UPDATES_EXTERNALLY_MANAGED");
    // And the order is the advice: the upgrade is what an operator is told to run first, the
    // uninstall-and-reinstall appears only after it, as the broken-link exception.
    for (const surface of [gettingStarted, runbook, cliReference]) {
      const upgradeAt = surface.indexOf(SCHEMA_REPAIR_BREW_UPGRADE);
      const uninstallAt = surface.indexOf("brew uninstall");
      expect(upgradeAt).toBeGreaterThanOrEqual(0);
      if (uninstallAt !== -1) {
        expect(upgradeAt).toBeLessThan(uninstallAt);
      }
    }
  });

  it("states which direction self-heals and which one never does", () => {
    // One half of the story being undocumented was the report: an operator could not tell a state that
    // fixes itself from one that only an upgrade fixes.
    expect(storage).toMatch(/behind[^.]*self-heals/i);
    expect(storage).toMatch(/ahead[^.]*never self-heals/i);
    expect(docs.join("\n")).toContain("SCHEMA_BASELINE_VERSION");
    expect(cliReference).toMatch(/database-behind|database is behind/i);
  });

  it("names the bookkeeping table as never-a-repair wherever drift is explained", () => {
    // The beginner page's job is the pointer (`fn db schema`, asserted above); the technical surfaces
    // are where the prohibition has to be written out.
    for (const surface of [cliReference, storage, runbook]) {
      expect(surface).toContain("fusion_schema_migrations");
    }
    expect(runbook.toLowerCase()).toContain("down-migration");
    expect(runbook.toLowerCase()).toContain("patch sql");
  });

  it("pins the exit-code contract the command actually implements", () => {
    expect(cliReference).toContain("| `2` | The database is ahead");
    expect(cliReference).toContain("| `0` | Aligned, or the database is behind");
    expect(cliReference).toContain("| `1` | Cannot read");
  });
});
