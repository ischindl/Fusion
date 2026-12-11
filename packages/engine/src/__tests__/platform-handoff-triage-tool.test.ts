/*
FNXC:PlatformHandoff 2026-12-10-17:45 (RUFU-227):
The planner-session lane of the platform-defect creation path, driven through the real
`createTriageTools` fn_task_create execute (Surface Enumeration: the planner registers its OWN
local schema and execute, so the engine factory's parameter addition does not reach this surface —
this test proves the explicit wiring, not the shared factory). In-memory fakes only (no real
Postgres), mirroring the engine-factory test's fake shapes:

- empty setting  => refusal `platform-handoff-unconfigured`, one local card, zero cross-project writes;
- set setting    => exactly one target card (target's own createTask with the shared claim id) +
                    the source parked with `platform-handoff`, bidirectional pointer, no park on failure;
- repeat call    => replays onto the canonical target, no duplicate;
- no resolver    => refusal `platform-handoff-unsupported-lane`, nothing crossed over.
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TaskStore, CentralCore } from "@fusion/core";
import {
  PLATFORM_HANDOFF_PAUSE_REASON,
  TRANSFERRED_TO_METADATA_KEY,
  handoffProposalClaimId,
  installPlatformTargetResolver,
  __clearPlatformTargetResolverForTests,
} from "@fusion/core";
import { TriageProcessor } from "../triage.js";
import {
  __resetPlatformHandoffResolverStateForTests,
  __setPlatformHandoffCentralCoreForTests,
} from "../util/platform-handoff-resolver.js";

const SRC = "project-src";
const TGT = "project-tgt";
const DESCRIPTION = "Fusion planner session reports success for a card it never filed upstream.";

function fakeSourceStore(settings: Record<string, unknown> = {}) {
  const updates: Array<Record<string, unknown>> = [];
  const pauseCalls: Array<{ id: string; paused: boolean; agentOptions?: Record<string, unknown> }> = [];
  const createTaskCalls: Array<Record<string, unknown>> = [];
  const sourceCard = {
    id: "SRC-1",
    title: "Planner reports false handoff success",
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
    getGlobalSettingsStore: () => ({
      getSettings: async () => settings,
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
    taskDir: () => "/nonexistent-rufu227-triage-taskdir",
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
    title: "Planner reports false handoff success",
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

/** Reach the planner session's own fn_task_create through the real TriageProcessor wiring. */
function plannerTaskCreate(store: TaskStore) {
  const processor = new TriageProcessor(store, "/tmp/rufu-227-triage");
  const tools = (processor as unknown as {
    createTriageTools(options: { parentTaskId: string }): Array<{
      name: string;
      execute: (callId: string, params: Record<string, unknown>) => Promise<{
        content?: Array<{ type: string; text?: string }>;
        details?: Record<string, unknown>;
        isError?: boolean;
      }>;
    }>;
  }).createTriageTools({ parentTaskId: "SRC-1" });
  const create = tools.find((tool) => tool.name === "fn_task_create");
  expect(create).toBeDefined();
  return create!;
}

describe("RUFU-227 platform-defect handoff on the planner session tool", () => {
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
    const create = plannerTaskCreate(source.store);

    const result = await create.execute("run-1", { description: DESCRIPTION, platformDefect: true });

    // The local card exists, but the handoff refused with the named code and nothing crossed over.
    expect(source.createTaskCalls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("platform-handoff-unconfigured");
    expect(text(result)).toContain("no cross-project copy was made");
    expect(source.pauseCalls).toHaveLength(0);
    expect(result.details?.platformHandoff).toMatchObject({ status: "refused", refusalCode: "platform-handoff-unconfigured" });
  });

  it("creates exactly one target card and parks the source when the setting is set", async () => {
    const source = fakeSourceStore({ platformProjectId: TGT });
    const target = fakeTargetStore();
    installPlatformTargetResolver({ resolveTargetStore: async () => target.store });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));
    const create = plannerTaskCreate(source.store);

    const result = await create.execute("run-1", { description: DESCRIPTION, platformDefect: true });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("PLT-1");
    expect(text(result)).toContain("Fusion Platform");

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

    // Downstream accounting keys survive the branch.
    expect(result.details?.taskId).toBe("SRC-1");
    expect(result.details?.platformHandoff).toMatchObject({ status: "completed" });
  });

  it("replays onto the canonical target instead of creating a duplicate card", async () => {
    const source = fakeSourceStore({ platformProjectId: TGT });
    const target = fakeTargetStore();
    installPlatformTargetResolver({ resolveTargetStore: async () => target.store });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));
    const create = plannerTaskCreate(source.store);

    const first = await create.execute("run-1", { description: DESCRIPTION, platformDefect: true });
    const second = await create.execute("run-2", { description: DESCRIPTION, platformDefect: true });

    // Both calls resolve to the SAME canonical target card; the second is a replay, not a copy.
    expect(text(first)).toContain("PLT-1");
    expect(text(second)).toContain("replayed");
    expect(result_details_deduped(second)).toBe(true);
  });

  it("refuses with platform-handoff-unsupported-lane when no resolver is installed", async () => {
    const source = fakeSourceStore({ platformProjectId: TGT });
    __setPlatformHandoffCentralCoreForTests(fakeCentral([
      { id: SRC, name: "Consumer Project" },
      { id: TGT, name: "Fusion Platform" },
    ]));
    const create = plannerTaskCreate(source.store);

    const result = await create.execute("run-1", { description: DESCRIPTION, platformDefect: true });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("platform-handoff-unsupported-lane");
    expect(source.pauseCalls).toHaveLength(0);
  });

  it("leaves the local create path unchanged when the flag is absent", async () => {
    const source = fakeSourceStore({ platformProjectId: TGT });
    const create = plannerTaskCreate(source.store);

    const result = await create.execute("run-1", { description: DESCRIPTION });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("SRC-1");
    expect(text(result)).not.toContain("platform");
    expect(source.createTaskCalls).toHaveLength(1);
    expect(source.pauseCalls).toHaveLength(0);
  });
});

function result_details_deduped(result: { details?: Record<string, unknown> }): boolean {
  const handoff = result.details?.platformHandoff as { deduped?: boolean } | undefined;
  return handoff?.deduped === true;
}