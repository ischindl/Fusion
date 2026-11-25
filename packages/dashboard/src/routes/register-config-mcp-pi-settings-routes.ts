import { resolve } from "node:path";
import type { McpServerDefinition, PluginMcpServerContribution, TaskStore } from "@fusion/core";
import { mapPluginMcpServerContribution, resolveEffectiveConcurrency, validateMcpServerDefinitionDetailed } from "@fusion/core";
import { resolveFusionMemoryMcpEntry } from "@fusion/core/mcp-builtin-servers";
import type { SettingsManagerCreateOptions } from "@earendil-works/pi-coding-agent";
import {
  discoverMcpServers,
  resolveMcpServersForRuntime,
  resolveMcpServersForStore,
  validateMcpServer,
} from "@fusion/engine";
import { ApiError, badRequest } from "../api-error.js";
import type { ApiRouteRegistrar } from "./types.js";

/*
FNXC:RouteModularity 2026-07-19-14:30:
The FN-8365 modular-routing ratchet requires configuration, MCP, and Pi-settings
endpoints to leave routes.ts while retaining their historical mount precedence.
*/

/*
FNXC:PiSettingsProjectRoot 2026-11-20-17:02 (RUFU-733):
Every pi surface below is rooted at the SELECTED PROJECT's root, resolved from the scoped store, and a
root that cannot be resolved is a named refusal. Three reasons, all load-bearing:

1. The serve checkout is the wrong write target. These routes used to build `SettingsManager.create(...)` and
   `new DefaultPackageManager({ cwd, agentDir, settingsManager })` on the dashboard process's own working
   directory, so whatever directory that process happened to launch from received the operator's pi edits,
   regardless of which project the panel was showing. The retired spelling is deliberately not quoted anywhere
   in this file: a plain grep for it returning nothing is then a real proof of the invariant, not a proof that
   only the comments still mention it. The same registrar already roots MCP validation and
   the sibling `/skills/discovered` + `/settings/pi-extensions` routes at `scopedStore.getRootDir()`, and
   `packages/cli/src/commands/skills-package-manager.ts` documents the same rule for this package ("Each
   dashboard request must resolve skills from its selected project root").
2. A silent fallback to that launch directory is unacceptable here because the write is durable user
   configuration: a request whose root is unknown would rewrite a settings file in a project nobody
   selected. So an unknown root refuses (503, code `pi_settings_root_unavailable`) BEFORE any
   `SettingsManager` is constructed, and nothing is read or written. `packages/core/src/plugins/plugin-loader.ts`
   deliberately keeps a launch-directory fallback for lightweight harnesses; that is the opposite contract
   and is not a pattern to copy here. `packages/core/src/agent-cwd-policy.ts` (`assertAgentCwdAllowed`,
   `FUSION_PROTECTED_CHECKOUTS`) is also NOT used: those refuse agent lanes by *checkout name* on an
   operator declaration, whereas these routes are not agent lanes and refuse because the root is unknown.
3. The read scope must equal the write scope. In `@earendil-works/pi-coding-agent`, `FileSettingsStorage`
   derives `globalSettingsPath` from `agentDir` and `projectSettingsPath` from `cwd`, the merged getters read
   `deepMergeSettings(globalSettings, projectSettings)` while all five setters (`setPackages`,
   `setExtensionPaths`, `setSkillPaths`, `setPromptTemplatePaths`, `setThemePaths`) write `globalSettings`
   only, and `deepMergeObjects` lets an Array override replace it. So a merged read answered with the
   PROJECT's entries and the panel's read-modify-write PUT then wrote them into the GLOBAL file — display X,
   write Y, and the previous global entries lost. That is a bug, not a feature of merged views: the GET now
   reads `getGlobalSettings()`, the same named scope the PUT writes, which makes a save idempotent.
*/

/** Body code carried by the refusal so a client can branch on it instead of matching prose. */
export const PI_SETTINGS_ROOT_UNAVAILABLE = "pi_settings_root_unavailable";

/**
 * RUFU-733: a request whose project root cannot be determined refuses rather than writing somewhere.
 *
 * It extends `ApiError` on purpose: every handler in this file guards with `if (err instanceof ApiError)
 * throw err`, so subclassing keeps the 503 and stops `rethrowAsApiError` from flattening the refusal into
 * a generic 500. The message names the project that was attempted and states that nothing was written;
 * it never carries an inner error string, because the root being unknown is the whole explanation.
 */
