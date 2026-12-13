/*
FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:55 (RUFU-975):
The dispatch half of the foreign-premise contract, run through the AUTOMATIC SWEEP (`runHoldReleaseSweep`)
rather than `admitTaskToWip` directly. The door-level refusal, replay dedupe and unattributed control are
pinned in hold-release-plan-premises.test.ts; what is pinned HERE is the combination the sweep owns and
neither file can reach alone: the sweep forwards the release door's refusal code verbatim as the held
reason, the publication loop resolves it through the SAME refusal-to-gate map the premise family uses
(`plan-premise-unmet`, bounded episode + History mirror), and the plan ladder is charged nothing - no
`sourceMetadata.planPremiseRejection` episode, no status, no error, no replan signal. A control card whose
flip is unattributed walks the loud route in the same pass shape: `plan-premise-stale` and a real episode.

The fixture is a real repository on purpose: the premise gate reads committed git objects, and the foreign
classification rests on the flipping commit's OWN attribution (`Fusion-Task-Id: FN-999`), which only a real
commit carries. The harness mirrors hold-release-sweep-held-reason.test.ts - `getTasksDir` is deliberately
absent so the checker reads `task.prompt`, and `getRootDir` points at the fixture repository so the identity
ladder resolves it.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { WIP_ADMISSION_STALL_METADATA_KEY } from "@fusion/core";

import {
  runHoldReleaseSweep,
  resetHoldReleaseInstrumentation,
  TRIAGE_PLAN_PREMISE_FOREIGN_DELIVERY_LOG_ACTION,
} from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:foreign-premise-dispatch-wf";

const roots: string[] = [];

/** A planned prompt carrying exactly one premise; the sweep's readiness doors let it through to the premise gate. */
function plannedPrompt(premise: string): string {
  return `# Planned\n\n## Mission\nDo the work.\n\n## Plan Premises\n\n- ${premise}\n\n## Steps\n`;
}

const TEXT_PRESENT_PREMISE = '{"kind":"text-present","path":"App.tsx","literal":"alphaUpdatesEnabled"}';

function task(over: Partial<Task> = {}): Task {
  return {
    id: "FOREIGN-PREMISE",
    title: "t",
    description: "",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    columnMovedAt: "2026-12-12T00:00:00.000Z",
    prompt: plannedPrompt(TEXT_PRESENT_PREMISE),
    ...over,
  } as Task;
}

/** The Coding shape: one capacity hold releasing into one WIP-limited column, with room by default. */
const ir = {
  version: "v2",
  id: WF,
  name: "foreign-premise-dispatch",
  nodes: [],
  edges: [],
  columns: [
    { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "done", label: "Done", traits: [{ trait: "complete" }] },
  ],
} as unknown as WorkflowIr;

/** A real git repository whose baseline carries the assumed fact. */
async function gitRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-rufu-975-"));
  roots.push(root);
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git(["init", "-q", "-b", "main", "."]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test User"]);
  await writeFile(join(root, "App.tsx"), "export const alphaUpdatesEnabled = true;\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "chore: baseline"]);
  return root;
}

/** Removes the assumed fact with the given commit message; the optional trailer is the card's attribution. */
async function destroyFact(root: string, message: string, trailer?: string): Promise<void> {
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  await writeFile(join(root, "App.tsx"), "export const footer = true;\n");
  git(["add", "-A"]);
  git(["commit", "-qm", message, ...(trailer ? ["-m", trailer] : [])]);
}

interface Harness {
  store: TaskStore;
  /** Every episode patch the sweep published, in write order. */
  markerPatches: Array<Record<string, unknown>>;
  /** Every History entry the sweep or the door wrote, in write order. */
  history: Array<{ action: string; outcome?: string; dedupeKey?: string; timestamp?: string }>;
  moveTaskIf: ReturnType<typeof vi.fn>;
  reserveSlot: ReturnType<typeof vi.fn>;
}

/**
 * The sweep's whole store surface, mirroring hold-release-sweep-held-reason.test.ts with two additions:
 * `getRootDir` (the premise identity ladder resolves the fixture repository) and a deduplicating
 * `logEntryOnce` (the foreign announcement's once-per-episode seam must behave like the real store's, or
 * the replay case would prove nothing).
 */
function harness(tasks: Task[], root: string): Harness {
  const selection = { workflowId: WF, stepIds: [] };
  const markerPatches: Array<Record<string, unknown>> = [];
  const history: Array<{ action: string; outcome?: string }> = [];
  const moveTaskIf = vi.fn(async (id: string, column: string) => {
    const cur = tasks.find((t) => t.id === id)!;
    cur.column = column;
    return { task: cur, moved: true };
  });
  const reserveSlot = vi.fn(() => ({ release: vi.fn() }));
  const store = {
    getRootDir: () => root,
    getSettings: vi.fn(async () => ({ maxConcurrent: 3 })),
    listTasks: vi.fn(async () => tasks),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    moveTaskIf,
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const cur = tasks.find((t) => t.id === id);
      const meta = patch.sourceMetadataPatch;
      if (cur && meta && typeof meta === "object") {
        cur.sourceMetadata = { ...(cur.sourceMetadata ?? {}), ...(meta as Record<string, unknown>) };
        if (WIP_ADMISSION_STALL_METADATA_KEY in (meta as object)) markerPatches.push(meta as Record<string, unknown>);
      }
      return cur ?? undefined;
    }),
    updateTaskAtomic: vi.fn(async (_id: string, mutate: (live: Task) => unknown) => {
      const cur = tasks.find((t) => t.id === _id)!;
      const patch = await mutate(cur);
      if (patch) {
        const { sourceMetadataPatch, ...rest } = patch as Record<string, unknown> & { sourceMetadataPatch?: Record<string, unknown> };
        if (sourceMetadataPatch) cur.sourceMetadata = { ...(cur.sourceMetadata ?? {}), ...sourceMetadataPatch };
        Object.assign(cur, rest);
      }
      return cur;
    }),
    // Mirrors the real store's once-seam: same dedupeKey within windowMs appends nothing.
    logEntryOnce: vi.fn(async (_id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => {
      const cutoff = Date.now() - input.windowMs;
      const dup = history.some((entry) => entry.dedupeKey === input.dedupeKey
        && Date.parse(entry.timestamp ?? "") >= cutoff);
      if (dup) return;
      history.push({ action: input.action, outcome: input.outcome, dedupeKey: input.dedupeKey, timestamp: new Date().toISOString() });
    }),
    logEntry: vi.fn(async (_id: string, action: string) => {
      history.push({ action });
    }),
    getTaskDocument: vi.fn(async () => null),
    upsertTaskDocument: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir })),
  } as unknown as TaskStore;
  return { store, markerPatches, history, moveTaskIf, reserveSlot };
}

