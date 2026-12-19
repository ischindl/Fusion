/*
FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096):
AC2/AC3 authority for the ownership read: ONE fixture set fed to the engine list tool, the engine show
tool, triage's own copies, and the dashboard planning-board pair, asserting every surface prints the
byte-identical `formatTaskOwnershipToken` value computed by the ONE core derivation. The surfaces
cannot be pointed at different answers because they all render the same two core formatters — this
test proves they were wired to them.

The pi extension's registered tools resolve through a package-local pg harness (extension.ts imports
`@fusion/engine`, so importing it here would be circular); its runtime token contract is asserted in
`packages/cli/src/__tests__/extension-task-tools.test.ts` against the SAME core-derived expected
token, and this file additionally proves structurally (source read, the established engine-test
pattern) that the pi registration wires the same guarded helpers.

The regression pair this file exists for: the RUFU-454 shape (execution lane + branch + worktree +
`firstExecutionAt`, both agent columns NULL) must answer `lane-held`, while the planner-scratch shape
(intake lane + the same branch + worktree, NO execution stamp) must answer `unassigned`. Pre-fix both
shapes were silent — the mirror dropped the cleared assignment key and no read named a holder — and a
coordinator re-bound a live card on the strength of the missing key.
*/
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  deriveTaskOwnership,
  formatTaskOwnershipToken,
  type TaskOwnershipInput,
  type TaskStore,
} from "@fusion/core";
import { createTaskListTool, createTaskShowTool, createTaskSearchTool } from "../agent-tools.js";
import { TriageProcessor } from "../triage.js";
import { createPlanningBoardTools } from "../../../dashboard/src/planning-board-tools.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** The six data states under test (Surface Enumeration rows a–f plus the sticky-stamp rebound). */
function ownershipInput(overrides: Partial<TaskOwnershipInput> & { column: string }): TaskOwnershipInput {
  return {
    assignedAgentId: overrides.assignedAgentId,
    checkedOutBy: overrides.checkedOutBy,
    column: overrides.column,
    status: overrides.status,
    firstExecutionAt: overrides.firstExecutionAt,
    executionStartedAt: overrides.executionStartedAt,
  };
}

const STAMP = "2026-11-18T19:00:00.000Z";

/** The lying fixture: the RUFU-454 shape — branch + worktree AND an execution stamp, no agent field. */
const LANE_HELD = {
  id: "RUFU-454",
  title: "Held by the lane",
  description: "Execution-lane card after its assignment was cleared by the handoff.",
  column: "in-progress",
  dependencies: [],
  steps: [],
  branch: "fusion/rufu-454",
  worktree: ".fusion/worktrees/rufu-454",
  firstExecutionAt: STAMP,
} as const;

/** The planner-scratch fixture: the same branch + worktree with NO execution stamp. */
const PLANNER_SCRATCH = {
  id: "RUFU-500",
  title: "Planner scratch",
  description: "Intake card carrying a planning-time worktree the pre-execution sweep may remove.",
  column: "todo",
  dependencies: [],
  steps: [],
  branch: "fusion/rufu-500",
  worktree: ".fusion/worktrees/rufu-500",
} as const;

const FRESH_INTAKE = {
  id: "RUFU-501",
  title: "Fresh intake",
  description: "No ownership sources at all.",
  column: "todo",
  dependencies: [],
  steps: [],
} as const;

const AGENT_ASSIGNED = {
  id: "RUFU-502",
  title: "Agent assigned",
  description: "Durable assignment still valued.",
  column: "in-progress",
  dependencies: [],
  steps: [],
  assignedAgentId: "agent-abc",
} as const;

/** The sticky-stamp rebound (FN-8596 class): old execution stamps on a planner-lane needs-replan card. */
const STICKY_REBOUND = {
  id: "RUFU-503",
  title: "Rebounded to planning",
  description: "Execution stamps left behind by a previous run.",
  column: "todo",
  dependencies: [],
  steps: [],
  status: "needs-replan",
  firstExecutionAt: STAMP,
} as const;

