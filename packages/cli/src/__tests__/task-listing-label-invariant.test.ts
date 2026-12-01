/*
FNXC:TaskTitleCreationFloor 2026-11-25-15:20 (RUFU-864):
The invariant this card exists for: a card the board holds with an absent, empty, or whitespace-only
title still renders an IDENTIFIABLE line on every CLI surface, whatever its body holds.

WHY A COMBINATION MATRIX AND NOT ONE CASE. The 82 blank-title rows this card remediates were not made
by one shape of caller: some carry a full 46 KB specification as their body, some carry an empty
body, and the stored title is variously NULL, `""`, and `"   "`. A test over one representative shape
passes for the two rows it picks and says nothing about the other four combinations, and the two
defects found while writing this file were both in combinations a single case would have missed:
`fn task show` printed `  FN-1: ` with nothing after the colon for blank title + blank body, and
printed the entire 46 KB body as the header line for blank title + large body. So every combination
of `{title: null | "" | "   "} × {description: <spec body> | "" | "   "}` is asserted.

WHAT "IDENTIFIABLE" MEANS HERE, measured rather than assumed. Each of these surfaces prints the card
ID as a fixed part of the line (`buildTaskListBoardLines` renders `    <id>  <label>`, the show header
renders `  <id>: <label>`, the create/import echoes render `Created <id>: <label>`), so identification
comes from the ID and the label only has to be non-blank, bounded, and single-line. The label's own
floor for a card with neither title nor body is `FALLBACK_TASK_TITLE` ("Untitled task") — the phrase
82 rows carry verbatim, so it identifies nothing on its own, which is exactly why the ID is not
optional on these rows. `deriveTaskLabelFromDescription` is never blank by construction, and
`getTaskTitleDisplay` (dashboard) falls back to the card id; the engine's `formatTaskSummaryLine`
prefixes `task.id` in its own row. Each package pins its own seam.

The near-duplicate warning line (`formatNearDuplicateMatch`, private) is covered by the same
`cliTaskLabel` seam it now calls — it used to re-derive its own raw `description.trim()` prefix, which
is the junk shape RUFU-295 removed from every other CLI line.
*/

import { describe, expect, it } from "vitest";

import {
  buildTaskListBoardLines,
  cliTaskLabel,
  formatTaskShowHeadlines,
  type BoardLineTask,
} from "../commands/task.js";

/*
The body shape that made this bug unbearable in production: a generated spec, heading-per-section,
whose first line is a markdown heading. It is 40+ KB so "the whole body must not reach one line" is a
measured claim about the fixture, not a guess.
*/
const SPEC_SECTION = (index: number) =>
  `## Section ${index}\n\nRequirement ${index} describes the behaviour expected at packages/engine/src/commands/task-${index}.ts and the `
  + `identifier nearDuplicateGuard${index} that guards it.\n`;

const SPEC_SHAPED_BODY = Array.from({ length: 340 }, (_, index) => SPEC_SECTION(index)).join("\n");

const TITLES: Array<{ name: string; title: string | null }> = [
  { name: "title absent (NULL)", title: null },
  { name: "title empty string", title: "" },
  { name: "title whitespace only", title: "   " },
];

const BODIES: Array<{ name: string; description: string }> = [
  { name: "46 KB spec-shaped body", description: SPEC_SHAPED_BODY },
  { name: "empty body", description: "" },
  { name: "whitespace-only body", description: "   " },
];

const COMBINATIONS = TITLES.flatMap((titleCase) =>
  BODIES.map((bodyCase) => ({
    name: `${titleCase.name} × ${bodyCase.name}`,
    title: titleCase.title,
    description: bodyCase.description,
  })),
);

const boardStore = () => ({ getProject: async () => null, getWorkflowDefinitions: async () => [] }) as never;

const boardRow = (combo: { title: string | null; description: string }): BoardLineTask => ({
  id: "FN-8640",
  column: "todo",
  title: combo.title,
  description: combo.description,
  dependencies: [],
});

describe("CLI card label — the never-blank row invariant (RUFU-864)", () => {
  it("the spec-shaped fixture really is the size the incident reported", () => {
    expect(SPEC_SHAPED_BODY.length).toBeGreaterThanOrEqual(40_000);
  });

  it.each(COMBINATIONS)("%s: cliTaskLabel returns a bounded single line", ({ name, ...row }) => {
    const label = cliTaskLabel(row);
    expect(label.trim(), `label for ${name} rendered blank`).not.toBe("");
    expect(label).not.toMatch(/[\r\n]/);
    expect(label.length).toBeLessThanOrEqual(60);
  });

  it.each(COMBINATIONS)("%s: cliTaskLabel never renders a markdown heading", (row) => {
    expect(cliTaskLabel(row)).not.toMatch(/^#/);
  });

  it.each(COMBINATIONS)("%s: `fn task list` row carries the card id and a non-blank label", async (row) => {
    const rendered = await buildTaskListBoardLines(boardStore(), [boardRow(row)]);
    const boardRowLine = rendered.find((line) => line.includes("FN-8640"));
    expect(boardRowLine, `no board row was rendered at all`).toBeDefined();
    const [, labelSegment] = boardRowLine!.split("FN-8640");
    expect(labelSegment.trim(), `board row rendered no label`).not.toBe("");
    expect(labelSegment).not.toMatch(/\n/);
  });

  it.each(COMBINATIONS)("%s: `fn task show` header is one bounded line naming the card", (row) => {
    const [header] = formatTaskShowHeadlines({ id: "FN-8640", ...row });
    expect(header).toMatch(/^ {2}FN-8640: \S/);
    expect(header).not.toMatch(/[\r\n]/);
    // The header is a label, not a body dump: 40 KB of spec must never reach this line.
    expect(header.length).toBeLessThan(200);
  });

  it("`fn task show` keeps the full body readable for a card with no stored title, without truncating it", () => {
    const lines = formatTaskShowHeadlines({ id: "FN-8640", title: null, description: SPEC_SHAPED_BODY });
    const printedBody = lines.slice(1).join("\n").replace(/^ {4}/gm, "");
    expect(printedBody).toBe(SPEC_SHAPED_BODY);
  });

  it("a stored title is rendered verbatim instead of re-derived", () => {
    const row = { title: "Fix lockfile drift", description: SPEC_SHAPED_BODY };
    expect(cliTaskLabel(row)).toBe("Fix lockfile drift");
    expect(formatTaskShowHeadlines({ id: "FN-8640", ...row })).toEqual(["  FN-8640: Fix lockfile drift"]);
  });
});