export class PiSettingsRootUnavailableError extends ApiError {
  constructor(projectId?: string) {
    super(
      503,
      projectId
        ? `Cannot determine the project root for project "${projectId}"; pi settings were not read or written.`
        : "Cannot determine the project root for this request (no project resolved); pi settings were not read or written.",
      { code: PI_SETTINGS_ROOT_UNAVAILABLE },
    );
    this.name = "PiSettingsRootUnavailableError";
  }
}

/*
FNXC:PiSettingsProjectTrust 2026-11-25-11:02 (RUFU-733 code review P0):
Rooting these routes at the SELECTED PROJECT made a project-owned file an input to a path that spawns a
binary, so every manager below is constructed with the project layer refused: the third `create` argument
is `PI_SETTINGS_UNTRUSTED_PROJECT`.

Why the option is load-bearing rather than cosmetic: `getNpmCommand()` answers from the MERGED view
(`this.settings.npmCommand`, dist/core/settings-manager.js:784) and `DefaultPackageManager.runNpmCommand`
execs that value as the executable (dist/core/package-manager.js:1479-1481, reached from `installNpm`
:1527-1530 via `install()`). `projectTrusted` defaults to true (`fromStorageWithPaths`, :238). So with the
project layer live, a project the operator merely VIEWS in the panel could name the binary that
`POST /pi-settings/reinstall-fusion` executes — behind a source that looks trusted (`npm:@runfusion/fusion`).
Before this card the merged read came from the serve checkout's own operator-owned file, so rooting it at a
selected project was the widening; the trust decision is recorded here, in code, not only in review prose.

Why refusing the project layer is safe for exactly these four routes: they only ever touch the GLOBAL scope.
`install()` and `addSourceToSettings()` take scope `"user"` unless a `local` flag is passed
(package-manager.js:785, :625) and `assertProjectTrustedForScope` refuses scope `"project"` only (:1444);
the five setters plus `flush()` write the global layer (settings-manager.js:480-486 -> `enqueueWrite("global")`),
and the project write guards (`assertProjectTrustedForWrite`) sit solely behind `setProject*` /
`saveProjectSettings`, which no route here calls. The option also removes the read itself:
`loadFromStorage` returns `{}` for an untrusted project scope BEFORE touching storage (:257-260), so
`<projectRoot>/<CONFIG_DIR_NAME>/settings.json` is never opened, locked, or reported as a load error by any
pi route in this file.
*/

/**
 * The one construction option every pi route passes to `SettingsManager.create`: the selected project's
 * settings layer is never trusted, read, or written by this surface. Exported so the unmocked scope test
 * builds its manager from the same literal the routes use instead of restating it.
 */
export const PI_SETTINGS_UNTRUSTED_PROJECT: SettingsManagerCreateOptions = { projectTrusted: false };

/** Accepts a real `TaskStore` as well as a duck-typed harness store that may lack the accessor entirely. */
type RootDirProvider = Partial<Pick<TaskStore, "getRootDir">> | null | undefined;

/**
 * The one root seam for every pi route in this file. A missing accessor, an absent store, and a blank
 * (whitespace-only) path all count as an unknown root and refuse — there is no default root to fall back to.
 */
export function requireProjectRootDir(scopedStore: RootDirProvider, projectId?: string): string {
  const readRootDir = scopedStore?.getRootDir;
  if (!scopedStore || typeof readRootDir !== "function") {
    throw new PiSettingsRootUnavailableError(projectId);
  }
  const raw = readRootDir.call(scopedStore);
  // A whitespace-only path is treated as absent, matching `getProjectIdFromRequest` in routes/context.ts.
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new PiSettingsRootUnavailableError(projectId);
  }
  return resolve(trimmed);
}

/**
 * Reads one list out of the GLOBAL pi settings, keeping the response shape (`string[]`) the panel already
 * consumes. Absent or non-array values answer empty rather than leaking an unmigrated shape across the wire.
 */
function readGlobalList(value: unknown): unknown[] {
  return Array.isArray(value) ? [...value] : [];
}

interface McpValidateRequestBody {
  name?: unknown;
  server?: unknown;
  definition?: unknown;
  timeoutMs?: unknown;
}

function parseMcpValidationTimeout(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw badRequest("timeoutMs must be a positive number when provided");
  }
  return Math.min(value, 30_000);
}

