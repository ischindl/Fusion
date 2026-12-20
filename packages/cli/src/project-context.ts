/**
 * Project context resolution utilities for multi-project CLI operations.
 *
 * Provides project detection, resolution, and TaskStore management
 * for operating on tasks across multiple registered projects.
 */

import { buildConsumerId, createTaskStoreForBackend, type AsyncDataLayer, type RegisteredProject, type ResolvedBackend, type TaskStore, CentralCore, GlobalSettingsStore, hasProjectIdentity, isValidSqliteDatabaseFile, readProjectIdentity, WorkspaceRootRelocatedError } from "@fusion/core";
import { resolve, dirname, basename } from "node:path";

/*
FNXC:ProjectRoutingVisibility 2026-09-22-16:37:
The card-minting CLI commands filed work into the central DEFAULT project while the operator stood in a
different project's checkout (GEDA-1057/1058 landed in the gedapp project from cwd=git/Fusion) and no
output said so. Resolution PRECEDENCE is the documented contract in docs/multi-project.md — explicit
`--project` > `defaultProjectId` > cwd discovery — and stays exactly as it was; what the context must
additionally carry is the PROVENANCE of the choice so the caller can report it and warn when the
operator's folder disagreed. Both fields are optional so hand-built test/plugin contexts and the
plugin-context clone keep today's behavior instead of crashing on a missing field.

SUPERSEDED on one point: the sentence below stated `defaultProjectId` as a routing tier. RUFU-572 removed
that tier; the provenance fields this block added are unchanged and still required.
*/

/*
FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572):
`defaultProjectId` must never choose the target of a one-shot CLI command. It used to sit between the
`--project` flag and cwd discovery, so with a default set, cwd detection never ran and every card-minting
command filed into the default project while the operator stood in someone else's checkout. That is the
OPPOSITE of what meta work needs: when Fusion finds a fault in its own tooling rather than in the product
workspace the agent is in, the card belongs to a dedicated project, and the operator was burned twice
(SANE, AIWO) by exactly that mis-filing. Precedence for one-shot commands is now explicit `--project`
(including the `@default` token) → cwd discovery → the `No fusion project found…` error. The stored default
survives only as a NAME reachable through `--project @default`, plus the untouched boot-time engine binding
of `serve`/`daemon`/`dashboard`. This deliberately reverses RUFU-269's "default wins over cwd" contract; the
superseded block above stays for history.
*/

/**
 * Reserved `--project` value that expands to the stored default project.
 *
 * FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): the default project is operator-directed
 * intent, so it is addressed by name at the call site instead of being applied implicitly. A CLI flag
 * value only — dashboard/HTTP request bodies carry a real `projectId` and never this token.
 */
export const DEFAULT_PROJECT_TOKEN = "@default";

/** How a target project was chosen: CLI flag (including `@default`), cwd discovery, or local-store fallback. */
export type ProjectResolutionSource = "flag" | "cwd" | "cwd-fallback";

/** Identity of the project seen in the invocation's working directory (id "" = unregistered directory). */
export interface CwdProjectSnapshot {
  /** Registry id; empty string for an unregistered project directory. */
  id: string;
  name: string;
  path: string;
}

/** Project context for CLI operations */
export interface ProjectContext {
  /** Project ID */
  projectId: string;
  /** Absolute path to project directory */
  projectPath: string;
  /** Project name */
  projectName: string;
  /** Whether the project is registered in the central registry */
  isRegistered: boolean;
  /** TaskStore instance for this project */
  store: TaskStore;
  /** How this target was resolved; undefined means the context was hand-built, not resolved. */
  resolvedFrom?: ProjectResolutionSource;
  /**
   * Project detected from the invocation cwd, recorded whatever resolution finally chose.
   * Equal to `projectPath` when the operator is standing inside the target project.
   */
  cwdProject?: CwdProjectSnapshot;
  /**
   * The PostgreSQL backend this context's store actually booted with (embedded vs external,
   * with the runtime URL the lifecycle produced). Optional so hand-built and test-injected
   * contexts keep working; `undefined` means the context genuinely does not know its board,
   * and downstream consumers must treat it as unknown (no printed line, no gate) rather
   * than guess.
   */
  backend?: ResolvedBackend;
}

