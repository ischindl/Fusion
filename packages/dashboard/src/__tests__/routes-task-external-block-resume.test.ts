// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Task, TaskStore } from "@fusion/core";
import {
  enrichRunningAgentTaskShapeFromFlags,
  isOperatorClosureDisposition,
  isRunningAgentTask,
  isTaskParkedAgainstRediscovery,
} from "@fusion/core";
import { createApiRoutes } from "../routes.js";
import { resumeExternallyBlockedTask } from "../routes/task-external-block-resume.js";
import { request as performRequest } from "../test-request.js";

const IR = {
  version: "v2",
  name: "external-block-resume",
  columns: [
    { id: "planning", name: "Planning", traits: [{ trait: "hold" }] },
    { id: "building", name: "Building", traits: [{ trait: "wip" }] },
    { id: "review", name: "Review", traits: [{ trait: "human-review" }] },
  ],
  nodes: [
    { id: "start", kind: "start" },
    {
      id: "plan-review",
      kind: "optional-group",
      column: "review",
      config: {
        name: "Plan Review",
        template: {
          nodes: [{ id: "plan-review-step", kind: "prompt", config: { name: "Plan Review" } }],
          edges: [],
        },
      },
    },
    { id: "implement", kind: "execute", column: "building" },
    { id: "code-review", kind: "prompt", column: "review" },
  ],
  edges: [
    { from: "start", to: "implement" },
    { from: "implement", to: "code-review" },
  ],
} as never;

function blockedTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-209",
    title: "External obstacle",
    description: "Resume exact verification step",
    column: "building",
    dependencies: [],
    steps: [
      { name: "Preflight", status: "done" },
      { name: "Implementation", status: "done" },
      { name: "Testing & Verification", status: "in-progress" },
    ],
    currentStep: 2,
    workflowStepResults: [{ workflowStepId: "plan-review", status: "passed" }],
    worktree: "/worktrees/fn-209",
    branch: "fusion/fn-209",
    baseCommitSha: "base-sha",
    status: "blocked",
    error: "BLOCKED: host-environment/ENOSPC: no space left on device, write",
    paused: true,
    pausedReason: "external-block",
    externalBlock: {
      origin: "host-environment",
      code: "ENOSPC",
      message: "no space left on device, write",
      source: "agent-declaration",
      blockedAt: "2026-08-28T00:00:00.000Z",
      resume: {
        column: "building",
        nodeId: "implement",
        currentStep: 2,
        worktree: "/worktrees/fn-209",
        branch: "fusion/fn-209",
      },
    },
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function createStore(row: Task) {
  const items: Array<Record<string, unknown>> = [];
  const store = {
    getRootDir: vi.fn(() => "/project"),
    getSettings: vi.fn().mockResolvedValue({}),
    getTask: vi.fn(async () => structuredClone(row)),
    listTasks: vi.fn(async () => [structuredClone(row)]),
    withPlanningLifecycleLock: vi.fn(async (_taskId: string, work: () => Promise<unknown>) => await work()),
    getTaskWorkflowSelectionAsync: vi.fn().mockResolvedValue({ workflowId: "wf-external-block" }),
    getWorkflowDefinition: vi.fn().mockResolvedValue({ id: "wf-external-block", name: "External block", ir: IR }),
    listWorkflowWorkItemsForTask: vi.fn(async () => structuredClone(items)),
    replaceActiveTaskWorkflowContinuation: vi.fn(async (input: Record<string, unknown>) => {
      for (const item of items) {
        if (item.kind === "task" && ["runnable", "running", "held", "retrying"].includes(String(item.state))) {
          item.state = "cancelled";
        }
      }
      items.push({ id: `continuation-${items.length}`, ...input });
      return input;
    }),
    updateTask: vi.fn(async (_taskId: string, patch: Partial<Task>) => {
      Object.assign(row, patch);
      return structuredClone(row);
    }),
    logEntry: vi.fn().mockResolvedValue(undefined),
    recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    off: vi.fn(),
    getProjectScopedPluginMcpServers: vi.fn().mockResolvedValue([]),
  };
  return { store: store as unknown as TaskStore, items };
}

function createApp(store: TaskStore) {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(store));
  return app;
}

async function createPrompt(root: string) {
  const taskDir = join(root, ".fusion", "tasks", "FN-209");
  await mkdir(taskDir, { recursive: true });
  const promptPath = join(taskDir, "PROMPT.md");
  await writeFile(promptPath, "# Existing approved plan\n");
  return promptPath;
}

afterEach(() => vi.restoreAllMocks());

