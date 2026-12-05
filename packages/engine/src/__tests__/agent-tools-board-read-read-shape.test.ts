/*
FNXC:BoardReadPerCardCost 2026-12-05-14:49 (RUFU-803 — an agent board read must be flat in the number of cards):

THE INVARIANT: one `fn_task_list` call issues no per-card workflow-selection round-trip and no per-card
`PROMPT.md` parse. Both numbers are COUNTED, never inferred from a cache length, because
`packages/engine/src/execution/hold-release.ts` states the rule: cache-size growth is not evidence.

WHY A COUNTED FAKE RATHER THAN A TIMER: the measured incident is already on record and re-running it is
explicitly out of contract. Production `fn_task_list` `durationMs` at ~400 non-archived cards:
960 595 / 1 068 189 / 1 485 897 ms (RUFU-799 rev3 `diag-report-rev3`). The per-card price is corroborated
by `fn_task_search` at `limit <= 50` measuring 20 371-60 663 ms (RUFU-801) = 0.4-1.2 s per card, which
extrapolates to 160-480 s for the same stage at ~400 cards; RUFU-588 recorded ~4 000 hung async frames on
this read with heap 914 MB -> 2.4 GB; RUFU-756 recorded 46 117 index scans of `task_workflow_selection` in
75 s. A wall-clock assertion here would be unrepeatable CI noise; the counts are the proof.

RED EVIDENCE — measured counts on the UNMODIFIED tree (commit before any production edit), with this
file's assertions as they now stand. 4 failed | 3 passed:

                      single sel. reads   batched   promptParses   malformed parses   definition reads
    N  =  50                    50           0            50                 10                  2
    N = 200                  200            0           200                40                   2

    failing: `singles === 0` (50 and 200), `singles`/`parses` identical at both sizes (200 vs 50),
             `malformedParseAttempts === 0` (40).
    passing before AND after, as no-regression guards: empty board reads nothing; `includeDone: true`
             resolves no terminal columns; definition reads already equal 2 at both sizes (the IR cache
             was always keyed by workflow id — it is the SELECTION read that was per-card).

    The single-read count is exactly N and the parse count is exactly N: that is the N+1, twice over.

The two stages are independent, which is the point of separating the counters:
  1. `resolveTerminalColumnsForTasks` passed only an IR cache into `resolveWorkflowIrForTask`, so every
     card fell through to `readSelectionWithCoalescing` — one SELECT per card, serially, behind the
     16-slot `SELECTION_READ_CONCURRENCY` semaphore. Fixed by prefetching once into a pass-scoped
     `WorkflowSelectionCache`.
  2. `listTasks` without a `fields` declaration means `stepsDeclared`, so `finalizeSlimListTask` read
     every card's `PROMPT.md`. Fixed by the tool declaring only the wide field it prints.

DEFINITION READS ARE ALLOWED TO SCALE, AND ONLY WITH WORKFLOW COUNT: the IR cache is keyed by workflow id,
so two definitions cost two reads at N = 50 and at N = 200. That is the `O(workflows)` half of the
invariant and it is asserted beside the selection counters so a regression that batches selections but
re-reads definitions per card cannot pass.
*/
import { describe, expect, it } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { createTaskListTool, createTaskSearchTool } from "../agent-tools.js";
import { DEFAULT_VOCAB, RENAMED_VOCAB, lifecycleIr, type Vocabulary } from "./_workflow-vocabulary-fixture.js";

/** The two board sizes the flatness claim is stated at. */
const BOARD_SIZES = [50, 200] as const;

/** Every workflow definition this fixture seeds. Two, so `O(workflows)` is 2 and not 1. */
const WORKFLOWS: ReadonlyArray<{ id: string; vocab: Vocabulary; ir: WorkflowIr }> = [
  { id: "wf-default-board", vocab: DEFAULT_VOCAB, ir: lifecycleIr(DEFAULT_VOCAB, "wf-default-board") },
  { id: "wf-renamed-board", vocab: RENAMED_VOCAB, ir: lifecycleIr(RENAMED_VOCAB, "wf-renamed-board") },
];

interface Counters {
  /** Selection reads that reached the store one card at a time — the N+1 this card removes. */
  singleSelectionReads: number;
  /** Batch selection reads. `<= 1` is the fixed shape; the batch primitive reports `{ batched: 1 }`. */
  batchedSelectionReads: number;
  /** `PROMPT.md` step syncs the read caused. */
  promptParses: number;
  /** Workflow-definition reads — allowed to scale with the number of DEFINITIONS, not cards. */
  definitionReads: number;
  /** Subset of `promptParses` for cards whose `PROMPT.md` is unreadable — the warn-on-failure path. */
  malformedParseAttempts: number;
}

function freshCounters(): Counters {
  return {
    singleSelectionReads: 0,
    batchedSelectionReads: 0,
    promptParses: 0,
    definitionReads: 0,
    malformedParseAttempts: 0,
  };
}