function parseMcpValidationBody(body: unknown): { name?: string; definition?: McpServerDefinition; timeoutMs?: number } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Request body must be an object");
  }

  const input = body as McpValidateRequestBody;
  const name = typeof input.name === "string" ? input.name.trim() : undefined;
  const rawDefinition = input.server ?? input.definition;
  if (!name && rawDefinition === undefined) {
    throw badRequest("Provide either name or server");
  }
  if (input.name !== undefined && !name) {
    throw badRequest("name must be a non-empty string when provided");
  }

  let definition: McpServerDefinition | undefined;
  if (rawDefinition !== undefined) {
    const parsed = validateMcpServerDefinitionDetailed(rawDefinition, "server");
    if (!parsed.value) {
      throw badRequest("Invalid MCP server definition", { errors: parsed.errors.map((error) => error.message) });
    }
    definition = parsed.value;
  }

  return { name, definition, timeoutMs: parseMcpValidationTimeout(input.timeoutMs) };
}

function parseMcpDiscoveryScope(value: unknown): "global" | "project" {
  if (value === undefined) return "project";
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === "global" || raw === "project") return raw;
  throw badRequest("scope must be either global or project");
}

function stripMcpSecretDescriptor(secret: { field: "env" | "headers" | "token"; key: string; suggestedKey: string; scope: "global" | "project" }) {
  return {
    field: secret.field,
    key: secret.key,
    suggestedKey: secret.suggestedKey,
    scope: secret.scope,
  };
}

/*
 * FNXC:MemoryMcp 2026-08-11-00:19:
 * Validation supplies the route's explicit project root to the runtime resolver. This keeps the
 * direct probe path behaviorally aligned with session resolution without exposing Node entry
 * resolution to the browser.
 */
export async function resolveMcpServersForMcpProbe(options: Parameters<typeof resolveMcpServersForRuntime>[0]) {
  return resolveMcpServersForRuntime(options);
}

async function resolveMcpServerForValidation(
  scopedStore: TaskStore,
  request: { name?: string; definition?: McpServerDefinition },
) {
  if (request.definition) {
    const secrets = await scopedStore.getSecretsStore();
    const resolved = await resolveMcpServersForMcpProbe({
      globalSettings: { mcpServers: { enabled: true, servers: [request.definition] } },
      projectSettings: undefined,
      secrets,
      reader: {},
      projectRoot: scopedStore.getRootDir(),
    });
    if (resolved.errors.length > 0 || resolved.servers.length === 0) {
      throw badRequest("Unable to resolve MCP server secrets", { errors: resolved.errors.map((error) => ({ serverName: error.serverName, path: error.path, message: error.message })) });
    }
    return resolved.servers[0];
  }

  const resolved = await resolveMcpServersForStore(scopedStore);
  const server = resolved.servers.find((candidate) => candidate.name === request.name);
  if (!server) {
    throw badRequest("MCP server was not found or could not be resolved");
  }
  return server;
}

