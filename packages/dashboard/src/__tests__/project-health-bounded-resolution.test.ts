/*
FNXC:WorkflowResolutionReadAmplification 2026-11-29-22:45 (RUFU-588):
THE HEALTH ROUTE IS THE HOTTEST PER-CARD RESOLVER ON THE DASHBOARD, and this test is the reason it stopped
being one.

Two production heaps of the same dashboard process (486 MB self at one minute, 2.4 GB self at 28 minutes)
resolved through the suspended Generator frames of `resolveWorkflowIrForTask*` as the dominant retainer of
materialized board rows. `GET /api/projects/:id/health` carried that shape twice over: it lists the WHOLE
project and then walks it in two separate loops — one for the active count, one for the completed count —
each resolving per card through a shared IR cache and NO selection cache. A monitoring poller refreshing
that view therefore issued up to two `task_workflow_selection` SELECTs per card and parked a frame per card
per refresh, with the frame pinning the board batch it was iterating.

Two assertions, because the two failure modes are independent:

1. THE READ SHAPE, counted at the store seam. A cache-size assertion would prove nothing: the old code had a
   cache, and it bounded only DEFINITION reads. So the fake counts actual `getTaskWorkflowSelection*` calls.
2. THE RESPONSE SHAPE, asserted key-for-key. The counts on this route are operator-facing numbers, and a
   conversion that quietly redefines "active" or "completed" while getting the read count right is a defect
   nobody wants. A `toThrow`-free exact-key assertion is what makes "preserve the response shape exactly"
   checkable rather than aspirational.
*/
// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { createApiRoutes } from "../routes.js";
import { request as performRequest } from "../test-request.js";
import { getOrCreateProjectStore } from "../project-store-resolver.js";

/*
The route resolves its board through the PROJECT-SCOPED store resolver, not the store handed to
`createApiRoutes` — that is the whole point of the route, which must count the project it was asked about.
So the seam under test has to be swapped at the module boundary, keeping the rest of the resolver's exports
intact so nothing else in the loaded graph notices.
*/
vi.mock("../project-store-resolver.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../project-store-resolver.js")>()),
  getOrCreateProjectStore: vi.fn(),
}));

const HEALTH_IR = {
  version: "v2",
  id: "custom:wf-health",
  name: "health-route",
  nodes: [{ id: "start", kind: "start" }, { id: "build", kind: "execute", column: "building" }],
  edges: [{ from: "start", to: "build" }],
  columns: [
    { id: "queue", label: "Queue", traits: [{ trait: "intake" }] },
    { id: "building", label: "Building", traits: [{ trait: "wip" }] },
    { id: "shipped", label: "Shipped", traits: [{ trait: "complete" }] },
  ],
} as unknown as WorkflowIr;

interface Counters {
  batched: number;
  singles: number;
  definitions: number;
}

function card(index: number, column: string): Task {
  return {
    id: `FN-${String(index).padStart(4, "0")}`,
    title: `Card ${index}`,
    description: "",
    column,
    status: null,
    paused: false,
    userPaused: false,
    dependencies: [],
    log: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as unknown as Task;
}

function buildStore(tasks: Task[]): { store: TaskStore; counters: Counters } {
  const counters: Counters = { batched: 0, singles: 0, definitions: 0 };
  const selection = { workflowId: "wf-health", stepIds: null };

  const store = {
    getWorkflowSettingsProjectId: () => "p1",
    getProjectId: () => "p1",
    getRootDir: () => process.cwd(),
    getSettings: vi.fn(async () => ({})),
    /*
    Counted at the seam, never inferred from cache size. BOTH singular spellings are instrumented: the
    resolver reaches for the async one on a PostgreSQL-shaped store and the sync one elsewhere, and a fake
    that watches only one would report zero reads for a run that issued plenty.
    */
    getTaskWorkflowSelectionsAsync: vi.fn(async (taskIds: readonly string[]) => {
      counters.batched += 1;
      return new Map(taskIds.map((id) => [id, selection]));
    }),
    getTaskWorkflowSelectionAsync: vi.fn(async (taskId: string) => {
      counters.singles += 1;
      void taskId;
      return selection;
    }),
    getTaskWorkflowSelection: vi.fn((taskId: string) => {
      counters.singles += 1;
      void taskId;
      return selection;
    }),
    getWorkflowDefinition: vi.fn(async (workflowId: string) => {
      counters.definitions += 1;
      return workflowId === "wf-health"
        ? { ir: structuredClone(HEALTH_IR), ownedByProjectId: null, archivedAt: null }
        : null;
    }),
    listTasks: vi.fn(async () => tasks.map((task) => ({ ...task }))),
  };
  return { store: store as unknown as TaskStore, counters };
}

const centralCore = {
  isInitialized: () => true,
  init: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  getProject: vi.fn(async (id: string) => ({ id, status: "active" })),
  getProjectHealth: vi.fn(async () => null),
} as never;

function appFor(store: TaskStore) {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(store, { centralCore } as never));
  app.use((_req, res) => res.status(404).json({ error: "Not found" }));
  return app;
}