/** Cache of TaskStore instances by project ID to avoid re-initialization */
const storeCache = new Map<string, TaskStore>();
interface ProjectStoreOwner {
  backendShutdown: () => Promise<void>;
  /**
   * FNXC:BoardBackendIdentity 2026-12-12-16:20 (RUFU-997):
   * The resolved backend descriptor the factory booted this store with. `createLocalStore`
   * used to discard `boot.backend` and keep only the shutdown handle, so no CLI output,
   * log line, or guard could say which database a command just wrote; a `fn task create`
   * without DATABASE_URL silently minted cards into the per-user embedded cluster while
   * printing the production checkout's card path. Retaining it here (beside the shutdown
   * handle, per-store, in the same WeakMap) is what lets `context.backend` name the board
   * every write gate reads.
   */
  backend?: ResolvedBackend;
  central?: CentralCore;
  closePromise?: Promise<void>;
}
const storeOwners = new WeakMap<TaskStore, ProjectStoreOwner>();
const closedProjectStores = new WeakSet<TaskStore>();

async function closeOwnedProjectStore(store: TaskStore): Promise<void> {
  if (closedProjectStores.has(store)) return;
  const owner = storeOwners.get(store);
  if (!owner) {
    await store.close();
    closedProjectStores.add(store);
    return;
  }
  if (!owner.closePromise) {
    /*
    FNXC:PostgresCliLifecycle 2026-07-14-19:10:
    A layerless CentralCore can own the embedded postmaster that a subsequently-created project TaskStore only observes. Teardown must attempt both retained owners even if the first rejects. Failed cleanup remains retryable; only a completely successful attempt evicts ownership and marks the store closed.
    */
    owner.closePromise = (async () => {
      const failures: unknown[] = [];
      try {
        await owner.backendShutdown();
      } catch (error) {
        failures.push(error);
      }
      try {
        await owner.central?.close();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "Failed to close project PostgreSQL owners");
    })();
  }
  try {
    await owner.closePromise;
    storeOwners.delete(store);
    closedProjectStores.add(store);
  } catch (error) {
    owner.closePromise = undefined;
    throw error;
  }
}

/**
 * Resolve a project from an explicit name flag (including the `@default` token) or from CWD detection.
 *
 * Resolution order (the contract implemented by the body below):
 * 1. If `projectNameFlag` provided: look up by name (case-insensitive) or ID (exact); the reserved
 *    `@default` token (DEFAULT_PROJECT_TOKEN) dereferences the stored default project HERE and
 *    nowhere else.
 * 2. Else: auto-detect from CWD using `.fusion/project.json` (or a legacy
 *    SQLite database only as migration input).
 * 3. Else: throw the `No fusion project found…` error.
 *
 * The stored default project is NEVER an implicit routing tier for one-shot commands (see
 * FNXC:DefaultProjectNotARouter). It is reachable only through (a) the `@default` flag token and
 * (b) the boot-time host binding `resolveHostRuntimeProjectPath()` used by the long-lived hosts
 * (`fn serve` / `fn daemon` / `fn dashboard`).
 *
 * FNXC:ProjectContextJsdocParity 2026-12-15-22:43 (RUFU-1489):
 * RUFU-572 removed the default-before-cwd routing tier from `resolveProject`, but this header JSDoc
 * still advertised it as branch 2. Synced to the implemented contract: explicit flag (including the
 * `@default` deref) then CWD detection, otherwise the error, with the stored default reachable only
 * via the `@default` token and the boot-time host binding. Comment-only change; zero behavior change.
 *
 * @param projectNameFlag - Optional explicit project name/ID from --project flag; the reserved value
 *   `@default` (DEFAULT_PROJECT_TOKEN) dereferences the stored default project here and nowhere else
 * @param cwd - Current working directory for CWD detection (default: process.cwd())
 * @returns ProjectContext with resolved project and initialized TaskStore
 * @throws Error if project not found or no project detected from CWD
 */
