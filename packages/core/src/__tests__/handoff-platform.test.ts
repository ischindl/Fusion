import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  PLATFORM_HANDOFF_PAUSE_REASON,
  handOffTaskToPlatformProject,
  installPlatformTargetResolver,
  getPlatformTargetResolver,
  __clearPlatformTargetResolverForTests,
  type PlatformHandoffRequest,
} from "../handoff/platform-handoff.js";
import { TARGET_UNRESOLVABLE_REASON } from "../handoff/task-transfer.js";
import { HANDOFF_FROM_METADATA_KEY, TRANSFERRED_TO_METADATA_KEY } from "../types/task/task-core.js";
import type { Task, TaskStore } from "../index.js";
import type { CentralCore } from "../central/central-core.js";

/*
FNXC:PlatformHandoff 2026-12-10-16:15 (RUFU-227):
The platform-defect handoff contract, proven with in-memory fakes only (no real Postgres):
empty setting means ZERO cross-project writes; a set setting produces exactly one target card
through the target's own createTask with bidirectional pointers and a parked (never done, never
column-moved) source; a repeat call replays onto the canonical target via the shared
proposalClaimId; and every unreachable case refuses with its fixed code without reporting success.
*/

const SRC = "project-src";
const TGT = "project-tgt";

function fakeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "AAA-1",
    title: "Fusion engine hangs on boot",
    description: "Engine hangs when the board boots with a corrupt store.",
    column: "todo",
    status: "pending",
    sourceMetadata: {},
    attachments: [],
    dependencies: ["RUFU-1", "RUFU-2"],
    ...overrides,
  } as Task;
}

function fakeSourceStore(options: {
  settings?: Record<string, unknown>;
  pauseThrows?: boolean;
  updates?: Array<Record<string, unknown>>;
} = {}) {
  const updates: Array<Record<string, unknown>> = options.updates ?? [];
  const auditRows: Array<Record<string, unknown>> = [];
  const pauseCalls: Array<{ id: string; paused: boolean; agentOptions?: Record<string, unknown> }> = [];
  const store = {
    getAsyncLayer: () => null,
    getRootDir: () => "/fake-rufu227-root",
    getGlobalSettingsStore: () => ({
      getSettings: async () => options.settings ?? {},
    }),
    getTask: vi.fn(async () => null),
    createTask: vi.fn(async () => {
      throw new Error("source store createTask must not be called by the handoff");
    }),
    updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      updates.push(patch);
      return undefined;
    }),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async (row: Record<string, unknown>) => {
      auditRows.push(row);
    }),
    addAttachment: vi.fn(async () => undefined),
    getAttachment: vi.fn(async () => {
      throw new Error("no attachment bytes");
    }),
    taskDir: () => "/nonexistent-rufu227-taskdir",
    pauseTask: vi.fn(async (id: string, paused: boolean, _runContext?: unknown, agentOptions?: Record<string, unknown>) => {
      pauseCalls.push({ id, paused, agentOptions });
      if (options.pauseThrows) throw new Error("pause refused");
      return undefined;
    }),
  };
  return { store: store as unknown as TaskStore, auditRows, pauseCalls, updates };
}

function fakeTargetStore() {
  const claims = new Map<string, Task>();
  const targetTask = fakeTask({ id: "PLT-1", column: "triage", status: undefined });
  const createTaskCalls: Array<{ claimId?: string }> = [];
  const store = {
    getAsyncLayer: () => null,
    createTask: vi.fn(async (input: Record<string, unknown>, opts?: { onProposalClaimConflict?: () => void }) => {
      const claimId = typeof input.proposalClaimId === "string" ? input.proposalClaimId : undefined;
      createTaskCalls.push({ claimId });
      if (claimId && claims.has(claimId)) {
        opts?.onProposalClaimConflict?.();
        return claims.get(claimId);
      }
      if (claimId) claims.set(claimId, targetTask);
      return targetTask;
    }),
    addAttachment: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getTask: vi.fn(async () => targetTask),
  };
  return { store: store as unknown as TaskStore, createTaskCalls, targetTask };
}

function fakeCentral(projects: Array<{ id: string; name: string }>): CentralCore {
  return { listProjects: async () => projects } as unknown as CentralCore;
}

function baseRequest(overrides: Partial<PlatformHandoffRequest> = {}): PlatformHandoffRequest {
  return {
    sourceStore: undefined as unknown as TaskStore,
    sourceProjectId: SRC,
    sourceProjectName: "Consumer Project",
    sourceTask: fakeTask(),
    auditAgentId: "agent-executor-1",
    warn: () => {},
    ...overrides,
  };
}

