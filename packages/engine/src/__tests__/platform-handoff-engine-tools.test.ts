import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TaskStore, CentralCore } from "@fusion/core";
import {
  PLATFORM_HANDOFF_PAUSE_REASON,
  TRANSFERRED_TO_METADATA_KEY,
  handoffProposalClaimId,
  installPlatformTargetResolver,
  __clearPlatformTargetResolverForTests,
} from "@fusion/core";
import { createTaskCreateTool, isAgentTaskCreateToolAvailable } from "../agent-tools.js";
import {
  __resetPlatformHandoffResolverStateForTests,
  __setPlatformHandoffCentralCoreForTests,
} from "../util/platform-handoff-resolver.js";

/*
FNXC:PlatformHandoff 2026-12-10-16:51 (RUFU-227):
The engine factory lane of the platform-defect creation path, driven through the real
`createTaskCreateTool` execute (not a mock of the branch): an empty `platformProjectId` setting
refuses with the named code and performs zero cross-project writes; a set setting files the card
into the configured project through the single RUFU-203 machinery (one target create with the
shared claim id, bidirectional pointers, source parked with the platform-handoff reason); a
repeat call replays onto the canonical target instead of duplicating; and the structural lane
rules stay untouched — `isAgentTaskCreateToolAvailable` still withholds the tool from
task-execution sessions unconditionally, and an ephemeral Deny policy still refuses creation
even with `platformDefect: true`.

In-memory fakes only (no real Postgres), mirroring the core service test's fake shapes.
*/

const SRC = "project-src";
const TGT = "project-tgt";
const DESCRIPTION = "Fusion engine hangs when the board boots with a corrupt store.";

