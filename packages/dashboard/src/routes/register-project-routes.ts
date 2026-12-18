import * as fsPromises from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  invalidateGitBinaryCache,
  isSpawnGitEnoent,
  resolveGitBinary,
  countRunningAgentTasks,
  ensureMemoryFileWithBackend,
  isValidSqliteDatabaseFile,
  ProjectIdentityConflictError,
  readProjectIdentity,
  writeProjectIdentity,
  createWorkflowResolutionPass,
  columnsWithFlag,
  isTerminalColumnRole,
  resolveEffectiveConcurrency,
  emitBoundedRunAudit,
  renameWorkspaceRoot,
  WorkspaceRenameRefusedError,
  type WorkspaceRenameStoreHost,
  /*
  FNXC:TaskPrefixCorpusCoherence 2026-12-06-11:58 (RUFU-582):
  Registration asks the same question the id-integrity metric asks, so it imports the one corpus rule
  rather than counting ids a second way. `readTaskIdPrefixCorpus` is the metric's own read.
  */
  normalizeTaskPrefix,
  evaluateTaskPrefixCorpusCoherence,
  formatTaskIdPrefixCorpus,
  suggestTaskPrefix,
  readTaskIdPrefixCorpus,
  type TaskIdPrefixCorpus,
  // FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595): core-owned so every accepting surface quotes one sentence.
  buildIsolationRefusalMessage,
  needsHonorBoundIsolationRuntime,
} from "@fusion/core";
import type { CentralCore as CentralCoreApi } from "@fusion/core";
import {
  DEFAULT_HYBRID_EXECUTOR_READY_WAIT_MS,
  resolveHybridExecutorReadiness,
  // FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P1: the capability claim is read from the
  // SAME predicate every boot path uses, so no surface can call a host incapable that its own process proves
  // capable. `fn serve` (serve.ts) and `fn daemon` (daemon.ts) construct the executor without handing it to
  // `createServer`, so `options.hybridExecutor` alone is NOT a host-capability read on two of three boot paths.
  shouldUseHybridExecutor,
  type IsolationTransitionResult,
} from "@fusion/engine";
import { ApiError, badRequest, notFound } from "../api-error.js";
import { execFileAsync } from "../exec-file.js";
import {
  acrossNodesRequestKey,
  acrossNodesTtlMs,
  createProjectListCoalescer,
} from "./project-list-coalescer.js";
import { mergeProjectListAcrossNodes } from "./project-list-merge.js";
import { getOrCreateProjectStore, evictProjectStore, invalidateAllGlobalSettingsCaches } from "../project-store-resolver.js";
/*
FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
Attribution for the default-project writes. `resolveRequestActor` never answers 401 — authorization is
the global `createAuthMiddleware` mounted once in front of every `/api/*` path — so this only names WHO
made an already-authorized change in the settings audit trail, exactly like every other central
settings mutation.
*/
import { resolveRequestActor } from "../request-actor.js";
import { computeCodebaseMetrics } from "../lib/codebase-metrics.js";
import type { ApiRouteRegistrar } from "./types.js";

const {
  access,
  stat,
  mkdir,
  readdir,
  rm,
} = fsPromises;

/**
 * FNXC:ProjectRuntimeOff 2026-11-07-20:24 (RUFU-871):
 * The ONE projection read for the operator's runtime unload switch.
 *
 * `GET /api/projects` answered 25 rows with no runtime field, so the project combo could not tell a
 * loaded project from an unloaded one, and a turned-off project was indistinguishable from a live one.
 * `status` was NOT reused: production `status` reads `active` (11) / `paused` (14) and names the
 * project-row lifecycle, a different axis from the runtime gate.
 *
 * Cost and correctness contract: the flag comes from the PERSISTED central settings in ONE batched
 * read per request, regardless of project count. The first version read it per project through
 * `getOrCreateProjectStore`, which (a) opened a full TaskStore per row — a side-effecting
 * `store:open` write inside a GET route — and (b) got the answer wrong, because a store that will not
 * open is not evidence about the setting: 14 of 25 projects reported `runtimeState: "unknown"`, each
 * wearing a "Runtime off" label the operator never applied, while `project.config.settings` held the
 * true value for all 25. The per-store read survives only as the fallback for a deployment whose
 * central read cannot answer at all.
 */
export type ProjectRuntimeReadState = "enabled" | "disabled" | "unknown";

/**
 * Persisted runtime flags for every project the central database has a settings row for.
 * `null` is not an empty result — it means the central read could not answer, which is the only
 * condition that permits the legacy per-project store fallback.
 */
type ProjectRuntimeFlags = Record<string, boolean> | null;

/** The store seam this route needs from a project store; narrow so a fake can satisfy it. */
type RuntimeSettingsStore = { getSettingsFast?: () => Promise<{ runtimeEnabled?: boolean }> };

/**
 * The single batched central read. Any failure shape — no seam, a throwing read, a `null` "could not
 * answer", a non-object answer — collapses to `null` so the caller takes the legacy path rather than
 * rendering every project `unknown` because one read broke.
 *
 * FNXC:ProjectRuntimeOff 2026-11-07-22:12 (RUFU-871): `null` is the ONLY shape that may reach the
 * fallback, and the central read now produces it deliberately when it cannot obtain a cross-project
 * view. A record is trusted as complete, so a record truncated to the reader's own project (the RLS
 * defect this replaces) would silently win over the fallback — the read helper verifies its own
 * privilege instead of returning a short record.
 */
async function readRuntimeFlags(
  central: { getProjectRuntimeEnabledFlags?: () => Promise<ProjectRuntimeFlags> } | null | undefined,
): Promise<ProjectRuntimeFlags> {
  if (!central || typeof central.getProjectRuntimeEnabledFlags !== "function") return null;
  try {
    const flags = await central.getProjectRuntimeEnabledFlags();
    return flags && typeof flags === "object" ? flags : null;
  } catch {
    return null;
  }
}

/**
 * Legacy per-project fallback, reached ONLY when the central read could not answer. Kept honest in the
 * same three steps the central read is: key present and false is `disabled`, a settings row without
 * the key is `enabled` (the gate's own default, `isProjectRuntimeEnabled`), and an unreadable project
 * is `unknown` — never `enabled`, because claiming a project is loaded is what made the original
 * incident unanswerable.
 */
async function resolveRuntimeStateFromStore(
  projectId: string,
  openStore: RuntimeSettingsStore | null | undefined,
): Promise<ProjectRuntimeReadState> {
  try {
    const store = openStore ?? await getOrCreateProjectStore(projectId);
    if (!store || typeof store.getSettingsFast !== "function") return "unknown";
    const settings = await store.getSettingsFast();
    if (!settings) return "unknown";
    return settings.runtimeEnabled === false ? "disabled" : "enabled";
  } catch {
    return "unknown";
  }
}

/**
 * Attach `runtimeEnabled` + `runtimeState` to every row of a project projection.
 *
 * FNXC:ProjectRuntimeOff 2026-11-07-20:24 (RUFU-871):
 * `runtimeFlags` is the ONE central read, so this performs no read of its own when it is present —
 * the cost no longer scales with the number of projects. A project id the flags do not name has no
 * persisted settings row, so it answers `unknown`; that is the absence of a read, not a failed one,
 * and it must not fall back to opening a store while the central read is healthy and authoritative.
 *
 * A REMOTE row is not read here at all: it already carries its own node's answer from that node's
 * `GET /api/projects`, and this server has no local settings row for it. Overwriting a running remote
 * project with a local `unknown` would hand the UI a "Runtime off" label for work it is not running.
 */
async function withRuntimeProjection<T extends { id: string; runtimeEnabled?: unknown }>(
  projects: T[],
  runtimeFlags: ProjectRuntimeFlags,
  openStoreFor: (projectId: string) => RuntimeSettingsStore | null | undefined,
  localProjectIds?: Set<string>,
  noteFallback?: (projectCount: number) => void,
): Promise<Array<T & { runtimeEnabled: boolean; runtimeState: ProjectRuntimeReadState }>> {
  // The store path is a logged exception, never a silent second primary: an operator reading `unknown`
  // rows must be able to find out from the log that the authoritative read was unavailable.
  if (runtimeFlags === null && projects.length > 0) noteFallback?.(projects.length);
  return Promise.all(
    projects.map(async (project) => {
      const isRemote = localProjectIds !== undefined && !localProjectIds.has(project.id);
      const runtimeState: ProjectRuntimeReadState = isRemote
        ? project.runtimeEnabled === true
          ? "enabled"
          : project.runtimeEnabled === false
            ? "disabled"
            : "unknown"
        : runtimeFlags
          ? runtimeFlags[project.id] === true
            ? "enabled"
            : runtimeFlags[project.id] === false
              ? "disabled"
              : "unknown"
          : await resolveRuntimeStateFromStore(project.id, openStoreFor(project.id));
      return {
        ...project,
        // `runtimeEnabled` keeps its boolean shape for existing clients, but it means "positively
        // known to be running": an unreadable project is false, and `runtimeState` says why.
        runtimeEnabled: runtimeState === "enabled",
        runtimeState,
      };
    }),
  );
}

/*
FNXC:ProjectListReadCost 2026-11-09-17:02 (RUFU-910):
`reconcileProjectStatuses` repairs rows stuck in the pre-cutover `initializing` status. It is a WRITE
sweep (a `transactionImmediate`, plus two UPDATEs per stale row) and it used to run on EVERY
`GET /api/projects` and EVERY `across-nodes` recompute — a poll the dashboard fires every 5 s from
every open tab (8 tabs measured on the operator's host on 2026-11-09 = ~1.6 write transactions per
second on the event loop that also serves the board), to repair a population that production reports
as empty: 25 registered projects read back `active` (11) / `paused` (14) and zero `initializing`.

The repair stays, but its premise is read from data the request already paid for: `listProjects`
returns every row's `status`, so the sweep runs only when the list itself names an `initializing`
row. The premise is therefore re-derived from the authoritative table on every request (nothing is
cached), and after a repair the list is re-read so the response still carries the repaired `status`
byte-for-byte as before.

THE STALENESS BOUND: a row that is still `initializing` after a sweep ran (another writer re-stamped
it, or the update did not land) is repaired on the first list read at least
`INITIALIZING_STATUS_RECONCILE_REARM_MS` after the last sweep, so a pathological row costs one write
transaction per re-arm window per process instead of one per request. The bound is 60 s — four client
polls — because every current registration path promotes to `active` immediately, so re-entering
`initializing` is a defect case, not normal operation.
*/
const INITIALIZING_PROJECT_STATUS = "initializing";
export const INITIALIZING_STATUS_RECONCILE_REARM_MS = 60_000;

/** The sweep's own premise, read off rows the caller already fetched. */
export function hasInitializingProjectStatus<T extends { status: string }>(projects: T[]): boolean {
  return projects.some((project) => project.status === INITIALIZING_PROJECT_STATUS);
}

/** Freshness clock for the re-arm bound; production keeps `Date.now`, a test drives its own counter. */
let statusReconcileClock: () => number = Date.now;