describe("external-block Retry", () => {
  it("resumes the top-level optional Plan Review group recorded by a dependency configuration block", async () => {
    const row = blockedTask();
    row.externalBlock = {
      ...row.externalBlock!,
      origin: "project-configuration",
      source: "dependency-readiness",
      // FNXC:WorktreeDependencies 2026-09-13-09:05: A dependency stop from the template resumes its legal owning IR node.
      resume: { ...row.externalBlock!.resume, nodeId: "plan-review" },
    };
    const { store, items } = createStore(row);

    const result = await resumeExternallyBlockedTask({ store: store as never, taskId: row.id });

    expect(result).toMatchObject({ kind: "resumed", nodeId: "plan-review" });
    expect(items).toEqual([expect.objectContaining({ nodeId: "plan-review", state: "runnable" })]);
  });

  it("resumes the recorded node without changing completed work or implementation artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "fusion-external-block-resume-"));
    const promptPath = await createPrompt(root);
    const row = blockedTask();
    const before = structuredClone(row);
    const { store, items } = createStore(row);
    vi.mocked(store.getRootDir).mockReturnValue(root);

    const response = await performRequest(createApp(store), "POST", "/api/tasks/FN-209/retry");

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(row).toMatchObject({
      column: before.column,
      steps: before.steps,
      currentStep: before.currentStep,
      worktree: before.worktree,
      branch: before.branch,
      baseCommitSha: before.baseCommitSha,
      workflowStepResults: before.workflowStepResults,
      paused: false,
      externalBlock: null,
    });
    expect(row.status).toBeNull();
    expect(row.error).toBeNull();
    await expect(readFile(promptPath, "utf8")).resolves.toBe("# Existing approved plan\n");
    expect(items).toEqual([
      expect.objectContaining({
        nodeId: "implement",
        state: "runnable",
        sourceColumn: "building",
        targetColumn: "building",
      }),
    ]);
    expect(store.updateTask).toHaveBeenCalledOnce();
    expect(store.updateTask).toHaveBeenCalledWith("FN-209", expect.not.objectContaining({
      steps: expect.anything(),
      currentStep: expect.anything(),
      worktree: expect.anything(),
      branch: expect.anything(),
      workflowStepResults: expect.anything(),
    }));
    expect(store.logEntry).toHaveBeenCalledWith("FN-209", expect.stringContaining("resuming workflow at implement"));
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:external-block-cleared",
      metadata: expect.objectContaining({ code: "ENOSPC", resumeNodeId: "implement" }),
    }));
    expect(JSON.stringify(vi.mocked(store.recordRunAuditEvent).mock.calls)).not.toContain("no space left on device");
  });

  it("falls back to the recorded column entry when the blocked node id is absent", async () => {
    const row = blockedTask({
      externalBlock: {
        ...blockedTask().externalBlock!,
        resume: { column: "building", currentStep: 2, worktree: "/worktrees/fn-209", branch: "fusion/fn-209" },
      },
    });
    const { store, items } = createStore(row);

    const result = await resumeExternallyBlockedTask({ store: store as never, taskId: row.id });

    expect(result).toMatchObject({ kind: "resumed", nodeId: "implement" });
    expect(items[0]).toMatchObject({ nodeId: "implement" });
  });

  /*
  FNXC:ResumeNodeFallback 2026-12-10-11:48 (RUFU-1140):
  The operator-closure park freezes task.effectiveNodeId into resume.nodeId. On a card
  task-overridden to a mesh node that value is a mesh node id present in no IR, and the
  Blocked-panel Retry must still resolve via the recorded column instead of refusing forever.
  */
  it("falls back to the recorded column entry when the frozen resume nodeId is a mesh node id absent from the IR", async () => {
    const row = blockedTask({
      externalBlock: {
        ...blockedTask().externalBlock!,
        resume: { column: "building", currentStep: 2, worktree: "/worktrees/fn-209", branch: "fusion/fn-209", nodeId: "node_0eba864d6fc74d38" },
      },
    });
    const { store, items } = createStore(row);

    const result = await resumeExternallyBlockedTask({ store: store as never, taskId: row.id });

    expect(result).toMatchObject({ kind: "resumed", nodeId: "implement" });
    expect(items[0]).toMatchObject({ nodeId: "implement" });
  });

  it("refuses a duplicate Retry while the external-block continuation is still pending", async () => {
    const row = blockedTask();
    const { store, items } = createStore(row);
    const app = createApp(store);

    expect((await performRequest(app, "POST", "/api/tasks/FN-209/retry")).status).toBe(200);
    const duplicate = await performRequest(app, "POST", "/api/tasks/FN-209/retry");

    expect(duplicate.status).toBe(409);
    expect(JSON.stringify(duplicate.body)).toContain("already resumed");
    expect(items).toHaveLength(1);
    expect(store.replaceActiveTaskWorkflowContinuation).toHaveBeenCalledOnce();
  });

  it("signals non-blocked tasks without mutating them so the existing retry router remains authoritative", async () => {
    const row = blockedTask({ status: "failed", externalBlock: undefined, paused: undefined, pausedReason: undefined });
    const before = structuredClone(row);
    const { store } = createStore(row);

    const result = await resumeExternallyBlockedTask({ store: store as never, taskId: row.id });

    expect(result).toEqual({ kind: "not-blocked" });
    expect(row).toEqual(before);
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.replaceActiveTaskWorkflowContinuation).not.toHaveBeenCalled();
  });
});

