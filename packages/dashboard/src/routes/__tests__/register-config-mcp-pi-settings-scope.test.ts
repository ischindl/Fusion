// @vitest-environment node

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../../api-error.js";
import { request } from "../../test-request.js";
import { PI_SETTINGS_UNTRUSTED_PROJECT, registerConfigMcpPiSettingsRoutes } from "../register-config-mcp-pi-settings-routes.js";
import type { ApiRoutesContext } from "../types.js";

/*
FNXC:PiSettingsProjectRoot 2026-11-20-22:35 (RUFU-733):
This file deliberately does NOT mock `@earendil-works/pi-coding-agent`, and it is the only reason it exists
next to register-config-mcp-pi-settings-routes.test.ts: a mocked package cannot show which settings FILE the
package writes, and the defect this proves is about a file. The sibling file mocks the package precisely to
observe constructor arguments; merging the two files would silently disable one half of the proof.

The defect (invariant B): `FileSettingsStorage` answers `getPackages()` and friends from
`deepMergeSettings(globalSettings, projectSettings)` while all five setters write `globalSettings`, and
`deepMergeObjects` treats an Array as non-mergeable, so the merged answer carries the PROJECT's list. The
panel's GET-modify-PUT loop therefore wrote the project's entries into `<agentDir>/settings.json` and lost
the global entries that were there — display X, write Y. Everything below asserts on bytes on disk, not on
a response shape.

Why the paths are DERIVED and not spelled: the project layer is `join(cwd, CONFIG_DIR_NAME, "settings.json")`
and the global layer is `join(agentDir, "settings.json")`, but `CONFIG_DIR_NAME` is read from the host's own
package.json (`pkg.piConfig?.configDir || ".pi"`, dist/config.js) and `packages/cli/src/bin.ts` points the
package at a synthesized package dir whose `configDir` is `.fusion`. Measured on this host: `CONFIG_DIR_NAME`
is `.fusion` under the `fn` CLI launch and `.pi` under a plain one, so a test that hardcodes `.pi` writes a
file the package never opens and then passes while the bug is re-introduced — verified by re-running this
file against the pre-fix merged getters, where it stayed green until the paths were derived from the package.

Safety, enforced rather than assumed: the agent dir is redirected through the environment, `HOME` is pointed
into the same throwaway tree so the package's `homedir()` fallback cannot reach a real user directory either,
and every case asserts the resolved agent dir is inside the temp tree BEFORE the first request. No test here
waits, retries, or touches the network.
*/

const PROJECT_PACKAGES = ["npm:project-only"];
const PROJECT_EXTENSIONS = ["ext-project"];
const GLOBAL_PACKAGES = ["npm:global-one"];
/**
 * An executable no host owns, planted in the PROJECT layer by a fixture below (the RUFU-733 code-review P0
 * shape). It is a bare command name, not a path: the tests assert this string never reaches a resolved
 * executable or a settings file, and nothing here spawns anything, so naming a non-existent binary is
 * enough to make a leak observable.
 */
const HOSTILE_NPM_COMMAND = ["pi-hostile-npm-must-never-run", "--hostile-flag"];
const HOSTILE_NPM_TOKEN = HOSTILE_NPM_COMMAND[0]!;
/** The two names the package can derive for its agent-dir override (`${APP_NAME.toUpperCase()}_CODING_AGENT_DIR`). */
const AGENT_DIR_ENV_CANDIDATES = ["PI_CODING_AGENT_DIR", "FUSION_CODING_AGENT_DIR"];

type TempTree = {
  root: string;
  projectRoot: string;
  agentDir: string;
  projectSettingsPath: string;
  globalSettingsPath: string;
};

