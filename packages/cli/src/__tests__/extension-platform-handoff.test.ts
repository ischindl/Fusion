/*
FNXC:PlatformHandoff 2026-12-10-18:10 (RUFU-227):
The pi-extension lane of the platform-defect creation path, driven through the extension's REAL
registered fn_task_create tool (its own hand-rolled parameter object and execute — the engine
factory's wiring does not reach this surface). In-memory fakes only (no real Postgres), mirroring
the engine-factory test's fake shapes:

- empty setting       => refusal `platform-handoff-unconfigured`, one local card, zero cross-project writes;
- set setting         => handoff result shape (target card, park note) + the source parked with the
                         platform-handoff reason;
- resolver unresolvable => named refusal (`platform-handoff-unsupported-lane`), no unhandled rejection,
                       and no store boot for the target;
- the deny principal guard is untouched: a task-execution caller is still refused the tool itself.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CentralCore, TaskStore } from "@fusion/core";
import {
  PLATFORM_HANDOFF_PAUSE_REASON,
  installPlatformTargetResolver,
  __clearPlatformTargetResolverForTests,
  __clearFusionSessionIdentityRegistryForTests,
  registerFusionSessionIdentity,
} from "@fusion/core";
import {
  __resetPlatformHandoffResolverStateForTests,
  __setPlatformHandoffCentralCoreForTests,
} from "@fusion/engine";
import { createMockApi, registerExtension, requireTool, type ToolResult } from "./pg-extension-harness.js";
import { __setCachedStoreForTesting, closeCachedStores } from "../extension.js";

const SRC = "project-src";
const TGT = "project-tgt";
const DESCRIPTION = "Fusion CLI extension reports a local workaround for a platform defect.";

function fakeSourceStore(settings: Record<string, unknown> = {}) {
  const pauseCalls: Array<{ id: string; paused: boolean; agentOptions?: Record<string, unknown> }> = [];
  const updates: Array<Record<string, unknown>> = [];
  const createTaskCalls: Array<Record<string, unknown>> = [];
  const sourceCard = {
    id: "SRC-1",
    title: "Extension workaround for a Fusion defect",
    description: DESCRIPTION,
    dependencies: [],
    sourceMetadata: {},
    column: "todo",
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const store = {
    isBackendMode: () => false,
    getSettings: vi.fn(async () => ({ autoSummarizeTitles: false })),
    getGlobalSettings: vi.fn(async () => ({})),
    // Called synchronously by the CLI's tracking resolution, so it must return the store, not a promise.
    getGlobalSettingsStore: vi.fn(() => ({ getSettings: vi.fn(async () => settings) })),
    getAsyncLayer: vi.fn(() => undefined),
    getDatabase: vi.fn(() => undefined),
    getRootDir: vi.fn(() => "/project"),
    getProjectId: vi.fn(() => SRC),
    getMissionStore: vi.fn(() => ({
      getFeature: vi.fn(async () => null),
      getFeatureByTaskId: vi.fn(async () => null),
      getSlice: vi.fn(async () => null),
      getMilestone: vi.fn(async () => null),
      getMission: vi.fn(async () => null),
    })),
    getDefaultWorkflowId: vi.fn(async () => undefined),
    getWorkflowDefinition: vi.fn(async () => undefined),
    resolveOriginWorkflowOverrideId: vi.fn(async () => undefined),
    searchTasks: vi.fn(async () => []),
    findRecentTasksBySourceParentTaskId: vi.fn(async () => []),
    findRecentTasksByContentFingerprint: vi.fn(async () => []),
    getTask: vi.fn(async () => null),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    addAttachment: vi.fn(async () => undefined),
    getAttachment: vi.fn(async () => {
      throw new Error("no attachment bytes");
    }),
    updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      updates.push(patch);
      return undefined;
    }),
    createTask: vi.fn(async (input: Record<string, unknown>) => {
      createTaskCalls.push(input);
      return sourceCard;
    }),
    pauseTask: vi.fn(async (id: string, paused: boolean, _runContext?: unknown, agentOptions?: Record<string, unknown>) => {
      pauseCalls.push({ id, paused, agentOptions });
      return undefined;
    }),
  };
  return { store: store as unknown as TaskStore, pauseCalls, updates, createTaskCalls };
}

function fakeCentral(projectIds: Array<{ id: string; name: string }>): CentralCore {
  return { listProjects: async () => projectIds } as unknown as CentralCore;
}

function textOf(result: ToolResult): string {
  return result.content.map((part) => part.text ?? "").join("\n");
}

/**
 * Registers the extension against a mock pi API with `store` injected for a fresh project root,
 * then calls the registered fn_task_create with the pi call shape.
 *
 * `afterRegister` runs AFTER registration on purpose: `kbExtension` installs the engine's cached
 * target-store resolver at its composition root, so a test-resolver injection must be placed after
 * that install to be the resolver the tool call observes.
 */