/*
FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
This route is THE operator door for a terminal-until-human park, so these cases hold it to the promise
the whole card makes: Retry on the Blocked panel clears the disposition COMPLETELY and the card is
admitted again. AC2 and AC7 both resolve here, and nothing else in the product clears a closure park.

Two properties are asserted that are easy to get wrong and hard to notice:

- FENCE AND PAUSE CLEAR TOGETHER. A half-clear is the defect this card exists to remove, so the
  assertions read the disposition predicates rather than only the mirrors: a row with `paused: false`
  that still answers `isOperatorClosureDisposition` would render an unblocked card that every recovery
  guard still refuses, which is worse than the original bug because it is invisible.
- THE PRESENCE KEY MATTERS. The pre-fix gate was the conjunction `status === "blocked" && externalBlock`,
  so a row whose mirrors had already been wiped (any card parked before this change, or one whose step
  failed afterwards - the RUFU-292 shape) answered `not-blocked` and fell through to the GENERIC retry,
  which wipes `status`/`error` and deletes PROMPT.md while leaving the fence standing. The fixture with
  wiped mirrors is the case that proves the widening is load-bearing and not cosmetic.
*/
function closureParkedTask(overrides: Partial<Task> = {}): Task {
  return {
    ...blockedTask(overrides),
    title: "HOTOVE na main - OPERATOR-ONLY: uzavriet ako dodanu, NERESTARTOVAT",
    status: "blocked",
    error: "BLOCKED: OPERATOR_CLOSE_REQUIRED: already delivered - operator close required",
    paused: true,
    pausedReason: "external-block",
    externalBlock: {
      origin: "operator-closure",
      code: "OPERATOR_CLOSE_REQUIRED",
      message: "already delivered - operator close required",
      source: "agent-declaration",
      blockedAt: "2026-10-12T00:00:00.000Z",
      resume: {
        column: "building",
        nodeId: "implement",
        currentStep: 2,
        worktree: "/worktrees/fn-209",
        branch: "fusion/fn-209",
      },
    },
    ...overrides,
  } as Task;
}

