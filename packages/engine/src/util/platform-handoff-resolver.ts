/*
FNXC:PlatformHandoff 2026-12-10-16:51 (RUFU-227):
The engine-side target-store capability for the platform-defect handoff, plus the shared
wiring helper every creation surface (tool factory, planner tool, pi extension) calls.

Why a resolver and not a per-call boot: FN-7956 made a fresh Postgres-backed TaskStore inside a
tool call a hang class. Each composition root installs ONE cached, in-flight-deduped resolver at
process start through the core ambient seam (`installPlatformTargetResolver`); a lane without an
installed resolver refuses with `platform-handoff-unsupported-lane` instead of booting. The boot
discipline mirrors the extension's bounded/coalesced/cooldown pattern and the dashboard's
project-store-resolver cache: per-project promise cache, single-flight in-flight dedupe, a bounded
boot timeout, and a failure cooldown so a wedged database is not re-probed per tool call.

The wiring helper resolves the SOURCE project identity explicitly from the passed store
(RUFU-203 Step 7 lesson: never the daemon's launch project) and carries it into
`handOffTaskToPlatformProject` — the single core copy path. The destination is never a parameter
here either: it comes only from the operator's global `platformProjectId` setting.
*/
import * as fusionCore from "@fusion/core";
import type { CentralCore, PlatformHandoffResult, Task, TaskStore } from "@fusion/core";
import { handOffTaskToPlatformProject } from "@fusion/core";

/** Bounded boot: a hung target-store boot must not park the tool call forever. */
const PLATFORM_TARGET_BOOT_TIMEOUT_MS = 90_000;
/** A failed target-store boot is not re-probed inside this window (one refusal per window). */
const PLATFORM_TARGET_BOOT_FAILURE_COOLDOWN_MS = 30_000;

const targetStoreCache = new Map<string, Promise<TaskStore>>();
const targetStoreBootFailures = new Map<string, number>();
let sharedCentralCore: CentralCore | null = null;

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolvePromise(value); },
      (error) => { clearTimeout(timer); rejectPromise(error); },
    );
  });
}

async function bootPlatformTargetStore(projectId: string): Promise<TaskStore> {
  /*
  FNXC:PlatformHandoff 2026-12-10-16:51 (RUFU-227):
  Dynamic import on purpose: `createTaskStoreForBackend` / `buildConsumerId` are not on the
  reduced engine-core gate barrel (packages/core/src/index.gate.ts), and the boot happens at
  most once per project — the import cost is paid once, never per tool call.
  */
  const { createTaskStoreForBackend, buildConsumerId } = await import("@fusion/core");
  const backendBoot = await raceWithTimeout(
    createTaskStoreForBackend({
      projectId,
      consumerId: buildConsumerId("engine", "platform-handoff"),
    }),
    PLATFORM_TARGET_BOOT_TIMEOUT_MS,
    "platform target TaskStore boot",
  );
  return backendBoot.taskStore;
}

/**
 * The engine's `PlatformTargetResolver`: one cached store per target project id, single-flight
 * dedupe for concurrent callers, bounded boot, and a failure cooldown. Returns `null` only when
 * the boot failed (registry membership is checked upstream by the core service, so null is a
 * boot/transport failure, never a silent miss).
 */
