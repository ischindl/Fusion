// @vitest-environment node
/*
FNXC:SpecReviseClaimability 2026-12-15-18:45 (RUFU-1274):
A spec-revision request on a card standing where its own workflow plans used to be a silent no-op:
the route logged the revision line, answered 200, and dispatched no planning session, so the next
round received a byte-identical spec and returned the same REVISE (measured on the stash board:
STAS-412/427/428/429 with 3-10 hours between the last revision and the last "Planning using model"
line). These tests assert the OUTCOME of a revision round, not its logging aesthetics: the card must
end provably at the column the shared replan resolver names, or the request must refuse with a named
machine code. Every assertion here fails on the pre-fix tree for a documented reason:
  - S1/S2 (carrier survival): the non-preserve arm patched a bare `{ status: "needs-replan" }` and
    never cleared `approvedPlanFingerprint` / `awaitingApprovalReason`.
  - S2 (destination): the pre-fix move arm answered the destination with `resolveIntakeColumnForTask`
    (intake-first), not the shared `resolveReplanTargetColumn` the engine's replan seam uses.
  - S3 (silent park): the pre-fix move arm moved the card to an UNDECLARED column ("triage" fallback)
    or parked it where no claimant scans, answering 200 with no refusal code.
  - S4 (ledger): an operator request must never charge or cheat the plan-review ledger.
*/
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import type { Task, TaskStore } from "@fusion/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApiRoutes } from "../routes.js";
import { request as performRequest } from "../test-request.js";

const NO_PLANNING_COLUMN_CODE = "spec-revision-no-planning-column";

/*
S1 fixture: a workflow whose planning column is also its intake+hold lane. `resolveReplanTargetColumn`
resolves `planning` (hold before intake), so a card already standing there is served in place.
*/
const IN_PLACE_IR = {
  version: "v2",
  name: "in-place replanning",
  columns: [
    { id: "planning", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold" }] },
    { id: "building", name: "Building", traits: [{ trait: "wip" }] },
  ],
  nodes: [
    { id: "start", kind: "start", column: "planning" },
    { id: "plan-review", kind: "prompt", column: "planning" },
    { id: "execute", kind: "execute", column: "building" },
  ],
  edges: [{ from: "start", to: "execute" }],
} as never;

/*
S2 fixture: the IR declares BOTH a `triage` column (intake+hold) and a `todo` column, with the
planning node in `todo`. The shared resolver answers `triage` (triage is checked first), while the
pre-fix `resolveIntakeColumnForTask` also answers `planning`... no: it answers the first intake
column, which is `triage` here too — the discriminating case is the resolver DISAGREEMENT the
Mission names: three predicates gave three answers on real boards. What S2 pins is the call SHAPE
(`moveSource: "user"`) and the post-write re-read, against a card standing away from the resolved
column.
*/
const SPLIT_IR = {
  version: "v2",
  name: "split lanes",
  columns: [
    { id: "triage", name: "Triage", traits: [{ trait: "intake" }, { trait: "hold" }] },
    { id: "todo", name: "Ready", traits: [{ trait: "hold" }] },
    { id: "building", name: "Building", traits: [{ trait: "wip" }] },
  ],
  nodes: [
    { id: "start", kind: "start", column: "triage" },
    { id: "plan-review", kind: "prompt", column: "todo" },
    { id: "execute", kind: "execute", column: "building" },
  ],
  edges: [{ from: "start", to: "execute" }],
} as never;

/*
S3 fixture: no intake/hold flag and no triage/todo column. The shared resolver answers `undefined`
("this workflow declares nowhere to replan"); the request must refuse with a named code instead of
parking the card in a column its own workflow never declared.
*/
const NO_PLANNING_IR = {
  version: "v2",
  name: "no planning lane",
  columns: [
    { id: "building", name: "Building", traits: [{ trait: "wip" }] },
    { id: "review", name: "Review", traits: [{ trait: "humanReview" }] },
  ],
  nodes: [
    { id: "start", kind: "start", column: "building" },
    { id: "execute", kind: "execute", column: "building" },
  ],
  edges: [{ from: "start", to: "execute" }],
} as never;

function taskFixture(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-1274",
    title: "Spec revise claimability",
    description: "Revise the plan",
    column: "planning",
    status: "awaiting-approval",
    awaitingApprovalReason: "human-plan-approval",
    approvedPlanFingerprint: "stale-fingerprint",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    workflowStepResults: [
      { workflowStepId: "plan-review", workflowStepName: "Plan Review", status: "passed" },
    ],
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function createStore(row: Task, rootDir: string, ir: unknown): TaskStore {
  const applyPatch = (patch: Partial<Task>) => {
    for (const [key, value] of Object.entries(patch)) {
      (row as unknown as Record<string, unknown>)[key] = value;
    }
  };
  return {
    getRootDir: vi.fn(() => rootDir),
    getSettings: vi.fn().mockResolvedValue({}),
    getSettingsFast: vi.fn().mockResolvedValue({}),
    getTask: vi.fn(async () => structuredClone(row)),
    listTasks: vi.fn(async () => [structuredClone(row)]),
    searchTasks: vi.fn().mockResolvedValue([]),
    findRecentTasksBySourceParentTaskId: vi.fn().mockResolvedValue([]),
    createTask: vi.fn(async (input: Partial<Task>) => {
      applyPatch(input);
      return structuredClone(row);
    }),
    getTaskWorkflowSelectionAsync: vi.fn().mockResolvedValue({ workflowId: "wf-claimability" }),
    getWorkflowDefinition: vi.fn().mockResolvedValue({ id: "wf-claimability", name: "Claimability", ir }),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      applyPatch(patch);
      return structuredClone(row);
    }),
    moveTask: vi.fn(async (_id: string, column: string) => {
      row.column = column;
      return structuredClone(row);
    }),
    logEntry: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    off: vi.fn(),
    getProjectScopedPluginMcpServers: vi.fn().mockResolvedValue([]),
  } as unknown as TaskStore;
}

