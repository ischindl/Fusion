/*
FNXC:SchemaDriftRepair 2026-11-23-02:35 (RUFU-821):
The drift verdict and the repair plan are the contract every surface quotes when an install is behind
its own database, so they are pinned here as pure data — no database, no filesystem, no child process.
The parity case is the important one: `assertBinaryNotOlderThanDatabase` and `classifySchemaDrift`
must never disagree about which direction is broken, because the store-boot guard's warn line and
`fn db schema`'s report answer the same question in two places.
*/
import { describe, expect, it, vi } from "vitest";
import {
  classifySchemaDrift,
  describeSchemaDriftState,
  formatSchemaMarker,
  HOMEBREW_INSTALL_PREFIXES,
  HOMEBREW_PATH_MARKER,
  isHomebrewManagedPath,
  planSchemaRepair,
  resolveSchemaRepairInstallMethod,
  SCHEMA_REPAIR_BREW_UPGRADE,
  SCHEMA_REPAIR_INSTALL_METHODS,
  SCHEMA_REPAIR_PROHIBITIONS,
} from "../config/schema-repair.js";
import {
  assertBinaryNotOlderThanDatabase,
  LEGACY_ADOPTION_DRAINED_MARKER,
  MIXED_0065_REPAIR_VERSION,
  SCHEMA_BASELINE_VERSION,
} from "../postgres/schema-applier.js";

/** Numeric form of the live ceiling, so no assertion here hardcodes a migration number. */
const CEILING = Number(SCHEMA_BASELINE_VERSION);
const marker = (offset: number): string => String(CEILING + offset).padStart(4, "0");

function captureWarnings(run: () => void): string[] {
  const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    run();
    return spy.mock.calls.map((call) => call.map(String).join(" "));
  } finally {
    spy.mockRestore();
  }
}