export function createEnginePlatformTargetResolver(): fusionCore.PlatformTargetResolver {
  return {
    async resolveTargetStore(projectId: string): Promise<TaskStore | null> {
      const cached = targetStoreCache.get(projectId);
      if (cached) {
        try {
          return await cached;
        } catch {
          // A failed in-flight promise is removed by its own .catch below; defensive only.
          return null;
        }
      }
      const cooldownUntil = targetStoreBootFailures.get(projectId);
      if (cooldownUntil !== undefined && Date.now() < cooldownUntil) {
        return null;
      }
      const boot = bootPlatformTargetStore(projectId).catch((error: unknown) => {
        // The failed boot leaves no cache entry, so the next call re-probes after the cooldown.
        targetStoreCache.delete(projectId);
        targetStoreBootFailures.set(projectId, Date.now() + PLATFORM_TARGET_BOOT_FAILURE_COOLDOWN_MS);
        throw error;
      });
      targetStoreCache.set(projectId, boot);
      try {
        return await boot;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Install the engine platform-handoff resolver at a composition root. Idempotent: installing
 * replaces the process-global resolver with an equivalently-cached engine resolver, so multiple
 * roots (InProcessRuntime.start, the dashboard command, the pi extension) converge on one
 * cached resolver rather than fighting over ownership.
 */
export function installEnginePlatformTargetResolver(): void {
  fusionCore.installPlatformTargetResolver(createEnginePlatformTargetResolver());
}

/**
 * Test-only: drop every resolver-side cache and the shared registry handle so isolated vitest
 * workers never observe another test's boot state. Mirrors the core
 * `__clearPlatformTargetResolverForTests()` precedent.
 */
export function __resetPlatformHandoffResolverStateForTests(): void {
  targetStoreCache.clear();
  targetStoreBootFailures.clear();
  sharedCentralCore = null;
}

/**
 * Test-only: inject (or clear with null) the shared registry handle used for the source-name
 * lookup, so a lane test can drive the real service flow against a fake registry instead of a
 * real database.
 */
export function __setPlatformHandoffCentralCoreForTests(central: CentralCore | null): void {
  sharedCentralCore = central;
}

/**
 * Lazy shared CentralCore for the source-name registry read. One instance per process, mirroring
 * the "one cached CentralCore" decision — a scoped read per handoff would open and close a
 * registry connection for a name lookup.
 */
async function getSharedCentralCore(): Promise<CentralCore | null> {
  if (sharedCentralCore) return sharedCentralCore;
  try {
    const central = new fusionCore.CentralCore();
    await central.init();
    sharedCentralCore = central;
    return central;
  } catch {
    return null;
  }
}

export interface PlatformDefectHandoffInput {
  /** The SOURCE project's store — the store the just-created card belongs to. */
  sourceStore: TaskStore;
  /** The freshly created source card. */
  sourceTask: Task;
  /** Audit attribution for every run-audit row this path writes. */
  auditAgentId: string;
  warn?: (message: string) => void;
}

/**
 * The wiring helper every `platformDefect` creation surface calls after its local create:
 * resolve the source project identity from the source store itself, then delegate to the core
 * service. A store with no bound project id cannot name the handoff origin — that refusal is
 * named here (mirroring the GUI route's origin conflict) and never laundered into a success.
 */
export async function runPlatformDefectHandoff(
  input: PlatformDefectHandoffInput,
): Promise<PlatformHandoffResult | { status: "refused"; refusalCode: string; refusalDetail?: string }> {
  const sourceProjectId = input.sourceStore.getProjectId();
  if (!sourceProjectId) {
    return {
      status: "refused",
      refusalCode: "source-project-unscoped",
      refusalDetail: "source project is not registered — cannot name the platform-handoff origin",
    };
  }
  // Resolve the source project's registry name (fallback: the id), exactly like the GUI route.
  // A registry read failure degrades to the id fallback — the origin ID is what gates privilege.
  let sourceProjectName = sourceProjectId;
  try {
    const central = await getSharedCentralCore();
    if (central) {
      const projects = await central.listProjects();
      sourceProjectName = projects.find((project) => project.id === sourceProjectId)?.name ?? sourceProjectId;
    }
  } catch {
    // Keep the id fallback; the core service re-checks the registry for the TARGET.
  }
  return handOffTaskToPlatformProject({
    sourceStore: input.sourceStore,
    sourceProjectId,
    sourceProjectName,
    sourceTask: input.sourceTask,
    auditAgentId: input.auditAgentId,
    centralCore: sharedCentralCore ?? undefined,
    warn: input.warn,
  });
}