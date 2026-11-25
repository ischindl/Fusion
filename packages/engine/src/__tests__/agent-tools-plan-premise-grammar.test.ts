/*
FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151):
Measured 2026-11-21: RUFU-1100 (a prose sentence directly after the `## Plan Premises` heading, refused
at `Plan Premises line 116`) and RUFU-1148 (every premise wrapped in backticks, refused at line 90) were
BOTH authored by the planner and both published as ready-looking `todo` cards with `status` null and no
`error`. The only record of the cause was one History line written by the release door hours later, and
the operator's remedy was shape-only.

This file pins the prevention half at the durable writer: the refusal must arrive IN THE PLANNER'S OWN
TURN, must persist nothing, must carry the parser's reason and line, and must attribute through
`onWriteRefused` so the owning planning attempt never blames the planner for a guard the writer fired.
The vacuous-pass rows are the other half of the contract: a premises-free or empty-section spec is legal
at this seam (RUFU-246), and refusing those would withhold every premises-free plan this tool has ever
accepted. Asserted through the real tool body, not a mock of its conclusion.
*/
import { describe, expect, it, vi } from "vitest";

import { PLAN_PREMISES_BULLETS_ONLY_RULE, PromptShrinkRejectedError, type TaskStore } from "@fusion/core";
import { createTaskPromptWriteTool, type PlanPromptWriteRefusalReason } from "../agent-tools.js";
import { STORE_RETRY_GUIDANCE } from "../tool-store-errors.js";