async function runCreate(
  store: TaskStore,
  params: Record<string, unknown>,
  afterRegister?: () => void,
): Promise<ToolResult> {
  const root = await mkdtemp(join(tmpdir(), "rufu227-ext-"));
  await mkdir(join(root, ".fusion"), { recursive: true });
  __setCachedStoreForTesting(root, store);
  try {
    const api = createMockApi();
    registerExtension(api);
    afterRegister?.();
    const tool = requireTool(api, "fn_task_create");
    return await tool.execute("call", params, undefined, undefined, { cwd: root });
  } finally {
    await closeCachedStores();
    await rm(root, { recursive: true, force: true });
  }
}

describe("RUFU-227 platform-defect handoff on the pi extension fn_task_create", () => {
  beforeEach(() => {
    __clearPlatformTargetResolverForTests();
    __resetPlatformHandoffResolverStateForTests();
  });
  afterEach(async () => {
    __clearPlatformTargetResolverForTests();
    __resetPlatformHandoffResolverStateForTests();
    await closeCachedStores();
  });

  it("refuses with platform-handoff-unconfigured and zero cross-project writes when the setting is empty", async () => {
    const source = fakeSourceStore({});
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));

    const result = await runCreate(source.store, { description: DESCRIPTION, platformDefect: true });

    expect(source.createTaskCalls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("platform-handoff-unconfigured");
    expect(textOf(result)).toContain("no cross-project copy was made");
    expect(source.pauseCalls).toHaveLength(0);
    expect(result.details.platformHandoff).toMatchObject({ status: "refused", refusalCode: "platform-handoff-unconfigured" });
  });

  it("reports the handoff result shape and parks the source when the setting is set", async () => {
    const source = fakeSourceStore({ platformProjectId: TGT });
    const targetCard = { id: "PLT-1", column: "todo" };
    const resolveTargetStore = vi.fn(async () => ({
      getAsyncLayer: () => null,
      getRootDir: () => "/fake-target-root",
      createTask: vi.fn(async () => targetCard),
      addAttachment: vi.fn(async () => undefined),
      getAttachment: vi.fn(async () => {
        throw new Error("no attachment bytes");
      }),
      recordRunAuditEvent: vi.fn(async () => undefined),
      getTask: vi.fn(async () => targetCard),
    }));
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));

    const result = await runCreate(
      source.store,
      { description: DESCRIPTION, platformDefect: true },
      () => installPlatformTargetResolver({ resolveTargetStore }),
    );

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("PLT-1");
    expect(textOf(result)).toContain("Fusion Platform");
    expect(source.pauseCalls).toHaveLength(1);
    expect(source.pauseCalls[0].paused).toBe(true);
    expect(source.pauseCalls[0].agentOptions?.pausedReason).toBe(PLATFORM_HANDOFF_PAUSE_REASON);
    expect(result.details.taskId).toBe("SRC-1");
    expect(result.details.platformHandoff).toMatchObject({ status: "completed", targetTaskId: "PLT-1" });
  });

  it("refuses with a named code and no unhandled rejection when the resolver cannot boot the target store", async () => {
    const source = fakeSourceStore({ platformProjectId: TGT });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));

    // A resolver whose boot failed returns null: the lane refuses by the named code instead of
    // laundering a transport failure into a success (FN-7956 class: never boot per call, never hang).
    const resolveTargetStore = vi.fn(async () => null);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const result = await runCreate(
        source.store,
        { description: DESCRIPTION, platformDefect: true },
        () => installPlatformTargetResolver({ resolveTargetStore }),
      );
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("target-unresolvable");
      expect(source.pauseCalls).toHaveLength(0);
      // Give any stray rejection a turn to surface before asserting none did.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("keeps denyTaskCreationForTaskExecutionPrincipal untouched: an execution principal never reaches the flag", async () => {
    const source = fakeSourceStore({ platformProjectId: TGT });
    const root = await mkdtemp(join(tmpdir(), "rufu227-ext-deny-"));
    await mkdir(join(root, ".fusion"), { recursive: true });
    __setCachedStoreForTesting(root, source.store);
    const dispose = registerFusionSessionIdentity(root, {
      agentId: "workflow-executor",
      taskId: "RUN-1",
      taskExecutionSession: true,
    });
    try {
      const api = createMockApi();
      registerExtension(api);
      const tool = requireTool(api, "fn_task_create");
      const result = await tool.execute(
        "call",
        { description: DESCRIPTION, platformDefect: true },
        undefined,
        undefined,
        { cwd: root },
      );
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({ rule: "task-execution-cannot-create-tasks" });
      expect(source.createTaskCalls).toHaveLength(0);
      expect(source.pauseCalls).toHaveLength(0);
    } finally {
      dispose();
      await closeCachedStores();
      await rm(root, { recursive: true, force: true });
    }
  });
});