describe("classifySchemaDrift — numeric direction of a (build, database) pair", () => {
  it("reads a padded ceiling string as a number", () => {
    const verdict = classifySchemaDrift({ binaryVersion: "0098", appliedMarkers: ["0098"] });
    expect(verdict.binaryVersion).toBe(98);
    expect(verdict.state).toBe("aligned");
  });

  it("reports aligned when the highest marker equals the ceiling", () => {
    const verdict = classifySchemaDrift({ binaryVersion: SCHEMA_BASELINE_VERSION, appliedMarkers: ["0000", SCHEMA_BASELINE_VERSION] });
    expect(verdict.state).toBe("aligned");
    expect(verdict.databaseVersion).toBe(CEILING);
    expect(verdict.databaseMarker).toBe(SCHEMA_BASELINE_VERSION);
    expect(verdict.unknownToBinary).toEqual([]);
  });

  it("reports database-ahead by one slot and names the marker verbatim", () => {
    const verdict = classifySchemaDrift({ binaryVersion: SCHEMA_BASELINE_VERSION, appliedMarkers: [SCHEMA_BASELINE_VERSION, marker(1)] });
    expect(verdict.state).toBe("database-ahead");
    expect(verdict.databaseMarker).toBe(marker(1));
    expect(verdict.unknownToBinary).toEqual([marker(1)]);
  });

  it("reports database-ahead by many slots, newest unknown marker first", () => {
    const verdict = classifySchemaDrift({
      binaryVersion: SCHEMA_BASELINE_VERSION,
      appliedMarkers: ["0000", marker(1), marker(5), marker(3)],
    });
    expect(verdict.state).toBe("database-ahead");
    expect(verdict.databaseVersion).toBe(CEILING + 5);
    expect(verdict.unknownToBinary).toEqual([marker(5), marker(3), marker(1)]);
  });

  it("reports database-behind, which self-heals at the next store open", () => {
    const verdict = classifySchemaDrift({ binaryVersion: SCHEMA_BASELINE_VERSION, appliedMarkers: ["0000", "0018"] });
    expect(verdict.state).toBe("database-behind");
    expect(verdict.unknownToBinary).toEqual([]);
  });

  it("reports an empty bookkeeping list as uninitialized", () => {
    const verdict = classifySchemaDrift({ binaryVersion: SCHEMA_BASELINE_VERSION, appliedMarkers: [] });
    expect(verdict.state).toBe("uninitialized");
    expect(verdict.databaseVersion).toBeNull();
    expect(verdict.databaseMarker).toBeNull();
  });

  it("never reads a non-numeric marker as a newer database", () => {
    const nonNumeric = [LEGACY_ADOPTION_DRAINED_MARKER, MIXED_0065_REPAIR_VERSION, "plugin-roadmap-001"];
    const verdict = classifySchemaDrift({ binaryVersion: SCHEMA_BASELINE_VERSION, appliedMarkers: nonNumeric });
    expect(verdict.state).toBe("aligned");
    expect(verdict.databaseVersion).toBeNull();
    expect(verdict.unknownToBinary).toEqual([]);
    expect(captureWarnings(() => assertBinaryNotOlderThanDatabase(nonNumeric))).toEqual([]);
  });

  it("keeps the raw marker form instead of re-padding a short one", () => {
    const verdict = classifySchemaDrift({ binaryVersion: "0010", appliedMarkers: ["9"] });
    expect(verdict.state).toBe("database-behind");
    expect(verdict.databaseVersion).toBe(9);
    expect(verdict.databaseMarker).toBe("9");
    expect(formatSchemaMarker(9)).toBe("0009");
  });

  it("claims no direction when the ceiling string itself is unparseable", () => {
    const verdict = classifySchemaDrift({ binaryVersion: "not-a-version", appliedMarkers: ["0000", marker(9)] });
    expect(verdict.binaryVersion).toBeNull();
    expect(verdict.state).toBe("aligned");
    // The guard makes the same early return, so the finite live ceiling still warns on its own.
    expect(captureWarnings(() => assertBinaryNotOlderThanDatabase(["0000", marker(9)]))).toHaveLength(1);
  });

  it("describes each direction in operator words", () => {
    expect(describeSchemaDriftState("database-ahead")).toContain("newer");
    expect(describeSchemaDriftState("database-behind")).toContain("older");
    expect(describeSchemaDriftState("uninitialized")).toContain("bookkeeping");
    expect(describeSchemaDriftState("aligned")).toBe("no drift");
  });
});

describe("classifySchemaDrift — parity with the store-boot guard", () => {
  const markerLists: Array<{ label: string; applied: string[] }> = [
    { label: "empty", applied: [] },
    { label: "non-numeric markers only", applied: ["plugin-roadmap-001", LEGACY_ADOPTION_DRAINED_MARKER] },
    { label: "short numeric form below the ceiling", applied: ["9"] },
    { label: "below the ceiling", applied: ["0000", "0018"] },
    { label: "exactly at the ceiling", applied: ["0042", SCHEMA_BASELINE_VERSION] },
    { label: "one slot ahead", applied: [SCHEMA_BASELINE_VERSION, marker(1)] },
    { label: "many slots ahead", applied: [marker(2), marker(7)] },
    { label: "ahead plus a non-numeric marker", applied: [MIXED_0065_REPAIR_VERSION, marker(4)] },
  ];

  for (const { label, applied } of markerLists) {
    it(`agrees with the guard on direction: ${label}`, () => {
      const verdict = classifySchemaDrift({ binaryVersion: SCHEMA_BASELINE_VERSION, appliedMarkers: applied });
      const warned = captureWarnings(() => assertBinaryNotOlderThanDatabase(applied));
      // The guard's only verdict is its warn line; the classifier's only warn-worthy state is ahead.
      expect(warned.length === 1, label).toBe(verdict.state === "database-ahead");
    });
  }
});

