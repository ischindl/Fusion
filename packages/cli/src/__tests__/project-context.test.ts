/**
 * Tests for project-context.ts
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  resolveProject,
  getDefaultProject,
  setDefaultProject,
  clearDefaultProject,
  detectProjectFromCwd,
  formatProjectLine,
  getStoreForProject,
  closeProjectStore,
  clearStoreCache,
} from "../project-context.js";
import { CentralCore, GlobalSettingsStore, WorkspaceRootRelocatedError, type RegisteredProject } from "@fusion/core";
import {
  pgDescribe,
  createTaskStoreForTest,
  type PgTestHarness,
} from "../../../core/src/__test-utils__/pg-test-harness.js";
import { beforeAll, afterAll } from "vitest";

/*
FNXC:ProjectContextTests 2026-07-16-09:00:
CentralCore tests require PostgreSQL, but booting its embedded postmaster for every test races other forked CLI files under load. Use the shared external pg test harness and skip only CentralCore coverage when PostgreSQL is unavailable; pure formatting coverage remains ungated below.
*/
pgDescribe("project-context (PostgreSQL-backed detection)", () => {
  let h: PgTestHarness;
  let tempDir: string;
  let homeDir: string;
  let central: CentralCore;
  let previousDatabaseUrl: string | undefined;
  const createdProjectIds: string[] = [];

  beforeAll(async () => {
    h = await createTaskStoreForTest({ prefix: "fusion_cli_project_ctx_detection" });
  });

  afterAll(async () => {
    await h.teardown();
  });

  beforeEach(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = h.testUrl;
    tempDir = mkdtempSync(join(tmpdir(), "kb-test-"));
    homeDir = mkdtempSync(join(tmpdir(), "kb-home-"));
    central = new CentralCore(homeDir, { asyncLayer: h.layer });
    await central.init();
  });

  afterEach(async () => {
    // Teardown order: entity cleanup first, then infrastructure, then filesystem
    // Unregister all tracked projects first
    for (const projectId of createdProjectIds) {
      try {
        await central.unregisterProject(projectId);
      } catch {
        // Ignore cleanup errors for already-removed entities
      }
    }
    createdProjectIds.length = 0;

    // Close CentralCore before filesystem cleanup
    try {
      await central.close();
    } catch {
      // Ignore close errors
    }
    await clearStoreCache();
    if (previousDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previousDatabaseUrl;
    }

    // Filesystem cleanup last
    try {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  function createMockProject(name: string, parentDir: string = tempDir): string {
    const projectPath = join(parentDir, name);
    mkdirSync(join(projectPath, ".fusion"), { recursive: true });
    writeFileSync(join(projectPath, ".fusion", "fusion.db"), "");
    return projectPath;
  }

  describe("detectProjectFromCwd", () => {
    // FNXC:PostgresCutover 2026-07-05-17:30: the registerProject-dependent
    // detect tests moved to the PostgreSQL-backed block at the bottom of this
    // file — CentralCore writes require an AsyncDataLayer (legacy SQLite
    // CentralDatabase was removed under VAL-REMOVAL-005).

    it("should return undefined when no project found", async () => {
      const randomDir = join(tempDir, "random");
      mkdirSync(randomDir, { recursive: true });

      const found = await detectProjectFromCwd(randomDir, central);

      expect(found).toBeUndefined();
    });

    it("should detect unregistered local project for legacy single-project usage", async () => {
      const projectPath = createMockProject("legacy-project");

      const found = await detectProjectFromCwd(projectPath, central);

      expect(found).toBeDefined();
      expect(found?.path).toBe(resolve(projectPath));
      expect(found?.name).toBe("legacy-project");
    });

    it("detects an unregistered project.json marker without fusion.db", async () => {
      const projectPath = join(tempDir, "postgres-project");
      mkdirSync(join(projectPath, ".fusion"), { recursive: true });
      writeFileSync(join(projectPath, ".fusion", "project.json"), JSON.stringify({
        id: "proj_1234567890abcdef",
        createdAt: "2026-07-14T00:00:00.000Z",
      }));

      const found = await detectProjectFromCwd(projectPath, central);

      expect(found).toMatchObject({ path: resolve(projectPath), name: "postgres-project" });
    });

    it("should not inherit an unregistered parent project from a nested cwd", async () => {
      const projectPath = createMockProject("legacy-project");
      const nestedDir = join(projectPath, "src", "components");
      mkdirSync(nestedDir, { recursive: true });

      const found = await detectProjectFromCwd(nestedDir, central);

      expect(found).toBeUndefined();
    });

    it("should ignore invalid fusion.db files in the cwd", async () => {
      const projectPath = join(tempDir, "invalid-project");
      mkdirSync(join(projectPath, ".fusion"), { recursive: true });
      writeFileSync(join(projectPath, ".fusion", "fusion.db"), "SQLite format 3\x00");

      const found = await detectProjectFromCwd(projectPath, central);

      expect(found).toBeUndefined();
    });

    /*
    FNXC:StaleRootCliRefusal 2026-12-17-14:40 (RUFU-590):
    The CLI half of the boot guard. A leftover location carrying the identity marker of a project
    registered ELSEWHERE must refuse with the typed error (naming the authoritative root) instead
    of returning the unregistered stub — the stub is what let commands operate against a ghost
    project while the registry named a different path. An UNREGISTERED marker keeps the legacy
    stub behavior (asserted above), and an explicit --project flag still resolves: the flag names
    the registry target and never touches the stale folder.
    */
    it("refuses a relocated root whose marker names a project registered elsewhere", async () => {
      const authoritativePath = createMockProject("authoritative");
      const project = await central.registerProject({ name: "authoritative", path: resolve(authoritativePath) });
      createdProjectIds.push(project.id);

      const stalePath = join(tempDir, "stale-copy");
      mkdirSync(join(stalePath, ".fusion"), { recursive: true });
      writeFileSync(
        join(stalePath, ".fusion", "project.json"),
        JSON.stringify({ id: project.id, createdAt: "2026-12-17T00:00:00.000Z" }),
      );

      await expect(detectProjectFromCwd(stalePath, central)).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(WorkspaceRootRelocatedError);
        const refusal = error as WorkspaceRootRelocatedError;
        expect(refusal.rootDir).toBe(resolve(stalePath));
        expect(refusal.markerProjectId).toBe(project.id);
        expect(refusal.authoritativePath).toBe(resolve(authoritativePath));
        expect(refusal.reason).toBe("relocated");
        return true;
      });
    });

    it("resolveProject surfaces the relocation refusal when resolution depends on cwd", async () => {
      const authoritativePath = createMockProject("authoritative2");
      const project = await central.registerProject({ name: "authoritative2", path: resolve(authoritativePath) });
      createdProjectIds.push(project.id);

      const stalePath = join(tempDir, "stale-copy-2");
      mkdirSync(join(stalePath, ".fusion"), { recursive: true });
      writeFileSync(
        join(stalePath, ".fusion", "project.json"),
        JSON.stringify({ id: project.id, createdAt: "2026-12-17T00:00:00.000Z" }),
      );

      await expect(resolveProject(undefined, stalePath, homeDir)).rejects.toThrow(WorkspaceRootRelocatedError);
    });

    it("an explicit --project flag still resolves from a stale cwd", async () => {
      const authoritativePath = createMockProject("authoritative3");
      const project = await central.registerProject({ name: "authoritative3", path: resolve(authoritativePath) });
      createdProjectIds.push(project.id);

      const stalePath = join(tempDir, "stale-copy-3");
      mkdirSync(join(stalePath, ".fusion"), { recursive: true });
      writeFileSync(
        join(stalePath, ".fusion", "project.json"),
        JSON.stringify({ id: project.id, createdAt: "2026-12-17T00:00:00.000Z" }),
      );

      const context = await resolveProject(project.id, stalePath, homeDir);
      try {
        // The flag names the registry target; the stale folder is evidence-free provenance only.
        expect(context.projectName).toBe("authoritative3");
        expect(context.projectPath).toBe(resolve(authoritativePath));
        expect(context.resolvedFrom).toBe("flag");
      } finally {
        await closeProjectStore(context);
      }
    });
  });

  describe("resolveProject", () => {
    it("should throw for unknown project name", async () => {
      await expect(resolveProject("unknown-project", tempDir, homeDir)).rejects.toThrow(
        "not found"
      );
    });

    // FNXC:PostgresCutover 2026-07-05-17:30: "resolves unregistered local
    // project from cwd" moved to the PostgreSQL-backed block below — it boots
    // a real project store through the startup factory, which must target the
    // test cluster (DATABASE_URL) instead of spawning embedded PostgreSQL
    // inside a unit-test worker.

    it("should throw when no project can be resolved", async () => {
      const randomDir = join(tempDir, "no-project-here");
      mkdirSync(randomDir, { recursive: true });

      await expect(resolveProject(undefined, randomDir, homeDir)).rejects.toThrow(
        "No fusion project found"
      );
    });

    /*
    FNXC:ProjectRoutingVisibility 2026-09-22-16:37:
    The measured mis-routing incident (GEDA-1057/1058): the operator stood in the `runfusion` checkout
    while the central DEFAULT project named another project, and `fn task create` filed cards there
    with nothing in the output saying so. What the resolved context must carry is the PROVENANCE of the
    choice plus what cwd discovery saw, so the CLI can report it.

    FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572):
    The precedence those three cases pinned (flag → default → cwd) is DELETED. Standing in a project's
    folder is now enough: one-shot resolution is `--project` (or `@default`) → cwd discovery → error, because
    a stored default that outranks cwd is what mis-filed meta work into a product checkout (SANE, AIWO).
    The pair below is the regression contract: cwd beats a set default, AND `@default` still reaches it.
    Either half alone is green under the old code, so both must stay asserted together.
    */
    it("resolves to the cwd project even when another project is the stored default", async () => {
      const runfusionPath = createMockProject("runfusion");
      const gedappPath = createMockProject("gedapp");
      const runfusion = await central.registerProject({ name: "runfusion", path: resolve(runfusionPath) });
      const gedapp = await central.registerProject({ name: "gedapp", path: resolve(gedappPath) });
      createdProjectIds.push(runfusion.id, gedapp.id);
      await setDefaultProject(gedapp.id, homeDir);

      const context = await resolveProject(undefined, runfusionPath, homeDir);
      try {
        // The symptom: this used to be `gedapp` / `"default"`.
        expect(context.projectName).toBe("runfusion");
        expect(context.projectPath).toBe(resolve(runfusionPath));
        expect(context.resolvedFrom).toBe("cwd");
        // The other project stays visible as evidence, it is simply no longer the target.
        expect(context.cwdProject).toMatchObject({
          id: runfusion.id,
          name: "runfusion",
          path: resolve(runfusionPath),
        });
      } finally {
        await closeProjectStore(context);
      }
    });

    it("reaches the stored default only through the @default token", async () => {
      const runfusionPath = createMockProject("runfusion");
      const gedappPath = createMockProject("gedapp");
      const runfusion = await central.registerProject({ name: "runfusion", path: resolve(runfusionPath) });
      const gedapp = await central.registerProject({ name: "gedapp", path: resolve(gedappPath) });
      createdProjectIds.push(runfusion.id, gedapp.id);
      await setDefaultProject(gedapp.id, homeDir);

      // cwd is runfusion, the default is gedapp: only the spelled token crosses the boundary.
      const context = await resolveProject("@default", runfusionPath, homeDir);
      try {
        expect(context.projectName).toBe("gedapp");
        expect(context.projectPath).toBe(resolve(gedappPath));
        // The operator typed a flag, so the provenance is a flag — there is no `default` source any more.
        expect(context.resolvedFrom).toBe("flag");
        expect(context.cwdProject?.name).toBe("runfusion");
      } finally {
        await closeProjectStore(context);
      }
    });

    it("records an explicit --project flag as the source even when cwd names another project", async () => {
      const runfusionPath = createMockProject("runfusion");
      const gedappPath = createMockProject("gedapp");
      const runfusion = await central.registerProject({ name: "runfusion", path: resolve(runfusionPath) });
      const gedapp = await central.registerProject({ name: "gedapp", path: resolve(gedappPath) });
      createdProjectIds.push(runfusion.id, gedapp.id);
      // The default is deliberately the OTHER project: a flag must still win over it.
      await setDefaultProject(runfusion.id, homeDir);

      const context = await resolveProject("gedapp", runfusionPath, homeDir);
      try {
        expect(context.projectName).toBe("gedapp");
        expect(context.resolvedFrom).toBe("flag");
        expect(context.cwdProject?.name).toBe("runfusion");
      } finally {
        await closeProjectStore(context);
      }
    });

    it("records cwd detection as the source and reports no disagreement when no default is set", async () => {
      const runfusionPath = createMockProject("runfusion");
      const runfusion = await central.registerProject({ name: "runfusion", path: resolve(runfusionPath) });
      createdProjectIds.push(runfusion.id);

      const context = await resolveProject(undefined, runfusionPath, homeDir);
      try {
        expect(context.projectName).toBe("runfusion");
        expect(context.resolvedFrom).toBe("cwd");
        expect(context.cwdProject?.path).toBe(resolve(runfusionPath));
      } finally {
        await closeProjectStore(context);
      }
    });

    it("refuses a one-shot command outside any project instead of falling back to the default", async () => {
      const gedappPath = createMockProject("gedapp");
      const gedapp = await central.registerProject({ name: "gedapp", path: resolve(gedappPath) });
      createdProjectIds.push(gedapp.id);
      await setDefaultProject(gedapp.id, homeDir);
      const unrelatedDir = join(tempDir, "not-a-project");
      mkdirSync(unrelatedDir, { recursive: true });

      /*
      FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): this case used to assert a silent
      `resolvedFrom: "default"` landing. The default is now a name, not a fallback, so an operator standing
      outside every project gets the same error they would get with no default set — and reaching `gedapp`
      from here is an explicit `--project @default`.
      */
      await expect(resolveProject(undefined, unrelatedDir, homeDir)).rejects.toThrow(
        /No fusion project found in current directory/,
      );
      // The refusal must not have consumed the operator's default setting.
      expect(await getDefaultProject(homeDir)).toBeDefined();
    });

    it("says how to name a default when @default is used with none set", async () => {
      const unrelatedDir = join(tempDir, "no-default-here");
      mkdirSync(unrelatedDir, { recursive: true });
      await clearDefaultProject(homeDir);

      // "project '@default' not found" would be the confusing answer; the fix command is the useful one.
      await expect(resolveProject("@default", unrelatedDir, homeDir)).rejects.toThrow(
        /No default project is set.*fn project set-default/s,
      );
    });

    /*
    FNXC:ProjectDefaultClear 2026-12-15-17:17:
    The clear half of `fn project set-default` must be a real key deletion, not an
    empty write. `GlobalSettingsStore.updateSettings()` merges the patch into what
    is already on disk and only treats `null` as delete, so a helper that rewrites
    "current settings minus the key" preserves the key from disk and the clear is a
    no-op. These cases pin the deletion on the raw file (a persisted "" or null
    instead of an absent key fails), the idempotent second clear, and the dual-source
    integrity of the central column, which the CLI clear must never write.
    */
    it("clearDefaultProject deletes the stored defaultProjectId key from disk, idempotently", async () => {
      const pathA = createMockProject("clear-a");
      const pathB = createMockProject("clear-b");
      const projectA = await central.registerProject({ name: "clear-a", path: resolve(pathA) });
      const projectB = await central.registerProject({ name: "clear-b", path: resolve(pathB) });
      createdProjectIds.push(projectA.id, projectB.id);

      const settingsPath = join(homeDir, "settings.json");

      // Dual-source integrity BEFORE the round-trip: the CLI clear never writes the
      // central column, so it must read undefined here and after the whole cycle.
      expect(await central.getDefaultProjectId()).toBeUndefined();

      await setDefaultProject(projectB.id, homeDir);
      expect(await getDefaultProject(homeDir)).toBeDefined();
      // The key is genuinely on disk before the clear - otherwise the deletion
      // proof below would pass against a file that never held it.
      const before = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      expect(before.defaultProjectId).toBe(projectB.id);

      await clearDefaultProject(homeDir);

      expect(await getDefaultProject(homeDir)).toBeUndefined();
      // Real deletion, not an empty-string or null write: the key must be absent.
      const after = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(after, "defaultProjectId")).toBe(false);

      // Idempotency: a second clear succeeds and changes no bytes.
      const bytesAfterFirstClear = readFileSync(settingsPath);
      await clearDefaultProject(homeDir);
      expect(readFileSync(settingsPath)).toEqual(bytesAfterFirstClear);

      // Dual-source integrity AFTER the round-trip: still never written.
      expect(await central.getDefaultProjectId()).toBeUndefined();
    });

    /*
    FNXC:ProjectDefaultClear 2026-12-15-17:17:
    The symptom-verification pair, both directions, under the contract in force
    (RUFU-572: the default is a name reachable through `--project @default`, never
    an implicit router). While set: plain resolve from A's folder lands on A and the
    spelled token reaches B. After the clear: `@default` refuses with the sentence
    naming the fix command, plain resolve STILL lands on A - the clear removed a
    name, not a folder - and the settings file carries no key at all.
    */
    it("returns to pure cwd routing after a clear: @default refuses, plain resolve still lands on cwd", async () => {
      const pathA = createMockProject("both-a");
      const pathB = createMockProject("both-b");
      const projectA = await central.registerProject({ name: "both-a", path: resolve(pathA) });
      const projectB = await central.registerProject({ name: "both-b", path: resolve(pathB) });
      createdProjectIds.push(projectA.id, projectB.id);
      await setDefaultProject(projectB.id, homeDir);

      // While the default is set, cwd beats it for plain commands and only the token crosses over.
      const before = await resolveProject(undefined, pathA, homeDir);
      try {
        expect(before.projectName).toBe("both-a");
        expect(before.resolvedFrom).toBe("cwd");
      } finally {
        await closeProjectStore(before);
      }
      const viaToken = await resolveProject("@default", pathA, homeDir);
      try {
        expect(viaToken.projectName).toBe("both-b");
      } finally {
        await closeProjectStore(viaToken);
      }

      await clearDefaultProject(homeDir);

      // After the clear, the token has no target and the refusal names the fix command.
      await expect(resolveProject("@default", pathA, homeDir)).rejects.toThrow(
        /No default project is set.*fn project set-default/s,
      );
      // Plain resolution is untouched by the clear: it still lands on the cwd project.
      const after = await resolveProject(undefined, pathA, homeDir);
      try {
        expect(after.projectName).toBe("both-a");
        expect(after.resolvedFrom).toBe("cwd");
      } finally {
        await closeProjectStore(after);
      }

      // The clear is a real deletion: no key, not an empty or null write.
      const raw = JSON.parse(readFileSync(join(homeDir, "settings.json"), "utf8")) as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(raw, "defaultProjectId")).toBe(false);
    });

    it("clears a default that points at a deleted project and refuses @default", async () => {
      const ghostPath = createMockProject("ghost");
      const ghost = await central.registerProject({ name: "ghost", path: resolve(ghostPath) });
      await setDefaultProject(ghost.id, homeDir);
      // Simulate the registry row disappearing while the setting keeps pointing at it.
      await central.unregisterProject(ghost.id);
      const unrelatedDir = join(tempDir, "not-a-project-either");
      mkdirSync(unrelatedDir, { recursive: true });

      await expect(resolveProject("@default", unrelatedDir, homeDir)).rejects.toThrow(
        /No default project is set/s,
      );
      // The stale-setting cleanup the old default branch performed must survive its deletion.
      expect(await getDefaultProject(homeDir)).toBeUndefined();
    });
  });
});