export async function resolveProject(
  projectNameFlag?: string,
  cwd: string = process.cwd(),
  globalDir?: string,
  /*
  FNXC:TaskStoreLightBoot 2026-09-26-19:31 (RUFU-275):
  "light" boots the CLI process's own TaskStore without the store-open backlog (archive
  reintegration + forced patchnode reconcile). One-shot board reads (`fn task …`) use it: on a
  saneca-scale board those passes are the bytes that blew the transient-boot budget, and the
  same passes run as engine maintenance plus on every long-lived host boot. Default "full" —
  every other CLI command keeps the current boot shape.
  */
  storeBoot: "full" | "light" = "full",
): Promise<ProjectContext> {
  const central = new CentralCore(globalDir);
  await central.init();
  let centralRetained = false;

  try {
    let project: RegisteredProject | undefined;

    /*
    FNXC:ProjectRoutingVisibility 2026-09-22-16:37:
    cwd discovery is hoisted so it runs exactly ONCE per invocation and is attached to every returned
    context. It used to live only in branch 3, so the flag and central-default branches never looked at
    the operator's folder and a cross-project target left no trace anywhere. Provenance is advisory:
    a detection failure collapses to `undefined` and must never fail resolution.
    */
    const cwdProject = await detectCwdProjectSnapshot(cwd, central, { surfaceRelocation: !projectNameFlag });

    /*
    1. Explicit --project flag. `@default` is the one flag value that dereferences the stored default
    instead of naming a project, and it stays inside this branch: the operator asked for it here, so the
    default still never routes anything on its own.
    */
    if (projectNameFlag === DEFAULT_PROJECT_TOKEN) {
      const defaultProject = await getDefaultProject(globalDir);
      project = defaultProject ? await central.getProject(defaultProject.id) : undefined;
      if (!project) {
        // A default pointing at a since-deleted project is cleared before the refusal, as branch 2 used to do.
        if (defaultProject) await clearDefaultProject(globalDir);
        throw new Error(
          `No default project is set, so '${DEFAULT_PROJECT_TOKEN}' has no target. ` +
          `Pick one explicitly, or name a default with 'fn project set-default <name>'.`
        );
      }
    } else if (projectNameFlag) {
      project = await findProjectByNameOrId(central, projectNameFlag);
      if (!project) {
        throw new Error(
          `Project '${projectNameFlag}' not found. Run 'fusion project list' to see registered projects.`
        );
      }
    }

    // 2. Auto-detect from CWD
    if (!project) {
      const detected = cwdProject;
      if (!detected) {
        throw new Error(
          `No fusion project found in current directory. Use --project or run from a project directory.`
        );
      }

      const isRegistered = Boolean(detected.id);
      const lightBoot = storeBoot === "light";
      const store = isRegistered
        ? await getStoreForProject(detected.id, detected.path, globalDir, lightBoot)
        : await createLocalStore(detected.path, globalDir, { lightBoot });

      // For unregistered projects, use the path as the project ID
      const projectId = isRegistered ? detected.id : detected.path;

      const owner = storeOwners.get(store);
      if (owner && !owner.central) {
        owner.central = central;
        centralRetained = true;
      }

      return {
        projectId,
        projectPath: detected.path,
        projectName: detected.name,
        isRegistered,
        store,
        resolvedFrom: "cwd",
        cwdProject,
        /* FNXC:BoardBackendIdentity 2026-12-12-16:20 (RUFU-997): carry the booted backend identity so the write gate and the `Board:` line read what the store actually opened, not a fresh env resolution. */
        backend: getStoreBackend(store),
      };
    }

    const store = await getStoreForProject(project.id, project.path, globalDir, storeBoot === "light");
    const owner = storeOwners.get(store);
    if (owner && !owner.central) {
      owner.central = central;
      centralRetained = true;
    }

    return {
      projectId: project.id,
      projectPath: project.path,
      projectName: project.name,
      isRegistered: true,
      store,
      /*
      FNXC:ProjectRoutingVisibility 2026-09-22-16:37: the flag and central-default branches share this
      return, so provenance is taken from whether an explicit flag actually resolved the target.

      FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): the central-default branch is gone, so this
      return is reached only by an explicit flag (or `@default`) and the ternary collapses to `"flag"`.
      */
      resolvedFrom: "flag",
      cwdProject,
      /* FNXC:BoardBackendIdentity 2026-12-12-16:20 (RUFU-997): same carried identity as the cwd branch above. */
      backend: getStoreBackend(store),
    };
  } finally {
    if (!centralRetained) await central.close();
  }
}