export const registerConfigMcpPiSettingsRoutes: ApiRouteRegistrar = (ctx) => {
  const { router, getProjectContext, rethrowAsApiError } = ctx;

  router.get("/config", async (req, res) => {
    try {
      const { store: scopedStore } = await getProjectContext(req);
      const settings = await scopedStore.getSettingsFast();
      const capacity = resolveEffectiveConcurrency(settings);
      res.json({
        maxConcurrent: capacity.maxConcurrent,
        maxWorktrees: capacity.worktreeLimit ?? settings.maxWorktrees,
        worktreeLimitEnabled: settings.worktreeLimitEnabled !== false,
        rootDir: scopedStore.getRootDir(),
      });
    } catch {
      const { store: scopedStore } = await getProjectContext(req);
      // FNXC:CapacityModel 2026-08-21-15:25: a failed live read reports shipped resolver defaults,
      // never a private route literal or a stale boot option.
      const capacity = resolveEffectiveConcurrency(undefined);
      res.json({ maxConcurrent: capacity.maxConcurrent, maxWorktrees: capacity.worktreeLimit, worktreeLimitEnabled: true, rootDir: scopedStore.getRootDir() });
    }
  });

  router.get("/mcp/plugin-servers", async (req, res) => {
    try {
      const { store: scopedStore } = await getProjectContext(req);
      const provider = scopedStore as TaskStore & {
        getProjectScopedPluginMcpServers?: () => Promise<Array<{ pluginId: string; server: PluginMcpServerContribution }>> | Array<{ pluginId: string; server: PluginMcpServerContribution }>;
      };
      // FNXC:PluginMcpServers 2026-07-22-12:00:
      // FN-8491 exposes only the active project's provider-filtered entries.
      // This route must not enumerate a raw loader/runner because its output is
      // not constrained by project_plugin_states and could leak across projects.
      const entries = typeof provider.getProjectScopedPluginMcpServers === "function"
        ? await provider.getProjectScopedPluginMcpServers()
        : [];
      /*
      FNXC:MemoryMcp 2026-08-10-19:45:
      The browser receives only whether Fusion can resolve its built-in MCP entry.
      Entry resolution uses Node filesystem state and must remain outside the SPA bundle.
      */
      res.json({
        servers: entries
          .filter((entry) => mapPluginMcpServerContribution(entry?.server))
          .map((entry) => ({ pluginId: entry.pluginId, server: entry.server })),
        fusionMemoryMcpAvailable: resolveFusionMemoryMcpEntry() !== null,
      });
    } catch (error) {
      rethrowAsApiError(error, "Failed to load project plugin MCP servers");
    }
  });

  router.get("/mcp/discovered", async (req, res) => {
    try {
      const { store: scopedStore } = await getProjectContext(req);
      const scope = parseMcpDiscoveryScope(req.query.scope);
      const [discovered, settingsByScope] = await Promise.all([
        discoverMcpServers({ scope, projectRootDir: scopedStore.getRootDir() }),
        scopedStore.getSettingsByScopeFast(),
      ]);
      const configured = new Set((scope === "global" ? settingsByScope.global.mcpServers?.servers : settingsByScope.project.mcpServers?.servers)?.map((server) => server.name) ?? []);
      /*
       * FNXC:McpConfig 2026-06-26-10:31:
       * The discovery API is read-only: it reports inert third-party MCP definitions for explicit user opt-in and strips plaintextValue before crossing the wire. The dashboard can create Fusion-managed secret references from these descriptors, but API clients never receive raw env/header/token material.
       */
      res.json({
        sources: discovered.sources,
        servers: discovered.servers.map((server) => ({
          source: server.source,
          definition: server.definition,
          alreadyConfigured: configured.has(server.definition.name),
          hasPlaintextSecrets: server.secretsToCreate.length > 0,
          secretDescriptors: server.secretsToCreate.map(stripMcpSecretDescriptor),
        })),
        errors: discovered.errors,
      });
    } catch (error) {
      rethrowAsApiError(error, "Failed to discover MCP servers");
    }
  });

  router.post("/mcp/validate", async (req, res) => {
    try {
      const { store: scopedStore } = await getProjectContext(req);
      const request = parseMcpValidationBody(req.body);
      const server = await resolveMcpServerForValidation(scopedStore, request);
      // FNXC:McpConfig 2026-06-25-23:38: The validation API materializes MCP secrets only for the bounded probe and returns only status metadata, never resolved env/header values.
      const result = await validateMcpServer(server, {
        timeoutMs: request.timeoutMs,
        cwd: scopedStore.getRootDir(),
      });
      res.json(result);
    } catch (error) {
      rethrowAsApiError(error, "Failed to validate MCP server");
    }
  });

  router.get("/pi-settings", async (req, res) => {
    try {
      /*
      FNXC:PiSettingsProjectRoot 2026-11-20-17:02 (RUFU-733):
      The root comes from the scoped store and the answer comes from the GLOBAL scope — the same named
      scope `PUT /pi-settings` writes. Answering from the merged getters (`getPackages()` and friends)
      would show the project's entries while the save writes global, which is the hoisting path described
      on the root seam above.
      */
      const { store: scopedStore, projectId } = await getProjectContext(req);
      const rootDir = requireProjectRootDir(scopedStore, projectId);
      const { SettingsManager, getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const agentDir = getAgentDir();
      // Per-request manager: the settings view snapshots what was on disk at construction, so caching it
      // across requests would hide an edit made between two panel loads (same reason as the FNXC note in
      // packages/cli/src/commands/skills-package-manager.ts, "Do not cache these managers").
      const settingsManager = SettingsManager.create(rootDir, agentDir, PI_SETTINGS_UNTRUSTED_PROJECT);
      const globalSettings = settingsManager.getGlobalSettings();
      res.json({
        packages: readGlobalList(globalSettings.packages),
        extensions: readGlobalList(globalSettings.extensions),
        skills: readGlobalList(globalSettings.skills),
        prompts: readGlobalList(globalSettings.prompts),
        themes: readGlobalList(globalSettings.themes),
      });
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });

  router.put("/pi-settings", async (req, res) => {
    try {
      const { packages, extensions, skills, prompts, themes } = req.body as {
        packages?: unknown;
        extensions?: unknown;
        skills?: unknown;
        prompts?: unknown;
        themes?: unknown;
      };

      if (packages === undefined && extensions === undefined && skills === undefined && prompts === undefined && themes === undefined) {
        throw badRequest("At least one setting field must be provided (packages, extensions, skills, prompts, or themes)");
      }

      const { store: scopedStore, projectId } = await getProjectContext(req);
      /*
      FNXC:PiSettingsProjectRoot 2026-11-20-17:02 (RUFU-733):
      Order is behavior: the 400 for a body carrying no setting field is decided by the validation above,
      before a root is resolved, so that request shape never reaches a settings manager. The write target
      stays the GLOBAL scope — the same scope the GET now answers from, and that pair is what makes a panel
      save idempotent.
      */
      const rootDir = requireProjectRootDir(scopedStore, projectId);
      const { SettingsManager, getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const agentDir = getAgentDir();
      const settingsManager = SettingsManager.create(rootDir, agentDir, PI_SETTINGS_UNTRUSTED_PROJECT);

      if (packages !== undefined) {
        if (!Array.isArray(packages)) throw badRequest("packages must be an array");
        settingsManager.setPackages(packages as string[]);
      }
      if (extensions !== undefined) {
        if (!Array.isArray(extensions)) throw badRequest("extensions must be an array of strings");
        settingsManager.setExtensionPaths(extensions as string[]);
      }
      if (skills !== undefined) {
        if (!Array.isArray(skills)) throw badRequest("skills must be an array of strings");
        settingsManager.setSkillPaths(skills as string[]);
      }
      if (prompts !== undefined) {
        if (!Array.isArray(prompts)) throw badRequest("prompts must be an array of strings");
        settingsManager.setPromptTemplatePaths(prompts as string[]);
      }
      if (themes !== undefined) {
        if (!Array.isArray(themes)) throw badRequest("themes must be an array of strings");
        settingsManager.setThemePaths(themes as string[]);
      }

      await settingsManager.flush();
      res.json({ success: true });
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });

  router.post("/pi-settings/packages", async (req, res) => {
    try {
      const { source } = req.body as { source?: unknown };
      if (typeof source !== "string" || !source.trim()) throw badRequest("source must be a non-empty string");

      const { store: scopedStore, projectId } = await getProjectContext(req);
      /*
      FNXC:PiSettingsProjectRoot 2026-11-20-17:02 (RUFU-733):
      One root feeds both objects: the settings manager and the package manager must describe the same
      project, so no second serve-root source is left for the two to drift apart on. This route installs
      into the GLOBAL pi settings only — `install()` is never called with a `local` flag and no `setProject*`
      method is used; project-scoped installation is separate work. Because `install()` resolves its npm
      executable from the settings manager, that manager is built with `PI_SETTINGS_UNTRUSTED_PROJECT`: a
      project this panel merely displays cannot name the binary this request execs.
      */
      const rootDir = requireProjectRootDir(scopedStore, projectId);
      const { SettingsManager, DefaultPackageManager, getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const agentDir = getAgentDir();
      const settingsManager = SettingsManager.create(rootDir, agentDir, PI_SETTINGS_UNTRUSTED_PROJECT);
      const packageManager = new DefaultPackageManager({ cwd: rootDir, agentDir, settingsManager });

      await packageManager.install(source.trim());
      const added = packageManager.addSourceToSettings(source.trim());
      if (!added) {
        res.json({ success: true });
        return;
      }

      await settingsManager.flush();
      res.json({ success: true });
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });

  router.post("/pi-settings/reinstall-fusion", async (req, res) => {
    try {
      const source = "npm:@runfusion/fusion";
      /*
      FNXC:PiSettingsProjectRoot 2026-11-20-17:02 (RUFU-733):
      This handler used to take `_req`, so the `?projectId=` the client already sends through `withProjectId`
      was ignored and a reinstall rooted itself in the serve checkout of whatever project the daemon launched
      in. Reading `req` is what makes that query parameter decide the scoped store. Like the packages route,
      this installs globally only: no `local` flag, no `setProject*` call. This is the strongest crossing of
      the trust boundary — the client chooses the projectId and the handler then execs an npm executable — so
      the settings manager is built with `PI_SETTINGS_UNTRUSTED_PROJECT` and the project's own `npmCommand`
      is never read, let alone execed.
      */
      const { store: scopedStore, projectId } = await getProjectContext(req);
      const rootDir = requireProjectRootDir(scopedStore, projectId);
      const { SettingsManager, DefaultPackageManager, getAgentDir } = await import("@earendil-works/pi-coding-agent");
      const agentDir = getAgentDir();
      const settingsManager = SettingsManager.create(rootDir, agentDir, PI_SETTINGS_UNTRUSTED_PROJECT);
      const packageManager = new DefaultPackageManager({ cwd: rootDir, agentDir, settingsManager });

      await packageManager.install(source);
      const added = packageManager.addSourceToSettings(source);
      if (added) await settingsManager.flush();

      res.json({ success: true, source });
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });
};
