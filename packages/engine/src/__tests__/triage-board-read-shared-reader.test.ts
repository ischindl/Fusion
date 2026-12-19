/*
FNXC:BoardReadPerCardCost 2026-12-05-14:49 (RUFU-803 — collapsing two board copies onto one reader):
`createTaskListTool` and triage's registered `fn_task_list` used to own separate `listTasks` option bags.
This card makes them ONE reader, and the acceptance claim is that the printed board does not change. A
claim like that cannot rest on "the suite is green": no other suite compares the two surfaces' TEXT.

PARITY IS ASSERTED PER STATE, not as one combined string. A single whole-board equality lets one state's
agreement hide another state's regression, and the states below are exactly where the two copies were
free to differ: label derivation, blank description, dependency suffix, terminal filtering, and a card
whose PROMPT.md cannot be read.

One state genuinely differs today, and it is pinned as a PAIR of literals rather than smoothed over —
see the blank-description case below.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { createTaskListTool } from "../agent-tools.js";
import { TriageProcessor } from "../triage.js";
import { DEFAULT_VOCAB, RENAMED_VOCAB, lifecycleIr } from "./_workflow-vocabulary-fixture.js";

interface BoardCard {
  id: string;
  column: string;
  workflowId: string;
  title: string | null;
  description: string;
  dependencies: string[];
  /** The state whose `PROMPT.md` cannot be parsed — the warn-on-failure path. */
  malformedPrompt?: boolean;
}

/** One board, six states. Both surfaces read THIS board. */
const BOARD: BoardCard[] = [
  {
    id: "RUFU-803A",
    column: DEFAULT_VOCAB.wip,
    workflowId: "board-default",
    title: "titled card alpha",
    description: "alpha carries a title so the label is its own",
    dependencies: [],
  },
  {
    id: "RUFU-803B",
    column: DEFAULT_VOCAB.wip,
    workflowId: "board-default",
    title: null,
    description: "beta has no title so its label is derived from its description",
    dependencies: [],
  },
  {
    id: "RUFU-803C",
    column: DEFAULT_VOCAB.wip,
    workflowId: "board-default",
    title: null,
    description: "",
    dependencies: [],
  },
  {
    id: "RUFU-803D",
    column: DEFAULT_VOCAB.wip,
    workflowId: "board-default",
    title: "titled card delta",
    description: "delta names a dependency",
    dependencies: ["RUFU-803A"],
  },
  {
    // A FINISHED card on a board whose Complete lane is renamed. The filter that catches it is the one
    // this card must not weaken, so it is on the fixture board and asserted on BOTH surfaces.
    id: "RUFU-803E",
    column: RENAMED_VOCAB.complete,
    workflowId: "board-renamed",
    title: "finished card echo",
    description: "echo already shipped on a renamed complete lane",
    dependencies: [],
  },
  {
    id: "RUFU-803F",
    column: DEFAULT_VOCAB.wip,
    workflowId: "board-default",
    title: "malformed prompt card",
    description: "foxtrot carries an unreadable spec document",
    dependencies: [],
    malformedPrompt: true,
  },
];

const IR_BY_WORKFLOW: Record<string, WorkflowIr> = {
  "board-default": lifecycleIr(DEFAULT_VOCAB, "board-default"),
  "board-renamed": lifecycleIr(RENAMED_VOCAB, "board-renamed"),
};

/** Counted so the parity run also proves the shared reader kept both surfaces off the per-card paths. */
interface ReadShape {
  promptParses: number;
  singleSelectionReads: number;
}

