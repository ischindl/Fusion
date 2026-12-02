/*
FNXC:GateEvidenceRead 2026-12-01-20:11 (RUFU-606):
`fn task show` is BOTH the operator's own terminal read and the shape an agent CLI lane parses, and it
printed an identity header, Steps and a log tail while naming no gate and no merge fact. This file drives
the REAL command path (`runTaskShow` -> `getBoardCommandContext`/`resolveProject` -> `runTaskShowWithStore`)
and asserts the SHARED `@fusion/core` projection appears verbatim on stdout, so the CLI cannot drift from
the four tool surfaces that render the same block.

WHY A DUCK-TYPED STORE AND NOT THE PG HARNESS: the intended seed was the `task-retry.test.ts` PG harness
(creating a real card and seeding via TaskStore.updateTask). It could not run in this execution
environment: the PostgreSQL test target is not usable by this process - a foreign server squats the default
localhost:5432 so `pnpm pg:test:up` refuses with `refuse-unprovable`, and the bootstrap role answers
`admin-ddl-denied`, so the isolated test database cannot be created. A skipped pgDescribe returns exit 0
over zero assertions, which is not evidence. The store round-trip is therefore not what is proven here; the
surface under test is the CLI's *rendering* of the shared projection, and `runTaskShowWithStore` reads the
store only through `getTask`/`getSettings`, so a duck-typed store drives the same print path. The
merge-facts-sourced-from-`mergeDetails`-only invariant (the anti-cast guard) is pinned where it belongs - in
the core projection test - because all five surfaces share that one renderer.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderTaskGateEvidenceSection, type Task, type TaskStore } from "@fusion/core";

// runTaskShow resolves its store through project-context.resolveProject(), independent of any extension
// cache. Redirect it to a context carrying the duck-typed store the fixture is served from.
const resolveProjectMock = vi.hoisted(() => vi.fn());
const closeProjectStoreMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../project-context.js", () => ({
  resolveProject: resolveProjectMock,
  closeProjectStore: closeProjectStoreMock,
  asLocalProjectContext: (store: unknown) => ({
    projectId: process.cwd(),
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    resolvedFrom: "cwd-fallback",
    store,
  }),
}));

import { runTaskShow } from "../commands/task.js";

function card(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-326",
    title: "gate evidence readable from the CLI",
    description: "Read gate and merge evidence off a big card",
    column: "in-review",
    status: "in-review",
    dependencies: ["RUFU-300"],
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 1,
    log: [{ timestamp: "2026-10-08T17:00:00.000Z", action: "started" }],
    createdAt: "2026-10-08T17:00:00.000Z",
    updatedAt: "2026-10-08T17:40:00.000Z",
    // Larger than the report's 105 KiB card - the size class a reader never reaches by hand.
    prompt: `# Task: RUFU-326\n${"specification body\n".repeat(4_000)}`,
    enabledWorkflowSteps: ["plan-review", "code-review", "post-merge-verification"],
    workflowStepResults: [
      {
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "passed",
        phase: "pre-merge",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        completedAt: "2026-10-08T12:00:00.000Z",
      },
      {
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        status: "passed",
        phase: "pre-merge",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        completedAt: "2026-10-08T13:00:00.000Z",
      },
    ],
    mergeDetails: {
      mergedAt: "2026-10-08T13:09:46.501Z",
      mergeConfirmed: true,
      commitSha: "2b14f9b0972a",
    },
    ...overrides,
  } as Task;
}

async function showWith(task: Task): Promise<string> {
  const store = {
    getTask: vi.fn(async (id: string) => {
      if (id !== task.id) throw new Error(`not found: ${id}`);
      return task;
    }),
    getSettings: vi.fn(async () => ({})),
  } as unknown as TaskStore;
  resolveProjectMock.mockResolvedValue({
    store,
    projectId: "test-project",
    projectPath: "/tmp/rufu-606-cli",
    projectName: "test",
    isRegistered: false,
  });

  const logs: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(" "));
  });
  await runTaskShow(task.id);
  return logs.join("\n");
}

describe("fn task show gate/merge evidence (RUFU-606)", () => {
  beforeEach(() => {
    resolveProjectMock.mockReset();
    closeProjectStoreMock.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resolveProjectMock.mockReset();
    closeProjectStoreMock.mockClear();
  });

  it("prints the shared projection, the zero-row gate, and explicit merge keys", async () => {
    const task = card();
    expect(task.prompt!.length).toBeGreaterThan(50_000);

    const out = await showWith(task);

    expect(out).toContain(renderTaskGateEvidenceSection(task));
    expect(out).toContain(
      "gate post-merge-verification: enabled, no-result (zero result rows - gate has not run)",
    );
    expect(out).toContain("gate code-review: status=passed phase=pre-merge verdict=APPROVE_WITH_NOTES");
    expect(out).toContain(
      "merge: mergedAt=2026-10-08T13:09:46.501Z mergeConfirmed=true commitSha=2b14f9b0972a",
    );
    // A never-bypassed card must not leak the bypass audit tokens into a byte-searchable stdout.
    expect(out).not.toMatch(/bypassed(At|By|From)=/);
  });

  it("prints the evidence block ahead of the Steps list and the log tail", async () => {
    const out = await showWith(card());
    expect(out.indexOf("Gate & merge evidence")).toBeLessThan(out.indexOf("Steps ("));
    expect(out.indexOf("Gate & merge evidence")).toBeLessThan(out.indexOf("Log (last"));
  });

  it("marks a retired planning episode as not current evidence on the operator CLI too", async () => {
    const task = card({
      id: "RUFU-606-S",
      column: "todo",
      status: "todo",
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "Plan Review",
          status: "passed",
          phase: "pre-merge",
          verdict: "APPROVE",
          verdictRequired: true,
          supersededAt: "2026-10-05T11:00:00.000Z",
          supersededReason: "respecify",
        },
      ],
      mergeDetails: undefined,
    });

    const out = await showWith(task);
    const line = out.split("\n").find((entry) => entry.trim().startsWith("gate plan-review: "))!;

    expect(line).toBeDefined();
    expect(line.indexOf("superseded (not current evidence)")).toBeLessThan(line.indexOf("status="));
    expect(out).toContain("supersededAt=2026-10-05T11:00:00.000Z supersededReason=respecify");
    // The retired row still ran, so it must never be reported as an enabled gate with zero results.
    expect(out).not.toContain("gate plan-review: enabled, no-result");
  });

  it("prints a fresh card's merge keys explicitly as null/false rather than omitting them", async () => {
    const task = card({
      id: "RUFU-606-F",
      column: "todo",
      status: "todo",
      prompt: "small fresh card",
      enabledWorkflowSteps: undefined,
      workflowStepResults: undefined,
      mergeDetails: undefined,
    });

    const out = await showWith(task);
    expect(out).toContain("merge: mergedAt=null mergeConfirmed=false commitSha=null");
    // No enabledWorkflowSteps recorded is the "not determined" signal, never a claim of zero gates.
    expect(out).toContain("enabledGates: unknown (enabledWorkflowSteps absent - zero gates NOT proven)");
    expect(out).not.toContain("enabled, no-result");
  });
});