const LEASE_HELD = {
  id: "RUFU-504",
  title: "Lease held",
  description: "A checkout lease names its holder outright.",
  column: "in-review",
  dependencies: [],
  steps: [],
  checkedOutBy: "agent-lease",
} as const;

const ALL_FIXTURES = [LANE_HELD, PLANNER_SCRATCH, FRESH_INTAKE, AGENT_ASSIGNED, STICKY_REBOUND, LEASE_HELD];

/** The expected token per fixture, computed through the ONE core derivation. */
function expectedToken(fixture: (typeof ALL_FIXTURES)[number]): string {
  return formatTaskOwnershipToken(deriveTaskOwnership({
    assignedAgentId: (fixture as { assignedAgentId?: string }).assignedAgentId,
    checkedOutBy: (fixture as { checkedOutBy?: string }).checkedOutBy,
    column: fixture.column,
    status: (fixture as { status?: string }).status,
    firstExecutionAt: (fixture as { firstExecutionAt?: string }).firstExecutionAt,
    executionStartedAt: (fixture as { executionStartedAt?: string }).executionStartedAt,
  }));
}

/** Extract the owner token rendered on one line (the compact cross-surface contract). */
function tokenIn(line: string): string | undefined {
  return line.match(/owner:\S+/)?.[0];
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  return content?.[0]?.text ?? "";
}

/**
 * A board store whose work-item read is EMPTY and WORKING, so an unassigned card answers `unassigned`
 * everywhere (an unavailable read would honestly answer `unknown` instead — covered separately).
 */
function createBoardStore(rows: ReadonlyArray<Record<string, unknown>>, opts: { workItemsThrow?: boolean } = {}): TaskStore {
  return {
    isBackendMode: () => false,
    on: vi.fn(),
    listTasks: vi.fn(async () => rows),
    searchTasks: vi.fn(async () => rows),
    getTask: vi.fn(async (id: string) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row) throw new Error(`not found: ${id}`);
      return row;
    }),
    listWorkflowWorkItemsForTask: vi.fn(async () => {
      if (opts.workItemsThrow) throw new Error("work-item read unavailable");
      return [];
    }),
    getWorkflowDefinition: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(async () => null),
    getSettings: vi.fn(async () => ({})),
  } as unknown as TaskStore;
}

