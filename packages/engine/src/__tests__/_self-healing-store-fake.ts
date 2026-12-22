/*
FNXC:EngineTests 2026-11-24-00:26 (RUFU-466):
The self-healing recording store was local to `self-healing-workspace.test.ts`. RUFU-466 adds a second
consumer — `workspace-member-checkout-missing.real-git.test.ts`, which drives the SAME sweep against a
real member topology — and a second hand-written copy of a store fake is how two suites end up asserting
two different products: this fake already carries three hard-won seams (the eager `workflowDefinitionEpoch`
stamp, the compare-and-set `updateTaskAtomic` round-trip, and `mergeWorkspaceWorktreeEntry`) whose absence
made a sweep fail SILENTLY rather than loudly. One fixture, both suites. Underscore-prefixed like
`_workspace-fixture.ts` so vitest never collects it as a test file.
*/
import { EventEmitter } from "node:events";
import { vi } from "vitest";
import type { Settings, Task, TaskStore } from "@fusion/core";

export interface RecordingStore extends EventEmitter {
  tasks: Map<string, Task>;
  emitted: Array<{ event: string; payload: unknown }>;
  enqueued: string[];
  updateTask: ReturnType<typeof vi.fn>;
  updateTaskAtomic: ReturnType<typeof vi.fn>;
  mergeWorkspaceWorktreeEntry: ReturnType<typeof vi.fn>;
  moveTask: ReturnType<typeof vi.fn>;
  reconcileQueueBoostEncoding: ReturnType<typeof vi.fn>;
}

/**
 * Applies a store-shaped patch, translating `sourceMetadataPatch` into the KEY-LEVEL merge the real store
 * performs and dropping keys whose patch value is `null` (null-as-delete, the same contract
 * `updateTaskAtomic` implements). A patch carrying neither `sourceMetadata` nor `sourceMetadataPatch`
 * passes through untouched, so an unrelated write stays byte-identical.
 */