/**
 * Project path a long-lived host (`fn serve` / `fn daemon` / `fn dashboard`) should boot and bind.
 *
 * FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572):
 * The stored default project stopped being a routing source for one-shot commands, but the operator fenced
 * the long-lived boot path explicitly: a headless host has no meaningful cwd to stand in, so it still boots
 * the default project when one is set. This helper is the ONLY sanctioned way to consult the default for a
 * target, and it is boot-only by name — a one-shot command reaching for it is the bug this card installed.
 * Order: registered default project → today's one-shot resolution (flag-free: cwd discovery) → the raw cwd.
 * A default pointing at an unregistered project is cleared here, preserving what the deleted router branch
 * did, and the refusal to boot it falls through to cwd rather than throwing.
 *
 * @param {string} [globalDir] - Global settings directory; defaults to the operator's Fusion home
 * @param {string} [cwd] - Working directory used when no default project is registered
 * @returns {Promise<string>} Absolute project path to boot, never a rejection
 */
export async function resolveHostRuntimeProjectPath(
  globalDir?: string,
  cwd: string = process.cwd(),
): Promise<string> {
  const central = new CentralCore(globalDir);
  await central.init();
  try {
    const defaultProject = await getDefaultProject(globalDir);
    if (defaultProject) {
      const registered = await central.getProject(defaultProject.id);
      if (registered) return registered.path;
      await clearDefaultProject(globalDir);
    }
  } finally {
    await central.close();
  }

  try {
    return (await resolveProject(undefined, cwd, globalDir)).projectPath;
  } catch {
    return cwd;
  }
}

/**
 * Detect the project owning `cwd` and reduce it to the routing-evidence shape.
 *
 * FNXC:ProjectRoutingVisibility 2026-09-22-16:37: routing provenance must never be the reason a
 * command fails, so any detection error is swallowed into `undefined` (no evidence) rather than
 * replacing the resolution error the caller would already have produced.
 */
async function detectCwdProjectSnapshot(
  cwd: string,
  central: CentralCore,
  options?: { surfaceRelocation?: boolean },
): Promise<CwdProjectSnapshot | undefined> {
  try {
    const detected = await detectProjectFromCwd(cwd, central);
    if (!detected) return undefined;
    return { id: detected.id ?? "", name: detected.name, path: detected.path };
  } catch (error) {
    /*
    FNXC:StaleRootCliRefusal 2026-12-17-14:20 (RUFU-590):
    The swallow rule stays for provenance failures — but a relocated-root refusal is a FIRST-CLASS
    refusal, not missing evidence: silently collapsing it sent the operator to the generic "No
    fusion project found" error while the real answer ("your root moved, open the authoritative
    one") existed. It re-surfaces only when the caller has no explicit --project target, because
    an explicit flag resolves against the registry path and never touches the stale folder.
    */
    if (options?.surfaceRelocation && error instanceof WorkspaceRootRelocatedError) throw error;
    return undefined;
  }
}

/**
 * Get the default project from global settings.
 * Returns undefined if no default is set or if the project no longer exists.
 */
export async function getDefaultProject(globalDir?: string): Promise<RegisteredProject | undefined> {
  const globalStore = new GlobalSettingsStore(globalDir);
  await globalStore.init();

  const settings = await globalStore.getSettings();
  if (!settings.defaultProjectId) {
    return undefined;
  }

  const central = new CentralCore(globalDir);
  await central.init();
  try {
    return await central.getProject(settings.defaultProjectId);
  } finally {
    await central.close();
  }
}

/**
 * Set the default project in global settings.
 * @param projectId - Project ID to set as default
 * @throws Error if project not found
 */
export async function setDefaultProject(projectId: string, globalDir?: string): Promise<void> {
  // Verify project exists
  const central = new CentralCore(globalDir);
  await central.init();
  try {
    const project = await central.getProject(projectId);
    if (!project) {
      throw new Error(`Project '${projectId}' not found.`);
    }
  } finally {
    await central.close();
  }

  const globalStore = new GlobalSettingsStore(globalDir);
  await globalStore.init();
  await globalStore.updateSettings({ defaultProjectId: projectId });
}

