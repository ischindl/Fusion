// @vitest-environment node

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api-error.js";
import { request } from "../../test-request.js";
import { registerConfigMcpPiSettingsRoutes } from "../register-config-mcp-pi-settings-routes.js";
import type { ApiRoutesContext } from "../types.js";

/*
FNXC:PiSettingsProjectRoot 2026-11-20-17:02 (RUFU-733):
Every pi route in this registrar used to build its settings/package manager on `process.cwd()`, i.e. the
directory the dashboard process happened to start in, so the panel could read and rewrite another
deployment's configuration. These tests pin the replacement: the root handed to `SettingsManager.create`
and `new DefaultPackageManager({ cwd })` is the ROOT OF THE SCOPED STORE the request resolved, and an
unknown root refuses before any manager exists.

The pinned dependency is mocked here (it is a declared dependency of this package, so the specifier
resolves) purely to observe the constructor arguments; the round-trip that proves the global/project scope
runs unmocked in register-config-mcp-pi-settings-scope.test.ts, because a mocked package cannot reveal
which file the package itself writes.
*/
const piState = vi.hoisted(() => ({
  /** One entry per `SettingsManager.create(cwd, agentDir, options)`, in call order, with the live manager. */
  settingsRoots: [] as Array<{ cwd: string; agentDir: string; options: unknown; manager: unknown }>,
  /** One entry per `new DefaultPackageManager({ cwd, … })`, in call order, with the manager it was handed. */
  packageManagerRoots: [] as Array<{ cwd: string; agentDir: string; settingsManager: unknown }>,
  /** Arguments of every `install(...)` call — length 1 proves no per-install options object was passed. */
  installCalls: [] as unknown[][],
  /** Written by the five setters so a test can see what a PUT actually persisted. */
  written: {} as Record<string, unknown>,
  flushCount: 0,
  addSourceToSettingsResult: true,
  globalSettings: {
    packages: ["npm:global-one"],
    extensions: [] as string[],
    skills: [] as string[],
    prompts: [] as string[],
    themes: [] as string[],
  },
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => "/fake/agent-dir",
  SettingsManager: {
    create: (cwd: string, agentDir: string, options?: unknown) => {
      const manager = {
        // The routes read the GLOBAL scope, so the fake only has to model it. A merged read would have
        // used getPackages()/getExtensionPaths()/… and is asserted absent by the structural guard below.
        getGlobalSettings: () => structuredClone(piState.globalSettings),
        setPackages: (packages: unknown) => { piState.written.packages = packages; },
        setExtensionPaths: (paths: unknown) => { piState.written.extensions = paths; },
        setSkillPaths: (paths: unknown) => { piState.written.skills = paths; },
        setPromptTemplatePaths: (paths: unknown) => { piState.written.prompts = paths; },
        setThemePaths: (paths: unknown) => { piState.written.themes = paths; },
        flush: async () => { piState.flushCount += 1; },
      };
      piState.settingsRoots.push({ cwd, agentDir, options, manager });
      return manager;
    },
  },
  DefaultPackageManager: class FakePackageManager {
    constructor(options: { cwd: string; agentDir: string; settingsManager: unknown }) {
      piState.packageManagerRoots.push({ cwd: options.cwd, agentDir: options.agentDir, settingsManager: options.settingsManager });
    }
    async install(...args: unknown[]) {
      piState.installCalls.push(args);
    }
    addSourceToSettings() {
      return piState.addSourceToSettingsResult;
    }
  },
}));

/** Strip block and line comments so a structural guard can never be satisfied or tripped by prose. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

/** The root the fixture's launch store answers with — never `process.cwd()`. */
const LAUNCH_ROOT = "/workspace";

type FakeStore = { getRootDir?: () => string } & Record<string, unknown>;

/** The readers every route in this registrar may touch, shared by all fake stores in this file. */
function readerEntries(settings: unknown, pluginServers: unknown[]): FakeStore {
  return {
    getSettingsFast: async () => settings,
    getProjectScopedPluginMcpServers: async () => pluginServers,
  };
}

/**
 * A store the request-scoped project resolution can hand back. `root: null` models a lightweight harness
 * store that has no `getRootDir` accessor at all; a blank string models one that answers nothing useful.
 * Both are refusals, never a fallback to the serve root.
 */
function fakeStore(root: string | null, settings: unknown = {}, pluginServers: unknown[] = []): FakeStore {
  if (root === null) return readerEntries(settings, pluginServers);
  return { ...readerEntries(settings, pluginServers), getRootDir: () => root };
}