/** The LAST episode the sweep published — what a reader of the row would find. */
function episodeOf(h: Harness): Record<string, unknown> | undefined {
  for (const patch of [...h.markerPatches].reverse()) {
    const value = patch[WIP_ADMISSION_STALL_METADATA_KEY];
    if (value && typeof value === "object") return value as Record<string, unknown>;
  }
  return undefined;
}

function foreignAnnouncements(h: Harness): Array<{ action: string; outcome?: string }> {
  return h.history.filter((entry) => entry.action === TRIAGE_PLAN_PREMISE_FOREIGN_DELIVERY_LOG_ACTION);
}

const now = () => Date.parse("2026-12-12T00:00:00.000Z");

describe("the automatic sweep dispatches a foreign-premise refusal without charging the ladder", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
  });

  it("forwards the refusal code, publishes the premise gate's marker, and charges no episode", async () => {
    const root = await gitRepo();
    // Another card's proven delivery consumed the assumed fact: the flipping commit names FN-999.
    await destroyFact(root, "chore: retire the assumed flag", "Fusion-Task-Id: FN-999");

    const contender = task();
    const h = harness([contender], root);

    const result = await runHoldReleaseSweep(h.store, { now });

    // The verbatim refusal code, forwarded by the sweep and not collapsed onto a capacity label.
    expect(result.held).toContainEqual({ taskId: "FOREIGN-PREMISE", reason: "plan-premise-foreign-delivery" });
    // The gate the publication loop resolved from it: the premise family's existing gate, not a new one.
    const episode = episodeOf(h);
    expect(episode).toMatchObject({
      code: "plan-premise-unmet",
      fromColumn: "todo",
      toColumn: "in-progress",
    });
    // The ladder is charged NOTHING: no refusal episode, no status, no error, no move, no reservation.
    expect(contender.sourceMetadata?.planPremiseRejection).toBeUndefined();
    expect(contender.status).toBeNull();
    expect(contender.error ?? null).toBeNull();
    expect(contender.column).toBe("todo");
    expect(h.moveTaskIf).not.toHaveBeenCalled();
    expect(h.reserveSlot).not.toHaveBeenCalled();
    // The one announcement names the consuming card and says plainly that this card's plan is not at fault.
    const announcements = foreignAnnouncements(h);
    expect(announcements).toHaveLength(1);
    expect(String(announcements[0]?.outcome)).toContain("FN-999");
    // The publication loop's History mirror quotes the premise gate, the same sentence the family renders.
    expect(h.history.map((entry) => entry.action).join("\n")).toContain("plan-premise-unmet");
  });

  it("replays the identical refusal on the next tick and charges nothing further", async () => {
    const root = await gitRepo();
    await destroyFact(root, "chore: retire the assumed flag", "Fusion-Task-Id: FN-999");

    const contender = task();
    const h = harness([contender], root);

    const first = await runHoldReleaseSweep(h.store, { now });
    const second = await runHoldReleaseSweep(h.store, { now: () => Date.now() });

    expect(first.held).toContainEqual({ taskId: "FOREIGN-PREMISE", reason: "plan-premise-foreign-delivery" });
    expect(second.held).toContainEqual({ taskId: "FOREIGN-PREMISE", reason: "plan-premise-foreign-delivery" });
    // The announcement is deduped per episode: one sentence, never one per sweep.
    expect(foreignAnnouncements(h)).toHaveLength(1);
    // The ladder stays uncharged across replays — the sweep re-derives the same refusal, it never escalates it.
    expect(contender.sourceMetadata?.planPremiseRejection).toBeUndefined();
    expect(contender.status).toBeNull();
    expect(contender.error ?? null).toBeNull();
    expect(h.moveTaskIf).not.toHaveBeenCalled();
  });

  it("keeps the loud route for an unattributed flip in the same pass shape", async () => {
    const root = await gitRepo();
    // The SAME destroyed fact, but no commit proves who destroyed it. That is drift, and the ladder runs.
    await destroyFact(root, "chore: upstream retires the assumed flag");

    const contender = task();
    const h = harness([contender], root);

    const result = await runHoldReleaseSweep(h.store, { now });

    expect(result.held).toContainEqual({ taskId: "FOREIGN-PREMISE", reason: "plan-premise-stale" });
    // The control is the exemption's boundary: a drift verdict still earns a real ladder episode.
    expect(contender.sourceMetadata?.planPremiseRejection).toMatchObject({ refusalCount: 1 });
    expect(foreignAnnouncements(h)).toHaveLength(0);
    expect(h.moveTaskIf).not.toHaveBeenCalled();
  });
});