/** Test seam for the re-arm clock, so the bound is proven by moving time rather than sleeping. */
export function setProjectStatusReconcileClockForTests(now: () => number): void {
  statusReconcileClock = now;
}

/*
FNXC:IsolationTransitionOutcomes 2026-11-18-05:42 (RUFU-729):
The executor reports a failed isolation transition as a VALUE, but an exception is a second channel that
cannot be removed from the route: `CentralCore.transitionProjectIsolation` throws `Project not found: <id>`
for a project that vanishes between the route's read and the transition, and a runtime layer this build does
not know about can throw from inside the restart. Before this wrapper, both fell to the route's outer catch,
whose substring test on `"not found"` answered `404` for a *runtime* lookup failure — naming the PROJECT as
the missing thing after its own row had already been written with the new mode.

Only this one call is wrapped: the route's outer conversion stays in place for every other field (`name`,
`status`, `nodeId`), because those failures really are central-core lookups whose subject the message names
correctly. A `Project not found: …` keeps its historical `404`; anything else becomes the same
`503 isolation_transition_failed` the returned reasons use, carrying the caught message as `details.detail`
and the caught error as the `ApiError` `cause` so the 5xx log keeps the origin stack.
*/
type IsolationTransitionCaller = Pick<
  import("@fusion/engine").HybridExecutor,
  "transitionProjectIsolation"
>;

async function runIsolationTransition(
  executor: IsolationTransitionCaller,
  projectId: string,
  nextMode: "in-process" | "child-process",
  force: boolean,
): Promise<IsolationTransitionResult> {
  try {
    return await executor.transitionProjectIsolation(projectId, nextMode, { force });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (detail.includes("Project not found")) {
      throw notFound("Project not found");
    }
    throw new ApiError(
      503,
      "isolation_transition_failed",
      {
        error: "isolation_transition_failed",
        reason: "restart_failed",
        detail,
        message:
          `The isolation mode could not be applied: the project's live runtime raised an error while restarting (${detail}). ` +
          "The stored isolation mode and the live runtime may disagree. Verify the project's runtime state, then retry the transition or restart the dashboard to reload its runtimes.",
      },
      error,
    );
  }
}