/**
 * Clear the default project setting.
 *
 * FNXC:ProjectDefaultClear 2026-12-15-17:17:
 * A clear is a key DELETION, not an empty write. `GlobalSettingsStore.updateSettings()`
 * merges the patch into the settings already on disk and only treats `null` as the
 * delete sentinel, so the previous shape - destructure `defaultProjectId` out of a
 * copy of the current settings and re-write the copy - handed a patch in which the
 * key was merely ABSENT, and an absent key is preserved from disk. The clear was a
 * no-op against any settings file that held the setting. The null sentinel is the
 * store's own documented deletion path and is the only correct clear here; the
 * exported name and signature are unchanged, and this stays a single awaited write.
 */
export async function clearDefaultProject(globalDir?: string): Promise<void> {
  const globalStore = new GlobalSettingsStore(globalDir);
  await globalStore.init();
  // `null` is the store's documented delete sentinel; `GlobalSettings` types the field
  // as `string | undefined`, so the cast is bounded to the sentinel value itself.
  await globalStore.updateSettings({ defaultProjectId: null as unknown as string });
}

/**
 * Detect a project from the current working directory by walking up
 * the directory tree looking for a PostgreSQL-era project identity marker.
 *
 * @param cwd - Starting directory (typically process.cwd())
 * @param central - Initialized CentralCore instance
 * @returns Registered project if found, undefined otherwise
 */
export async function detectProjectFromCwd(
  cwd: string,
  central: CentralCore
): Promise<RegisteredProject | { id: string; name: string; path: string } | undefined> {
  const startDir = resolve(cwd);
  let currentDir = startDir;

  // Walk up the directory tree
  while (true) {
    // FNXC:ProjectIdentityMarker 2026-07-14-17:20: CWD discovery is marker-first;
    // an openable fusion.db remains recognized only to migrate older projects.
    const fusionDir = resolve(currentDir, ".fusion");
    const legacyDbPath = resolve(fusionDir, "fusion.db");
    if (hasProjectIdentity(fusionDir) || isValidSqliteDatabaseFile(legacyDbPath)) {
      // Found a fn project - check if it's registered
      const project = await central.getProjectByPath(currentDir);
      if (project) {
        return project;
      }

      /*
      FNXC:StaleRootCliRefusal 2026-12-17-14:20 (RUFU-590):
      A marker whose project IS registered at a different directory is a relocated root:
      returning the unregistered stub here (or walking on) let commands operate against a ghost
      project while the registry named a different path. Refuse with the typed error instead — the
      message names the authoritative root, and the governed remedy is 'fn project
      rename-workspace' (which catches this error and reconciles instead of resolving).

      An UNREGISTERED marker falls through to the legacy stub/walk behavior below on purpose: it
      describes a legacy single-project root with no registered board to duplicate, and refusing it
      would break the documented legacy detection contract.
      */
      const identity = readProjectIdentity(fusionDir);
      if (identity) {
        const markerOwner = await central.getProject(identity.id);
        if (markerOwner && resolve(markerOwner.path) !== resolve(currentDir)) {
          throw new WorkspaceRootRelocatedError(currentDir, identity.id, markerOwner.path, "relocated");
        }
      }

      // For unregistered projects, only accept an exact CWD match.
      // This preserves legacy single-project behavior without accidentally
      // resolving unrelated parent directories higher in the filesystem.
      if (currentDir === startDir) {
        return {
          id: "",
          name: basename(currentDir) || "current-project",
          path: currentDir,
        };
      }
    }

    // Move up to parent
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      // Reached root, stop
      break;
    }
    currentDir = parentDir;
  }

  return undefined;
}

/**
 * Find a project by name (case-insensitive) or ID (exact match).
 */
async function findProjectByNameOrId(
  central: CentralCore,
  nameOrId: string
): Promise<RegisteredProject | undefined> {
  // First try exact ID match
  const byId = await central.getProject(nameOrId);
  if (byId) {
    return byId;
  }

  // Then try case-insensitive name match
  const allProjects = await central.listProjects();
  const lowerName = nameOrId.toLowerCase();
  return allProjects.find((p) => p.name.toLowerCase() === lowerName);
}