interface SeedCard {
  id: string;
  column: string;
  workflowId: string;
  title: string;
  description: string;
  dependencies: string[];
  /** Persisted steps. Empty is what makes the `PROMPT.md` sync reachable. */
  steps: string[];
  /** True when this card's `PROMPT.md` is unreadable — the warn-on-parse-failure path. */
  malformedPrompt: boolean;
}

/**
 * Seed a board of `count` cards spread over both workflow definitions and three lanes each.
 *
 * Every tenth card sits in its own workflow's `complete` lane (terminal, must be filtered), every
 * seventh in `hold`. Every card carries EMPTY persisted steps, which is the shape that reaches the
 * `PROMPT.md` sync, and every fifth card's `PROMPT.md` is malformed — the state whose warn path must
 * stay silent at board scale.
 */
function seedBoard(count: number): SeedCard[] {
  const cards: SeedCard[] = [];
  for (let index = 0; index < count; index += 1) {
    const workflow = WORKFLOWS[index % WORKFLOWS.length]!;
    const column = index % 10 === 0
      ? workflow.vocab.complete
      : index % 7 === 0
        ? workflow.vocab.hold
        : workflow.vocab.wip;
    cards.push({
      id: `FN-8${String(1000 + index)}`,
      column,
      workflowId: workflow.id,
      title: `board card ${index}`,
      description: `board card ${index} description`,
      dependencies: index % 5 === 0 ? [`FN-8${1000 + ((index + 1) % count)}`] : [],
      steps: [],
      malformedPrompt: index % 5 === 0,
    });
  }
  return cards;
}

function toTask(card: SeedCard, steps: string[]): Task {
  return {
    id: card.id,
    title: card.title,
    description: card.description,
    column: card.column,
    dependencies: card.dependencies,
    steps,
    currentStep: 0,
    log: [],
    createdAt: "2026-12-05T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
  } as unknown as Task;
}

interface ListReadOptionsLike {
  slim?: boolean;
  fields?: readonly string[];
  limit?: number;
  offset?: number;
}

/**
 * The `stepsDeclared` rule exactly as `packages/core/src/task-store/reads.ts` applies it.
 *
 * Declared INLINE here rather than imported because the fake must be able to answer "would the real
 * read have parsed?" for a caller that declares nothing, which is the half of the differential that
 * keeps the gate from being merely deleted. `search-read-field-declaration.test.ts` pins the same rule
 * against the real reader, so the two cannot disagree about what a declaration means.
 */
function declaresStepsField(options: ListReadOptionsLike | undefined): boolean {
  return options?.fields === undefined || (options.fields as readonly string[]).includes("steps");
}

/*
FNXC:BoardReadFieldDeclaration 2026-12-05-14:49:
The fake reproduces `finalizeSlimListTask`'s gate faithfully: parse only for a SLIM read whose field
declaration names `steps`, and only for a card whose persisted steps are empty. A malformed PROMPT.md is
modelled as an attempted parse that the read would then warn about — so `malformedParseAttempts === 0`
proves the warn path never fired at board scale, because the warning lives inside that parse's `catch`.
*/
function projectBoardRows(
  cards: readonly SeedCard[],
  options: ListReadOptionsLike | undefined,
  counters: Counters,
): Task[] {
  const limit = options?.limit;
  const offset = options?.offset ?? 0;
  const window = limit === undefined ? cards : cards.slice(offset, offset + Math.max(0, limit));
  const stepsDeclared = declaresStepsField(options);
  return window.map((card) => {
    if (card.steps.length > 0) return toTask(card, card.steps);
    if (!(options?.slim === true && stepsDeclared)) return toTask(card, []);
    counters.promptParses += 1;
    if (card.malformedPrompt) counters.malformedParseAttempts += 1;
    return toTask(card, []);
  });
}

function countedStore(cards: readonly SeedCard[], counters: Counters) {
  const workflowById = new Map(WORKFLOWS.map((workflow) => [workflow.id, workflow]));
  const selectionByTaskId = new Map(cards.map((card) => [card.id, { workflowId: card.workflowId, stepIds: [] }]));

  return {
    listTasks: async (options?: ListReadOptionsLike) => projectBoardRows(cards, options, counters),
    searchTasks: async (_query: string, options?: ListReadOptionsLike & { limit?: number }) =>
      // Search is bounded by the tool's own `limit <= 50` clamp; the board read is not bounded at all,
      // which is why only the list surface can reach N reads. The slice models that clamp honestly.
      projectBoardRows(cards, { ...options, limit: options?.limit ?? 50 }, counters),

    getTaskWorkflowSelectionAsync: async (taskId: string) => {
      counters.singleSelectionReads += 1;
      return selectionByTaskId.get(taskId);
    },
    getTaskWorkflowSelection: (taskId: string) => {
      counters.singleSelectionReads += 1;
      return selectionByTaskId.get(taskId);
    },
    getTaskWorkflowSelectionsAsync: async (taskIds: string[]) => {
      counters.batchedSelectionReads += 1;
      return new Map(taskIds.map((id) => [id, selectionByTaskId.get(id)]));
    },
    getWorkflowDefinition: async (workflowId: string) => {
      counters.definitionReads += 1;
      const workflow = workflowById.get(workflowId);
      return workflow ? { ir: workflow.ir } : undefined;
    },
  } as unknown as TaskStore;
}