function applySourceMetadataPatch(
  current: Task,
  patch: Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> },
): Partial<Task> {
  const { sourceMetadataPatch, ...rest } = patch;
  if (!sourceMetadataPatch) return rest;
  const merged: Record<string, unknown> = { ...(current.sourceMetadata ?? {}) };
  for (const [key, value] of Object.entries(sourceMetadataPatch)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return { ...rest, sourceMetadata: merged } as Partial<Task>;
}

export function createStore(rows: Task[], settings: Partial<Settings> = {}): TaskStore & RecordingStore {
  const emitter = new EventEmitter();
  const tasks = new Map<string, Task>(rows.map((t) => [t.id, t]));
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const enqueued: string[] = [];
  const realEmit = emitter.emit.bind(emitter);
  const store = Object.assign(emitter, {
    tasks,
    emitted,
    enqueued,
    getSettings: vi.fn().mockResolvedValue({ autoMerge: true, globalPause: false, enginePaused: false, taskStuckTimeoutMs: 60_000, ...settings } as unknown as Settings),
    /*
    FNXC:WorkflowIrEpoch 2026-11-09-11:35 (RUFU-517):
    RUFU-584 made SelfHealingManager.batchWorkflowIrCache() construct `new EpochedWorkflowIrCache(() =>
    store.workflowDefinitionEpoch())`, and that constructor calls the epoch function EAGERLY for its
    initial stamp — so a fake store without the seam throws a bare TypeError inside the sweep, which the
    sweep's own try/catch swallows. The visible symptom was silent: three workspace recovery tests saw
    `recovered: 0`, no `updateTask`, no enqueue, and no log line. A board that never writes a workflow
    definition needs a constant epoch, which is what the sibling stale-overlap fixture already returns.
    */
    workflowDefinitionEpoch: vi.fn().mockReturnValue(0),
    workflowSelectionEpoch: vi.fn().mockReturnValue(0),
    listTasks: vi.fn(async (opts?: { column?: string; includeDeleted?: boolean }) => {
      const all = [...tasks.values()].filter((task) => opts?.includeDeleted || !task.deletedAt);
      return opts?.column ? all.filter((t) => t.column === opts.column) : all;
    }),
    getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
    /*
    FNXC:WorkspaceTeardownPath 2026-11-27-19:22 (RUFU-537):
    `sourceMetadataPatch` is modelled as the KEY-LEVEL merge the real store performs, on both write seams, and
    this belongs in the shared fake rather than in any one spec file: the flat spread below silently dropped
    every key-level patch, so an engine test driving a `sourceMetadata` episode read back a row that never
    carried it and the assertions it passed were assertions about a write the product does not perform.
    Same rule as the shared fixture factory in AGENTS.md — one helper explains many failures, and a fake that
    disagrees with the store teaches the next author the same trap.
    */
    updateTask: vi.fn(async (id: string, patch: Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> }) => {
      const cur = tasks.get(id);
      if (cur) tasks.set(id, { ...cur, ...applySourceMetadataPatch(cur, patch) } as Task);
      return tasks.get(id) as Task;
    }),
    // Recovery park clears are compare-and-set writes, so the fake needs the same seam the product uses.
    updateTaskAtomic: vi.fn(async (
      id: string,
      mutate: (live: Task) => (Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> }) | null,
    ) => {
      const cur = tasks.get(id);
      if (!cur) return null;
      const patch = mutate(cur);
      if (!patch) return null;
      tasks.set(id, { ...cur, ...applySourceMetadataPatch(cur, patch) } as Task);
      return tasks.get(id) as Task;
    }),
    mergeWorkspaceWorktreeEntry: vi.fn(async (
      id: string,
      repoRel: string,
      patch: Partial<NonNullable<Task["workspaceWorktrees"]>[string]> | ((freshTask: Task) => Promise<Partial<NonNullable<Task["workspaceWorktrees"]>[string]>>),
      options?: { requireExistingEntry?: boolean; clearSingularWorktree?: boolean },
    ) => {
      const current = tasks.get(id);
      if (!current) throw new Error(`Task ${id} not found`);
      const workspaceWorktrees = current.workspaceWorktrees ?? {};
      const existing = workspaceWorktrees[repoRel];
      if (options?.requireExistingEntry && !existing) return current;
      /*
      FNXC:SelfHealingFakeStore 2026-12-16-06:55 (RUFU-538):
      The workspace acquire path (worktree-acquisition.ts) publishes its durable entry through a
      CALLBACK-form patch (the creation callback runs inside the advisory-locked merge transaction and
      returns the entry fields). The object form stays the common case; the function form must be
      invoked with the current row, or a workspace acquisition driven through this fake completes
      without a durable result and the test observes a false product failure.
      */
      const resolvedPatch = typeof patch === "function" ? await patch(current) : patch;
      const updated = {
        ...current,
        workspaceWorktrees: { ...workspaceWorktrees, [repoRel]: { ...existing, ...resolvedPatch } },
        ...(options?.clearSingularWorktree ? { worktree: undefined, branch: undefined } : {}),
      } as Task;
      tasks.set(id, updated);
      return updated;
    }),
    moveTask: vi.fn(async (id: string, column: string) => {
      const cur = tasks.get(id);
      const next = { ...(cur ?? { id }), column } as Task;
      tasks.set(id, next);
      return next;
    }),
    logEntry: vi.fn().mockResolvedValue(undefined),
    appendAgentLog: vi.fn().mockResolvedValue(undefined),
    recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
    reconcileQueueBoostEncoding: vi.fn(async () => ({
      unavailable: false,
      scannedCount: 0,
      repaired: [],
      staleScope: [],
      unrepairable: [],
      racedCount: 0,
      hasMore: false,
    })),
    peekMergeQueue: vi.fn().mockReturnValue([]),
    getRootDir: vi.fn().mockReturnValue("/tmp/test"),
    emit: (event: string, payload?: unknown) => {
      emitted.push({ event, payload });
      return realEmit(event, payload);
    },
  }) as unknown as TaskStore & RecordingStore;
  return store;
}