/**
 * Get or create a TaskStore for a project.
 * Stores are cached by project ID to avoid re-initialization.
 *
 * @param projectId - Project ID for cache key
 * @param projectPath - Absolute path to project directory
 * @returns Initialized TaskStore
 */
/** Light-boot variant forwarded to createLocalStore (RUFU-275; default false = today's boot). */
export async function getStoreForProject(
  projectId: string,
  projectPath: string,
  globalSettingsDir?: string,
  lightBoot = false,
): Promise<TaskStore> {
  // Check cache first
  const cached = storeCache.get(projectId);
  if (cached) {
    return cached;
  }

  // FNXC:PostgresCutover 2026-07-04: delegate construction to createLocalStore,
  // which boots the PostgreSQL backend via createTaskStoreForBackend (embedded
  // by default, external via DATABASE_URL) instead of a legacy SQLite TaskStore
  // whose runtime was removed under VAL-REMOVAL-005. Caching the resulting store
  // keeps a single connection pool per project for the CLI process lifetime.
  const store = await createLocalStore(projectPath, globalSettingsDir, { lightBoot });

  // Cache it
  storeCache.set(projectId, store);
  return store;
}

/**
 * Clear the store cache. Useful for testing or memory management.
 */
export async function clearStoreCache(): Promise<void> {
  const stores = [...storeCache.values()];
  storeCache.clear();
  await Promise.allSettled(stores.map(async (store) => {
    await closeOwnedProjectStore(store);
  }));
}

export async function createLocalStore(
  projectPath: string,
  globalSettingsDir?: string,
  /** RUFU-275 light boot: skip the store-open backlog (default false = today's full boot). */
  options?: { lightBoot?: boolean },
): Promise<TaskStore> {
  // FNXC:PostgresCutover 2026-07-04: route through createTaskStoreForBackend so
  // standalone CLI commands (and resolveProject().store) boot PostgreSQL instead
  // of the removed SQLite runtime.
  // FNXC:PostgresCutover 2026-07-05-12:00: exported so CLI command
  // catch-fallbacks (task/pr/backup/memory-backup/branch-group/mcp) boot their
  // cwd-rooted store through the same factory instead of constructing a legacy
  // SQLite TaskStore directly (its runtime throws in backend mode).
  const boot = await createTaskStoreForBackend({
    rootDir: projectPath,
    globalSettingsDir,
    ...(options?.lightBoot
      ? {
          skipArchiveReintegrationOnInit: true,
          skipPatchnodeReconcileOnInit: true,
          /*
          FNXC:TaskStoreConstructWindowAttribution 2026-12-20-06:10 (RUFU-1284 Step 3):
          The one-shot verb pays the same per-open cost as the agent-tool seam (every open runs
          the catch-up candidate scan), so the existing lightBoot channel carries the deferral
          too: the measured-dominant task-log catch-up is skipped on a light verb boot, and every
          full-boot host (or a full verb) re-runs it. Default (full) verb boots are unchanged.
          */
          skipTaskLogCatchUpOnInit: true,
        }
      : {}),
    /* FNXC:CrossProcessDeleteObservation 2026-08-01-11:39: CLI owns its factory-created store, so role-only identity is restart-stable. */
    consumerId: buildConsumerId("cli"),
  });
  /* FNXC:PostgresCliLifecycle 2026-07-14-18:07: CLI project contexts return only TaskStore, so retain the factory owner handle in a WeakMap and release it whenever closeProjectStore closes that context. */
  /* FNXC:BoardBackendIdentity 2026-12-12-16:20 (RUFU-997): keep `boot.backend` beside the shutdown handle so the backend identity survives the factory boundary. */
  storeOwners.set(boot.taskStore, { backendShutdown: boot.shutdown, backend: boot.backend });
  return boot.taskStore;
}