function fakeSourceStore(options: {
  settings?: Record<string, unknown>;
  settingsForGetSettings?: Record<string, unknown>;
} = {}) {
  const updates: Array<Record<string, unknown>> = [];
  const pauseCalls: Array<{ id: string; paused: boolean; agentOptions?: Record<string, unknown> }> = [];
  const createTaskCalls: Array<Record<string, unknown>> = [];
  const sourceCard = {
    id: "SRC-1",
    title: "Fusion engine hangs on boot",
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
    getSettings: vi.fn(async () => options.settingsForGetSettings ?? { autoSummarizeTitles: false }),
    getDefaultWorkflowId: vi.fn(async () => undefined),
    getWorkflowDefinition: vi.fn(async () => undefined),
    getRootDir: vi.fn(() => "/project"),
    getProjectId: vi.fn(() => SRC),
    getGlobalSettingsStore: () => ({
      getSettings: async () => options.settings ?? {},
    }),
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
  return { store: store as unknown as TaskStore, updates, pauseCalls, createTaskCalls, sourceCard };
}

/** Target-side fake: its own createTask with the shared proposalClaimId claim/replay behavior. */
function fakeTargetStore() {
  const targetCard = {
    id: "PLT-1",
    title: "Fusion engine hangs on boot",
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
  const claims = new Map<string, typeof targetCard>();
  const createTaskCalls: Array<Record<string, unknown>> = [];
  const store = {
    getAsyncLayer: () => null,
    getRootDir: () => "/fake-target-root",
    createTask: vi.fn(async (input: Record<string, unknown>, opts?: { onProposalClaimConflict?: () => void }) => {
      createTaskCalls.push(input);
      const claimId = typeof input.proposalClaimId === "string" ? input.proposalClaimId : undefined;
      if (claimId && claims.has(claimId)) {
        opts?.onProposalClaimConflict?.();
        return claims.get(claimId);
      }
      if (claimId) claims.set(claimId, targetCard);
      return targetCard;
    }),
    addAttachment: vi.fn(async () => undefined),
    getAttachment: vi.fn(async () => {
      throw new Error("no attachment bytes");
    }),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getTask: vi.fn(async () => targetCard),
  };
  return { store: store as unknown as TaskStore, createTaskCalls, targetCard };
}

function fakeCentral(projectIds: Array<{ id: string; name: string }>): CentralCore {
  return { listProjects: async () => projectIds } as unknown as CentralCore;
}

function text(result: { content?: Array<{ type: string; text?: string }> }): string {
  const first = result?.content?.[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

const CREATE_PARAMS_BASE = { description: DESCRIPTION };

describe("RUFU-227 platform-defect handoff on the engine tool factory", () => {
  beforeEach(() => {
    __clearPlatformTargetResolverForTests();
    __resetPlatformHandoffResolverStateForTests();
  });
  afterEach(() => {
    __clearPlatformTargetResolverForTests();
    __resetPlatformHandoffResolverStateForTests();
  });

  it("refuses with platform-handoff-unconfigured and zero cross-project writes when the setting is empty", async () => {
    const source = fakeSourceStore({ settings: {} });
    const tool = createTaskCreateTool(source.store, { sourceType: "agent_heartbeat", sourceAgentId: "agent-1" });

    const result = await tool.execute("run-1", { ...CREATE_PARAMS_BASE, platformDefect: true });

    // The local card exists, but the handoff refused with the named code and nothing crossed over.
    expect(source.createTaskCalls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("platform-handoff-unconfigured");
    expect(text(result)).toContain("no cross-project copy was made");
    expect(source.pauseCalls).toHaveLength(0);
    expect((result.details as { platformHandoff?: { refusalCode?: string } }).platformHandoff?.refusalCode)
      .toBe("platform-handoff-unconfigured");
  });

  it("files the card into the configured platform project, parks the source, and stamps both pointers", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT } });
    const target = fakeTargetStore();
    const resolveTargetStore = vi.fn(async () => target.store);
    installPlatformTargetResolver({ resolveTargetStore });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));

    const tool = createTaskCreateTool(source.store, { sourceType: "agent_heartbeat", sourceAgentId: "agent-1" });
    const result = await tool.execute("run-1", { ...CREATE_PARAMS_BASE, platformDefect: true });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("PLT-1");
    expect(text(result)).toContain("Fusion Platform");
    expect(text(result)).toContain("platform-handoff");

    // The target card went through the target's own createTask with the SHARED claim id.
    expect(target.createTaskCalls).toHaveLength(1);
    expect(target.createTaskCalls[0].proposalClaimId).toBe(handoffProposalClaimId(SRC, "SRC-1", TGT));

    // The source card is parked additively — never done, never column-moved.
    expect(source.pauseCalls).toHaveLength(1);
    expect(source.pauseCalls[0].paused).toBe(true);
    expect(source.pauseCalls[0].agentOptions?.pausedReason).toBe(PLATFORM_HANDOFF_PAUSE_REASON);

    // The source-side badge pointer was stamped exactly once.
    const pointerPatch = source.updates.find((patch) => patch.sourceMetadataPatch !== undefined);
    expect(pointerPatch).toBeDefined();
    const pointer = (pointerPatch!.sourceMetadataPatch as Record<string, unknown>)[TRANSFERRED_TO_METADATA_KEY];
    expect(Array.isArray(pointer)).toBe(true);
    expect((pointer as Array<Record<string, unknown>>)[0]).toMatchObject({ projectId: TGT, taskId: "PLT-1" });

    // The heartbeat tracking wrapper's accounting key survives the branch.
    expect((result.details as { taskId?: string }).taskId).toBe("SRC-1");
    expect((result.details as { platformHandoff?: { status?: string } }).platformHandoff?.status).toBe("completed");
  });

  it("replays onto the canonical target instead of creating a duplicate card", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT } });
    const target = fakeTargetStore();
    installPlatformTargetResolver({ resolveTargetStore: async () => target.store });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));

    const tool = createTaskCreateTool(source.store, { sourceType: "agent_heartbeat", sourceAgentId: "agent-1" });
    const first = await tool.execute("run-1", { ...CREATE_PARAMS_BASE, platformDefect: true });
    const second = await tool.execute("run-2", { ...CREATE_PARAMS_BASE, platformDefect: true });

    // Both calls resolve to the SAME canonical target card; the second is a replay, not a copy.
    expect(text(first)).toContain("PLT-1");
    expect(text(second)).toContain("replayed");
    expect((second.details as { platformHandoff?: { deduped?: boolean } }).platformHandoff?.deduped).toBe(true);
  });

  it("refuses with platform-handoff-same-project when the setting names the source project", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: SRC } });
    const tool = createTaskCreateTool(source.store, { sourceType: "agent_heartbeat", sourceAgentId: "agent-1" });

    const result = await tool.execute("run-1", { ...CREATE_PARAMS_BASE, platformDefect: true });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("platform-handoff-same-project");
    expect(source.pauseCalls).toHaveLength(0);
  });

  it("refuses with target-unresolvable and boots zero stores on a registry miss", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: "project-ghost" } });
    const resolveTargetStore = vi.fn();
    installPlatformTargetResolver({ resolveTargetStore });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([{ id: SRC, name: "Consumer Project" }]));

    const tool = createTaskCreateTool(source.store, { sourceType: "agent_heartbeat", sourceAgentId: "agent-1" });
    const result = await tool.execute("run-1", { ...CREATE_PARAMS_BASE, platformDefect: true });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("target-unresolvable");
    // Registry-first: refusal happens BEFORE any store resolution.
    expect(resolveTargetStore).not.toHaveBeenCalled();
  });

  it("refuses with platform-handoff-unsupported-lane when no resolver is installed", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT } });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));

    const tool = createTaskCreateTool(source.store, { sourceType: "agent_heartbeat", sourceAgentId: "agent-1" });
    const result = await tool.execute("run-1", { ...CREATE_PARAMS_BASE, platformDefect: true });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("platform-handoff-unsupported-lane");
    expect(source.pauseCalls).toHaveLength(0);
  });

  it("keeps the withheld-lane rule untouched: task-execution is refused and ephemeral Deny blocks creation even with platformDefect", async () => {
    // Structural lane rule, unchanged by the new parameter.
    expect(isAgentTaskCreateToolAvailable(
      { ephemeralAgentTaskCreationPolicy: "allow" },
      false,
      "task-execution",
    )).toBe(false);

    // Defense in depth: an ephemeral Deny caller is refused at execute time even when asking
    // for a platform handoff — the flag opens no door around the operator policy.
    const source = fakeSourceStore({
      settings: { platformProjectId: TGT },
      settingsForGetSettings: { ephemeralAgentTaskCreationPolicy: "deny" },
    });
    const tool = createTaskCreateTool(
      source.store,
      { sourceType: "agent_heartbeat", sourceAgentId: "agent-1" },
      { callerIsEphemeral: true },
    );

    const result = await tool.execute("run-1", { ...CREATE_PARAMS_BASE, platformDefect: true });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("not allowed to create tasks");
    expect(source.createTaskCalls).toHaveLength(0);
    expect(source.pauseCalls).toHaveLength(0);
  });
});