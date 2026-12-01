/*
FNXC:TaskTitleCreationFloor 2026-11-25-15:25 (RUFU-864):
The agent-facing listing half of RUFU-864. An agent decides what work exists from these rows, so a row
that prints nothing after the colon is the agent's version of the operator's blank card list.

THE SAME NINE COMBINATIONS THE CLI FILE ASSERTS, on the two real `fn_task_list` registrations: the
shared read-only factory (`createTaskListTool`) and triage's own copy, which triage.ts's own
FNXC:WorkflowResolvedColumns note names as the second implementation that must not drift. Driving both
is the point — a test of the shared factory alone would let triage's copy keep a blank-label shape
that nothing else renders.

WHAT THE ROW IS REQUIRED TO CARRY, measured rather than assumed. Both copies render
`<id> (<column>): <label>`, so the card id is a FIXED part of the line and the label half only has to
be non-blank, single-line, and not a raw body dump. A card with neither title nor body keeps its
explicit `(no description)` sentinel rather than the generic "Untitled task" label — and its label is
deliberately NOT replaced by the id, which would print `RUFU-9001 (todo): RUFU-9001` and state nothing
the prefix has not already stated. The 46 KB row is what proves the label is derived rather than
dumped: the render must contain the body's first sentence and must not contain its heading.
*/
import { describe, expect, it, vi } from "vitest";
import type { TaskStore } from "@fusion/core";
import { createTaskListTool } from "../agent-tools.js";
import { TriageProcessor } from "../triage.js";

const LIST_TITLES: Array<{ name: string; title: string | null }> = [
  { name: "title absent (NULL)", title: null },
  { name: "title empty string", title: "" },
  { name: "title whitespace only", title: "   " },
];

/*
The body shape from the incident: a generated specification whose first line is a markdown heading and
which runs to 40+ KB. A card whose only text is this rendered its whole body into one agent-facing row.
*/
const SPEC_BODY_SECTION = (index: number) =>
  `## Section ${index}\n\nRequirement ${index} describes what the planner at packages/engine/src/triage-${index}.ts must do, `
  + `guarded by identifier planCadenceGuard${index}.\n`;

const SPEC_SHAPED_BODY = Array.from({ length: 340 }, (_, index) => SPEC_BODY_SECTION(index)).join("\n");

const LIST_BODIES: Array<{ name: string; description: string }> = [
  { name: "46 KB spec-shaped body", description: SPEC_SHAPED_BODY },
  { name: "empty body", description: "" },
  { name: "whitespace-only body", description: "   " },
];

const LIST_COMBINATIONS = LIST_TITLES.flatMap((titleCase) =>
  LIST_BODIES.map((bodyCase) => ({
    name: `${titleCase.name} x ${bodyCase.name}`,
    title: titleCase.title,
    description: bodyCase.description,
  })),
);

/** A board holding exactly the card under test; the terminal-column resolve degrades to `done`. */
function createStoreListing(combo: { title: string | null; description: string }): TaskStore {
  const row = {
    id: "RUFU-9001",
    column: "todo",
    title: combo.title,
    description: combo.description,
    dependencies: [],
    steps: [],
    currentStep: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    isBackendMode: () => false,
    on: vi.fn(),
    listTasks: vi.fn(async () => [row]),
    getWorkflowDefinition: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(async () => null),
    getSettings: vi.fn(async () => ({})),
  } as unknown as TaskStore;
}

function text(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> })?.content;
  const first = content?.[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

function listedRows(rendered: string): string[] {
  return rendered.split("\n").filter((line) => line.trim().length > 0);
}

async function triageListTool(store: TaskStore) {
  const processor = new TriageProcessor(store, "/tmp/rufu-864-list");
  const tools = (processor as unknown as {
    createTriageTools(options: { parentTaskId: string }): Array<{ name: string; execute: (...args: never[]) => Promise<unknown> }>;
  }).createTriageTools({ parentTaskId: "RUFU-864" });
  return tools.find((tool) => tool.name === "fn_task_list")!;
}

/** The one row-shape contract every agent-facing listing shares, asserted on whatever produced it. */
function expectIdentifiableRow(result: unknown, caseName: string) {
  const rows = listedRows(text(result));

  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain("RUFU-9001");
  const labelHalf = rows[0].slice(rows[0].indexOf("): ") + 3);
  expect(labelHalf.trim(), `row rendered no label for ${caseName}`).not.toBe("");
  expect(labelHalf).not.toMatch(/^\s*#/);
  expect(rows.join("\n").length, `row dumped its body instead of a label for ${caseName}`).toBeLessThan(400);
}

describe("RUFU-864 agent listing rows stay identifiable", () => {
  it("the spec-shaped fixture really is the size the incident reported", () => {
    expect(SPEC_SHAPED_BODY.length).toBeGreaterThanOrEqual(40_000);
  });

  it.each(LIST_COMBINATIONS)("fn_task_list renders an identifiable row: %s", async (combo) => {
    const result = await createTaskListTool(createStoreListing(combo)).execute("l1", {} as never);
    expectIdentifiableRow(result, combo.name);
  });

  it.each(LIST_COMBINATIONS)("triage's own fn_task_list copy agrees: %s", async (combo) => {
    const list = await triageListTool(createStoreListing(combo));
    const result = await list.execute("l2", {} as never);
    expectIdentifiableRow(result, combo.name);
  });

  it("a spec-shaped body reaches the row as its derived first sentence, not as its heading", async () => {
    const result = await createTaskListTool(
      createStoreListing({ title: null, description: SPEC_SHAPED_BODY }),
    ).execute("l3", {} as never);

    expect(text(result)).toContain("Requirement 0 describes");
    expect(text(result)).not.toContain("## Section 0");
  });

  it("the shared factory and triage's copy render the same row for the same card", async () => {
    const combo = { title: null, description: "Zmensene mnozstvo kariet bez nazvu na doske." };
    const shared = await createTaskListTool(createStoreListing(combo)).execute("l4", {} as never);
    const triage = await triageListTool(createStoreListing(combo));
    const triageRender = await triage.execute("l5", {} as never);

    const sharedRow = listedRows(text(shared)).find((line) => line.includes("RUFU-9001"));
    const triageRow = listedRows(text(triageRender)).find((line) => line.includes("RUFU-9001"));
    expect(triageRow, "triage's copy rendered no row").toBeDefined();
    expect(triageRow).toBe(sharedRow);
  });
});