describe("handOffTaskToPlatformProject", () => {
  beforeEach(() => {
    __clearPlatformTargetResolverForTests();
  });
  afterEach(() => {
    __clearPlatformTargetResolverForTests();
  });

  it("refuses with platform-handoff-unconfigured and zero cross-project writes when the setting is empty", async () => {
    const source = fakeSourceStore({ settings: {} });
    const target = fakeTargetStore();
    const resolver = { resolveTargetStore: vi.fn(async () => target.store) };
    installPlatformTargetResolver(resolver);

    const result = await handOffTaskToPlatformProject(
      baseRequest({ sourceStore: source.store, centralCore: fakeCentral([{ id: SRC, name: "Consumer" }, { id: TGT, name: "Platform" }]) }),
    );

    expect(result).toEqual({ status: "refused", refusalCode: "platform-handoff-unconfigured" });
    // Zero cross-project writes: the target store was never resolved nor written to.
    expect(resolver.resolveTargetStore).not.toHaveBeenCalled();
    expect(target.createTaskCalls).toEqual([]);
    expect(source.pauseCalls).toEqual([]);
  });

  it("copies through the target's own createTask with pointers and parks the source (never done, never column-moved)", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT } });
    const target = fakeTargetStore();
    installPlatformTargetResolver({ resolveTargetStore: async () => target.store });

    const result = await handOffTaskToPlatformProject(
      baseRequest({ sourceStore: source.store, centralCore: fakeCentral([{ id: SRC, name: "Consumer" }, { id: TGT, name: "Platform" }]) }),
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.response.targetTaskId).toBe("PLT-1");
    expect(result.response.deduped).toBe(false);
    expect(result.sourceParked).toBe(true);

    // Target card created through the target's OWN createTask with the shared claim id.
    expect(target.createTaskCalls).toHaveLength(1);
    const createInput = (target.store.createTask as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls[0][0];
    expect(createInput.proposalClaimId).toBe(`handoff:${SRC}:AAA-1:${TGT}`);
    // Flattened dependency line rides the copied description (no cross-project dependency edges).
    const description = String(createInput.description);
    expect(description).toContain("Dependencies at transfer time (informational): RUFU-1, RUFU-2");
    // Target-side pointer.
    const sourceMeta = createInput.source as { sourceMetadata: Record<string, unknown> };
    expect(sourceMeta.sourceMetadata[HANDOFF_FROM_METADATA_KEY]).toMatchObject({
      projectId: SRC,
      taskId: "AAA-1",
    });

    // Source-side pointer + the additive park with the pinned reason.
    expect(source.updates.some((patch) => Array.isArray(patch.sourceMetadataPatch?.[TRANSFERRED_TO_METADATA_KEY]))).toBe(true);
    expect(source.pauseCalls).toHaveLength(1);
    expect(source.pauseCalls[0]).toMatchObject({
      id: "AAA-1",
      paused: true,
      agentOptions: { pausedReason: PLATFORM_HANDOFF_PAUSE_REASON },
    });
    // The park is additive: no column or status write ever targeted the source card.
    for (const patch of source.updates) {
      expect(patch).not.toHaveProperty("column");
      expect(patch).not.toHaveProperty("status");
    }

    // One success audit row with the caller's attribution and ids/counts metadata only.
    await vi.waitFor(() => {
      const rows = source.auditRows.filter((row) => row.mutationType === "task:cross-project-handoff");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        agentId: "agent-executor-1",
        metadata: expect.objectContaining({
          sourceProjectId: SRC,
          sourceTaskId: "AAA-1",
          targetProjectId: TGT,
          targetTaskId: "PLT-1",
          outcome: "created",
        }),
      });
    });
  });

  it("replays onto the canonical target card on a repeat call (no duplicate)", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT } });
    const target = fakeTargetStore();
    installPlatformTargetResolver({ resolveTargetStore: async () => target.store });
    const request = baseRequest({ sourceStore: source.store, centralCore: fakeCentral([{ id: SRC, name: "Consumer" }, { id: TGT, name: "Platform" }]) });

    const first = await handOffTaskToPlatformProject(request);
    const second = await handOffTaskToPlatformProject(request);

    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    if (second.status !== "completed") return;
    expect(second.response.deduped).toBe(true);
    expect(second.response.targetTaskId).toBe("PLT-1");
    // The target card was created once; the second call replayed the claim.
    expect(target.createTaskCalls).toHaveLength(2);
    expect(new Set(target.createTaskCalls.map((c) => c.claimId)).size).toBe(1);
  });

  it("refuses with a named code when the configured platform project IS the source project", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: SRC } });
    const resolver = { resolveTargetStore: vi.fn(async () => null) };
    installPlatformTargetResolver(resolver);

    const result = await handOffTaskToPlatformProject(baseRequest({ sourceStore: source.store }));

    expect(result).toMatchObject({ status: "refused", refusalCode: "platform-handoff-same-project" });
    expect(resolver.resolveTargetStore).not.toHaveBeenCalled();
    expect(source.pauseCalls).toEqual([]);
  });

  it("refuses an unregistered target with target-unresolvable BEFORE any store resolution", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT } });
    const resolver = { resolveTargetStore: vi.fn(async () => null) };
    installPlatformTargetResolver(resolver);

    const result = await handOffTaskToPlatformProject(
      baseRequest({ sourceStore: source.store, centralCore: fakeCentral([{ id: SRC, name: "Consumer" }]) }),
    );

    expect(result).toMatchObject({ status: "refused", refusalCode: TARGET_UNRESOLVABLE_REASON });
    // Registry miss = refusal before ANY store boot.
    expect(resolver.resolveTargetStore).not.toHaveBeenCalled();
    expect(source.pauseCalls).toEqual([]);
  });

  it("refuses with platform-handoff-unsupported-lane when no resolver capability is installed", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT } });

    const result = await handOffTaskToPlatformProject(
      baseRequest({ sourceStore: source.store, centralCore: fakeCentral([{ id: SRC, name: "Consumer" }, { id: TGT, name: "Platform" }]) }),
    );

    expect(result).toMatchObject({ status: "refused", refusalCode: "platform-handoff-unsupported-lane" });
    expect(source.pauseCalls).toEqual([]);
  });

  it("refuses when the resolver cannot open the target store (boot failure is never success)", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT } });
    installPlatformTargetResolver({ resolveTargetStore: async () => null });

    const result = await handOffTaskToPlatformProject(
      baseRequest({ sourceStore: source.store, centralCore: fakeCentral([{ id: SRC, name: "Consumer" }, { id: TGT, name: "Platform" }]) }),
    );

    expect(result).toMatchObject({ status: "refused", refusalCode: TARGET_UNRESOLVABLE_REASON });
    expect(source.pauseCalls).toEqual([]);
  });

  it("reports copy-succeeded-plus-named-failure when the park fails after a successful copy", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT }, pauseThrows: true });
    const target = fakeTargetStore();
    installPlatformTargetResolver({ resolveTargetStore: async () => target.store });

    const result = await handOffTaskToPlatformProject(
      baseRequest({ sourceStore: source.store, centralCore: fakeCentral([{ id: SRC, name: "Consumer" }, { id: TGT, name: "Platform" }]) }),
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.sourceParked).toBe(false);
    expect(result.parkError).toContain("pause refused");
    await vi.waitFor(() => {
      const rows = source.auditRows.filter((row) => row.mutationType === "task:cross-project-handoff-failed");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        agentId: "agent-executor-1",
        metadata: expect.objectContaining({ reason: "platform-handoff-park-failed" }),
      });
    });
  });

  it("converts a copy failure into a refusal without reporting success", async () => {
    const source = fakeSourceStore({ settings: { platformProjectId: TGT } });
    const brokenTarget = {
      createTask: vi.fn(async () => {
        throw new Error("target store write exploded");
      }),
    } as unknown as TaskStore;
    installPlatformTargetResolver({ resolveTargetStore: async () => brokenTarget });

    const result = await handOffTaskToPlatformProject(
      baseRequest({ sourceStore: source.store, centralCore: fakeCentral([{ id: SRC, name: "Consumer" }, { id: TGT, name: "Platform" }]) }),
    );

    expect(result).toMatchObject({ status: "refused", refusalCode: "store-write-failed" });
    expect(source.pauseCalls).toEqual([]);
  });
});

describe("platform target resolver ambient registry", () => {
  afterEach(() => {
    __clearPlatformTargetResolverForTests();
  });

  it("installs, reads, and clears the resolver (null uninstalls)", () => {
    expect(getPlatformTargetResolver()).toBeNull();
    const resolver = { resolveTargetStore: async () => null };
    installPlatformTargetResolver(resolver);
    expect(getPlatformTargetResolver()).toBe(resolver);
    installPlatformTargetResolver(null);
    expect(getPlatformTargetResolver()).toBeNull();
  });
});