function createApp(
  settings = { maxConcurrent: 6, maxWorktrees: 2 },
  pluginServers: Array<{ pluginId: string; server: unknown }> = [],
  opts: {
    /** Root for the unscoped/launch project; omit for the default `/workspace`, pass null to drop the accessor. */
    rootDir?: string | null;
    /** Extra roots keyed by `?projectId=`, so a scoped request can resolve a different project. */
    rootsByProjectId?: Record<string, string | null>;
    /** Set false to model `getProjectContext` answering with no store at all. */
    withStore?: boolean;
  } = {},
) {
  const app = express();
  app.use(express.json());
  const launchStore: FakeStore = opts.rootDir === undefined
    ? {
      // Spelled literally because it is the point of the fixture: the launch project's root is a path
      // this test process was NOT started in, so a route that used `process.cwd()` is observable.
      getRootDir: () => "/workspace",
      ...readerEntries(settings, pluginServers),
    }
    : fakeStore(opts.rootDir, settings, pluginServers);
  const scopedStores = new Map<string, FakeStore>();
  for (const [projectId, root] of Object.entries(opts.rootsByProjectId ?? {})) {
    scopedStores.set(projectId, fakeStore(root));
  }

  const context = {
    router: app,
    options: { maxConcurrent: 9 },
    getProjectContext: async (req?: { query?: unknown }) => {
      const raw = (req?.query as { projectId?: unknown } | undefined)?.projectId;
      const projectId = typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
      const store = opts.withStore === false ? undefined : (projectId ? scopedStores.get(projectId) ?? launchStore : launchStore);
      return { store, engine: undefined, projectId };
    },
    rethrowAsApiError(error: unknown): never {
      throw error;
    },
  } as unknown as ApiRoutesContext;
  registerConfigMcpPiSettingsRoutes(context);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const apiError = error instanceof ApiError ? error : new ApiError(500, "Internal server error");
    // Mirrors production `sendErrorResponse`, which publishes `details` beside `error`; the refusal code
    // is only assertable if the harness keeps it.
    res.status(apiError.statusCode).json(apiError.details ? { error: apiError.message, details: apiError.details } : { error: apiError.message });
  });
  return app;
}

/** The refusal body this card promises the operator. */
const ROOT_UNAVAILABLE = "pi_settings_root_unavailable";

beforeEach(() => {
  piState.settingsRoots.length = 0;
  piState.packageManagerRoots.length = 0;
  piState.installCalls.length = 0;
  piState.written = {};
  piState.flushCount = 0;
  piState.addSourceToSettingsResult = true;
  piState.globalSettings = { packages: ["npm:global-one"], extensions: [], skills: [], prompts: [], themes: [] };
});