function createApp(store: TaskStore) {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(store));
  return app;
}

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(ir: unknown, overrides: Partial<Task> = {}) {
  const root = await mkdtemp(join(tmpdir(), "fusion-spec-revise-claimability-"));
  roots.push(root);
  const taskDir = join(root, ".fusion", "tasks", "FN-1274");
  await mkdir(taskDir, { recursive: true });
  const promptPath = join(taskDir, "PROMPT.md");
  await writeFile(promptPath, "# Existing plan\n\n## Steps\n\n### Step 0: Revise\n");
  const row = taskFixture(overrides);
  const store = createStore(row, root, ir);
  return { root, promptPath, row, store, app: createApp(store) };
}

function logEntryCalls(store: TaskStore): string[] {
  return vi.mocked(store.logEntry).mock.calls.map((call) => `${String(call[1])} ${String(call[2] ?? "")}`);
}

describe("POST /tasks/:id/spec/revise reaches a planning claimant or names its refusal", () => {
  it("S1: a card in its workflow's planning column is re-planned in place with carriers cleared and the handoff named", async () => {
    const { promptPath, row, store, app } = await setup(IN_PLACE_IR);

    const response = await performRequest(app, "POST", "/api/tasks/FN-1274/spec/revise", JSON.stringify({
      feedback: "add retry guard",
    }), { "Content-Type": "application/json" });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    // The revision round is recorded with the operator's feedback verbatim.
    expect(store.logEntry).toHaveBeenCalledWith("FN-1274", "AI spec revision requested", "add retry guard");
    // One further history line names the planning handoff with the measured column.
    const handoffLines = logEntryCalls(store).filter((line) => line.includes("planning") && line.includes("'planning'"));
    expect(handoffLines.length).toBeGreaterThanOrEqual(1);
    // No move: the card already stands where the resolver says replanning happens.
    expect(store.moveTask).not.toHaveBeenCalled();
    // The approval carriers are cleared by the SAME round — the pre-fix bare patch left the
    // fingerprint truthy so the card kept looking approved without a new plan.
    expect(row.status).toBe("needs-replan");
    expect(row.approvedPlanFingerprint).toBeNull();
    expect(row.awaitingApprovalReason).toBeNull();
    expect(row.workflowStepResults?.[0]).toMatchObject({ supersededReason: "respecify" });
    // The stale spec is removed so replanning starts from the description and feedback.
    await expect(readFile(promptPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    // The response is built from the persisted row, not a pre-write read.
    expect(response.body).toMatchObject({ column: "planning", status: "needs-replan" });
  });

  it("S1b: preservePlan keeps the spec, clears the carriers, and still names the handoff", async () => {
    const { promptPath, row, store, app } = await setup(IN_PLACE_IR);

    const response = await performRequest(app, "POST", "/api/tasks/FN-1274/spec/revise", JSON.stringify({
      feedback: "add retry guard",
      preservePlan: true,
    }), { "Content-Type": "application/json" });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    await expect(readFile(promptPath, "utf8")).resolves.toContain("# Existing plan");
    expect(row.status).toBe("needs-replan");
    expect(row.approvedPlanFingerprint).toBeNull();
    expect(row.awaitingApprovalReason).toBeNull();
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(logEntryCalls(store).filter((line) => line.includes("'planning'")).length)
      .toBeGreaterThanOrEqual(1);
  });

  it("S2: a card away from the resolved replanning column is moved there user-sourced and re-read after the move", async () => {
    const { row, store, app } = await setup(SPLIT_IR, { column: "todo" });

    const response = await performRequest(app, "POST", "/api/tasks/FN-1274/spec/revise", JSON.stringify({
      feedback: "use a smaller scope",
    }), { "Content-Type": "application/json" });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    // The destination is the shared resolver's answer (triage is declared and checked first),
    // moved with the user-sourced shape /tasks/:id/spec/rebuild already uses.
    expect(store.moveTask).toHaveBeenCalledWith("FN-1274", "triage", expect.objectContaining({
      moveSource: "user",
    }));
    // The persisted row read back is the moved one; the response is not built from a pre-move read.
    expect(row.column).toBe("triage");
    expect(row.status).toBe("needs-replan");
    expect(row.approvedPlanFingerprint).toBeNull();
    expect(row.awaitingApprovalReason).toBeNull();
    expect(response.body).toMatchObject({ column: "triage", status: "needs-replan" });
  });

  it(`S3: a workflow declaring no replanning column refuses with the ${NO_PLANNING_COLUMN_CODE} code and mutates nothing`, async () => {
    const { promptPath, row, store, app } = await setup(NO_PLANNING_IR, {
      column: "building",
      status: null,
      awaitingApprovalReason: null,
      approvedPlanFingerprint: null,
    });

    const response = await performRequest(app, "POST", "/api/tasks/FN-1274/spec/revise", JSON.stringify({
      feedback: "please replan",
    }), { "Content-Type": "application/json" });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(response.body)).toContain(NO_PLANNING_COLUMN_CODE);
    // The feedback is still recorded, and the refusal is a NAMED history line carrying the same token.
    expect(store.logEntry).toHaveBeenCalledWith("FN-1274", "AI spec revision requested", "please replan");
    expect(logEntryCalls(store).some((line) => line.includes(NO_PLANNING_COLUMN_CODE))).toBe(true);
    // Nothing else mutated: no needs-replan patch, no move, PROMPT.md untouched, carriers untouched.
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(row.column).toBe("building");
    expect(row.status).toBeNull();
    await expect(readFile(promptPath, "utf8")).resolves.toContain("# Existing plan");
  });

  it("S4: an operator request never charges or cheats the plan-review ledger", async () => {
    // Run each scenario against a fresh store and collect every produced line.
    const allLines: string[] = [];
    const scenarios: Array<[unknown, Partial<Task>]> = [
      [IN_PLACE_IR, {}],
      [SPLIT_IR, { column: "todo" }],
      [NO_PLANNING_IR, { column: "building", status: null, awaitingApprovalReason: null, approvedPlanFingerprint: null }],
    ];
    for (const [ir, overrides] of scenarios) {
      const fresh = await setup(ir, overrides);
      await performRequest(fresh.app, "POST", "/api/tasks/FN-1274/spec/revise", JSON.stringify({
        feedback: "ledger probe",
      }), { "Content-Type": "application/json" });
      allLines.push(...logEntryCalls(fresh.store));
    }
    for (const line of allLines) {
      expect(line).not.toMatch(/attempt \d+\//);
      expect(line).not.toContain("Workflow revision key:");
    }
  });
});