interface BoardReadSample {
  counters: Counters;
  /** What the tool published about its own read. */
  reported: { selectionReads: { batched: number; singles: number }; definitionReads: { definitions: number } };
}

async function measureListRead(count: number | null, callId = "call-list"): Promise<BoardReadSample> {
  const counters = freshCounters();
  const cards = count === null ? [] : seedBoard(count);
  const store = countedStore(cards, counters);
  const result = await createTaskListTool(store).execute(callId, {} as never);
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  // The filter must still be correct while the read gets cheap: a card in a `complete` lane of EITHER
  // vocabulary stays out of the listing.
  for (const card of cards) {
    if (card.column === workflowVocab(card).complete) expect(text).not.toContain(card.id);
  }
  const details = result.details as BoardReadSample["reported"];
  return {
    counters,
    reported: {
      selectionReads: { batched: details.selectionReads.batched, singles: details.selectionReads.singles },
      definitionReads: { definitions: details.definitionReads.definitions },
    },
  };
}

function workflowVocab(card: SeedCard): Vocabulary {
  return WORKFLOWS.find((workflow) => workflow.id === card.workflowId)!.vocab;
}

describe("RUFU-803 agent board read is flat in the number of cards", () => {
  it("reads no per-card workflow selection and parses no PROMPT.md at N = 50", async () => {
    const { counters } = await measureListRead(50);
    expect(counters.singleSelectionReads).toBe(0);
    expect(counters.batchedSelectionReads).toBeLessThanOrEqual(1);
    expect(counters.promptParses).toBe(0);
  });

  it("reads no per-card workflow selection and parses no PROMPT.md at N = 200", async () => {
    const { counters } = await measureListRead(200);
    expect(counters.singleSelectionReads).toBe(0);
    expect(counters.batchedSelectionReads).toBeLessThanOrEqual(1);
    expect(counters.promptParses).toBe(0);
  });

  it("issues the IDENTICAL read shape at N = 200 as at N = 50", async () => {
    const { counters: at50 } = await measureListRead(50);
    const { counters: at200 } = await measureListRead(200);
    expect(at200).toEqual(at50);
  });

  it("reads nothing at all for an empty board", async () => {
    const { counters } = await measureListRead(null);
    expect(counters).toEqual(freshCounters());
  });

  it("skips terminal resolution entirely when fn_task_search opts into done history", async () => {
    const counters = freshCounters();
    const store = countedStore(seedBoard(200), counters);
    await createTaskSearchTool(store).execute("call-search", {
      query: "board card 1",
      includeDone: true,
      limit: 5,
    } as never);
    expect(counters.singleSelectionReads).toBe(0);
    expect(counters.batchedSelectionReads).toBe(0);
    expect(counters.definitionReads).toBe(0);
  });

  it("keeps definition reads proportional to the two workflow definitions, not the card count", async () => {
    const { counters: at50 } = await measureListRead(50);
    const { counters: at200 } = await measureListRead(200);
    expect(at50.definitionReads).toBe(WORKFLOWS.length);
    expect(at200.definitionReads).toBe(WORKFLOWS.length);
  });

  it("parses no malformed PROMPT.md at board scale, so the warn path stays silent", async () => {
    const { counters } = await measureListRead(200);
    expect(counters.malformedParseAttempts).toBe(0);
  });

  /*
  FNXC:BoardReadPerCardCost 2026-12-05-14:49: the self-report half. A `details` block that ASSERTED a read
  shape the store never performed would be worse than no report, because it is the surface an operator
  trusts. The fake counts calls at the store seam; this compares that count to what the tool printed.
  */
  it("reports in `details` exactly the read shape the store actually performed", async () => {
    for (const size of [50, 200] as const) {
      const { counters, reported } = await measureListRead(size, `call-self-report-${size}`);
      expect(reported.selectionReads, `N = ${size}`).toEqual({
        batched: counters.batchedSelectionReads,
        singles: counters.singleSelectionReads,
      });
      expect(reported.definitionReads, `N = ${size}`).toEqual({ definitions: counters.definitionReads });
      // And the reported numbers are the flat ones, not merely honest ones.
      expect(reported.selectionReads, `N = ${size}`).toEqual({ batched: 1, singles: 0 });
    }
  });
});