describe("RUFU-1096 every agent-facing read prints one ownership answer", () => {
  it("engine fn_task_list rows carry the core-derived token for every state", async () => {
    const result = await createTaskListTool(createBoardStore(ALL_FIXTURES as unknown as Array<Record<string, unknown>>))
      .execute("l1", {} as never);
    const text = textOf(result);
    for (const fixture of ALL_FIXTURES) {
      const line = text.split("\n").find((candidate) => candidate.includes(fixture.id));
      expect(line, `no row for ${fixture.id}`).toBeDefined();
      expect(tokenIn(line!), `row for ${fixture.id} carries no owner token`).toBe(expectedToken(fixture));
    }
  });

  it("engine fn_task_search rows carry the same token as the list rows", async () => {
    const list = textOf(await createTaskListTool(createBoardStore(ALL_FIXTURES as unknown as Array<Record<string, unknown>>))
      .execute("l2", {} as never));
    const search = textOf(await createTaskSearchTool(createBoardStore(ALL_FIXTURES as unknown as Array<Record<string, unknown>>))
      .execute("s1", { query: "RUFU" } as never));
    for (const fixture of ALL_FIXTURES) {
      const listToken = tokenIn(list.split("\n").find((line) => line.includes(fixture.id))!);
      const searchToken = tokenIn(search.split("\n").find((line) => line.includes(fixture.id))!);
      expect(searchToken, `search row for ${fixture.id}`).toBe(listToken);
    }
  });

  it("engine fn_task_show renders the identical token as the row (AC2)", async () => {
    for (const fixture of ALL_FIXTURES) {
      const store = createBoardStore([fixture] as unknown as Array<Record<string, unknown>>);
      const shown = textOf(await createTaskShowTool(store).execute("sh", { id: fixture.id } as never));
      expect(shown).toContain("Owner:");
      expect(tokenIn(shown), `show output for ${fixture.id}`).toBe(expectedToken(fixture));
      // The line and the row must quote the SAME token, not merely both contain one.
      const listed = textOf(await createTaskListTool(createBoardStore([fixture] as unknown as Array<Record<string, unknown>>))
        .execute("l3", {} as never));
      expect(tokenIn(listed.split("\n").find((line) => line.includes(fixture.id))!)).toBe(tokenIn(shown));
    }
  });

  it("triage's own fn_task_list and fn_task_show copies agree with the factory", async () => {
    const store = createBoardStore(ALL_FIXTURES as unknown as Array<Record<string, unknown>>);
    const processor = new TriageProcessor(store, "/tmp/rufu-1096-ownership");
    const tools = (processor as unknown as {
      createTriageTools: (opts: unknown) => Array<{ name: string; execute: (...args: never[]) => Promise<unknown> }>;
    }).createTriageTools({ parentTaskId: "RUFU-1096" });
    const listTool = tools.find((tool) => tool.name === "fn_task_list")!;
    const showTool = tools.find((tool) => tool.name === "fn_task_show")!;

    const listText = textOf(await listTool.execute("tl", {} as never));
    for (const fixture of ALL_FIXTURES) {
      const line = listText.split("\n").find((candidate) => candidate.includes(fixture.id));
      expect(line, `triage row for ${fixture.id}`).toBeDefined();
      expect(tokenIn(line!), `triage row token for ${fixture.id}`).toBe(expectedToken(fixture));
    }

    for (const fixture of ALL_FIXTURES) {
      const shown = textOf(await showTool.execute("ts", { id: fixture.id } as never));
      expect(tokenIn(shown), `triage show token for ${fixture.id}`).toBe(expectedToken(fixture));
    }
  });

  it("the dashboard planning-board pair prints the identical token", async () => {
    const store = createBoardStore(ALL_FIXTURES as unknown as Array<Record<string, unknown>>);
    const [listTool, showTool] = createPlanningBoardTools(store);
    const listText = textOf(await listTool.execute("dl", {} as never));
    for (const fixture of ALL_FIXTURES) {
      const line = listText.split("\n").find((candidate) => candidate.includes(fixture.id));
      expect(line, `dashboard row for ${fixture.id}`).toBeDefined();
      expect(tokenIn(line!), `dashboard row token for ${fixture.id}`).toBe(expectedToken(fixture));
    }
    for (const fixture of ALL_FIXTURES) {
      const shown = textOf(await showTool.execute("ds", { id: fixture.id } as never));
      expect(tokenIn(shown), `dashboard show token for ${fixture.id}`).toBe(expectedToken(fixture));
    }
  });

  it("the RUFU-454 shape and the planner-scratch shape NEVER share an answer (the regression pair)", () => {
    const held = expectedToken(LANE_HELD);
    const scratch = expectedToken(PLANNER_SCRATCH);
    expect(held).toBe("owner:lane(executor)");
    expect(scratch).toBe("owner:none");
    expect(held).not.toBe(scratch);
    // The planner scratch stays bindable: its answer must be the explicit unassigned token.
    const fresh = expectedToken(FRESH_INTAKE);
    expect(fresh).toBe(scratch);
  });

  it("a lease holder and a durable assignee are named distinctly", () => {
    expect(expectedToken(LEASE_HELD)).toBe("owner:lease(agent-lease)");
    expect(expectedToken(AGENT_ASSIGNED)).toBe("owner:agent-agent-abc");
    expect(tokenIn(formatTaskOwnershipToken(deriveTaskOwnership(ownershipInput({ column: "in-progress", assignedAgentId: "agent-abc", checkedOutBy: "agent-lease" }))))).toBe("owner:lease(agent-lease)");
  });

  it("sticky execution stamps on a planner-lane needs-replan card are NOT a holder", () => {
    expect(expectedToken(STICKY_REBOUND)).toBe("owner:none");
  });

  it("an unavailable enrichment read answers unknown, never unassigned (AC3)", async () => {
    const store = createBoardStore([FRESH_INTAKE] as unknown as Array<Record<string, unknown>>, { workItemsThrow: true });
    const shown = textOf(await createTaskShowTool(store).execute("sh-x", { id: FRESH_INTAKE.id } as never));
    expect(tokenIn(shown)).toBe("owner:unknown");
    expect(shown).not.toContain("owner:none");
    // And unknown is a DIFFERENT token from unassigned — the two are never collapsed.
    const listed = textOf(await createTaskListTool(createBoardStore([FRESH_INTAKE] as unknown as Array<Record<string, unknown>>))
      .execute("l4", {} as never));
    expect(tokenIn(listed)).toBe("owner:none");
    expect("owner:unknown").not.toBe("owner:none");
  });

  it("a live work item without an execution stamp: the show answers lane-held and the row answer is unknown, NEVER none (B3)", async () => {
    /* Code-review B3: the same card read owner:none on row-fields surfaces and owner:lane(...) on
       enriched shows. The gap rule closes the dangerous direction: a row-fields-only read in an
       execution lane cannot positively rule a live hold out, so it answers `unknown` — never
       `unassigned`. No per-row query is added to list paths (RUFU-803); the enriched show surfaces
       (engine/triage/dashboard/pi) answer from the live work item. */
    const liveNoStamp = {
      id: "RUFU-505",
      title: "Live lane, no stamp",
      description: "A running work item exists but the row carries no execution stamp or agent field.",
      column: "in-progress",
      dependencies: [],
      steps: [],
    } as const;
    const liveItem = { state: "running" as const, runId: "run-live-1", workflowRole: "executor" };
    const store = {
      ...createBoardStore([liveNoStamp] as unknown as Array<Record<string, unknown>>),
      listWorkflowWorkItemsForTask: vi.fn(async () => [liveItem]),
    } as unknown as TaskStore;

    const shown = textOf(await createTaskShowTool(store).execute("sh-live", { id: liveNoStamp.id } as never));
    expect(tokenIn(shown)).toBe("owner:lane(executor)");

    // Every row-fields-only surface answers unknown for the same card — never owner:none.
    const listed = textOf(await createTaskListTool(store).execute("l-live", {} as never));
    const rowToken = tokenIn(listed.split("\n").find((line) => line.includes(liveNoStamp.id))!);
    expect(rowToken).toBe("owner:unknown");
    expect(rowToken).not.toBe("owner:none");

    const searched = textOf(await createTaskSearchTool(store).execute("s-live", { query: "RUFU" } as never));
    expect(tokenIn(searched.split("\n").find((line) => line.includes(liveNoStamp.id))!)).toBe("owner:unknown");

    // The enriched show surfaces agree with the engine show.
    const processor = new TriageProcessor(store, "/tmp/rufu-1096-ownership");
    const triageTools = (processor as unknown as {
      createTriageTools: (opts: unknown) => Array<{ name: string; execute: (...args: never[]) => Promise<unknown> }>;
    }).createTriageTools({ parentTaskId: "RUFU-1096" });
    const triageShow = triageTools.find((tool) => tool.name === "fn_task_show")!;
    expect(tokenIn(textOf(await triageShow.execute("ts-live", { id: liveNoStamp.id } as never)))).toBe("owner:lane(executor)");

    const [, dashboardShow] = createPlanningBoardTools(store);
    expect(tokenIn(textOf(await dashboardShow.execute("ds-live", { id: liveNoStamp.id } as never)))).toBe("owner:lane(executor)");
  });

  it("the pi extension wires the same guarded helpers (structural; its runtime token is asserted in the CLI lane)", () => {
    const source = readFileSync(resolve(__dirname, "../../../cli/src/extension.ts"), "utf8");
    // formatTaskLine and the pi fn_task_show both route through the guarded core formatters ...
    expect(source).toContain("taskOwnershipCompactSuffix(t)");
    expect(source).toContain("taskOwnershipShowLine(task");
    // The pi show takes the single-card enrichment read (code-review B3) ...
    expect(source).toContain("readTaskOwnershipEnrichment(store, task.id)");
    // ... and the guarded helpers consume the SAME core derivation and token formatter.
    expect(source).toContain("fusionCore.deriveTaskOwnership(");
    expect(source).toContain("fusionCore.formatTaskOwnershipToken(");
    expect(source).toContain("fusionCore.formatTaskOwnershipLine(");
  });
});