describe("operator-closure park recovery (RUFU-648)", () => {
  it("clears the fence and its pause mirror together and re-arms the continuation", async () => {
    const row = closureParkedTask();
    const { store, items } = createStore(row);

    const result = await resumeExternallyBlockedTask({ store: store as never, taskId: row.id });

    expect(result).toMatchObject({ kind: "resumed", nodeId: "implement" });
    // The fence itself must be gone, not merely its mirrors.
    expect(row.externalBlock).toBeNull();
    expect(row.paused).toBe(false);
    expect(row.status).toBeNull();
    expect(row.error).toBeNull();
    /*
    Both dispositions answer "no longer parked", read through the predicates the guards actually use.
    A clear that left `externalBlock` behind would show an unblocked card that no sweep will ever touch
    again, and no board surface can read that contradiction.
    */
    expect(isOperatorClosureDisposition(row)).toBe(false);
    expect(isTaskParkedAgainstRediscovery(row)).toBe(false);
    // Admission-eligible again, proven the same way Step 5 proves ineligibility.
    expect(isRunningAgentTask(enrichRunningAgentTaskShapeFromFlags(row as never, { complete: false, intake: false, hold: false, countsTowardWip: true, mergeOrchestration: false, mergeBlocker: false } as never))).toBe(true);
    // The card resumes where it was parked, with its implementation artifacts intact.
    expect(items).toEqual([expect.objectContaining({ nodeId: "implement", state: "runnable" })]);
  });

  it("resumes a closure park whose mirrors were already wiped (the orphan shape)", async () => {
    /*
    The pre-fix gate asked the conjunction and answered `not-blocked` on exactly this row, which sent
    the operator's Retry into the generic retry path: counters reset, `status`/`error` wiped, PROMPT.md
    deleted on a planning lane, and the fence left standing. So the door the operator is promised would
    have performed the half-clear this card removes.
    */
    const row = closureParkedTask({ status: undefined, error: undefined, paused: undefined, pausedReason: undefined } as Partial<Task>);
    const { store, items } = createStore(row);

    const result = await resumeExternallyBlockedTask({ store: store as never, taskId: row.id });

    expect(result).toMatchObject({ kind: "resumed", nodeId: "implement" });
    expect(row.externalBlock).toBeNull();
    expect(items).toHaveLength(1);
  });

  it("resumes a closure park held in the planning lane, at that lane's entry node", async () => {
    /*
    Six of the eight measured cards sat in the planning lane, so the resume node must resolve from the
    PARKED column rather than assuming an implementation lane. This fixture carries NO `resume.nodeId`
    on purpose: it forces the column-resolution path (`resolveColumnResumeNode`), which is the only
    path a planning-lane card can take — a card that was never dispatched has no node of its own to
    come back to. A recovery that only worked for a WIP freeze would leave the majority of these cards
    uncloseable-by-retry.
    */
    const row = closureParkedTask({
      column: "planning",
      currentStep: 0,
      steps: [{ name: "Preflight", status: "pending" }],
      externalBlock: {
        origin: "operator-closure",
        code: "OPERATOR_CLOSE_REQUIRED",
        message: "already delivered - operator close required",
        /*
        FNXC:OperatorClosurePark 2026-11-23-13:45 (RUFU-648):
        `source` is a closed union the domain declares; "operator-action" is not one of its members, and this
        file's rows are built through a cast, so nothing checked it. An out-of-union value here is not cosmetic:
        the resume route branches on `externalBlock.source === "dependency-readiness"`, so a fixture spelling a
        source the domain cannot produce is a row this route can never meet in production.
        */
        source: "agent-declaration",
        blockedAt: "2026-10-12T00:00:00.000Z",
        resume: { column: "planning", currentStep: 0 },
      },
    } as Partial<Task> as Task);
    const { store, items } = createStore(row);

    const result = await resumeExternallyBlockedTask({ store: store as never, taskId: row.id });

    // Resolved from the column: the first forward node at or after the planning lane.
    expect(result).toMatchObject({ kind: "resumed", nodeId: "implement" });
    expect(row.externalBlock).toBeNull();
    expect(row.column).toBe("planning");
    expect(items.at(-1)).toMatchObject({ state: "runnable", sourceColumn: "planning" });
  });

  it("resumes a closure park held in the review lane (the RUFU-292 shape)", async () => {
    const row = closureParkedTask({
      column: "review",
      // RUFU-292 measured `failed`, not `blocked`: a step failed after the park.
      status: "failed",
      externalBlock: {
        origin: "operator-closure",
        code: "OPERATOR_CLOSE_REQUIRED",
        message: "already delivered - operator close required",
        source: "agent-declaration",
        blockedAt: "2026-10-12T00:00:00.000Z",
        resume: { column: "review", nodeId: "code-review", currentStep: 2 },
      },
    } as Partial<Task> as Task);
    const { store, items } = createStore(row);

    const result = await resumeExternallyBlockedTask({ store: store as never, taskId: row.id });

    expect(result).toMatchObject({ kind: "resumed", nodeId: "code-review" });
    expect(row.externalBlock).toBeNull();
    expect(isTaskParkedAgainstRediscovery(row)).toBe(false);
    expect(items.at(-1)).toMatchObject({ nodeId: "code-review", state: "runnable" });
  });

  it("leaves the fence standing and never half-restarts when the resume publication fails", async () => {
    /*
    Defensive half of the door, asserted as the invariant that actually matters.

    `resumeExternallyBlockedTask` owns the closure park, so the generic retry path must never run while a
    fence stands: that path resets counters, wipes `status`/`error` and, on a planning lane, deletes
    PROMPT.md - all while the fence survives, producing a card that looks restarted and is still frozen.
    When the resume throws (a withheld continuation publication is the reachable shape), the exception
    propagates out of the route, so the generic branch is never reached and the fence is untouched. The
    operator sees an error, which is honest; what must be impossible is a silent half-clear.

    Stated plainly because the tempting wrong fix is to catch-and-continue here: routing a failed resume
    INTO the generic retry would be strictly worse than the 500 it replaces.
    */
    const row = closureParkedTask();
    const before = structuredClone(row);
    const { store } = createStore(row);
    vi.mocked(store.replaceActiveTaskWorkflowContinuation).mockRejectedValue(new Error("publication withheld"));

    const response = await performRequest(createApp(store), "POST", "/api/tasks/FN-209/retry");

    expect(response.status).toBeGreaterThanOrEqual(500);
    // The disposition is fully intact: fence, pause mirror and status all as they were.
    expect(row.externalBlock).not.toBeNull();
    expect(row.externalBlock?.code).toBe("OPERATOR_CLOSE_REQUIRED");
    expect(row.paused).toBe(true);
    expect(row.status).toBe(before.status);
    expect(row.error).toBe(before.error);
    // And the generic retry's signature writes did not happen.
    expect(row.steps).toEqual(before.steps);
    expect(row.currentStep).toBe(before.currentStep);
  });
});