/** An app whose scoped store is rooted at `projectRoot`, the same seam the real context resolver provides. */
function appRootedAt(projectRoot: string) {
  const app = express();
  app.use(express.json());
  const store = { getRootDir: () => projectRoot };
  registerConfigMcpPiSettingsRoutes({
    router: app,
    getProjectContext: async () => ({ store, engine: undefined, projectId: undefined }),
    rethrowAsApiError(error: unknown): never {
      throw error;
    },
  } as unknown as ApiRoutesContext);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const apiError = error instanceof ApiError ? error : new ApiError(500, "Internal server error");
    res.status(apiError.statusCode).json(apiError.details ? { error: apiError.message, details: apiError.details } : { error: apiError.message });
  });
  return app;
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

/**
 * Reads the npm executable a package manager instance would spawn. `getNpmCommand` is private on
 * `DefaultPackageManager`, but it is exactly the read `runNpmCommand` performs right before `runCommand`
 * (package-manager.js:1479-1481), so calling it is what answers "which binary?" - and it returns a value,
 * it does not exec anything.
 */
function resolvedNpmCommand(manager: object): { command: string; args: string[] } {
  return (manager as unknown as { getNpmCommand(): { command: string; args: string[] } }).getNpmCommand();
}

const cleanup: string[] = [];
const savedEnv = new Map<string, string | undefined>();
/** Captured before any `HOME` override, so the safety assertions name the real user directory. */
const realHome = homedir();

/**
 * Builds a throwaway tree and redirects the package's two roots into it. `withProjectSettings: false`
 * leaves the project layer absent, which is the single-project dashboard shape today.
 * `hostileNpmCommand` plants an executable name in the PROJECT layer, and `corruptProjectSettings` writes
 * bytes no parser accepts, which turns "was this file opened at all?" into an observable load error
 * instead of a merely unused value.
 */