describe("formatProjectLine", () => {
  it("should format default project with asterisk", () => {
    const project: RegisteredProject = {
      id: "proj_123",
      name: "my-app",
      path: "/path/to/app",
      status: "active",
      isolationMode: "in-process",
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    };

    const line = formatProjectLine(project, true);

    expect(line).toContain("* ");
    expect(line).toContain("my-app");
    expect(line).toContain("/path/to/app");
    expect(line).toContain("[active]");
  });

  it("should format non-default project without asterisk", () => {
    const project: RegisteredProject = {
      id: "proj_456",
      name: "other-app",
      path: "/path/to/other",
      status: "paused",
      isolationMode: "child-process",
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    };

    const line = formatProjectLine(project, false);

    expect(line).not.toContain("*");
    expect(line).toContain("other-app");
    expect(line).toContain("[paused]");
  });
});

/*
FNXC:PostgresCutover 2026-07-05-17:30:
PostgreSQL-backed CentralCore coverage for project-context. The legacy SQLite
CentralDatabase was removed (VAL-REMOVAL-005): registerProject and the
factory-booted store paths need a real AsyncDataLayer. Auto-skipped when
PostgreSQL is unreachable (pgDescribe), matching the core pg suites.
*/
pgDescribe("project-context (PostgreSQL-backed CentralCore)", () => {
  let h: PgTestHarness;
  let tempDir: string;
  let homeDir: string;
  let central: CentralCore;
  const createdProjectIds: string[] = [];

  beforeAll(async () => {
    h = await createTaskStoreForTest({ prefix: "fusion_cli_project_ctx" });
  });

  afterAll(async () => {
    await h.teardown();
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "kb-test-pg-"));
    homeDir = mkdtempSync(join(tmpdir(), "kb-home-pg-"));
    central = new CentralCore(homeDir, { asyncLayer: h.layer });
    await central.init();
  });

  afterEach(async () => {
    for (const projectId of createdProjectIds) {
      try {
        await central.unregisterProject(projectId);
      } catch {
        // Ignore cleanup errors for already-removed entities
      }
    }
    createdProjectIds.length = 0;
    try {
      await central.close();
    } catch {
      // Ignore close errors
    }
    await clearStoreCache();
    try {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  function createMockProject(name: string, parentDir: string = tempDir): string {
    const projectPath = join(parentDir, name);
    mkdirSync(join(projectPath, ".fusion"), { recursive: true });
    writeFileSync(join(projectPath, ".fusion", "fusion.db"), "");
    return projectPath;
  }

  it("should find project from CWD when .fusion/fusion.db exists", async () => {
    const projectPath = createMockProject("my-project");
    const project = await central.registerProject({
      name: "my-project",
      path: resolve(projectPath),
    });
    createdProjectIds.push(project.id);

    const found = await detectProjectFromCwd(projectPath, central);

    expect(found).toBeDefined();
    expect(found?.id).toBe(project.id);
    expect(found?.name).toBe("my-project");
  });

  it("should walk up directory tree to find project", async () => {
    const projectPath = createMockProject("my-project");
    const subDir = join(projectPath, "src", "components");
    mkdirSync(subDir, { recursive: true });

    const project = await central.registerProject({
      name: "my-project",
      path: resolve(projectPath),
    });
    createdProjectIds.push(project.id);

    const found = await detectProjectFromCwd(subDir, central);

    expect(found).toBeDefined();
    expect(found?.id).toBe(project.id);
  });

  it("should resolve unregistered local project from cwd", async () => {
    const projectPath = createMockProject("legacy-project");
    // Point the startup factory at the test cluster so createLocalStore
    // connects externally instead of spawning an embedded PostgreSQL
    // subprocess inside the test worker.
    const prevDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = h.testUrl;
    try {
      const context = await resolveProject(undefined, projectPath, homeDir);

      expect(context.projectPath).toBe(resolve(projectPath));
      expect(context.projectName).toBe("legacy-project");
      expect(context.isRegistered).toBe(false);
      /*
      FNXC:PostgresCliLifecycle 2026-07-14-22:25:
      A resolved ProjectContext owns both its factory-backed TaskStore and the CentralCore retained during resolution. Tests and commands must close that aggregate through closeProjectStore so the central PostgreSQL pool cannot outlive the context and block database teardown.
      */
      await closeProjectStore(context);
    } finally {
      if (prevDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prevDatabaseUrl;
      }
    }
  });
});