export const registerProjectRoutes: ApiRouteRegistrar = (ctx) => {
  const { router, store, options, runtimeLogger, prioritizeProjectsForCurrentDirectory, rethrowAsApiError } = ctx;

  /*
  FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
  The default project's AUTHORITY is global settings `defaultProjectId`, not the central
  `central_settings.default_project_id` column. The CLI reads the authority (`getDefaultProject()` in
  `packages/cli/src/project-context.ts`, and the second copy feeding the `fn project list` asterisk in
  `packages/cli/src/commands/project.ts`), so writing the authority is what makes the UI, the asterisk,
  and `--project @default` agree at once. The central column is a READ-ONLY ORPHAN before this card:
  `CentralCore.setDefaultProjectId` had zero production callers, so every server-side reader saw
  "no default". This route writes the authority first and mirrors the column best-effort afterwards —
  a mirror failure is a 200 with `mirrorSynced: false`, never a 500 and never a rollback of the
  authority write.

  The read degrades to "no default" (undefined) instead of failing the list: an unreadable settings
  store must never turn `GET /api/projects` into a 500.
  */
  async function readDefaultProjectId(): Promise<string | undefined> {
    try {
      const settings = await store?.getGlobalSettingsStore?.().getSettings?.();
      const id = settings?.defaultProjectId;
      return typeof id === "string" && id.trim() ? id : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Project `isDefault` from ONE settings read per request (never per row — that is RUFU-871's
   * measured N+1 lesson). An orphan default id (global settings naming a deleted project) simply
   * matches no row, so no badge renders anywhere and no special branch is needed.
   */
  function withDefaultProjectProjection<T extends { id: string }>(
    projects: T[],
    defaultProjectId: string | undefined,
  ): Array<T & { isDefault: boolean }> {
    return projects.map((project) => ({ ...project, isDefault: project.id === defaultProjectId }));
  }

  /**
   * The write-path cache invalidation copied from the closest existing write route
   * (`register-auth-routes.ts` POST /auth/claude-cli): invalidate the process-wide global settings
   * caches, then each engine's own store cache, so the next read — in this process or in the CLI on
   * the next invocation — sees the new default without a restart.
   */
  function invalidateDefaultProjectCaches(): void {
    invalidateAllGlobalSettingsCaches();
    const engineManager = options?.engineManager;
    if (engineManager) {
      for (const engine of engineManager.getAllEngines().values()) {
        engine.getTaskStore().getGlobalSettingsStore().invalidateCache();
      }
    }
  }

  /**
   * Best-effort mirror of the authority into the central column the server-side readers consult
   * (`server.ts` running-agent counts / engine presence, `serve.ts` and `daemon.ts` bind arms).
   * Never throws: a central outage must not fail the request that already wrote the authority.
   */
  async function mirrorDefaultProjectId(projectId: string | null): Promise<boolean> {
    try {
      await withCentralCore(async (central) => await central.setDefaultProjectId(projectId));
      return true;
    } catch (error) {
      runtimeLogger.child("projects").warn(
        `Default-project central mirror write failed for ${projectId ?? "(clear)"}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /** When the last `initializing` sweep ran, in `statusReconcileClock` units. 0 = never. */
  let initializingStatusSweptAt = 0;

  /**
   * List the registry, repairing a stale `initializing` row only when the fresh list proves one
   * exists. See the `ProjectListReadCost` note above for the premise and the staleness bound.
   */
  async function listProjectsRepairingStaleStatus(
    central: CentralCoreApi,
  ): Promise<Awaited<ReturnType<CentralCoreApi["listProjects"]>>> {
    const listed = await central.listProjects();
    if (!hasInitializingProjectStatus(listed)) return listed;
    const now = statusReconcileClock();
    if (initializingStatusSweptAt && now - initializingStatusSweptAt < INITIALIZING_STATUS_RECONCILE_REARM_MS) {
      return listed;
    }
    initializingStatusSweptAt = now;
    await central.reconcileProjectStatuses();
    // Re-read so the response reports the repaired status, exactly as the old read-after-sweep order did.
    return await central.listProjects();
  }

  /** The store this server already holds open for a project, if any. Never opens one. */
  const openStoreFor = (projectId: string) => options?.engineManager?.getStore(projectId) ?? null;

  /*
  FNXC:ProjectListCoalescing 2026-11-09-10:18 (RUFU-905):
  One coalescer per registrar, so a second `createApiRoutes` (a test, an embedded host) can never read
  another server's project list. The TTL is read at construction from `FUSION_PROJECTS_ACROSS_NODES_TTL_MS`
  and is clamped to one client poll; `0` makes `run` a pass-through, which is the no-redeploy rollback.
  */
  const acrossNodesCoalescer = createProjectListCoalescer({ ttlMs: acrossNodesTtlMs() });

  /*
  FNXC:ProjectRuntimeOff 2026-11-07-22:12 (RUFU-871):
  The per-project store read is retained ONLY as a fallback, and it is announced. It is the path whose
  answer depends on which TaskStores this process happens to have opened — measured drifting
  `12 unknown / 11 enabled / 2 disabled` to `11 unknown / 11 enabled / 3 disabled` 45 seconds apart on
  the same database — so leaving it silent would let the warm-cache lie return unnoticed.
  */
  const noteRuntimeFallback = (scope: string) => (projectCount: number): void => {
    runtimeLogger.child(scope).warn(
      `${scope}: the batched central runtime-flag read could not answer for ${projectCount} project(s); ` +
        `falling back to per-project store reads, which report "unknown" for any project this process has not already opened.`,
    );
  };

  async function withCentralCore<T>(
    run: (central: CentralCoreApi) => Promise<T>,
    onError?: (error: unknown) => Promise<T> | T,
  ): Promise<T> {
    const sharedCentral = options?.centralCore;
    const shouldClose = !sharedCentral;
    const central = sharedCentral ?? new (await import("@fusion/core")).CentralCore();

    try {
      if (!sharedCentral || (typeof central.isInitialized === "function" && !central.isInitialized())) {
        await central.init();
      }
      return await run(central);
    } catch (error) {
      if (onError) {
        return await onError(error);
      }
      throw error;
    } finally {
      if (shouldClose) {
        await central.close();
      }
    }
  }

  /**
   * What THIS process can prove about running a `child-process` runtime, measured rather than assumed.
   *
   * FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P1:
   * The first cut of the registration refusal asked only `options?.hybridExecutor`, and that option is set on
   * exactly one boot path — `fn dashboard` assigns its executor before calling `createServer`. `fn serve` and
   * `fn daemon` build the very same `HybridExecutor` behind `shouldUseHybridExecutor` and never pass it down,
   * so on a two-node deployment reached through either of them the route called a capable host incapable and
   * made `child-process` unregistrable through the API at all. An injected executor stays the fast path (a
   * handle in hand is the strongest evidence there is); everything else is answered by the gate the boot paths
   * themselves use, imported and never modified. `gateReason` is the gate's own fixed reason token, returned so
   * a refusal body can name WHY instead of asserting a capability it never measured.
   */
  async function resolveIsolationHostCapability(
    central?: CentralCoreApi,
  ): Promise<{ canHonor: boolean; gateReason: string }> {
    if (options?.hybridExecutor) {
      return { canHonor: true, gateReason: "executor-injected" };
    }
    const read = async (c: CentralCoreApi): Promise<{ canHonor: boolean; gateReason: string }> => {
      // The gate swallows its own read failures into `{ enabled: false, reason: "central-unavailable" }`,
      // so an unreadable registry refuses the write instead of optimistically persisting it.
      const decision = await shouldUseHybridExecutor(c);
      return { canHonor: decision.enabled === true, gateReason: decision.reason };
    };
    // A caller already inside a central read hands its own handle over; opening a second store nested in
    // someone else's transaction would be a worse cost than the one extra query this question needs.
    if (central) return read(central);
    return withCentralCore(read);
  }

  // ── Project Management Routes (Multi-Project Support) ───────────────────────
  // These routes require CentralCore for the shared project registry.

  /**
   * GET /api/projects
   * List all registered projects with their basic info.
   * Returns: ProjectInfo[]
   */
  router.get("/projects", async (_req, res) => {
    try {
      const { projects, runtimeFlags } = await withCentralCore(
        async (central) => {
          /*
          FNXC:ProjectListReadCost 2026-11-09-17:02 (RUFU-910):
          The legacy `initializing` repair is now premise-gated on the list itself, so a project-list
          poll over healthy rows performs one SELECT and no write transaction.

          FNXC:ProjectRuntimeOff 2026-11-07-20:24 (RUFU-871):
          The one batched runtime-flag read, taken on the same already-open central handle that just
          listed the projects — this request costs one extra SELECT whether there are 2 projects or 25.
          */
          const listed = prioritizeProjectsForCurrentDirectory(await listProjectsRepairingStaleStatus(central));
          return {
            projects: listed,
            runtimeFlags: await readRuntimeFlags(central),
          };
        },
        (error) => {
          runtimeLogger.child("projects").warn(
            `Failed to list registered projects: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { projects: [], runtimeFlags: null as ProjectRuntimeFlags };
        },
      );

      // FNXC:ProjectRuntimeOff 2026-11-07-20:24 (RUFU-871): one central read, projected onto every row.
      /*
      FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
      ONE settings read per request feeds the `isDefault` projection; a read that throws degrades to
      "no default", never to a 500 on the list.
      */
      const defaultProjectId = await readDefaultProjectId();
      res.json(withDefaultProjectProjection(
        await withRuntimeProjection(projects, runtimeFlags, openStoreFor, undefined, noteRuntimeFallback("projects")),
        defaultProjectId,
      ));
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/projects/across-nodes
   * List all registered projects from all nodes (local + remote).
   * Fetches projects from online remote nodes and merges with local projects.
   * Returns: Array of projects with nodeId and _sourceNodeName for remote projects.
   */
  /*
  FNXC:ProjectListCoalescing 2026-11-09-10:18 (RUFU-905):
  The fan-out is hoisted out of the request handler so concurrent identical requests can share one
  computation. Measured on the operator's host 2026-11-09: EIGHT dashboard tabs open for eight projects
  against ONE dashboard process on ONE event loop (`createServer`, single pid on :4040), each tab polling
  this route every 5 s — ~1.6 full cross-project fan-outs per second on the loop that also serves the
  board, with per-project reads of 1.95, 2.43, 4.07, 9.34, 24.7, 35.6, 57.3 and 59.5 s across 25 projects
  and three more hitting a 60 s client cap. The body is unchanged below; only the `res.json(...)` sinks
  became `return`s, so the payload this function produces is byte-identical to what the handler answered.
  Error handling stays inside (normalized to `ApiError`) and is re-thrown to the caller's handler, so a
  failed computation is shared by its joiners but never cached.
  */
  async function computeAcrossNodesProjects() {
    try {
      const { localProjects, allNodes, runtimeFlags } = await withCentralCore(
        async (central) => {
          /*
          FNXC:ProjectRuntimeOff 2026-11-07-20:24 (RUFU-871):
          The runtime-flag read joins the reads this request already performs on the shared central
          handle, so the route still costs exactly ONE central settings read for the whole board. It is
          taken here rather than per branch so the local-only short circuit and the merged remote path
          cannot diverge in cost or in truth.

          FNXC:ProjectListReadCost 2026-11-09-17:02 (RUFU-910):
          The unconditional `reconcileProjectStatuses()` write transaction is gone from this fan-out too,
          for the same reason and with the same premise: the repair runs only when the freshly listed
          rows name an `initializing` project.
          */
          const [projects, nodes, flags] = await Promise.all([
            listProjectsRepairingStaleStatus(central),
            central.listNodes(),
            readRuntimeFlags(central),
          ]);

          return { localProjects: projects, allNodes: nodes, runtimeFlags: flags };
        },
        (error) => {
          runtimeLogger.child("projects:across-nodes").warn(
            `Failed to load local project registry: ${error instanceof Error ? error.message : String(error)}`,
          );
          return {
            localProjects: [] as Awaited<ReturnType<CentralCoreApi["listProjects"]>>,
            allNodes: [] as Awaited<ReturnType<CentralCoreApi["listNodes"]>>,
            runtimeFlags: null as ProjectRuntimeFlags,
          };
        },
      );

      // Filter to online remote nodes with URLs
      const remoteNodes = allNodes.filter(
        (node) => node.type === "remote" && node.status === "online" && node.url,
      );

      // Short-circuit: zero remote nodes means we behave exactly like /projects.
      // Skip the Promise.allSettled machinery entirely so local-only setups pay
      // no cross-node aggregation overhead.
      if (remoteNodes.length === 0) {
        const prioritizedProjects = prioritizeProjectsForCurrentDirectory(localProjects);
        // FNXC:ProjectRuntimeOff 2026-11-07-20:24 (RUFU-871): the combo reads this route, so the
        // local-only fast path carries the runtime field exactly like GET /projects.
        // FNXC:ProjectListCoalescing 2026-11-09-10:18 (RUFU-905): returned, not answered — the handler
        // is the only thing that writes a response, so every joined request serializes its own.
        // FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270): the local-only fast path
        // carries `isDefault` too — `useProjects` reads THIS route, so a field on only one of the two
        // list routes would never reach the badge.
        const defaultProjectId = await readDefaultProjectId();
        return withDefaultProjectProjection(
          await withRuntimeProjection(prioritizedProjects, runtimeFlags, openStoreFor, undefined, noteRuntimeFallback("projects:across-nodes")),
          defaultProjectId,
        );
      }

      // Fetch projects from all remote nodes in parallel
      const remoteProjectArrays = await Promise.allSettled(
        remoteNodes.map(async (node) => {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 5000);

          try {
            const response = await fetch(`${node.url}/api/projects`, {
              headers: {
                Authorization: `Bearer ${node.apiKey}`,
              },
              signal: controller.signal,
            });

            if (!response.ok) {
              throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }

            const projects = (await response.json()) as Array<{
              id: string;
              name: string;
              path: string;
              status: "active" | "paused" | "errored" | "initializing";
              isolationMode: "in-process" | "child-process";
              nodeId?: string;
              createdAt: string;
              updatedAt: string;
              lastActivityAt?: string;
              /** That node's own runtime gate; absent on a node predating RUFU-871 = enabled. */
              runtimeEnabled?: boolean;
            }>;

            // Tag each remote project with the source node info
            return projects.map((project) => ({
              ...project,
              nodeId: node.id,
              _sourceNodeName: node.name,
            }));
          } finally {
            clearTimeout(timeoutId);
          }
        }),
      );

      // Collect successful remote projects, log failures
      type RemoteProject = {
        id: string;
        name: string;
        path: string;
        status: "active" | "paused" | "errored" | "initializing";
        isolationMode: "in-process" | "child-process";
        nodeId: string;
        _sourceNodeName: string;
        createdAt: string;
        updatedAt: string;
        lastActivityAt?: string;
        /** That node's own runtime gate; absent on a node predating RUFU-871 = enabled. */
        runtimeEnabled?: boolean;
      };
      const remoteProjects = remoteProjectArrays
        .filter((result): result is PromiseFulfilledResult<RemoteProject[]> => result.status === "fulfilled")
        .flatMap((result) => result.value);

      // Log failures for any unreachable nodes
      remoteProjectArrays.forEach((result, index) => {
        if (result.status === "rejected") {
          const node = remoteNodes[index];
          runtimeLogger.child("projects:across-nodes").warn(
            `Failed to fetch projects from node ${node?.id}: ${result.reason?.message ?? result.reason}`,
          );
        }
      });

      // Merge local and remote projects, deduplicated by project identity.
      /*
      FNXC:ProjectListDedupe 2026-12-11-20:10 (RUFU-1429):
      The naive `[...localProjects, ...remoteProjects]` concatenation emitted one entry per REPORTER:
      a remote node mirroring this registry (workhorse-01, shared central DB) re-reported every project
      id, so the dashboard rendered every project twice (TOTAL 52 over 26 projects). The merge now
      keeps one entry per project `id` — the local row wins — and folds each remote report's (node,
      path) availability into the survivor's `nodeMappings`, so node chips and the "All Nodes" filter
      keep matching. See project-list-merge.ts for the full invariant.
      */
      const mergedProjects = mergeProjectListAcrossNodes(localProjects, remoteProjects);

      /*
      FNXC:ProjectRuntimeOff 2026-11-07-20:24 (RUFU-871):
      LOCAL rows are answered from the one batched central read; a REMOTE row keeps the answer its own
      node already gave on `GET /api/projects`. This server holds no `project.config` row for another
      node's project, so reading locally would call "unknown" — and the UI renders that as "Runtime
      off — unloaded, nothing runs" — on a project that is running on its own node.
      */
      const prioritizedProjects = prioritizeProjectsForCurrentDirectory(mergedProjects);

      /*
      FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
      ONE settings read for the whole merged board. Remote rows are compared against the same id: the
      default names a registered project id, and an orphan id matches nothing.
      */
      const defaultProjectId = await readDefaultProjectId();
      return withDefaultProjectProjection(
        await withRuntimeProjection(
          prioritizedProjects,
          runtimeFlags,
          openStoreFor,
          new Set(localProjects.map((project: { id: string }) => project.id)),
          noteRuntimeFallback("projects:across-nodes"),
        ),
        defaultProjectId,
      );
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  }

  /*
  FNXC:ProjectListCoalescing 2026-11-09-10:18 (RUFU-905):
  The handler now owns only the response. The cache key is (authenticated principal, scoping params),
  because project visibility is per-principal and RLS-enforced — one computed board handed to a second
  principal would leak which projects exist. The duplicated catch is deliberate: the computation
  normalizes its own failures, and this one keeps the handler's error contract for anything the
  coalescing seam itself throws.
  */
  router.get("/projects/across-nodes", async (req, res) => {
    try {
      res.json(await acrossNodesCoalescer.run(acrossNodesRequestKey(req), computeAcrossNodesProjects));
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /*
  FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
  THE write side the default project never had: before this pair the setting could only be written
  from the CLI, and the column the server's own readers consult had NO writer at all. Both routes are
  registered BEFORE `GET /projects/:id` and `DELETE /projects/:id` so `default` is never swallowed as
  an `:id`.

  Ordering is the contract: (1) validate; (2) write the AUTHORITY
  `store.updateGlobalSettings({ defaultProjectId }, resolveRequestActor(req))`; (3) invalidate the
  settings caches so the change applies immediately; (4) best-effort mirror into
  `central_settings.default_project_id`. A mirror failure still answers 200 with
  `mirrorSynced: false` — no rollback, no 500. DELETE sends `null` (null-as-delete: omitting the key
  would be `undefined` and would NOT clear) and is idempotent when nothing was set.
  */
  router.put("/projects/default", async (req, res) => {
    try {
      if (!store) {
        throw new ApiError(500, "Settings store unavailable");
      }
      const projectId = req.body?.projectId;
      if (!projectId || typeof projectId !== "string") {
        throw badRequest(
          "projectId is required and must be a string; the CLI equivalent is `fn project set-default <name>`",
        );
      }
      /*
      FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270, RUFU-572 drift guard):
      The reserved token `@default` is REFUSED with a 400 before any read, mirroring the CLI's own
      pre-registry guard (`runProjectSetDefault`): storing `@default` as the default would make
      `--project @default` dereference itself. The CLI refuses it without touching the database, and
      this route must not become the only door that CAN store it — the refusal is a named AC point,
      not a happy-path detail.
      */
      if (projectId === "@default") {
        throw badRequest(
          "'@default' is not a project id — it is the flag value that stands for the default project. " +
            "Name a real project instead.",
        );
      }
      // Existence is verified through the registry BEFORE anything is written: the mirror's own
      // guard would refuse a dangling id anyway, but the authority must never name a project that
      // does not exist.
      const project = await withCentralCore(async (central) => await central.getProject(projectId));
      if (!project) {
        throw notFound("Project not found");
      }

      await store.updateGlobalSettings({ defaultProjectId: projectId }, resolveRequestActor(req));
      invalidateDefaultProjectCaches();

      const mirrorSynced = await mirrorDefaultProjectId(projectId);

      res.json({ success: true, projectId, mirrorSynced, restartRequired: false });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  router.delete("/projects/default", async (_req, res) => {
    try {
      if (!store) {
        throw new ApiError(500, "Settings store unavailable");
      }
      // Null-as-delete: the patch key must be PRESENT with `null` — omitting it would be
      // `undefined` and would NOT clear. `null` is the store's documented delete sentinel
      // (`GlobalSettings` types the field `string | undefined`, so the cast is bounded to the
      // sentinel itself, exactly like `clearDefaultProject` in the CLI). Idempotent — clearing
      // an unset default is a 204, not an error.
      await store.updateGlobalSettings({ defaultProjectId: null as unknown as string }, resolveRequestActor(_req));
      invalidateDefaultProjectCaches();
      await mirrorDefaultProjectId(null);
      res.status(204).end();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * POST /api/projects/detect-workspace
   * Probe a directory for git sub-repos (workspace mode detection).
   * Body: { path: string }
   * Returns: { repos: string[], isWorkspace: boolean }
   */
  router.post("/projects/detect-workspace", async (req, res) => {
    try {
      const { path } = req.body;
      if (!path || typeof path !== "string" || !path.trim()) {
        throw badRequest("path is required");
      }
      const normalizedPath = path.trim();
      if (!isAbsolute(normalizedPath)) {
        throw badRequest("path must be an absolute path");
      }

      try {
        await access(normalizedPath);
      } catch {
        throw badRequest("Project path does not exist");
      }

      const { detectWorkspaceRepos } = await import("@fusion/core");
      const repos = await detectWorkspaceRepos(normalizedPath);

      res.json({ repos, isWorkspace: repos.length > 0 });
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(500, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * POST /api/projects
   * Register a new project.
   * Body: {
   *   name: string,
   *   path: string,
   *   isolationMode?: "in-process" | "child-process",
   *   nodeId?: string,
   *   gitSetupMode?: "existing" | "init" | "clone",
   *   cloneUrl?: string,
   *   workspaceMode?: boolean,
   *   taskPrefix?: string
   * }
   * Returns: RegisteredProject
   */
  router.post("/projects", async (req, res) => {
    try {
      const { name, path, isolationMode = "in-process", nodeId, cloneUrl, gitSetupMode, workspaceMode, taskPrefix } = req.body;

      if (!name || typeof name !== "string" || !name.trim()) {
        throw badRequest("name is required and must be a non-empty string");
      }
      if (!path || typeof path !== "string" || !path.trim()) {
        throw badRequest("path is required and must be a non-empty string");
      }
      if (!["in-process", "child-process"].includes(isolationMode)) {
        throw badRequest("isolationMode must be 'in-process' or 'child-process'");
      }

      /*
      FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
      Refuse the mode this process cannot honor HERE, before the enum check's survivors reach any side effect.
      Nothing below this point is cheap to undo: `clone`/`init` run git, and `ensureProjectForPath` persists a
      row. The status and the code mirror this file's own PATCH refusal for the identical cause, so one cause
      keeps one vocabulary in one file rather than inventing a second shape for the same host limitation.

      FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P1:
      "Cannot honor" is now measured, not inferred from one constructor argument. `options.hybridExecutor` is
      only passed by `fn dashboard`; `fn serve` and `fn daemon` build the executor behind the same gate and do
      not pass it down, so the argument-only check answered 503 "this host cannot run a child-process runtime"
      — false in that very process — on a two-node deployment and made the mode unregistrable through the API.
      The gate itself now decides, and the body carries its reason token so the refusal is diagnosable instead
      of merely confident. A live executor keeps this branch inert, exactly as before.
      */
      if (needsHonorBoundIsolationRuntime(isolationMode)) {
        const capability = await resolveIsolationHostCapability();
        if (!capability.canHonor) {
          throw new ApiError(503, "isolation_mode_unsupported_on_host", {
            error: "isolation_mode_unsupported_on_host",
            gateReason: capability.gateReason,
            message: buildIsolationRefusalMessage({
              projectLabel: name.trim(),
              requestedMode: isolationMode,
              notPersisted: true,
            }),
          });
        }
      }

      const normalizedName = name.trim();
      const normalizedPath = path.trim();
      let normalizedCloneUrl: string | undefined;
      let normalizedGitSetupMode: "existing" | "init" | "clone" | undefined;

      if (gitSetupMode !== undefined) {
        if (!["existing", "init", "clone"].includes(gitSetupMode)) {
          throw badRequest("gitSetupMode must be 'existing', 'init', or 'clone'");
        }
        normalizedGitSetupMode = gitSetupMode;
      }

      if (normalizedPath.includes("\0")) {
        throw badRequest("path cannot contain null bytes");
      }
      if (!isAbsolute(normalizedPath)) {
        throw badRequest("path must be an absolute path");
      }

      if (cloneUrl !== undefined) {
        if (typeof cloneUrl !== "string") {
          throw badRequest("cloneUrl must be a non-empty string when provided");
        }

        const trimmedCloneUrl = cloneUrl.trim();
        if (trimmedCloneUrl.length === 0) {
          throw badRequest("cloneUrl must be a non-empty string when provided");
        }
        if (trimmedCloneUrl.includes("\0")) {
          throw badRequest("cloneUrl cannot contain null bytes");
        }

        normalizedCloneUrl = trimmedCloneUrl;
      }

      if (normalizedCloneUrl !== undefined && normalizedGitSetupMode !== undefined && normalizedGitSetupMode !== "clone") {
        throw badRequest("cloneUrl can only be provided when gitSetupMode is 'clone'");
      }

      if (normalizedGitSetupMode === "clone" && normalizedCloneUrl === undefined) {
        throw badRequest("cloneUrl must be a non-empty string when gitSetupMode is 'clone'");
      }

      /*
      FNXC:Onboarding 2026-07-02-14:48:
      Dashboard onboarding now sends an explicit git setup mode, but existing clients may still only send cloneUrl.
      Preserve the legacy cloneUrl trigger while treating existing/init as the CentralCore ensureProjectForPath path where non-git directories are initialized by ensureGitRepositoryForProjectPath.
      */
      const isCloneMode = normalizedGitSetupMode === "clone" || normalizedCloneUrl !== undefined;
      let destinationCreatedForClone = false;

      if (!isCloneMode) {
        // Existing-directory mode: path must already exist.
        try {
          await access(normalizedPath);
        } catch {
          throw badRequest("Project path does not exist");
        }
      } else {
        // Clone mode: parent directory must exist.
        const destinationParent = dirname(normalizedPath);
        try {
          await access(destinationParent);
        } catch {
          throw badRequest("Clone destination parent directory does not exist");
        }

        // Destination must either not exist yet, or be an empty directory.
        let destinationExists = false;
        try {
          const destinationStats = await stat(normalizedPath);
          destinationExists = true;
          if (!destinationStats.isDirectory()) {
            throw badRequest("Clone destination must be a directory path");
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            throw err;
          }
        }

        if (destinationExists) {
          const entries = await readdir(normalizedPath);
          if (entries.length > 0) {
            throw badRequest("Clone destination must be empty");
          }
        } else {
          await mkdir(normalizedPath, { recursive: false });
          destinationCreatedForClone = true;
        }

        const cloneSource = normalizedCloneUrl;
        if (!cloneSource) {
          throw badRequest("cloneUrl must be a non-empty string when provided");
        }

        try {
          /*
          FNXC:ProjectSetup 2026-07-18-06:00:
          Review finding: match runGitCommand's ENOENT invalidate-and-retry so
          a stale cached absolute git path (moved/uninstalled mid-session)
          re-resolves once instead of failing every clone until restart.
          */
          const runClone = (binary: string) =>
            execFileAsync(binary, ["clone", cloneSource, normalizedPath], {
              timeout: 90_000,
              maxBuffer: 10 * 1024 * 1024,
              encoding: "utf-8",
            });
          const cloneGit = await resolveGitBinary();
          try {
            await runClone(cloneGit);
          } catch (firstError) {
            if (!isSpawnGitEnoent(firstError)) throw firstError;
            invalidateGitBinaryCache();
            const retryGit = await resolveGitBinary();
            if (retryGit === cloneGit) throw firstError;
            await runClone(retryGit);
          }
        } catch (cloneError) {
          if (destinationCreatedForClone) {
            try {
              await rm(normalizedPath, { recursive: true, force: true });
            } catch {
              // Best-effort cleanup only.
            }
          }

          const cloneErrorInfo = cloneError as Error & { stderr?: string; stdout?: string };
          const details = [cloneErrorInfo.stderr, cloneErrorInfo.stdout, cloneErrorInfo.message]
            .find((value) => typeof value === "string" && value.trim().length > 0)
            ?.toString()
            .trim();
          throw badRequest(`Git clone failed${details ? `: ${details}` : ""}`);
        }
      }

      let hasFusionDir = false;
      const fusionDirPath = join(normalizedPath, ".fusion");
      try {
        await access(fusionDirPath);
        hasFusionDir = true;
      } catch {
        hasFusionDir = false;
      }

      const activeProjectWithOutcome = await withCentralCore(async (central) => {
        const identity = readProjectIdentity(fusionDirPath);
        const ensured = await central.ensureProjectForPath({
          path: normalizedPath,
          identity: identity ?? undefined,
          name: normalizedName,
          isolationMode,
          nodeId,
        });
        const project = ensured.project;

        // Activate the project (registration sets it to 'initializing')
        const activeProject = await central.updateProject(project.id, { status: "active" });
        try {
          writeProjectIdentity(fusionDirPath, {
            id: activeProject.id,
            createdAt: activeProject.createdAt,
          });
        } catch {
          // Best-effort stamp only.
        }

        return {
          activeProject,
          outcome: ensured.outcome,
          integrationBranches: ensured.integrationBranches ?? [],
        };
      });

      /*
       * FNXC:Onboarding 2026-07-03-05:40:
       * Proactively warm the new project's engine on creation. getOrCreateProjectStore fires the
       * onProjectFirstAccessed hook (engineManager.onProjectAccessed -> ensureEngine), so the
       * project's engine starts immediately instead of waiting for the first lazy store access.
       * Without this, a freshly-created project (especially the operator's FIRST project on the
       * desktop, where no other engine is running) leaves engineManager with no running engine, so
       * /api/health reports engine.available=false and the dashboard shows "AI engine is not
       * running" right after project creation. Fire-and-forget: engine startup is async and must not
       * block or fail the registration response.
       */
      void getOrCreateProjectStore(activeProjectWithOutcome.activeProject.id).catch(() => undefined);

      // Bootstrap memory files (non-blocking, non-fatal)
      ensureMemoryFileWithBackend(normalizedPath).catch(() => {
        // Memory bootstrap failure is non-fatal - project registration succeeded
      });

      /*
      FNXC:Onboarding 2026-06-24-18:00:
      For new registrations (not reattachments), configure workspace mode (if specified or
      auto-detected) and set the default workflow via the per-project TaskStore config.json so the
      project is immediately usable without manual settings configuration.

      FNXC:TaskPrefixCorpusCoherence 2026-12-06-11:58 (RUFU-582):
      The task-prefix decision deliberately NO LONGER LIVES IN THIS BLOCK. It used to sit in here, inside
      a `catch {}` that swallowed everything, which meant a contradiction between the chosen prefix and the
      project's own stored ids could never surface -- and because the whole block ran only for
      `outcome === "registered"`, the `existing` and `reattached` outcomes wrote nothing at all and silently
      kept the global/default prefix. That inherited default is the `saneca` cause shape: 570+ `SANE-*`
      cards under a declared `RUFU`. The prefix decision now runs for every outcome below, outside any
      swallowing catch, because a refusal is required to reach the operator. Workspace mode and the default
      workflow stay here and stay non-fatal: registration already succeeded, and neither is the operator's
      id namespace.
      */
      if (activeProjectWithOutcome.outcome === "registered") {
        try {
          const { detectWorkspaceRepos, saveWorkspaceConfig, isWorkspaceRootGitRepository, WORKSPACE_ROOT_GIT_REPOSITORY_REFUSAL } = await import("@fusion/core");
          /*
          FNXC:PostgresCutover 2026-07-05-12:00:
          Use the shared backend-booted project store (getOrCreateProjectStore)
          instead of `new TaskStore(normalizedPath)`: the bare constructor
          resolves to the removed SQLite runtime and throws in backend mode,
          which silently skipped workspace-mode/task-prefix/default-workflow
          setup for every newly registered project. The shared store is cached
          for SSE/API reuse, so it must NOT be closed here.
          */
          const store = await getOrCreateProjectStore(activeProjectWithOutcome.activeProject.id);

          /*
          FNXC:Workspace 2026-06-24-19:00:
          Workspace mode: if the client explicitly requested it (workspaceMode: true from the
          wizard checkbox), detect and persist sub-repos. If the client didn't specify and
          auto-detection finds sub-repos, also apply it. This mirrors the CLI interactive flow.

          FNXC:Workspace 2026-12-05-13:15 (RUFU-528):
          Neither path may create the configuration on a root that is itself a Git work tree — this
          is the write boundary that created saneca's shape (registration saved members under a git
          root, and the card then carried an empty member directory, a refused root refresh, and
          member evidence probed in the wrong object store). An explicit request is refused with the
          core sentence and logged; mere auto-detection is skipped and logged. The refusal does NOT
          throw: it is non-fatal by design here (registration succeeded, and task-prefix/default
          workflow defaults below still apply), and the mode stays off because nothing wrote it.
          */
          const rootIsGitRepository = await isWorkspaceRootGitRepository(normalizedPath);
          if (rootIsGitRepository && (workspaceMode === true || workspaceMode === undefined)) {
            runtimeLogger.child("projects").warn(
              `Workspace mode skipped for ${normalizedPath}: ${WORKSPACE_ROOT_GIT_REPOSITORY_REFUSAL}`,
            );
          } else if (workspaceMode === true) {
            const repos = await detectWorkspaceRepos(normalizedPath);
            if (repos.length > 0) {
              await saveWorkspaceConfig(normalizedPath, { repos });
              await store.updateSettings({ workspaceMode: true });
            }
          } else if (workspaceMode === undefined) {
            const repos = await detectWorkspaceRepos(normalizedPath);
            if (repos.length > 0) {
              await saveWorkspaceConfig(normalizedPath, { repos });
              await store.updateSettings({ workspaceMode: true });
            }
          }

          await store.updateSettings({ defaultWorkflowId: "builtin:coding" });
        } catch {
          // Non-fatal: project registration succeeded; settings can be configured later
        }
      }

      /*
      FNXC:TaskPrefixCorpusCoherence 2026-12-06-11:58 (RUFU-582):
      The project's declared task-id prefix is now decided here, for EVERY outcome and outside any
      swallowing catch, because the prefix is the only thing separating this project's id namespace from
      every other project's and a refusal must reach the operator.

      Measured origin: `saneca` was attached declaring `RUFU` over 570+ `SANE-*` cards. The old code only
      validated the prefix's SHAPE, and only wrote one for `outcome === "registered"`, so `existing` /
      `reattached` kept an inherited global default that contradicted every card on the board. The
      consequence was not cosmetic: the id-integrity metric counted that project's six fresh cards as
      foreign prefixes while `RUFU-576`..`RUFU-581` existed simultaneously in the fusion project, so a
      genuine cross-project collision was indistinguishable from a settings typo.

      Three dispositions, and the boundaries between them are the whole point:
       - an EXPLICITLY requested prefix that the corpus contradicts is a 400 and no write, because the
         operator asked for a namespace their own history disproves;
       - a prefix nobody chose (name suggestion or inherited default) that the corpus contradicts is
         REPLACED by the corpus prefix, but only when the corpus is unanimous;
       - a MIXED corpus is never guessed at: nothing is written and the metric reports the conflict, since
         inventing a policy the data does not support is worse than an honest unresolved state.
      A corpus that cannot be read FAILS OPEN to today's behavior -- an unreadable database is not evidence
      of a contradiction. A PROVEN contradiction never fails open.
      */
      {
        const explicitPrefix = normalizeTaskPrefix(taskPrefix);
        const store = await getOrCreateProjectStore(activeProjectWithOutcome.activeProject.id);

        // Read what this project's own stored cards actually use, from the same partition the integrity
        // metric reads. Failure is logged and carried as `undefined` so the fail-open arm below can tell
        // "no cards" apart from "could not ask".
        let corpus: TaskIdPrefixCorpus | undefined;
        try {
          const layer = store.getAsyncLayer();
          if (layer) {
            corpus = await readTaskIdPrefixCorpus(layer.db, { projectId: layer.projectId ?? activeProjectWithOutcome.activeProject.id });
          } else {
            runtimeLogger.child("projects").warn(
              `Task-prefix corpus unavailable for ${activeProjectWithOutcome.activeProject.id}: no PostgreSQL async layer; keeping the existing prefix behavior.`,
            );
          }
        } catch (error) {
          runtimeLogger.child("projects").warn(
            `Task-prefix corpus read failed for ${activeProjectWithOutcome.activeProject.id}, failing open: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        // The candidate nobody explicitly chose: the caller's answer if there was one, else the
        // name-derived suggestion the old code would have persisted.
        const chosenPrefix = explicitPrefix ?? suggestTaskPrefix(normalizedName);
        const verdict = corpus
          ? evaluateTaskPrefixCorpusCoherence(chosenPrefix, corpus)
          : { contradicted: false, corpusPrefixes: [], unanimousCorpusPrefix: undefined };

        if (verdict.contradicted && explicitPrefix) {
          // Refuse, and write nothing: persisting the contradicted value is the defect this branch removes.
          // The sentence names the corpus prefixes WITH COUNTS and the repair, because the operator's own
          // report could only ask "which of these did I break" when one signal covered both faults.
          const corpusDescription = formatTaskIdPrefixCorpus(verdict.corpusPrefixes);
          const refusalMessage =
            `Task prefix ${explicitPrefix} contradicts this project's own stored cards, which use ${corpusDescription} `
            + `and include no ${explicitPrefix} ids. Re-register with one of those prefixes, or leave the field `
            + `empty to adopt it automatically.`;
          throw badRequest(refusalMessage, {
            error: "task_prefix_conflicts_with_project_corpus",
            message: refusalMessage,
            declaredPrefix: explicitPrefix,
            corpusPrefixes: verdict.corpusPrefixes,
            totalCards: corpus?.totalCards ?? 0,
          });
        }

        /*
        What may be persisted, decided per outcome -- because "no contradiction" is not the same as
        "this prefix should now be written".

        Writing the NAME-DERIVED suggestion for every outcome would be a new defect, not a fix: an existing
        project named `fusion` whose declared `RUFU` prefix its own corpus agrees with is perfectly healthy,
        and re-registering that folder would have overwritten it with `FUSI`. The old code wrote a prefix
        only for `registered`, and every arm below keeps that boundary. Nothing here writes a prefix that
        the corpus did not ask for, except the pre-existing new-project default.
        */
        const isFreshRegistration = activeProjectWithOutcome.outcome === "registered";
        let prefixToPersist: string | undefined;
        if (verdict.contradicted) {
          // Adopt only a unanimous corpus; a mixed one is left for the metric to report, never guessed at.
          prefixToPersist = verdict.unanimousCorpusPrefix;
        } else if (explicitPrefix) {
          // An operator who named a prefix the corpus agrees with gets it written, on every outcome.
          prefixToPersist = explicitPrefix;
        } else if (isFreshRegistration) {
          // Today's default for a project that has no prefix of its own yet, unchanged.
          prefixToPersist = chosenPrefix;
        }

        if (prefixToPersist) {
          await store.updateSettings({ taskPrefix: prefixToPersist });
          if (verdict.contradicted && prefixToPersist === verdict.unanimousCorpusPrefix) {
            runtimeLogger.child("projects").warn(
              `Task prefix for ${activeProjectWithOutcome.activeProject.id} adopted from its own card corpus: ${chosenPrefix} `
              + `contradicted ${formatTaskIdPrefixCorpus(verdict.corpusPrefixes)}, persisting ${prefixToPersist}.`,
            );
          }
        } else if (verdict.contradicted) {
          runtimeLogger.child("projects").warn(
            `Task prefix ${chosenPrefix} for ${activeProjectWithOutcome.activeProject.id} is contradicted by a mixed card `
            + `corpus (${formatTaskIdPrefixCorpus(verdict.corpusPrefixes)}); persisting nothing so the integrity metric reports it.`,
          );
        }
      }

      /*
      FNXC:IntegrationBranchReadiness 2026-08-24-00:53:
      FN-183 exposes the single-repository reconciliation result at every dashboard registration
      outcome, including existing and reattached projects. Persist it only into a blank project
      scope and never for active workspace mode, so an operator's explicit integrationBranch or
      legacy baseBranch remains authoritative and per-member workspace defaults do not bleed here.
      */
      const [integrationBranch] = activeProjectWithOutcome.integrationBranches;
      if (activeProjectWithOutcome.integrationBranches.length === 1 && integrationBranch?.action !== "unavailable") {
        try {
          const store = await getOrCreateProjectStore(activeProjectWithOutcome.activeProject.id);
          const scopedSettings = await store.getSettingsByScope();
          const projectSettings = scopedSettings.project as typeof scopedSettings.project & { baseBranch?: unknown };
          const integrationBranchIsBlank = typeof projectSettings.integrationBranch !== "string"
            || projectSettings.integrationBranch.trim().length === 0;
          const baseBranchIsBlank = typeof projectSettings.baseBranch !== "string"
            || projectSettings.baseBranch.trim().length === 0;
          if (projectSettings.workspaceMode !== true && integrationBranchIsBlank && baseBranchIsBlank) {
            await store.updateSettings({ integrationBranch: integrationBranch.branch });
          }
        } catch {
          // FNXC:IntegrationBranchReadiness 2026-08-24-00:53: Settings persistence is non-fatal after registration.
        }
      }

      // Notify the host (serve.ts/daemon.ts) so it can run project-setup
      // side-effects like installing the fusion Claude-skill into
      // .claude/skills/fusion when pi-claude-cli is configured. The callback
      // is responsible for catching its own errors — a failure here must not
      // fail the registration response.
      if (options?.onProjectRegistered) {
        try {
          options.onProjectRegistered({
            id: activeProjectWithOutcome.activeProject.id,
            name: activeProjectWithOutcome.activeProject.name,
            path: activeProjectWithOutcome.activeProject.path,
          });
        } catch (hookErr) {
          runtimeLogger.warn(
            `onProjectRegistered callback threw: ${hookErr instanceof Error ? hookErr.message : String(hookErr)}`,
          );
        }
      }
      res.status(201).json({
        ...activeProjectWithOutcome.activeProject,
        outcome: activeProjectWithOutcome.outcome,
        _meta: { hasFusionDir: hasFusionDir ? undefined : false },
      });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      if (err instanceof ProjectIdentityConflictError) {
        throw new ApiError(409, "orphan-identity", {
          projectId: err.projectId,
          path: err.incomingPath,
          message: err.message,
        });
      }
      const status = (err instanceof Error ? err.message : String(err)).includes("already registered")
        ? 409
        : (err instanceof Error ? err.message : String(err)).includes("Duplicate path")
          ? 409
          : 500;
      throw new ApiError(status, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * POST /api/projects/detect
   * Auto-detect fn projects in a directory.
   * Body: { basePath?: string }
   * Returns: { projects: DetectedProject[] }
   */
  router.post("/projects/detect", async (req, res) => {
    try {
      const { basePath } = req.body;

      // Default to home directory if no basePath provided
      const searchPath = basePath || process.env.HOME || process.env.USERPROFILE || ".";

      // Check search path exists (async to avoid blocking event loop)
      try {
        await access(searchPath);
      } catch {
        throw badRequest("Base path does not exist");
      }

      // Get list of existing projects to check for duplicates
      const existingProjects = await withCentralCore(
        async (central) => await central.listProjects(),
        (error) => {
          runtimeLogger.child("projects:detect").warn(
            `Failed to load existing projects during detection: ${error instanceof Error ? error.message : String(error)}`,
          );
          return [];
        },
      );

      const existingPaths = new Set(existingProjects.map((p: { path: string }) => p.path));

      // Scan for PostgreSQL-era project markers or openable legacy SQLite DBs.
      const detected: Array<{ path: string; suggestedName: string; existing: boolean }> = [];

      try {
        const entries = await readdir(searchPath, { withFileTypes: true });

        for (const entry of entries) {
          if (!entry.isDirectory()) continue;

          const dirPath = join(searchPath, entry.name);
          /*
           * FNXC:PostgresProjectDiscovery 2026-07-14-17:30:
           * Current projects advertise `.fusion/project.json`; an openable
           * `fusion.db` remains discoverable only as legacy migration input.
           */
          const fusionDir = join(dirPath, ".fusion");
          if (
            readProjectIdentity(fusionDir) !== null
            || isValidSqliteDatabaseFile(join(fusionDir, "fusion.db"))
          ) {
            detected.push({
              path: dirPath,
              suggestedName: entry.name,
              existing: existingPaths.has(dirPath),
            });
          }
        }
      } catch {
        // Ignore read errors
      }

      res.json({ projects: detected });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/projects/:id
   * Get a single project by ID.
   */
  router.get("/projects/:id", async (req, res) => {
    try {
      const project = await withCentralCore(async (central) => await central.getProject(req.params.id));

      if (!project) {
        throw notFound("Project not found");
      }

      res.json(project);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/projects/:id/path-mappings
   * List all per-node path mappings for a project.
   */
  router.get("/projects/:id/path-mappings", async (req, res) => {
    try {
      const mappings = await withCentralCore(async (central) => {
        return await central.listProjectNodePathMappingsForProject(req.params.id);
      });

      res.json(mappings);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("Project not found")) {
        throw notFound(message);
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/projects/:id/path-mappings/:nodeId
   * Get a single project-node path mapping.
   */
  router.get("/projects/:id/path-mappings/:nodeId", async (req, res) => {
    try {
      const mapping = await withCentralCore(async (central) => {
        return await central.getProjectNodePathMapping(req.params.id, req.params.nodeId);
      });

      if (!mapping) {
        throw notFound("Project-node path mapping not found");
      }

      res.json(mapping);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * PUT /api/projects/:id/path-mappings/:nodeId
   * Create or update a project-node path mapping.
   */
  router.put("/projects/:id/path-mappings/:nodeId", async (req, res) => {
    try {
      const { path } = req.body as { path?: unknown };
      if (typeof path !== "string" || !path.trim()) {
        throw badRequest("path is required and must be a non-empty string");
      }
      const normalizedPath = path.trim();
      if (normalizedPath.includes("\0")) {
        throw badRequest("path cannot contain null bytes");
      }
      if (!isAbsolute(normalizedPath)) {
        throw badRequest("path must be an absolute path");
      }

      const mapping = await withCentralCore(async (central) => {
        return await central.upsertProjectNodePathMapping({
          projectId: req.params.id,
          nodeId: req.params.nodeId,
          path: normalizedPath,
        });
      });

      res.json(mapping);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("Project not found") || message.includes("Node not found")) {
        throw notFound(message);
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * DELETE /api/projects/:id/path-mappings/:nodeId
   * Remove a project-node path mapping.
   */
  router.delete("/projects/:id/path-mappings/:nodeId", async (req, res) => {
    try {
      await withCentralCore(async (central) => {
        await central.removeProjectNodePathMapping({
          projectId: req.params.id,
          nodeId: req.params.nodeId,
        });
      });

      res.json({ success: true });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /*
  FNXC:WorkspaceRenameRoute 2026-12-17-14:50 (RUFU-590):
  The governed rename action's HTTP surface. The refusal ladder is the service's — the route only
  maps refusal codes to statuses and never re-decides one: input-shaped refusals answer 400, state
  conflicts (a live engine, a moving board, a cross-device tree, a registry collision) answer 409,
  and an unknown project answers 404. On a completed non-dry-run the cached project store — which
  is rooted at the RETIRED path — is evicted before the response, so the next read boots over the
  authoritative root instead of the ghost the rename just retired.
  */
  router.post("/projects/:id/rename-workspace", async (req, res) => {
    const projectId = req.params.id;
    try {
      const { newPath, dryRun, reconcileExistingRoot } = (req.body ?? {}) as {
        newPath?: unknown;
        dryRun?: unknown;
        reconcileExistingRoot?: unknown;
      };
      if (typeof newPath !== "string" || !newPath.trim()) {
        throw badRequest("newPath is required and must be a non-empty string");
      }
      const normalizedPath = newPath.trim();
      if (normalizedPath.includes("\0")) {
        throw badRequest("newPath cannot contain null bytes");
      }
      if (dryRun !== undefined && typeof dryRun !== "boolean") {
        throw badRequest("dryRun must be a boolean when provided");
      }
      if (reconcileExistingRoot !== undefined && typeof reconcileExistingRoot !== "boolean") {
        throw badRequest("reconcileExistingRoot must be a boolean when provided");
      }

      const project = await withCentralCore(async (central) => await central.getProject(projectId));
      if (!project) {
        throw notFound(`Project ${projectId} not found`);
      }

      // The store is the registry-rooted TaskStore: in move mode it reads the tree at its CURRENT
      // (old) location, which is exactly where the service's pointer rebase must run.
      const store = options?.engineManager?.getStore(projectId) ?? await getOrCreateProjectStore(projectId);
      const host: WorkspaceRenameStoreHost = {
        listTasks: (listOptions) => store.listTasks(listOptions),
        updateTaskAtomic: (id, updater) => store.updateTaskAtomic(id, updater as never),
        mergeWorkspaceWorktreeEntry: (id, repoRelPath, patch) => store.mergeWorkspaceWorktreeEntry(id, repoRelPath, patch as never),
        taskDir: (id) => store.taskDir(id),
        writeTaskJsonFile: (dir, task) => store.writeTaskJsonFile(dir, task),
        recordRunAuditEvent: (input) => store.recordRunAuditEvent(input as never),
      };

      const result = await withCentralCore(async (central) =>
        await renameWorkspaceRoot(central, {
          projectId,
          newPath: normalizedPath,
          dryRun: dryRun === true,
          reconcileExistingRoot: reconcileExistingRoot === true,
          store: host,
          // Liveness is re-probed at refusal time: a warm engine this registrar holds is live.
          probeEngine: async () => Boolean(options?.engineManager?.getEngine(projectId)),
          /*
          FNXC:WorkspaceRenameRoute 2026-12-17-15:25 (RUFU-590):
          The spec's second refusal gate: a board that is actively running agent tasks must not
          have its root moved underneath them. countRunningAgentTasks is the SAME counter the
          pause/resume sibling routes consult, so the two doors cannot disagree.
          */
          probeRunningAgentTasks: async () => countRunningAgentTasks(await store.listTasks()),
        }),
      );

      if (!result.dryRun) {
        // Evict the cached store rooted at the retired path BEFORE answering, so no later read
        // in this process serves the ghost. Best-effort: a failed eviction is reported by the
        // response, never hides the completed rename.
        try {
          await evictProjectStore(projectId);
        } catch (error) {
          runtimeLogger.child("rename-workspace").warn(
            `rename-workspace: completed for ${projectId} but the cached store eviction failed (${error instanceof Error ? error.message : String(error)}); a restart clears it`,
          );
        }
      }

      res.json(result);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      if (err instanceof WorkspaceRenameRefusedError) {
        const { code, details } = err.refusal;
        const status =
          code === "project-not-found"
            ? 404
            : code === "same-path"
              || code === "new-path-not-absolute"
              || code === "new-path-inside-old-path"
              || code === "new-path-missing"
              || code === "path-mismatch"
              ? 400
              : 409;
        throw new ApiError(status, err.message, { code, details }, err);
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * PATCH /api/projects/:id
   * Update a project.
   */
  router.patch("/projects/:id", async (req, res) => {
    try {
      const { name, status, isolationMode, nodeId, force } = req.body;

      const updates: Partial<import("@fusion/core").RegisteredProject> = {};
      if (name !== undefined) updates.name = name;
      if (status !== undefined) updates.status = status as import("@fusion/core").ProjectStatus;
      if (isolationMode !== undefined) updates.isolationMode = isolationMode as "in-process" | "child-process";

      const result = await withCentralCore(async (central) => {
        const existing = await central.getProject(req.params.id);
        if (!existing) {
          throw notFound("Project not found");
        }

        const transitionDeferred = false;
        const isolationChanged =
          isolationMode !== undefined && isolationMode !== existing.isolationMode;

        if (isolationChanged) {
          if (options?.hybridExecutor) {
            /*
            FNXC:HybridExecutorBoot 2026-09-26-03:10:
            RUFU-322: a live isolation transition is the one route that needs loaded project runtimes,
            and since the boot no longer awaits `HybridExecutor.initialize()` before HTTP listen, a
            transition can now arrive while runtimes are still loading. Wait for readiness under a
            bounded, injectable window (`hybridExecutorReadyWaitMs`) and answer honestly instead of
            running the transition against a half-built executor or hanging the request: `starting` is
            retryable, `failed` is not. Both refuse the write, so the stored isolationMode stays
            consistent with the live runtime (the same guarantee as `isolation_transition_unavailable`).
            When already initialized this resolves immediately and adds no latency to the common case.
            */
            const readiness = await resolveHybridExecutorReadiness(
              options.hybridExecutor,
              options?.hybridExecutorReadyWaitMs ?? DEFAULT_HYBRID_EXECUTOR_READY_WAIT_MS,
            );
            if (readiness !== "ready") {
              const code = readiness === "failed" ? "hybrid_executor_failed" : "hybrid_executor_starting";
              throw new ApiError(503, code, {
                error: code,
                message:
                  readiness === "failed"
                    ? "Live isolation mode transition is unavailable: HybridExecutor failed to load its project runtimes. Fix the reported startup error or restart the dashboard, then retry."
                    : "Live isolation mode transition is unavailable: HybridExecutor is still loading project runtimes. Retry shortly.",
                readyWaitMs: options?.hybridExecutorReadyWaitMs ?? DEFAULT_HYBRID_EXECUTOR_READY_WAIT_MS,
              });
            }
            const transition = await runIsolationTransition(
              options.hybridExecutor,
              req.params.id,
              isolationMode as "in-process" | "child-process",
              Boolean(force),
            );
            if (!transition.ok && transition.reason !== "noop") {
              /*
              FNXC:IsolationTransitionOutcomes 2026-11-18-05:42 (RUFU-729):
              Handling is now TOTAL over the executor's failure vocabulary. The pre-RUFU-729 shape was
              `if (!transition.ok && transition.reason === "active_tasks") throw …` followed UNCONDITIONALLY
              by `delete updates.isolationMode;`, so every other reason fell through to
              `central.updateProject(...)` and answered `200` with the OLD isolation mode in the body: a
              failed mode change was indistinguishable from a completed one, and the operator kept waiting
              for behavior that would never arrive. `noop` is the one non-success that is not a failure — the
              project already runs the requested mode — so it is the only arm still allowed through, and a
              reason this build cannot name still refuses rather than passing as success.

              Every refusal below reuses the envelope this route already used for
              `isolation_transition_unavailable`: the code is the `ApiError` message, the payload sits under
              `details`, and the actionable sentence is `details.message`. No new status codes and no new
              envelope keys beyond `reason` / `storedIsolationMode` / `detail`. Each sentence is true for its
              own arm: a refusal that persisted nothing says the mode was not applied; `restart_failed` says
              the stored mode IS the requested one while the live runtime may not be; an unrecognised reason
              refuses to claim which mode is live, because it genuinely does not know.
              */
              if (transition.reason === "active_tasks") {
                /*
                FNXC:IsolationTransitionBlockers 2026-10-15-06:40 (RUFU-328):
                The 409 body used to be only a count, so an operator staring at "3 active tasks" had no way
                to tell live work from a leaked in-memory binding — the reported incident sat refused for
                hours over two cards whose rows already read `failed`, and nothing on the dashboard named
                them. The ids ride through from the guard's durable read; when that read could not answer,
                the key is OMITTED rather than sent empty, because an empty list would claim the board
                proved nothing blocks while the transition was still refused. `activeTaskCount` remains in
                every shape, so any client reading only the count is unaffected.

                FNXC:RuntimeInFlightProvenance 2026-10-18-11:21 (RUFU-332):
                `inFlightUnproven` is the second thing the count could not say: the refusal came from a
                transport that cannot prove the project idle (a wedged child, an unreachable remote node),
                so `activeTaskCount` is a last-known number that may well be zero while work runs. A client
                that renders the count must branch on this flag, and a retry is only worth it once the
                transport is reachable again — not after moving cards, which was the dead end the reporter
                was left chasing. Omitted, never `false`, for a refusal that really did observe live work.
                */
                throw new ApiError(409, "active_tasks", {
                  error: "active_tasks",
                  activeTaskCount: transition.activeTaskCount ?? 0,
                  ...(transition.blockingTaskIds?.length
                    ? { blockingTaskIds: transition.blockingTaskIds }
                    : {}),
                  ...(transition.inFlightUnproven ? { inFlightUnproven: true } : {}),
                });
              }
              if (transition.reason === "project_not_found") {
                // Nothing was persisted for a project this route could not find; it is genuinely a 404.
                throw notFound("Project not found");
              }
              if (transition.reason === "restart_failed") {
                throw new ApiError(503, "isolation_transition_failed", {
                  error: "isolation_transition_failed",
                  reason: "restart_failed",
                  storedIsolationMode: transition.storedIsolationMode,
                  detail: transition.detail,
                  message:
                    `The stored isolation mode is now "${transition.storedIsolationMode}", but the project's live runtime did not complete its restart, so it may still be running under the previous mode. ` +
                    "Verify the project's runtime state, then retry the transition or restart the dashboard to reload its runtimes.",
                });
              }
              /*
              FNXC:IsolationTransitionOutcomes 2026-11-18-05:42 (RUFU-729):
              Unreachable for an executor built from `IsolationTransitionResult`, and still answered: the
              failure vocabulary crosses a package boundary as a runtime value, and the defect being removed
              here was precisely a caller that handled only the reasons it happened to know about.
              */
              throw new ApiError(503, "isolation_transition_failed", {
                error: "isolation_transition_failed",
                reason: String((transition as { reason?: unknown }).reason ?? "unknown"),
                message:
                  "The isolation mode transition failed for a reason this build does not recognise, so the stored isolation mode and the live runtime may disagree. " +
                  "Check the project's runtime state before retrying; the raw reason is reported as `details.reason`.",
              });
            }
            delete updates.isolationMode;
          } else {
            // No HybridExecutor handle in this route's options. Before RUFU-595 the behavior was to set
            // transitionDeferred=true and silently persist the new isolationMode while the live ProjectEngine
            // continued under the old isolation — confusing, and the active-tasks safety check was also
            // bypassed. So this branch throws and persists nothing. What it must NOT claim is that a restart
            // fixes it: on a host whose gate refuses the executor, `ProjectEngineManager` serves every project
            // and never consults isolationMode, so no restart can apply the mode.
            /*
            FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P1 (same class as the POST refusal):
            The shared refusal sentence asserts that the HOST cannot run a child-process runtime, and this branch
            was reached from the absence of one constructor argument. On `fn serve` / `fn daemon` — which build a
            live `HybridExecutor` but never hand it to `createServer` — that assertion is false in the process
            answering the request. The gate is therefore consulted for the wording, while the outcome is
            unchanged: the write stays refused and unpersisted either way, because a transition this process has
            no handle for cannot be made safe (the active-task guard lives on the executor). The code stays
            `isolation_transition_unavailable` for both shapes, so one cause keeps one vocabulary; only the
            sentence differs, and each says only what its own measurement proves.
            */
            const capability = await resolveIsolationHostCapability(central);
            throw new ApiError(503, "isolation_transition_unavailable", {
              error: "isolation_transition_unavailable",
              gateReason: capability.gateReason,
              /*
              FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
              The old sentence promised "Restart the dashboard to apply the new isolation mode", and that
              promise is false on this host and was measured false: with the column set to child-process, a
              restart, and `ps --ppid` on the daemon, no worker process appeared and no log line was written,
              because `ProjectEngineManager` never consults `isolationMode`. Say what is true instead: the mode
              cannot be applied here at all, and because this branch throws before `updateProject`, it is not
              persisted either.
              */
              message: capability.canHonor
                ?
                `Isolation mode "${isolationMode}" was not applied for project "${existing.name ?? req.params.id}": ` +
                `a live HybridExecutor runs on this host, but this process has no handle on it, so the project's ` +
                `runtime could not be restarted under the new mode and its active tasks could not be checked. ` +
                `Make the change from the process that owns that executor. The requested mode was not persisted.`
                : buildIsolationRefusalMessage({
                    projectLabel: existing.name ?? req.params.id,
                    requestedMode: isolationMode,
                    notPersisted: true,
                  }),
            });
          }
        }

        const project = await central.updateProject(req.params.id, updates);

        if (nodeId === undefined) {
          return { project, transitionDeferred };
        }
        if (nodeId === null) {
          return {
            project: await central.unassignProjectFromNode(req.params.id),
            transitionDeferred,
          };
        }
        if (typeof nodeId === "string" && nodeId.trim()) {
          return {
            project: await central.assignProjectToNode(req.params.id, nodeId.trim()),
            transitionDeferred,
          };
        }

        throw badRequest("nodeId must be a non-empty string or null");
      });

      res.json(result.transitionDeferred ? { ...result.project, transitionDeferred: true } : result.project);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const status = (err instanceof Error ? err.message : String(err)).includes("not found") ? 404 : 500;
      throw new ApiError(status, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * DELETE /api/projects/:id
   * Unregister a project.
   *
   * FNXC:ProjectLifecycle 2026-06-28-12:00:
   * Unregistering a project removes ONLY the central registry row (and its
   * cascade children: project_health, central_activity_log, path mappings).
   * Task data in project.tasks is NEVER deleted — the table has no FK to
   * central.projects, so tasks survive unregister and are immediately visible
   * when the project is re-added via ensureProjectForPath with the same
   * project ID. This is intentional: operators can remove and re-add projects
   * without data loss.
   *
   * The in-memory TaskStore cache is evicted so stale connections/watchers
   * don't linger after the project is removed from the dashboard.
   */
  router.delete("/projects/:id", async (req, res) => {
    try {
      await withCentralCore(async (central) => {
        await central.unregisterProject(req.params.id);
      });

      // Evict the in-memory store (closes watchers + connection pool) so the
      // dashboard doesn't hold stale resources for an unregistered project.
      // When the project is re-added, getOrCreateProjectStore will re-create it.
      await evictProjectStore(req.params.id);

      res.json({ success: true });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const status = (err instanceof Error ? err.message : String(err)).includes("not found") ? 404 : 500;
      throw new ApiError(status, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * GET /api/projects/:id/health
   * Get health metrics for a specific project.
   * Computes live task counts from the project-scoped task store to ensure
   * accurate stats for all projects, not just the default/first project.
   * Returns: ProjectHealth
   */
  router.get("/projects/:id/health", async (req, res) => {
    try {
      const health = await withCentralCore(async (central) => {
        const project = await central.getProject(req.params.id);
        if (!project) {
          throw notFound("Project not found");
        }

        // Use the project-scoped store resolver to get the correct store for
        // this project. This ensures we compute counts from the right project,
        // regardless of which project is the dashboard's default.
        const projectStore = await getOrCreateProjectStore(req.params.id);

        // Compute live task counts from the project-specific store
        const tasks = await projectStore.listTasks({ slim: true });
        /*
        FNXC:WorkflowLifecycleColumns 2026-07-31-08:10:
        Project-health "active tasks" is the negation of each card's OWN terminal lanes.

        CENSUS-INVISIBLE: a `Set` literal is a definition, not a comparison. On a renamed board it
        matched nothing, so project health reported **0 active tasks** beside an in-flight agent
        count that was still correct — the same silent-zero shape as the analytics tallies fixed in
        #2780. A zero next to a populated neighbour reads as "this project is idle", not as "this
        number is broken".

        Note the set also listed `triage`, a column U11 deleted, so one of its four entries had been
        dead on every board since that cutover.

        Resolved per card through one shared IR cache; a card whose workflow will not resolve keeps
        the legacy answer via `isTerminalColumnRole`'s own degraded mode.
        */
        /*
        FNXC:WorkflowResolutionReadAmplification 2026-11-29-22:30 (RUFU-588):
        ONE PASS FOR BOTH LOOPS, because this is a HEALTH ENDPOINT — the route a supervisor or monitoring
        poller hits repeatedly, and the two loops below each walked the entire project. Both shared an IR
        cache and neither had a selection cache, so one refresh of the health view issued up to two
        `task_workflow_selection` SELECTs per card and parked a suspended frame per card while it waited.
        On the board the heap was sampled from, that is the single most-repeated per-card resolution on the
        dashboard: a read whose cost scales with board size, on the route whose whole job is to answer fast.

        The per-card ANSWERS are deliberately left inconsistent with each other, because they were already:
        the active count asks its own workflow for its single `complete` lane and falls back to
        `isTerminalColumnRole`, while the completed count asks for EVERY column carrying the complete flag
        and falls back to the `done` literal. Reconciling those two is a behaviour change on a user-visible
        number and belongs to its own card; converting a read shape is not the moment to quietly redefine
        what "completed" means on a workflow that flags more than one column complete.
        */
        const resolutionPass = await createWorkflowResolutionPass(
          projectStore,
          tasks.map((task) => task.id),
        );
        const terminalByTaskId = new Map<string, boolean>();
        for (const t of tasks) {
          // The pass memoises a failed resolution as `undefined`, which is exactly what the `catch` below
          // used to produce, so the degraded route stays the legacy `isTerminalColumnRole` answer.
          const lanes = await resolutionPass.lanesFor(t.id);
          terminalByTaskId.set(
            t.id,
            lanes === undefined
              ? isTerminalColumnRole(undefined, t.column)
              : t.column === lanes.complete,
          );
        }
        const activeTaskCount = tasks.filter((t) => !terminalByTaskId.get(t.id)).length;
        /*
         * FNXC:GlobalConcurrencyControls 2026-06-26-23:46:
         * Project health In-Flight Agents is a live read-layer count, not persisted slot bookkeeping.
         * Include all shared top-level slot holders, including active in-review reviewer/merger/fix agents, so project-level health matches global concurrency without mutating stored health.
         */
        const inFlightAgentCount = countRunningAgentTasks(tasks);
        /*
        FNXC:WorkflowResolvedColumns 2026-07-31-00:40 (batch-core):
        Project-health "tasks completed" — landed work, resolved from each task's own workflow. Keyed
        on the literal pair, a board that renamed its complete lane reported 0 completed forever, so
        project health read as a project that had never finished anything.

        SHARED cache across the whole board, so this is one IR resolution per distinct WORKFLOW rather
        than per task: this iterates every task in the project and a per-task resolve would make a
        health read scale with board size.

        Every Complete column counts as landed. Done remains the fallback when the IR cannot be read or resolves empty, as v1-upgraded workflows carry no traits.
        */
        let totalTasksCompleted = 0;
        for (const t of tasks) {
          let landed: Set<string>;
          // `undefined` here means the resolution FAILED (a card with no selection resolves through the
          // project default and still answers with an IR), so it takes the same `done` fallback the `catch`
          // branch above has always taken.
          const ir = await resolutionPass.irFor(t.id);
          if (!ir) {
            landed = new Set(["done"]);
          } else {
            const lanes = columnsWithFlag(ir, "complete");
            landed = new Set(lanes.length > 0 ? lanes : ["done"]);
          }
          if (landed.has(t.column)) totalTasksCompleted += 1;
        }

        // Get central health metadata (if available) to preserve non-count fields
        const centralHealth = await central.getProjectHealth(req.params.id);

        // Build response: use central health as base if available, otherwise synthesize
        const healthBase = centralHealth ?? {
          projectId: req.params.id,
          status: project.status ?? "active",
          activeTaskCount: 0,
          inFlightAgentCount: 0,
          totalTasksCompleted: 0,
          totalTasksFailed: 0,
          updatedAt: new Date().toISOString(),
        };

        return {
          ...healthBase,
          activeTaskCount,
          inFlightAgentCount,
          totalTasksCompleted,
        };
      });

      res.json(health);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/projects/:id/config
   * Get project-specific configuration.
   * Returns: { maxConcurrent: number, rootDir: string }
   */
  router.get("/projects/:id/config", async (req, res) => {
    try {
      const project = await withCentralCore(async (central) => await central.getProject(req.params.id));

      if (!project) {
        throw notFound("Project not found");
      }

      /*
      FNXC:CapacityModel 2026-08-21-15:25:
      FN-9185 replaces this route's historical literal `2` with the target project's
      live settings blob. Registry metadata only establishes existence and rootDir.
      */
      const settings = await (await getOrCreateProjectStore(req.params.id)).getSettingsFast();
      const capacity = resolveEffectiveConcurrency(settings);
      res.json({
        maxConcurrent: capacity.maxConcurrent,
        maxWorktrees: capacity.worktreeLimit ?? settings.maxWorktrees,
        worktreeLimitEnabled: settings.worktreeLimitEnabled !== false,
        rootDir: project.path,
      });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/projects/:id/codebase-metrics
   * Compute bounded, local-only codebase context and apparent disk metrics.
   */
  router.get("/projects/:id/codebase-metrics", async (req, res) => {
    try {
      const metrics = await withCentralCore(async (central) => {
        const project = await central.getProject(req.params.id);
        if (!project) throw notFound("Project not found");
        return await computeCodebaseMetrics(project.path);
      });
      res.json(metrics);
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });

  /**
   * POST /api/projects/:id/runtime
   *
   * FNXC:ProjectRuntimeOff 2026-11-07-15:56:
   * The operator toggle for a project's RUNTIME UNLOAD switch (`settings.runtimeEnabled`), the
   * one control that actually stops the minute-long engine passes starving `/api/tasks/page`.
   * It is deliberately NOT `pause`/`resume`: those write `globalPause`/`enginePaused`, which the
   * scheduler consults only at the END of a pass, so the pass and all its DB reads keep running.
   *
   * Writing the setting is the whole contract: the persisted value is what a restart reads, and
   * `ProjectEngine`'s settings listener applies it to the live engine — disarming lanes, never
   * aborting a pass already in flight. Reads are untouched, so the board stays browsable.
   */
  router.post("/projects/:id/runtime", async (req, res) => {
    try {
      const projectId = req.params.id;
      const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
      if (typeof enabled !== "boolean") {
        throw badRequest("`enabled` must be a boolean");
      }

      const engine = options?.engineManager?.getEngine(projectId);
      const store = options?.engineManager?.getStore(projectId) ?? await getOrCreateProjectStore(projectId);
      const prior = (await store.getSettings()).runtimeEnabled !== false;
      await store.updateSettings({ runtimeEnabled: enabled });
      /*
      FNXC:ProjectRuntimeOff 2026-11-07-17:41 (RUFU-871):
      The switch is now authored from two operator surfaces: the footer engine menu of the open
      project, and the project card of a turned-off project in the projects list. Any declared
      surface is a human clicking something; only an undeclared call is a bare API client.
      */
      // In-process immediacy: a running engine applies the switch without waiting for its own
      // settings event, and re-applying the current value changes nothing.
      if (engine) await engine.applyRuntimeGate(enabled);

      // One row per operator switch, ids and fixed values only — never prose. Best-effort through
      // the bounded core seam: telemetry cannot fail the switch it reports.
      void emitBoundedRunAudit(store, {
        agentId: "dashboard",
        runId: `project-runtime-toggle:${projectId}:${Date.now()}`,
        domain: "database",
        mutationType: "project:runtime-toggled",
        target: projectId,
        metadata: {
          projectId,
          priorRuntimeEnabled: prior,
          runtimeEnabled: enabled,
          source: req.get("x-fusion-surface") ? "operator-ui" : "operator-api",
        },
      });

      res.json({ projectId, runtimeEnabled: enabled, priorRuntimeEnabled: prior });
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });

  /**
   * POST /api/projects/:id/pause
   * Pause a project.
   */
  router.post("/projects/:id/pause", async (req, res) => {
    try {
      const projectId = req.params.id;

      // Use engineManager if available (production mode)
      if (options?.engineManager) {
        await options.engineManager.pauseProject(projectId);
      } else {
        // Fallback: update CentralCore directly (dev mode)
        await withCentralCore(async (central) => {
          await central.updateProject(projectId, { status: "paused" });
          await central.updateProjectHealth(projectId, { status: "paused" });
        });
      }

      // Fetch and return the updated project
      const project = await withCentralCore(async (central) => await central.getProject(projectId));

      if (!project) {
        throw new ApiError(404, `Project ${projectId} not found`);
      }

      res.json(project);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const status = (err instanceof Error ? err.message : String(err)).includes("not found") ? 404 : 500;
      throw new ApiError(status, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * POST /api/projects/:id/resume
   * Resume a paused project.
   */
  router.post("/projects/:id/resume", async (req, res) => {
    try {
      const projectId = req.params.id;

      // Use engineManager if available (production mode)
      if (options?.engineManager) {
        await options.engineManager.resumeProject(projectId);
      } else {
        // Fallback: update CentralCore directly (dev mode)
        await withCentralCore(async (central) => {
          await central.updateProject(projectId, { status: "active" });
          await central.updateProjectHealth(projectId, { status: "active" });
        });
      }

      // Fetch and return the updated project
      const project = await withCentralCore(async (central) => await central.getProject(projectId));

      if (!project) {
        throw new ApiError(404, `Project ${projectId} not found`);
      }

      res.json(project);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const status = (err instanceof Error ? err.message : String(err)).includes("not found") ? 404 : 500;
      throw new ApiError(status, err instanceof Error ? err.message : String(err));
    }
  });
};