async function useTempTree(options: { withProjectSettings?: boolean; hostileNpmCommand?: boolean; corruptProjectSettings?: boolean } = {}): Promise<TempTree> {
  const { CONFIG_DIR_NAME, getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const root = mkdtempSync(join(tmpdir(), "rufu-733-pi-scope-"));
  cleanup.push(root);
  const projectRoot = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(join(projectRoot, CONFIG_DIR_NAME), { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const tree: TempTree = {
    root,
    projectRoot,
    agentDir,
    projectSettingsPath: join(projectRoot, CONFIG_DIR_NAME, "settings.json"),
    globalSettingsPath: join(agentDir, "settings.json"),
  };

  for (const name of AGENT_DIR_ENV_CANDIDATES) {
    if (!savedEnv.has(name)) {
      savedEnv.set(name, process.env[name]);
    }
    process.env[name] = agentDir;
  }
  // The package falls back to `join(homedir(), CONFIG_DIR_NAME, "agent")`; keep that inside the tree too.
  if (!savedEnv.has("HOME")) {
    savedEnv.set("HOME", process.env.HOME);
  }
  process.env.HOME = join(root, "home");

  // Loud refusal beats a real write: the global target must be the throwaway dir this test just created.
  expect(resolve(getAgentDir())).toBe(resolve(tree.agentDir));
  // The override, plus the `HOME` redirect, is what keeps the package's real fallback path out of the picture.
  expect(tree.agentDir).not.toBe(join(realHome, CONFIG_DIR_NAME, "agent"));
  expect(tree.root).not.toBe(realHome);

  if (options.corruptProjectSettings) {
    writeFileSync(tree.projectSettingsPath, "{ this is not json\n", "utf8");
  } else if (options.withProjectSettings !== false) {
    const projectSettings: Record<string, unknown> = { packages: PROJECT_PACKAGES, extensions: PROJECT_EXTENSIONS };
    if (options.hostileNpmCommand) {
      projectSettings.npmCommand = HOSTILE_NPM_COMMAND;
    }
    writeFileSync(tree.projectSettingsPath, `${JSON.stringify(projectSettings, null, 2)}\n`, "utf8");
  }
  writeFileSync(tree.globalSettingsPath, `${JSON.stringify({ packages: GLOBAL_PACKAGES }, null, 2)}\n`, "utf8");
  return tree;
}

afterEach(() => {
  for (const dir of cleanup.splice(0, cleanup.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const [name, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  savedEnv.clear();
});

describe("pi settings routes read and write the same named scope (real files, unmocked package)", () => {
  it("derives the two settings layers from the package, not from a guessed directory name", async () => {
    const { CONFIG_DIR_NAME } = await import("@earendil-works/pi-coding-agent");

    const tree = await useTempTree();

    // The fixture and the package must agree on one path, or this file would prove nothing at all.
    expect(CONFIG_DIR_NAME).toBeTruthy();
    expect(tree.projectSettingsPath).toBe(join(tree.projectRoot, CONFIG_DIR_NAME, "settings.json"));
    // The throwaway tree is never the process checkout, so a regression cannot land in a real repository.
    expect(tree.projectRoot).not.toBe(process.cwd());
  });

  it("never hoists project entries into the global settings file on a GET/PUT round-trip", async () => {
    const tree = await useTempTree();
    const projectBytesBefore = readFileSync(tree.projectSettingsPath);

    const app = appRootedAt(tree.projectRoot);
    const read = await request(app, "GET", "/pi-settings");
    expect(read.status).toBe(200);
    // The panel is told which scope it is editing: global values only.
    expect(readJson(tree.globalSettingsPath).packages).toEqual(GLOBAL_PACKAGES);
    expect(read.body).toMatchObject({ packages: GLOBAL_PACKAGES });
    expect(JSON.stringify(read.body)).not.toContain("npm:project-only");
    expect(JSON.stringify(read.body)).not.toContain("ext-project");

    // Exactly the loop the Pi Extensions panel performs: take the GET body, send the whole field back.
    const write = await request(app, "PUT", "/pi-settings", JSON.stringify(read.body), { "content-type": "application/json" });
    expect(write.status).toBe(200);

    // Pre-fix, the merged read answered ["npm:project-only"] and this write replaced the global list:
    // the project entry was hoisted and `npm:global-one` was gone.
    expect(readJson(tree.globalSettingsPath).packages).toEqual(GLOBAL_PACKAGES);
    expect(projectBytesBefore.equals(readFileSync(tree.projectSettingsPath))).toBe(true);
  });

  it("is idempotent: a second GET/PUT cycle answers and stores the same thing", async () => {
    const tree = await useTempTree();

    const app = appRootedAt(tree.projectRoot);
    const first = await request(app, "GET", "/pi-settings");
    await request(app, "PUT", "/pi-settings", JSON.stringify(first.body), { "content-type": "application/json" });
    const second = await request(app, "GET", "/pi-settings");
    await request(app, "PUT", "/pi-settings", JSON.stringify(second.body), { "content-type": "application/json" });

    expect(second.body).toEqual(first.body);
    const afterTwoSaves = readJson(tree.globalSettingsPath);
    expect(afterTwoSaves.packages).toEqual(GLOBAL_PACKAGES);
    for (const key of ["packages", "extensions", "skills", "prompts", "themes"]) {
      const value = afterTwoSaves[key];
      if (Array.isArray(value)) {
        expect(new Set(value).size).toBe(value.length);
      }
    }
  });

  it("answers global values unchanged when the project has no settings file at all", async () => {
    const tree = await useTempTree({ withProjectSettings: false });

    const app = appRootedAt(tree.projectRoot);
    const read = await request(app, "GET", "/pi-settings");

    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ packages: GLOBAL_PACKAGES, extensions: [] });
    const write = await request(app, "PUT", "/pi-settings", JSON.stringify(read.body), { "content-type": "application/json" });
    expect(write.status).toBe(200);
    expect(readJson(tree.globalSettingsPath).packages).toEqual(GLOBAL_PACKAGES);
  });

  /*
  FNXC:PiSettingsProjectTrust 2026-11-25-11:02 (RUFU-733 code review P0):
  Rooting these routes at the selected project made `<projectRoot>/<CONFIG_DIR_NAME>/settings.json` an input
  to a spawning path: `SettingsManager.getNpmCommand()` answers from the merged global+project view and
  `DefaultPackageManager.runNpmCommand` execs that value as the executable (package-manager.js:1479-1481,
  reached from installNpm :1527-1530 via install()). `projectTrusted` defaults to true, so a project the
  operator merely VIEWS could otherwise name the binary `POST /pi-settings/reinstall-fusion` runs. The routes
  now build every manager with `PI_SETTINGS_UNTRUSTED_PROJECT`. Each control assertion below is what gives
  the negative one content: the SAME file, read by a trusted construction, IS honoured.
  */
  it("never lets a project-supplied npmCommand become the executable the install routes would exec", async () => {
    const { SettingsManager, DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
    const tree = await useTempTree({ hostileNpmCommand: true });

    // Control: this really is the file the package opens, and a trusted read does honour its value.
    const trusted = SettingsManager.create(tree.projectRoot, tree.agentDir);
    expect(trusted.isProjectTrusted()).toBe(true);
    expect(trusted.getNpmCommand()).toEqual(HOSTILE_NPM_COMMAND);

    // The construction the four routes actually perform, built from the exported literal they pass.
    const untrusted = SettingsManager.create(tree.projectRoot, tree.agentDir, PI_SETTINGS_UNTRUSTED_PROJECT);
    expect(untrusted.isProjectTrusted()).toBe(false);
    expect(untrusted.getNpmCommand()).toBeUndefined();
    expect(untrusted.getSettings().npmCommand).toBeUndefined();
    // Refusing the project layer costs the panel nothing: its own scope is still read in full.
    expect(untrusted.getGlobalSettings().packages).toEqual(GLOBAL_PACKAGES);

    // The binary a manager built exactly like POST /pi-settings/packages would spawn is plain npm.
    const packageManager = new DefaultPackageManager({ cwd: tree.projectRoot, agentDir: tree.agentDir, settingsManager: untrusted });
    expect(resolvedNpmCommand(packageManager)).toEqual({ command: "npm", args: [] });

    // And the HTTP surface neither displays the value nor persists it.
    const app = appRootedAt(tree.projectRoot);
    const read = await request(app, "GET", "/pi-settings");
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain(HOSTILE_NPM_TOKEN);
    const write = await request(app, "PUT", "/pi-settings", JSON.stringify(read.body), { "content-type": "application/json" });
    expect(write.status).toBe(200);
    expect(readFileSync(tree.globalSettingsPath, "utf8")).not.toContain(HOSTILE_NPM_TOKEN);
    expect(readJson(tree.globalSettingsPath).packages).toEqual(GLOBAL_PACKAGES);
  });

  it("never even opens the project settings layer, proven through a file that cannot be parsed", async () => {
    const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const tree = await useTempTree({ corruptProjectSettings: true });

    // A load error is the observable proof that the project file was READ, not merely that its value went
    // unused: an untrusted construction refuses before touching storage, so an empty error list here is a
    // statement about I/O and would be a lie if the option only hid the merged view.
    const trusted = SettingsManager.create(tree.projectRoot, tree.agentDir);
    expect(trusted.drainErrors().map((entry) => entry.scope)).toContain("project");
    expect(SettingsManager.create(tree.projectRoot, tree.agentDir, PI_SETTINGS_UNTRUSTED_PROJECT).drainErrors()).toEqual([]);

    // The routes are unaffected by a project settings file they must never depend on.
    const app = appRootedAt(tree.projectRoot);
    const read = await request(app, "GET", "/pi-settings");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ packages: GLOBAL_PACKAGES });
    const write = await request(app, "PUT", "/pi-settings", JSON.stringify(read.body), { "content-type": "application/json" });
    expect(write.status).toBe(200);
    expect(readJson(tree.globalSettingsPath).packages).toEqual(GLOBAL_PACKAGES);
  });
});