/**
 * FNXC:BoardBackendIdentity 2026-12-12-16:20 (RUFU-997):
 * Read the backend a factory-booted store was created with. Returns `undefined` for any
 * store this module did not boot (test-injected, plugin-built), which callers MUST treat
 * as "backend unknown" — no gate, no printed line — never as a mode.
 *
 * Deliberately NOT imported by `commands/task.ts`: that file's consumers replace the whole
 * `../project-context.js` module in 19+ test factories, and a new named import consumed by
 * task.ts would break every one of them with a missing-export error. `task.ts` reads
 * `context.backend` instead, which `resolveProject`/`asLocalProjectContext` populate here.
 */
export function getStoreBackend(store: TaskStore): ResolvedBackend | undefined {
  return storeOwners.get(store)?.backend;
}

/**
 * Format a project for display in CLI output.
 *
 * @param project - Registered project
 * @param isDefault - Whether this is the default project
 * @returns Formatted string like "* my-app  /path/to/project  [active]"
 */
export function formatProjectLine(project: RegisteredProject, isDefault: boolean): string {
  const marker = isDefault ? "* " : "  ";
  const status = project.status;
  const name = project.name;
  const path = project.path;
  return `${marker}${name}  ${path}  [${status}]`;
}

/**
 * Get a TaskStore for a project specified by name or the current directory.
 * This is a convenience function for commands that need a store.
 *
 * @param projectName - Optional project name/ID from --project flag
 * @param cwd - Current working directory
 * @returns Initialized TaskStore
 */
export async function getStore(
  projectName?: string,
  cwd: string = process.cwd(),
  globalDir?: string,
): Promise<TaskStore> {
  const context = await resolveProject(projectName, cwd, globalDir);
  return context.store;
}

/**
 * Resolve the AgentStore rootDir + backend AsyncDataLayer for agent CLI commands.
 *
 * FNXC:PostgresCutover 2026-07-04: agent commands (stop/start, export, import)
 * must construct AgentStore in backend mode so agent data lives in PostgreSQL,
 * not the removed SQLite runtime (VAL-REMOVAL-005). The asyncLayer is borrowed
 * from the resolved project's TaskStore (same connection pool), mirroring the
 * extension.ts getAgentStore injection. Resolution and PostgreSQL failures are
 * surfaced to the command; a layerless SQLite AgentStore is never constructed.
 */
export async function resolveAgentStoreBase(
  projectName?: string,
): Promise<{
  rootDir: string;
  asyncLayer: AsyncDataLayer;
  /** The resolved project's TaskStore — the read surface the stall projection needs. */
  store: TaskStore;
  /** Owning project identity, so a read surface can name WHERE it looked (RUFU-247). */
  project: { projectId: string; projectName: string };
  cleanup: () => Promise<void>;
}> {
  /* FNXC:PostgresCliLifecycle 2026-07-14-19:10: Agent, message, and chat commands must surface project/PostgreSQL resolution failures and borrow a non-null layer only while retaining an explicit asynchronous owner cleanup. */
  const context = await resolveProject(projectName);
  const asyncLayer = context.store.getAsyncLayer();
  if (!asyncLayer) {
    await closeProjectStore(context);
    throw new Error(`PostgreSQL AsyncDataLayer unavailable for ${context.projectPath}`);
  }
  return {
    rootDir: context.projectPath,
    asyncLayer,
    /*
    FNXC:AgentStallDiagnostics 2026-11-19-06:23 (RUFU-247):
    `fn agent show`/`fn agent list` answer "why did this lane stop and what is sitting on it", which
    needs the TaskStore (assigned cards, workflow lane traits, pending approvals) plus the project's
    identity — a cross-project miss that does not name the project it searched is a false "does not
    exist". Both fields are ADDITIVE: the existing stop/start/import callers destructure only what they
    used before, and `cleanup` still closes this same store, so the FN-7704 no-leak contract holds.
    */
    store: context.store,
    project: { projectId: context.projectId, projectName: context.projectName },
    cleanup: () => closeProjectStore(context),
  };
}