describe("resolveSchemaRepairInstallMethod — one authority for who owns the install", () => {
  const homebrewPaths = [
    "/opt/homebrew/bin/fn",
    "/opt/homebrew/Cellar/fusion/0.1.0/bin/fn",
    "/usr/local/Cellar/fusion/0.1.0/bin/fn",
    "/usr/local/opt/fusion/bin/fn",
    "/home/linuxbrew/.linuxbrew/bin/fn",
  ];

  for (const path of homebrewPaths) {
    it(`detects ${path}`, () => {
      expect(resolveSchemaRepairInstallMethod({ binaryPath: path })).toBe("homebrew");
    });
  }

  it("detects an Intel install only through the resolved symlink", () => {
    const raw = "/usr/local/bin/fn";
    expect(resolveSchemaRepairInstallMethod({ binaryPath: raw })).toBe("npm-global");
    expect(
      resolveSchemaRepairInstallMethod({
        binaryPath: raw,
        resolveRealPath: () => "/usr/local/Cellar/fusion/0.78.0/bin/fn",
      }),
    ).toBe("homebrew");
  });

  it("matches brew's own checkout by marker, not by prefix", () => {
    expect(HOMEBREW_PATH_MARKER).toBe("/Homebrew/");
    expect(HOMEBREW_INSTALL_PREFIXES).not.toContain("/usr/local/bin");
    expect(isHomebrewManagedPath("/srv/Homebrew/Library/Taps/fusion/bin/fn")).toBe(true);
  });

  it("ranks the deployment declaration above any path evidence", () => {
    expect(
      resolveSchemaRepairInstallMethod({
        binaryPath: "/opt/homebrew/bin/fn",
        env: { FUSION_UPDATES_EXTERNALLY_MANAGED: "1" },
      }),
    ).toBe("externally-managed");
    expect(resolveSchemaRepairInstallMethod({ externallyManaged: true })).toBe("externally-managed");
  });

  it("ranks a source checkout above the package managers", () => {
    expect(
      resolveSchemaRepairInstallMethod({
        sourceWorkspaceRoot: "/home/dev/git/Fusion",
        binaryPath: "/opt/homebrew/bin/fn",
      }),
    ).toBe("source-checkout");
  });

  it("recognises the zero-install and one-line-installer layouts", () => {
    expect(resolveSchemaRepairInstallMethod({ binaryPath: "/home/dev/.npm/_npx/9c2f/node_modules/.bin/fn" })).toBe("npx");
    expect(resolveSchemaRepairInstallMethod({ binaryPath: "/home/dev/.local/share/fusion/fn" })).toBe("installer");
  });

  it("takes a packaged desktop install from the caller rather than sniffing the path", () => {
    expect(resolveSchemaRepairInstallMethod({ packagedDesktop: true, binaryPath: "/Applications/Fusion.app/Contents/Resources/fn" })).toBe("desktop");
  });

  it("escalates instead of guessing when npm is absent", () => {
    expect(resolveSchemaRepairInstallMethod({ hasNpm: false, binaryPath: "/srv/custom/fn" })).toBe("unknown");
    expect(resolveSchemaRepairInstallMethod({ binaryPath: "/srv/custom/fn" })).toBe("npm-global");
    expect(resolveSchemaRepairInstallMethod({})).toBe("npm-global");
  });
});