type ToolResult = {
  content: Array<{ text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
};

const TASK_ID = "RUFU-1151";
const PREMISE = '{"kind":"text-present","path":"packages/core/src/planner/plan-premises.ts","literal":"export function parsePlanPremises"}';

/** Shape (a) — RUFU-1100: a non-blank prose sentence directly after the heading. */
const PROSE_INTRO_PLAN = [
  "# Task",
  "",
  "## Mission",
  "",
  "Enforce the premise grammar.",
  "",
  "## Plan Premises",
  "",
  "These facts were verified against the repository before planning.",
  `- ${PREMISE}`,
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "",
  "- [ ] Read the contract",
  "",
].join("\n");

/** Shape (b) — RUFU-1148: every premise wrapped in backticks. */
const BACKTICK_PLAN = [
  "# Task",
  "",
  "## Mission",
  "",
  "Enforce the premise grammar.",
  "",
  "## Plan Premises",
  "",
  "- `{\"kind\":\"file-exists\",\"path\":\"packages/core/src/planner/plan-premises.ts\"}`",
  "- `{\"kind\":\"text-present\",\"path\":\"packages/core/src/planner/plan-premises.ts\",\"literal\":\"export function parsePlanPremises\"}`",
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "",
  "- [ ] Read the contract",
  "",
].join("\n");

/** Shape (c) — an HTML comment inside the section beside a valid bullet. */
const HTML_COMMENT_PLAN = [
  "# Task",
  "",
  "## Mission",
  "",
  "Enforce the premise grammar.",
  "",
  "## Plan Premises",
  "",
  "<!-- verified with grep on 2026-11-21 -->",
  `- ${PREMISE}`,
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "",
  "- [ ] Read the contract",
  "",
].join("\n");

const WELL_FORMED_PLAN = [
  "# Task",
  "",
  "## Mission",
  "",
  "Enforce the premise grammar.",
  "",
  "## Plan Premises",
  "",
  `- ${PREMISE}`,
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "",
  "- [ ] Read the contract",
  "",
].join("\n");

/** The two legal vacuous shapes: no heading, and a heading with no bullets. */
const PREMISES_FREE_PLAN = "# Task\n\n## Mission\n\nNo facts stated.\n\n## Steps\n\n### Step 0: Preflight\n\n- [ ] Read the contract\n";
const EMPTY_SECTION_PLAN = "# Task\n\n## Mission\n\nNothing stated.\n\n## Plan Premises\n\n## Steps\n\n### Step 0: Preflight\n\n- [ ] Read the contract\n";

function createWriteStore(prompt: string | null = null) {
  const updateTask = vi.fn(async () => ({ id: TASK_ID, prompt }));
  const getTask = vi.fn(async () => ({ id: TASK_ID, prompt }));
  const logEntryOnce = vi.fn(async () => undefined);
  const store = { updateTask, getTask, logEntryOnce } as unknown as TaskStore;
  return { store, updateTask, getTask, logEntryOnce };
}

function call(
  tool: { execute: (id: string, params: unknown) => Promise<ToolResult> },
  content: string,
): Promise<ToolResult> {
  return tool.execute("call-premises", { content });
}

const INVALID_SHAPES: ReadonlyArray<readonly [string, string]> = [
  ["a prose sentence after the heading (RUFU-1100)", PROSE_INTRO_PLAN],
  ["backtick-wrapped premises (RUFU-1148)", BACKTICK_PLAN],
  ["an HTML comment inside the section", HTML_COMMENT_PLAN],
];

describe("fn_task_prompt_write refuses an unparseable ## Plan Premises section", () => {
  it.each(INVALID_SHAPES)("refuses %s with the typed reason, in refusal shape, persisting nothing", async (_label, content) => {
    const { store, updateTask, logEntryOnce } = createWriteStore();
    const refusals: PlanPromptWriteRefusalReason[] = [];
    const tool = createTaskPromptWriteTool(store, TASK_ID, undefined, undefined, (info) => refusals.push(info.reason));

    const result = await call(tool as never, content);

    expect(result.isError).toBe(true);
    expect(result.details.code).toBe("PLAN_PROMPT_WRITE_REFUSED");
    expect(result.details.refusal).toBe("invalid-plan-premises");
    // The parser's own reason and its own line number ride the tool text the planner still holds.
    expect(result.content[0].text).toContain("invalid-plan-premises");
    expect(result.content[0].text).toContain("invalid-line");
    expect(result.content[0].text).toMatch(/Plan Premises line \d+/);
    // Never an outage to retry with the same bytes (RUFU-651's rule for every refusal).
    expect(result.content[0].text).not.toContain(STORE_RETRY_GUIDANCE);
    // Zero bytes land.
    expect(updateTask).not.toHaveBeenCalled();
    // The owning attempt is told the writer refused.
    expect(refusals).toEqual(["invalid-plan-premises"]);
    // And the card gets one durable History line naming the reason and the line, with a bounded key.
    expect(logEntryOnce).toHaveBeenCalledTimes(1);
    const notice = logEntryOnce.mock.calls[0]![1];
    expect(notice.dedupeKey).toBe(`plan-prompt-write-refused:${TASK_ID}:invalid-plan-premises:invalid-line`);
    expect(notice.action).toContain("invalid-line");
    expect(notice.action).toMatch(/line \d+/);
  });

  it("names the bullets-only shape and points the rewrite at this tool, never a generic file write", async () => {
    const { store } = createWriteStore();
    const result = await call(createTaskPromptWriteTool(store, TASK_ID) as never, BACKTICK_PLAN);
    const text = result.content[0].text;
    expect(text).toContain("Nothing was persisted");
    expect(text).toContain("## Plan Premises");
    expect(text).toContain("backticks");
    expect(text).toContain("paragraph BEFORE the heading");
    expect(text).toContain("fn_task_prompt_write");
    /*
    FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894):
    The guidance quotes the shared `PLAN_PREMISES_BULLETS_ONLY_RULE` rather than a fourth hand-worded copy of
    it. That string is also the ONLY place the fast-planning lane ever learns the rule - its prompt is five
    characters under its own cap and cannot hold the sentence - so a drift here would leave the fast lane with
    no statement of the contract at all.
    */
    expect(text).toContain(PLAN_PREMISES_BULLETS_ONLY_RULE);
  });

  it("does not echo the plan prose into the refusal", async () => {
    const { store } = createWriteStore();
    const leaked = PROSE_INTRO_PLAN.replace(
      "These facts were verified against the repository before planning.",
      "SECRET-INTAKE-SENTENCE-42",
    );
    const result = await call(createTaskPromptWriteTool(store, TASK_ID) as never, leaked);
    expect(result.details.refusal).toBe("invalid-plan-premises");
    expect(result.content[0].text).not.toContain("SECRET-INTAKE-SENTENCE-42");
  });

  it.each([
    ["a well-formed premise section", WELL_FORMED_PLAN],
    ["no `## Plan Premises` section at all", PREMISES_FREE_PLAN],
    ["an empty `## Plan Premises` section", EMPTY_SECTION_PLAN],
  ] as const)("publishes %s unchanged — the vacuous pass is not a refusal", async (_label, content) => {
    const { store, updateTask, getTask, logEntryOnce } = createWriteStore(content);
    const refusals: PlanPromptWriteRefusalReason[] = [];
    const tool = createTaskPromptWriteTool(store, TASK_ID, undefined, undefined, (info) => refusals.push(info.reason));

    const result = await call(tool as never, content);

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe(`Updated PROMPT.md for ${TASK_ID}.`);
    expect(updateTask).toHaveBeenCalledWith(TASK_ID, { prompt: content }, undefined);
    expect(getTask).toHaveBeenCalledWith(TASK_ID);
    expect(logEntryOnce).not.toHaveBeenCalled();
    expect(refusals).toEqual([]);
  });

  it("stands down to the store's material-shrink refusal when a truncated argument cut a bullet mid-JSON", async () => {
    const priorPrompt = `# Large accepted specification\n\n${"x".repeat(4200)}\n\n## Plan Premises\n\n- ${PREMISE}\n`;
    // The submission is a truncation of that spec whose tail lands as an unparseable premise line.
    const truncated = "# Large accepted specification\n\n## Plan Premises\n\n- {\"kind\":\"text-pres\n";
    const updateTask = vi.fn(async () => {
      throw new PromptShrinkRejectedError({
        label: "PROMPT.md", priorBytes: Buffer.byteLength(priorPrompt, "utf8"),
        nextBytes: Buffer.byteLength(truncated, "utf8"), recovery: null,
      });
    });
    const store = {
      updateTask,
      getTask: vi.fn(async () => ({ id: TASK_ID, prompt: priorPrompt })),
      logEntryOnce: vi.fn(async () => undefined),
    } as unknown as TaskStore;
    const refusals: PlanPromptWriteRefusalReason[] = [];
    const tool = createTaskPromptWriteTool(store, TASK_ID, undefined, undefined, (info) => refusals.push(info.reason));

    const result = await call(tool as never, truncated);

    // The recovery pointer at the largest durable copy is more actionable than "fix your bullet shape",
    // so the shrink refusal wins even though the submission ALSO breaks the premise grammar.
    expect(result.details.refusal).toBe("prompt-shrink-rejected");
    expect(refusals).toEqual(["prompt-shrink-rejected"]);
    expect(result.content[0].text).toContain("Re-issue the COMPLETE specification");
  });

  it("fails open on an unreadable row: the grammar guard stands down and nothing publishes as a success", async () => {
    // A store whose row read throws proves nothing about a prior spec, so the guard refuses to guess
    // (RUFU-693's fail-open rule for every fact this writer gathers) and the write proceeds. The honest
    // consequence asserted here is that a fail-open never becomes a false success: the store error still
    // ends the call, and the tool never reports the plan as published.
    const updateTask = vi.fn(async () => {
      throw new Error("connection refused");
    });
    const store = {
      updateTask,
      getTask: vi.fn(async () => {
        throw new Error("store unreachable");
      }),
    } as unknown as TaskStore;
    const result = await call(createTaskPromptWriteTool(store, TASK_ID) as never, PROSE_INTRO_PLAN);
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain(`Updated PROMPT.md for ${TASK_ID}`);
  });
});