/** Twelve cards on ONE workflow: nine active, three landed in the workflow's own complete lane. */
const BOARD = [
  ...Array.from({ length: 6 }, (_, i) => card(i, "queue")),
  ...Array.from({ length: 3 }, (_, i) => card(6 + i, "building")),
  ...Array.from({ length: 3 }, (_, i) => card(9 + i, "shipped")),
];

describe("project health resolves the board in batch, not per card (RUFU-588)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("answers a twelve-card board with zero per-card selection reads", async () => {
    const { store, counters } = buildStore(BOARD);
    vi.mocked(getOrCreateProjectStore).mockResolvedValue(store);

    const response = await performRequest(appFor(store), "GET", "/api/projects/p1/health");

    expect(response.status).toBe(200);
    // The bound, counted at the seam. Before this conversion the same request cost twenty-four singular
    // reads: twelve cards across two loops, each paying its own `task_workflow_selection` SELECT.
    expect(counters.singles).toBe(0);
    expect(counters.batched).toBeLessThanOrEqual(1);
    // Definitions stay bounded by DISTINCT WORKFLOW — one here — not by board size.
    expect(counters.definitions).toBeLessThanOrEqual(1);
  });

  it("keeps the response shape and every count on it byte-identical", async () => {
    const { store } = buildStore(BOARD);
    vi.mocked(getOrCreateProjectStore).mockResolvedValue(store);

    const response = await performRequest(appFor(store), "GET", "/api/projects/p1/health");
    const body = response.body as Record<string, unknown>;

    /*
    The key SET, asserted exactly. The route builds its answer by spreading a synthesized `healthBase`, so a
    dropped or renamed field is invisible to a `toMatchObject` assertion and visible to the operator.
    */
    expect(Object.keys(body).sort()).toEqual([
      "activeTaskCount",
      "inFlightAgentCount",
      "projectId",
      "status",
      "totalTasksCompleted",
      "totalTasksFailed",
      "updatedAt",
    ]);
    /*
    And the NUMBERS, computed from the workflow's own lanes rather than a literal: nine cards are not in
    `shipped`, three are. Both loops were converted, so both halves of the pair must still agree with the
    board they describe.
    */
    expect(body.activeTaskCount).toBe(9);
    expect(body.totalTasksCompleted).toBe(3);
    expect(body.inFlightAgentCount).toBe(0);
    expect(body.projectId).toBe("p1");
    expect(body.status).toBe("active");
  });

  it("still answers when a card's workflow cannot be resolved at all", async () => {
    const broken = { workflowId: "wf-gone", stepIds: null };
    const { store, counters } = buildStore(BOARD);
    store.getTaskWorkflowSelectionsAsync = vi.fn(async (ids: readonly string[]) =>
      new Map(ids.map((id) => [id, broken]))) as TaskStore["getTaskWorkflowSelectionsAsync"];
    vi.mocked(getOrCreateProjectStore).mockResolvedValue(store);

    const response = await performRequest(appFor(store), "GET", "/api/projects/p1/health");

    // A selection naming a workflow that does not exist degrades to the DEFAULT lineage, and the counts
    // then come from that lineage's lanes — the legacy `done` fallback, not a thrown error and not a zero.
    expect(response.status).toBe(200);
    expect((response.body as Record<string, unknown>).totalTasksCompleted).toBe(0);
    expect(counters.singles).toBe(0);
  });
});