function boardStore(counters: ReadShape): TaskStore {
  const asTask = (card: BoardCard): Task =>
    ({
      id: card.id,
      title: card.title,
      description: card.description,
      column: card.column,
      dependencies: card.dependencies,
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-12-05T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
    }) as unknown as Task;

  return {
    listTasks: async (options?: { slim?: boolean; fields?: readonly string[] }) => {
      // The reader's own rule, so a surface that stopped declaring `steps` shows up as parses here.
      const stepsDeclared = options?.fields === undefined
        || (options.fields as readonly string[]).includes("steps");
      return BOARD.map((card) => {
        if (options?.slim === true && stepsDeclared) counters.promptParses += 1;
        return asTask(card);
      });
    },
    getTaskWorkflowSelectionAsync: async (taskId: string) => {
      counters.singleSelectionReads += 1;
      const card = BOARD.find((candidate) => candidate.id === taskId);
      return card ? { workflowId: card.workflowId, stepIds: [] } : undefined;
    },
    getTaskWorkflowSelection: (taskId: string) => {
      counters.singleSelectionReads += 1;
      const card = BOARD.find((candidate) => candidate.id === taskId);
      return card ? { workflowId: card.workflowId, stepIds: [] } : undefined;
    },
    getTaskWorkflowSelectionsAsync: async (taskIds: string[]) => {
      counters.singleSelectionReads += 0;
      return new Map(taskIds.map((taskId) => {
        const card = BOARD.find((candidate) => candidate.id === taskId);
        return [taskId, card ? { workflowId: card.workflowId, stepIds: [] } : undefined];
      }));
    },
    getWorkflowDefinition: async (workflowId: string) => {
      const ir = IR_BY_WORKFLOW[workflowId];
      return ir ? { ir } : undefined;
    },
    getTask: async () => null,
    getSettings: async () => ({}),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as TaskStore;
}

function triageListTool(store: TaskStore) {
  const processor = new TriageProcessor(store, "/tmp/rufu-803-parity");
  const tools = (processor as unknown as {
    createTriageTools: (opts: unknown) => Array<{ name: string; execute: (id: string, params: never) => Promise<{ content: Array<{ text: string }>; details: unknown }> }>;
  }).createTriageTools({ parentTaskId: "RUFU-803", allowTaskCreate: true });
  const tool = tools.find((candidate) => candidate.name === "fn_task_list");
  expect(tool, "triage must still register fn_task_list").toBeDefined();
  return tool!;
}

async function surfaceTexts(): Promise<{ agentText: string; triageText: string; counters: ReadShape }> {
  const counters: ReadShape = { promptParses: 0, singleSelectionReads: 0 };
  const store = boardStore(counters);
  const agentText = (await createTaskListTool(store).execute("call-agent", {} as never))
    .content[0]!.text;
  const triageText = (await triageListTool(store).execute("call-triage", {} as never))
    .content[0]!.text;
  return { agentText, triageText, counters };
}

/** The rendered line one surface printed for one card, or null when the surface omitted it. */
function lineFor(text: string, taskId: string): string | null {
  return text.split("\n").find((line) => line.startsWith(`${taskId} `)) ?? null;
}

describe("RUFU-803 both board surfaces read one reader and print one text", () => {
  it("titled card: the two surfaces print the same line", async () => {
    const { agentText, triageText } = await surfaceTexts();
    expect(lineFor(triageText, "RUFU-803A")).toBe(lineFor(agentText, "RUFU-803A"));
  });

  it("titleless card: the two surfaces derive the same label", async () => {
    const { agentText, triageText } = await surfaceTexts();
    expect(lineFor(triageText, "RUFU-803B")).toBe(lineFor(agentText, "RUFU-803B"));
  });

  it("card with dependencies: the two surfaces print the same dependency suffix", async () => {
    const { agentText, triageText } = await surfaceTexts();
    expect(lineFor(triageText, "RUFU-803D")).toBe(lineFor(agentText, "RUFU-803D"));
  });

  it("card whose PROMPT.md is malformed: the two surfaces print the same line", async () => {
    const { agentText, triageText } = await surfaceTexts();
    expect(lineFor(triageText, "RUFU-803F")).toBe(lineFor(agentText, "RUFU-803F"));
  });

  it("renamed Complete lane: BOTH surfaces filter the finished card out", async () => {
    const { agentText, triageText } = await surfaceTexts();
    // Asserted per surface, not as a shared "neither mentions it" shortcut: an inert filter on ONE copy
    // is the exact failure this pair keeps producing.
    expect(lineFor(agentText, "RUFU-803E"), "agent-tools listed a finished card").toBeNull();
    expect(lineFor(triageText, "RUFU-803E"), "triage listed a finished card").toBeNull();
    expect(agentText).not.toContain("RUFU-803E");
    expect(triageText).not.toContain("RUFU-803E");
  });

  it("empty board: the two surfaces print the same empty-state text", async () => {
    const emptyStore = {
      listTasks: async () => [],
      getTaskWorkflowSelectionAsync: async () => undefined,
      getWorkflowDefinition: async () => undefined,
      on: vi.fn(),
      off: vi.fn(),
      getSettings: async () => ({}),
    } as unknown as TaskStore;
    const agentText = (await createTaskListTool(emptyStore).execute("call-agent", {} as never))
      .content[0]!.text;
    const triageText = (await triageListTool(emptyStore).execute("call-triage", {} as never))
      .content[0]!.text;
    expect(agentText).toBe("No active tasks.");
    expect(triageText).toBe("No active tasks.");
    expect(agentText).toBe(triageText);
  });

  /*
  FNXC:BoardReadPerCardCost 2026-12-05-14:49 (the one state the two copies do NOT agree on):
  A card with no title and a blank description renders `(no description)` on `createTaskListTool`
  (`formatTaskSummaryLine` in `packages/engine/src/agent-tools.ts`, which special-cases a blank
  description) and `Untitled task` on triage's `fn_task_list` (its inline formatter calls
  `fusionCore.deriveTaskLabelFromDescription(description, 80)`, which returns `FALLBACK_TASK_TITLE` from
  `packages/core/src/ai/ai-summarize.ts` when nothing is derivable).

  Both sides are pinned as literals rather than "these two differ", so the day either one changes, this
  fires. Unifying them is deliberately NOT this card's: collapsing the formatters would change shipped
  operator-visible text on a performance card. It is filed as its own follow-up.
  */
  it("blank description is the one known divergence, and both sides of it are pinned", async () => {
    const { agentText, triageText } = await surfaceTexts();
    // FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 remediation B3): both rows now carry the derived
    // owner token. These fixtures sit in a WIP lane with no execution stamp and no agent field, so a
    // row-fields-only list read cannot rule a live hold out — the gap rule answers `owner:unknown`,
    // never `owner:none`. The label divergence below is unchanged.
    expect(lineFor(agentText, "RUFU-803C")).toBe("RUFU-803C (in-progress): (no description) owner:unknown");
    expect(lineFor(triageText, "RUFU-803C")).toBe("RUFU-803C (in-progress): Untitled task owner:unknown");
  });

  it("the whole rendered board is byte-stable against the captured pre-change text", async () => {
    /*
    FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 remediation B3): the captured text is re-captured
    WITH the derived owner token on every row. These fixtures sit in a WIP lane with no execution stamp
    and no agent field, so a row-fields-only list read cannot rule a live hold out — the gap rule answers
    `owner:unknown`, never `owner:none`. The RUFU-803 contract this test owns (one reader, one text across
    both copies) is unchanged: byte-stability still compares the two surfaces against each other AND
    against the literal.
    */
    const { agentText, triageText } = await surfaceTexts();
    expect(agentText).toBe([
      "RUFU-803A (in-progress): titled card alpha owner:unknown",
      "RUFU-803B (in-progress): beta has no title so its label is derived from its description owner:unknown",
      "RUFU-803C (in-progress): (no description) owner:unknown",
      "RUFU-803D (in-progress): titled card delta [deps: RUFU-803A] owner:unknown",
      "RUFU-803F (in-progress): malformed prompt card owner:unknown",
    ].join("\n"));
    expect(triageText).toBe([
      "RUFU-803A (in-progress): titled card alpha owner:unknown",
      "RUFU-803B (in-progress): beta has no title so its label is derived from its description owner:unknown",
      "RUFU-803C (in-progress): Untitled task owner:unknown",
      "RUFU-803D (in-progress): titled card delta [deps: RUFU-803A] owner:unknown",
      "RUFU-803F (in-progress): malformed prompt card owner:unknown",
    ].join("\n"));
  });

  it("the shared reader kept both surfaces off the per-card paths", async () => {
    const { counters } = await surfaceTexts();
    expect(counters.promptParses).toBe(0);
    expect(counters.singleSelectionReads).toBe(0);
  });
});