describe("registerConfigMcpPiSettingsRoutes", () => {
  it("returns stored scheduler concurrency values", async () => {
    const response = await request(createApp(), "GET", "/config");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      maxConcurrent: 6,
      maxWorktrees: 2,
      worktreeLimitEnabled: true,
      rootDir: "/workspace",
    });
  });

  it("uses shipped resolver defaults for missing scheduler settings", async () => {
    const response = await request(createApp({}), "GET", "/config");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      maxConcurrent: 2,
      maxWorktrees: 4,
      worktreeLimitEnabled: true,
      rootDir: "/workspace",
    });
  });

  it("reports the resolver defaults when the authoritative settings read fails", async () => {
    const app = express();
    const store = { getRootDir: () => "/workspace", getSettingsFast: async () => { throw new Error("unavailable"); } };
    registerConfigMcpPiSettingsRoutes({ router: app, getProjectContext: async () => ({ store }), rethrowAsApiError(error: unknown): never { throw error; } } as unknown as ApiRoutesContext);

    const response = await request(app, "GET", "/config");
    expect(response.body).toMatchObject({ maxConcurrent: 2, maxWorktrees: 4, worktreeLimitEnabled: true });
  });

  it("lists only provider-filtered valid project plugin MCP contributions", async () => {
    const response = await request(createApp(undefined, [
      { pluginId: "enabled", server: { name: "navigator", transport: "stdio", command: "roslyn" } },
      { pluginId: "malformed", server: null },
    ]), "GET", "/mcp/plugin-servers?projectId=project-a");

    expect(response.status).toBe(200);
    /*
    FNXC:MemoryMcp 2026-08-15-05:10:
    The route now also reports whether Fusion's built-in memory MCP entry resolves on this host
    (a Node filesystem probe, deliberately outside the SPA bundle). Its value is environment-
    dependent, so pin its presence and type while keeping the server list exact.
    */
    expect(response.body).toEqual({
      servers: [
        { pluginId: "enabled", server: { name: "navigator", transport: "stdio", command: "roslyn" } },
      ],
      fusionMemoryMcpAvailable: expect.any(Boolean),
    });
  });

  it("rejects malformed MCP validation bodies", async () => {
    const response = await request(createApp(), "POST", "/mcp/validate", JSON.stringify({ timeoutMs: 1000 }), { "content-type": "application/json" });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "Provide either name or server" });
  });

  it("rejects pi-settings updates with no fields", async () => {
    const response = await request(createApp(), "PUT", "/pi-settings", JSON.stringify({}), { "content-type": "application/json" });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "At least one setting field must be provided (packages, extensions, skills, prompts, or themes)" });
  });

  describe("RUFU-733: every pi route roots at the scoped project root, never the serve root", () => {
    it("answers GET /pi-settings from the scoped store root and the global scope", async () => {
      const response = await request(createApp(), "GET", "/pi-settings");

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ packages: ["npm:global-one"], extensions: [], skills: [], prompts: [], themes: [] });
      expect(piState.settingsRoots).toHaveLength(1);
      expect(piState.settingsRoots[0]!.cwd).toBe(LAUNCH_ROOT);
      expect(piState.settingsRoots[0]!.cwd).not.toBe(process.cwd());
    });

    it("writes PUT /pi-settings against the scoped store root", async () => {
      const response = await request(createApp(), "PUT", "/pi-settings", JSON.stringify({ packages: ["npm:global-one"] }), { "content-type": "application/json" });

      expect(response.status).toBe(200);
      expect(piState.settingsRoots).toHaveLength(1);
      expect(piState.settingsRoots[0]!.cwd).toBe(LAUNCH_ROOT);
      expect(piState.settingsRoots[0]!.cwd).not.toBe(process.cwd());
      expect(piState.written.packages).toEqual(["npm:global-one"]);
      expect(piState.flushCount).toBe(1);
    });

    it("roots the settings manager and the package manager of POST /pi-settings/packages at one root", async () => {
      const response = await request(createApp(), "POST", "/pi-settings/packages", JSON.stringify({ source: "npm:some-ext" }), { "content-type": "application/json" });

      expect(response.status).toBe(200);
      expect(piState.settingsRoots.map((entry) => entry.cwd)).toEqual([LAUNCH_ROOT]);
      expect(piState.packageManagerRoots.map((entry) => entry.cwd)).toEqual([LAUNCH_ROOT]);
      expect(piState.packageManagerRoots[0]!.cwd).not.toBe(process.cwd());
      // The package manager reads the very manager this request built — the one carrying the trust option —
      // so the executable `install()` resolves cannot come from a second, project-trusted settings view.
      expect(piState.packageManagerRoots[0]!.settingsManager).toBe(piState.settingsRoots[0]!.manager);
      expect(piState.installCalls).toEqual([["npm:some-ext"]]);
      expect(piState.flushCount).toBe(1);
    });

    it("honours ?projectId= on the reinstall route, which used to ignore the request entirely", async () => {
      const response = await request(
        createApp(undefined, [], { rootsByProjectId: { "project-b": "/projects/project-b" } }),
        "POST",
        "/pi-settings/reinstall-fusion?projectId=project-b",
      );

      expect(response.status).toBe(200);
      // The scoped project's root, not the launch store's, and never the process directory.
      expect(piState.settingsRoots.map((entry) => entry.cwd)).toEqual(["/projects/project-b"]);
      expect(piState.packageManagerRoots.map((entry) => entry.cwd)).toEqual(["/projects/project-b"]);
      expect(piState.settingsRoots[0]!.cwd).not.toBe(LAUNCH_ROOT);
      expect(piState.settingsRoots[0]!.cwd).not.toBe(process.cwd());
      expect(piState.packageManagerRoots[0]!.settingsManager).toBe(piState.settingsRoots[0]!.manager);
      expect(piState.installCalls).toEqual([["npm:@runfusion/fusion"]]);
    });

    /*
    FNXC:PiSettingsProjectTrust 2026-11-25-11:02 (RUFU-733 code review P0):
    Rooting these routes at the SELECTED PROJECT made that project's settings file the source of the npm
    executable `DefaultPackageManager` execs (`getNpmCommand()` reads the merged view, and `runNpmCommand`
    spawns it). Every settings manager these routes build therefore has to arrive with the project layer
    refused. The expectation is the literal value and not the exported constant on purpose: a source change
    that flipped the constant to `true` must fail HERE, not be silently followed by the assertion.
    */
    it("constructs every settings manager with the project layer untrusted", async () => {
      const app = createApp();

      const read = await request(app, "GET", "/pi-settings");
      const write = await request(app, "PUT", "/pi-settings", JSON.stringify({ packages: ["npm:global-one"] }), { "content-type": "application/json" });
      const install = await request(app, "POST", "/pi-settings/packages", JSON.stringify({ source: "npm:some-ext" }), { "content-type": "application/json" });
      const reinstall = await request(app, "POST", "/pi-settings/reinstall-fusion");

      expect([read.status, write.status, install.status, reinstall.status]).toEqual([200, 200, 200, 200]);
      expect(piState.settingsRoots).toHaveLength(4);
      for (const entry of piState.settingsRoots) {
        expect(entry.options).toEqual({ projectTrusted: false });
      }
      // Both install routes really did get a package manager, so the loop above covers the exec paths too.
      expect(piState.packageManagerRoots).toHaveLength(2);
    });

    it.each([
      { label: "a store without getRootDir", opts: { rootDir: null } },
      { label: "no store at all", opts: { withStore: false } },
      { label: "a blank root", opts: { rootDir: "   " } },
    ] as Array<{ label: string; opts: Parameters<typeof createApp>[2] }>)("refuses %s with a named 503 and builds no manager", async ({ opts }) => {
      const app = createApp(undefined, [], opts);

      for (const [method, path] of [
        ["GET", "/pi-settings"],
        ["PUT", "/pi-settings"],
        ["POST", "/pi-settings/packages"],
        ["POST", "/pi-settings/reinstall-fusion"],
      ] as const) {
        const body = method === "PUT" ? JSON.stringify({ packages: [] }) : method === "POST" && path === "/pi-settings/packages" ? JSON.stringify({ source: "npm:x" }) : undefined;
        const response = await request(app, method, path, body, body ? { "content-type": "application/json" } : undefined);

        expect(response.status).toBe(503);
        expect(response.body).toMatchObject({ details: { code: ROOT_UNAVAILABLE } });
        expect(response.body.error).toMatch(/pi settings were not read or written/);
      }

      expect(piState.settingsRoots).toEqual([]);
      expect(piState.packageManagerRoots).toEqual([]);
    });

    it("keeps the 400s in front of any root resolution", async () => {
      const app = createApp();

      const emptyPut = await request(app, "PUT", "/pi-settings", JSON.stringify({}), { "content-type": "application/json" });
      expect(emptyPut.status).toBe(400);

      const blankSource = await request(app, "POST", "/pi-settings/packages", JSON.stringify({ source: "  " }), { "content-type": "application/json" });
      expect(blankSource.status).toBe(400);

      expect(piState.settingsRoots).toEqual([]);
      expect(piState.packageManagerRoots).toEqual([]);
    });

    it("still answers 200 without a flush when the source is already configured", async () => {
      piState.addSourceToSettingsResult = false;

      const response = await request(createApp(), "POST", "/pi-settings/packages", JSON.stringify({ source: "npm:duplicate" }), { "content-type": "application/json" });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ success: true });
      expect(piState.flushCount).toBe(0);
    });

    it("binds the invariant to code constructs: no process.cwd() and no project-local install flag survive in the registrar", async () => {
      const source = readFileSync(fileURLToPath(new URL("../register-config-mcp-pi-settings-routes.ts", import.meta.url)), "utf8");
      const code = stripComments(source);

      // A comment quoting the old spelling documents the fix; the guard is about what the code does.
      expect(code).not.toContain("process.cwd(");
      expect(code).not.toContain("local: true");
      expect(code).toContain("requireProjectRootDir");
      expect(code).not.toMatch(/setProject(Packages|ExtensionPaths|SkillPaths|PromptTemplatePaths|ThemePaths)\s*\(/);

      // Every `SettingsManager.create` call site must pass the untrusted option, and the count is pinned so a
      // fifth manager construction cannot join this registrar without being classified as global-scope too.
      const createSites = code.match(/SettingsManager\.create\(/g) ?? [];
      const untrustedCreateSites = code.match(/SettingsManager\.create\([^)]*PI_SETTINGS_UNTRUSTED_PROJECT[^)]*\)/g) ?? [];
      expect(createSites).toHaveLength(4);
      expect(untrustedCreateSites).toHaveLength(createSites.length);
      expect(code).not.toContain("projectTrusted: true");
    });
  });
});
