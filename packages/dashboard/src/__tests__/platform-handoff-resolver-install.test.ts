import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { CentralCore, TaskStore } from "@fusion/core";
import {
  PLATFORM_HANDOFF_PAUSE_REASON,
  __clearPlatformTargetResolverForTests,
  handoffProposalClaimId,
  installPlatformTargetResolver,
} from "@fusion/core";
import {
  createTaskCreateTool,
  __resetPlatformHandoffResolverStateForTests,
  __setPlatformHandoffCentralCoreForTests,
} from "@fusion/engine";

/*
FNXC:PlatformHandoff 2026-12-11-00:00 (RUFU-227):
The dashboard chat lane registers the SAME engine task-creation factory the heartbeat lane uses
(`createTaskCreateTool(taskStore, { sourceType: "api" }, { rootDir })` in packages/dashboard/src/chat.ts),
so its platform-defect branch is only reachable when a composition root installed the cached
target-store resolver at process start. This test drives the factory exactly the way chat.ts does
(sourceType "api") and proves the three dashboard-relevant outcomes through the ambient capability:
empty setting refuses with zero cross-project writes; an installed resolver files the card through
the single RUFU-203 machinery and parks the source; an uninstalled lane refuses with the named
unsupported-lane code instead of booting a store (FN-7956 hang class).

In-memory fakes only (no real Postgres); the fake shapes mirror the engine/core service tests.
*/

const SRC = "project-src";
const TGT = "project-tgt";
const DESCRIPTION = "Dashboard shows a stale board after a merge when opened in a second project.";

function fakeSourceStore(settings: Record<string, unknown>) {
  const updates: Array<Record<string, unknown>> = [];
  const pauseCalls: Array<{ id: string; paused: boolean; agentOptions?: Record<string, unknown> }> = [];
  const createTaskCalls: Array<Record<string, unknown>> = [];
  const sourceCard = {
    id: "SRC-9",
    title: "Dashboard shows a stale board",
    description: DESCRIPTION,
    dependencies: [],
    sourceMetadata: {},
    column: "triage",
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const store = {
    isBackendMode: () => false,
    on: vi.fn(),
    getSettings: vi.fn(async () => ({ autoSummarizeTitles: false })),
    getDefaultWorkflowId: vi.fn(async () => undefined),
    getWorkflowDefinition: vi.fn(async () => undefined),
    getRootDir: vi.fn(() => "/project"),
    getProjectId: vi.fn(() => SRC),
    getGlobalSettingsStore: () => ({ getSettings: async () => settings }),
    getMissionStore: vi.fn(() => ({
      getFeature: vi.fn(async () => null),
      getSlice: vi.fn(async () => null),
      getMilestone: vi.fn(async () => null),
      getMission: vi.fn(async () => null),
      getFeatureByTaskId: vi.fn(async () => null),
    })),
    searchTasks: vi.fn(async () => []),
    findRecentTasksBySourceParentTaskId: vi.fn(async () => []),
    findRecentTasksByContentFingerprint: vi.fn(async () => []),
    createTask: vi.fn(async (input: Record<string, unknown>) => {
      createTaskCalls.push(input);
      return sourceCard;
    }),
    updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      updates.push(patch);
      return undefined;
    }),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    addAttachment: vi.fn(async () => undefined),
    getAttachment: vi.fn(async () => {
      throw new Error("no attachment bytes");
    }),
    taskDir: () => "/nonexistent-rufu227-taskdir",
    getTask: vi.fn(async () => null),
    pauseTask: vi.fn(async (id: string, paused: boolean, _runContext?: unknown, agentOptions?: Record<string, unknown>) => {
      pauseCalls.push({ id, paused, agentOptions });
      return undefined;
    }),
  };
  return { store: store as unknown as TaskStore, updates, pauseCalls, createTaskCalls };
}

function fakeTargetStore() {
  const targetCard = {
    id: "PLT-7",
    title: "Dashboard shows a stale board",
    description: DESCRIPTION,
    dependencies: [],
    sourceMetadata: {},
    column: "triage",
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const createTaskCalls: Array<Record<string, unknown>> = [];
  const store = {
    getAsyncLayer: () => null,
    getRootDir: () => "/fake-target-root",
    createTask: vi.fn(async (input: Record<string, unknown>) => {
      createTaskCalls.push(input);
      return targetCard;
    }),
    addAttachment: vi.fn(async () => undefined),
    getAttachment: vi.fn(async () => {
      throw new Error("no attachment bytes");
    }),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getTask: vi.fn(async () => targetCard),
  };
  return { store: store as unknown as TaskStore, createTaskCalls };
}

function fakeCentral(projectIds: Array<{ id: string; name: string }>): CentralCore {
  return { listProjects: async () => projectIds } as unknown as CentralCore;
}

function text(result: { content?: Array<{ type: string; text?: string }> }): string {
  const first = result?.content?.[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

/** The chat lane's exact factory registration shape (packages/dashboard/src/chat.ts). */
function chatLaneTool(store: TaskStore) {
  return createTaskCreateTool(store, { sourceType: "api" }, { rootDir: "/project" });
}

describe("RUFU-227 dashboard chat lane reaches the platform handoff through the installed resolver", () => {
  beforeEach(() => {
    __clearPlatformTargetResolverForTests();
    __resetPlatformHandoffResolverStateForTests();
  });
  afterEach(() => {
    __clearPlatformTargetResolverForTests();
    __resetPlatformHandoffResolverStateForTests();
  });

  it("refuses with platform-handoff-unconfigured and zero cross-project writes when the setting is empty", async () => {
    const source = fakeSourceStore({});
    const tool = chatLaneTool(source.store);

    const result = await tool.execute("run-1", { description: DESCRIPTION, platformDefect: true });

    expect(source.createTaskCalls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("platform-handoff-unconfigured");
    expect(source.pauseCalls).toHaveLength(0);
  });

  it("files the card through the installed resolver capability and parks the source additively", async () => {
    const source = fakeSourceStore({ platformProjectId: TGT });
    const target = fakeTargetStore();
    const resolveTargetStore = vi.fn(async () => target.store);
    installPlatformTargetResolver({ resolveTargetStore });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));

    const tool = chatLaneTool(source.store);
    const result = await tool.execute("run-1", { description: DESCRIPTION, platformDefect: true });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("PLT-7");
    // The copy went through the target's own createTask with the shared claim id — no second path.
    expect(target.createTaskCalls).toHaveLength(1);
    expect(target.createTaskCalls[0].proposalClaimId).toBe(handoffProposalClaimId(SRC, "SRC-9", TGT));
    // The source park is additive: paused, never a column move, never done.
    expect(source.pauseCalls).toHaveLength(1);
    expect(source.pauseCalls[0].agentOptions?.pausedReason).toBe(PLATFORM_HANDOFF_PAUSE_REASON);
    const parked = source.pauseCalls[0];
    expect(parked.paused).toBe(true);
  });

  it("refuses with platform-handoff-unsupported-lane when no composition root installed a resolver", async () => {
    const source = fakeSourceStore({ platformProjectId: TGT });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));

    const tool = chatLaneTool(source.store);
    const result = await tool.execute("run-1", { description: DESCRIPTION, platformDefect: true });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("platform-handoff-unsupported-lane");
    expect(source.pauseCalls).toHaveLength(0);
  });
});