describe("planSchemaRepair — exactly one sanctioned command per install method", () => {
  const RUFU_821_SYMPTOM_FIXTURE = ["0000", "0086", "0089", LEGACY_ADOPTION_DRAINED_MARKER];

  /** The upstream report's shape: a database at 0089 and a binary whose ceiling is below it. */
  it("classifies the reported symptom without letting the non-numeric marker read as newer", () => {
    const verdict = classifySchemaDrift({ binaryVersion: "0086", appliedMarkers: RUFU_821_SYMPTOM_FIXTURE });
    expect(verdict.state).toBe("database-ahead");
    expect(verdict.databaseMarker).toBe("0089");
    expect(verdict.unknownToBinary).toEqual(["0089"]);
    expect(describeSchemaDriftState(verdict.state)).not.toMatch(/legacy-adoption-drained/);
  });

  it("plans every install method with one primary command or an explicit human escalation", () => {
    for (const method of SCHEMA_REPAIR_INSTALL_METHODS) {
      const plan = planSchemaRepair({ installMethod: method });
      expect(plan.installMethod, method).toBe(method);
      expect(plan.steps.length, method).toBeGreaterThan(0);
      expect(plan.prohibitions, method).toBe(SCHEMA_REPAIR_PROHIBITIONS);

      const machineOwned = method === "npm-global" || method === "npx" || method === "installer"
        || method === "homebrew" || method === "source-checkout";
      const commands = plan.steps.filter((step) => step.command !== null);
      if (machineOwned) {
        expect(commands.length, method).toBe(plan.steps.length);
        expect(plan.primaryCommand, method).toBeTruthy();
        expect(commands[0]?.command, method).toBe(plan.primaryCommand);
      } else {
        // desktop, externally-managed and unknown own no command: naming one would be a guess.
        expect(plan.primaryCommand, method).toBeNull();
        expect(commands, method).toEqual([]);
        expect(plan.steps[0]?.why, method).toMatch(/human|app|deployment/i);
      }
    }
  });

  it("names the sanctioned Homebrew line once and never a second brew remedy", () => {
    const plan = planSchemaRepair({ installMethod: "homebrew" });
    expect(plan.primaryCommand).toBe(SCHEMA_REPAIR_BREW_UPGRADE);
    expect(plan.steps.map((step) => step.command).join("\n")).toBe(SCHEMA_REPAIR_BREW_UPGRADE);
    expect(SCHEMA_REPAIR_BREW_UPGRADE).toBe("brew upgrade fusion");
  });

  it("keeps the beta track on its own dist-tag", () => {
    expect(planSchemaRepair({ installMethod: "npm-global" }).primaryCommand).toContain("@runfusion/fusion@latest");
    expect(planSchemaRepair({ installMethod: "npm-global", channel: "beta" }).primaryCommand).toContain("@runfusion/fusion@beta");
  });

  it("names the checkout root when it knows it", () => {
    const plan = planSchemaRepair({ installMethod: "source-checkout", sourceWorkspaceRoot: "/srv/fusion-src" });
    expect(plan.primaryCommand).toContain("git pull");
    expect(plan.steps[0]?.command).toContain("/srv/fusion-src");
  });

  it("forbids hand-patching the bookkeeping table and hand-written patch SQL in every plan", () => {
    const joined = SCHEMA_REPAIR_PROHIBITIONS.join("\n").toLowerCase();
    expect(joined).toContain("fusion_schema_migrations");
    expect(joined).toMatch(/never edit, insert, or delete rows/);
    expect(joined).toContain("patch sql");
    expect(joined).toContain("down-migration");
    for (const method of SCHEMA_REPAIR_INSTALL_METHODS) {
      const plan = planSchemaRepair({ installMethod: method });
      const emitted = [...plan.steps.map((step) => `${step.command ?? ""} ${step.why}`), ...plan.prohibitions].join("\n");
      expect(emitted.toLowerCase(), method).toContain("fusion_schema_migrations");
      // A repair step is never an INSERT/UPDATE/DELETE against the ledger.
      expect(emitted).not.toMatch(/(INSERT INTO|DELETE FROM|UPDATE)\s+fusion_schema_migrations/i);
      expect(plan.steps.map((step) => step.command ?? "").join(" ")).not.toMatch(/psql|sql /i);
    }
  });

  it("plans from the resolver when the caller supplies evidence instead of a method", () => {
    const plan = planSchemaRepair({ binaryPath: "/opt/homebrew/bin/fn" });
    expect(plan.installMethod).toBe("homebrew");
    expect(plan.primaryCommand).toBe(SCHEMA_REPAIR_BREW_UPGRADE);
  });
});