/**
 * FNXC:CliAgentControl 2026-07-08-00:00:
 * Close a resolved project's `TaskStore` and evict it from `storeCache` when
 * it is that store's owner. `resolveProject()` always constructs (and, for
 * registered/CWD-detected projects, caches) a `TaskStore` even when a caller
 * only needs the resolved `projectPath` — e.g. `fn agent stop/start`
 * (packages/cli/src/commands/agent.ts) never touches `context.store` at all.
 * An unclosed cached store keeps the underlying SQLite connection (and any
 * handles it owns) alive, which can keep the CLI process's event loop alive
 * past the point where the command's real work is done — the process never
 * exits on its own, so a caller bounding the subprocess with a timeout (e.g.
 * a recovery watcher) sees a false "hang" until it force-kills at its own
 * deadline. Close+evict is best-effort and idempotent so it is safe even if
 * another in-process caller already holds/closed the same cached instance.
 */
export async function closeProjectStore(context: ProjectContext): Promise<void> {
  await closeOwnedProjectStore(context.store);
  if (storeCache.get(context.projectId) === context.store) {
    storeCache.delete(context.projectId);
  }
}

/*
FNXC:StaleRootEviction 2026-12-17-14:25 (RUFU-590):
Per-project eviction helper for the CLI store cache. A long-lived host that survives a workspace
rename holds a cached TaskStore rooted at the RETIRED path; every later command would silently
read through it. Eviction is keyed by project id (the cache key), best-effort close, idempotent:
calling it for an uncached project is a no-op, and the rename command calls it after the registry
moves so the next resolution boots over the authoritative root.
*/
export async function evictCachedProjectStore(projectId: string): Promise<void> {
  const cached = storeCache.get(projectId);
  if (!cached) return;
  storeCache.delete(projectId);
  try {
    await cached.close();
  } catch {
    // Best-effort: an unclosable store must not block the rename's report.
  }
}

/**
 * FNXC:CliAgentControl 2026-07-08-00:00:
 * Resolve only the project PATH without leaking the `TaskStore` that
 * `resolveProject()` constructs internally. Use this instead of
 * `resolveProject()` when a command has no use for `context.store` (see
 * `closeProjectStore` above for the underlying leak this avoids).
 */
export async function resolveProjectPathOnly(
  projectNameFlag?: string,
  cwd: string = process.cwd(),
  globalDir?: string,
): Promise<string> {
  const context = await resolveProject(projectNameFlag, cwd, globalDir);
  await closeProjectStore(context);
  return context.projectPath;
}

/**
 * FNXC:CliBoardMutation 2026-07-09-00:00:
 * Wrap an already-constructed, UNCACHED local `TaskStore` (the CWD-fallback
 * branch several board command files build directly via
 * `new TaskStore(process.cwd())` when `resolveProject` throws — e.g.
 * `getBranchGroupContext`/`getPrContext` in `packages/cli/src/commands/
 * branch-group.ts`/`pr.ts`, FN-7738) as a well-formed `ProjectContext` so
 * `closeProjectStore` can close+evict it the same way it handles a cached
 * context, even though `storeCache` holds no matching entry for it (eviction
 * is then a harmless no-op; the `.close()` call is what matters). Mirrors
 * `packages/cli/src/commands/task.ts`'s private `asLocalProjectContext`
 * helper (kept private there per FN-7734/FN-7738 scope boundaries — this
 * export exists so `branch-group.ts`/`pr.ts` do not need to fork a second
 * copy).
 */
export function asLocalProjectContext(store: TaskStore): ProjectContext {
  const cwd = process.cwd();
  const projectName = basename(cwd) || "current-project";
  /*
  FNXC:ProjectRoutingVisibility 2026-09-22-16:37: a store-backed context built from the invocation cwd
  is the local-store fallback — an UNREGISTERED project — and stamps itself as such so card-minting
  commands report the fallback instead of presenting it as an ordinary resolved project. The cwd
  evidence is the cwd itself, so the cross-project mismatch warning stays silent and the
  `cwd-fallback` message owns the announcement.
  */
  return {
    projectId: cwd,
    projectPath: cwd,
    projectName,
    isRegistered: false,
    store,
    resolvedFrom: "cwd-fallback",
    cwdProject: { id: "", name: projectName, path: cwd },
    /* FNXC:BoardBackendIdentity 2026-12-12-16:20 (RUFU-997): the fallback store is factory-booted via createLocalStore, so its backend identity is recoverable here; a foreign-built store simply yields undefined. */
    backend: getStoreBackend(store),
  };
}
