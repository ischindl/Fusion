import { describe, expect, it, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { Task } from "@fusion/core";
import { ListView } from "../components/ListView";
import type { BoardWorkflowsPayload } from "../api";
import {
  isCompleteColumnRole,
  isPreImplementationColumnRole,
  isReviewColumnRole,
  isWipColumnRole,
} from "../utils/columnRoles";

/*
FNXC:WorkflowResolvedColumns 2026-07-30-00:10 (fleet — board surfaces):

THE BUG THIS CLOSES, and it is a real divergence rather than a rename.

`Column.tsx` and `ListView.tsx` answered every column-role question with

    workflowMode ? Boolean(columnFlags?.<trait>) : column === "<legacy id>"

`workflowMode` is `Boolean(boardWorkflows?.workflows.length)` — a BOARD-level boolean standing in for
a PER-COLUMN question. The two do not line up in one state, and it is a state that really occurs: the
board is in workflow mode, but THIS column has no resolved traits, because a mid-flight workflow edit
left a card in a column the workflow no longer declares.

There, the ternary took its first arm and evaluated an absent trait as false for every role. The
revert action, promote affordance, auto-merge toggle, Done-sort control, and bulk actions silently
disappeared, and nothing in the UI explained why.

The shared helpers ask per column: traits when resolved, the legacy id ONLY when the flags are truly
absent. That covers the pre-load window the old form handled with `workflowMode === false` AND the
undeclared-column case it got wrong.

This is a deliberate behaviour change and is pinned here so it stays deliberate.
*/

const COMPONENTS = ["Column.tsx", "ListView.tsx"] as const;

/*
Reads a component's source with its comments removed. Every source-level guard in this file needs
the same preparation, and for the same reason: an FNXC note is allowed to QUOTE the forbidden shape
while explaining why it is forbidden, and a guard that matches prose reports a regression nobody
wrote. Kept as one function so a fourth ratchet cannot forget the stripping step, which is the only
reason the two guards below agree about what a file contains.
*/
function readComponentCode(file: (typeof COMPONENTS)[number]): string {
  return readFileSync(resolve(__dirname, "../components", file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const fetchBoardWorkflowsMock = vi.fn();
const workflowSseHandlers: Record<string, () => void> = {};

vi.mock("../api", () => ({
  fetchBoardWorkflows: (...args: unknown[]) => fetchBoardWorkflowsMock(...args),
  fetchModels: vi.fn().mockResolvedValue({ models: [], favoriteProviders: [], favoriteModels: [] }),
  fetchSettings: vi.fn().mockResolvedValue({}),
  fetchGlobalSettings: vi.fn().mockResolvedValue({}),
  fetchTaskDetail: vi.fn(),
  batchUpdateTaskModels: vi.fn(),
  fetchNodes: vi.fn(() => new Promise(() => {})),
  rebuildTaskSpec: vi.fn().mockResolvedValue({}),
  refreshPrStatus: vi.fn().mockResolvedValue({}),
  updateTask: vi.fn(),
  api: vi.fn().mockResolvedValue({ sessions: [] }),
  setProjectBoardSelectedWorkflow: vi.fn().mockResolvedValue({}),
}));

vi.mock("../sse-bus", () => ({
  subscribeSse: vi.fn((_url: string, options: { events?: Record<string, () => void> }) => {
    Object.assign(workflowSseHandlers, options.events);
    return () => {};
  }),
}));

vi.mock("../components/QuickEntryBox", () => ({ QuickEntryBox: () => createElement("div") }));
vi.mock("../components/TaskDetailModal", () => ({ TaskDetailContent: () => createElement("div") }));
vi.mock("../components/CustomModelDropdown", () => ({ CustomModelDropdown: () => createElement("div") }));

const PROJECT_ID = "column-role-mapping";

function mappingTask(): Task {
  return {
    id: "FN-mapped",
    title: "Mapping-sensitive task",
    description: "Task whose workflow mapping changes",
    column: "shared" as Task["column"],
    dependencies: [],
    steps: [{ name: "Implement mapping refresh", status: "pending" }],
    currentStep: 0,
    status: null,
    paused: false,
    log: [],
    createdAt: "2026-10-04T00:00:00.000Z",
    updatedAt: "2026-10-04T00:00:00.000Z",
    mergeDetails: { commitSha: "abc123" },
  } as Task;
}

function mappingPayload(taskWorkflowId: string): BoardWorkflowsPayload {
  return {
    flagEnabled: true,
    defaultWorkflowId: "workflow-complete",
    workflows: [
      {
        id: "workflow-complete",
        name: "Complete workflow",
        columns: [{ id: "shared", name: "Shared", flags: { complete: true } }],
      },
      {
        id: "workflow-wip",
        name: "WIP workflow",
        columns: [{ id: "shared", name: "Shared", flags: { countsTowardWip: true } }],
      },
      {
        id: "workflow-review",
        name: "Review workflow",
        columns: [{ id: "shared", name: "Shared", flags: { mergeBlocker: true, humanReview: true } }],
      },
    ],
    taskWorkflowIds: { "FN-mapped": taskWorkflowId },
  };
}

function renderMappingList() {
  const task = mappingTask();
  return render(createElement(ListView, {
    tasks: [task],
    projectId: PROJECT_ID,
    onMoveTask: vi.fn(async () => task),
    onRetryTask: vi.fn(async () => task),
    onDeleteTask: vi.fn(async () => task),
    onMergeTask: vi.fn(async () => ({ merged: false })),
    onResetTask: vi.fn(async () => task),
    onDuplicateTask: vi.fn(async () => task),
    onRevertTask: vi.fn(async () => ({ reverted: false })),
    onOpenDetail: vi.fn(),
    onNewTask: vi.fn(),
    addToast: vi.fn(),
    globalPaused: false,
  }));
}

describe("board surfaces resolve column roles per column, not per board", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    fetchBoardWorkflowsMock.mockReset();
    for (const key of Object.keys(workflowSseHandlers)) delete workflowSseHandlers[key];
  });
  /*
  The divergence itself, stated as behaviour. `undefined` flags is the state the old form answered
  `false` for; every helper must instead degrade to its documented legacy id.
  */
  it("degrades to the legacy column id when a column has no resolved traits", () => {
    expect(isCompleteColumnRole(undefined, "done")).toBe(true);
    expect(isWipColumnRole(undefined, "in-progress")).toBe(true);
    expect(isReviewColumnRole(undefined, "in-review")).toBe(true);
    expect(isPreImplementationColumnRole(undefined, "todo")).toBe(true);
  });

  /* The paired negative: degrading must not turn into "every column has every role". */
  it("degrading does not grant roles to unrelated columns", () => {
    expect(isCompleteColumnRole(undefined, "archived")).toBe(false);
    expect(isWipColumnRole(undefined, "in-review")).toBe(false);
    expect(isReviewColumnRole(undefined, "in-progress")).toBe(false);
  });

  /* Resolved traits still win outright — the whole point of resolving them. */
  it("prefers resolved traits over the column id in both directions", () => {
    expect(isWipColumnRole({ countsTowardWip: true }, "building")).toBe(true);
    expect(isWipColumnRole({ countsTowardWip: false }, "in-progress")).toBe(false);
  });

  /*
  The ratchet. A reintroduced `workflowMode ? … : column === "…"` is the exact regression, and it
  reads as perfectly reasonable code — which is why it needs a guard rather than a comment.
  */
  it.each(COMPONENTS)("%s decides no column role from the board-level workflowMode flag", (file) => {
    const code = readComponentCode(file);

    const boardLevelRoleTernaries = code.match(
      /workflowMode\s*\?[^;]*?column(?:Flags)?[^;]*?===\s*"(?:todo|triage|in-progress|in-review|done)"/g,
    );

    expect(
      boardLevelRoleTernaries,
      `${file}: a column ROLE must be resolved per column via the shared helpers, not gated on the board-level workflowMode`,
    ).toBeNull();
  });

  /*
  Completeness: the ratchet above is vacuous if the file stopped asking role questions altogether.
  This fails if a refactor drops the helpers rather than converting to them.

  FNXC:WorkflowResolvedColumns 2026-11-23-12:41 (RUFU-998): the floor is per file, and its number is
  a MEASUREMENT, not a target.

  It used to be one shared `>= 3` for both components. `Column.tsx` legitimately asks the role
  question twice, and nothing more: the WIP question (`isWipProcessingColumn`) and the terminal one
  (`isCompleteColumn`). The third question used to be the review lane, and FN-514 deleted its control
  outright. Column.tsx:768 still carries that deletion's own words: "FN-514 REMOVED the review
  column's Auto-merge toggle", ending "the header now ends with the History button". A lane-header
  control that no longer renders cannot ask a role question, so the honest count went to 2 and the
  shared floor of 3 stayed, leaving this test red on `main` for every card that ran it.

  Raising the number to 3 was not available: it would demand inventing a role question to satisfy an
  assertion, which is the appeasement this repo's rules forbid. Neither was deletion, which would
  have thrown away the only guard against a refactor silently dropping the helpers. What was wrong
  was that ONE constant encoded TWO different files' question counts, so a legitimate reduction in
  one file read as a regression in both. Each file now records its own measured count; ListView is
  unchanged at 11 call sites, comfortably above its 3.

  Lowering a floor here is a deliberate act and must stay one: re-measure the file, and say which
  affordance's removal the new count reflects.
  */
  const ROLE_QUESTION_FLOOR: Record<(typeof COMPONENTS)[number], number> = {
    /* WIP (isWipProcessingColumn) + terminal (isCompleteColumn). The third, the review lane, left with FN-514. */
    "Column.tsx": 2,
    /* Row actions, badges, progress, move targets and bulk actions all ask per-column or per-task role questions. */
    "ListView.tsx": 3,
  };

  it.each(COMPONENTS)("%s actually uses the shared role helpers", (file) => {
    const source = readFileSync(resolve(__dirname, "../components", file), "utf8");

    expect(source).toMatch(/from "\.\.\/utils\/columnRoles"/);
    const roleQuestions = source.match(/is[A-Za-z]+ColumnRole\(/g)?.length ?? 0;
    expect(
      roleQuestions,
      `${file}: asked the shared role helpers this many times, at or above its recorded floor of ${ROLE_QUESTION_FLOOR[file]}`,
    ).toBeGreaterThanOrEqual(ROLE_QUESTION_FLOOR[file]);
  });

  /*
  FNXC:WorkflowResolvedColumns 2026-11-23-12:41 (RUFU-998):
  THE SECOND SHAPE OF THE SAME REGRESSION, which the ternary ratchet above could not see.

  `Column.tsx` answered the terminal question for a while as
  `columnFlags?.complete === true || (!workflowMode && column === "done")`. It is not a ternary, so
  the ternary ratchet matched nothing; and read alone the `!workflowMode` arm looks like a careful
  legacy guard. It is the same board-level boolean standing in for a per-column question: on a
  workflow-mode board whose terminal lane carries no resolved traits it answers false, so the
  done-lane affordance disappears exactly where the helper's documented degrade is what makes it
  survive. RUFU-546 converted the site (Column.tsx records the replay), and this guard is what keeps
  the conversion from decaying back through a form the old guard never matched.

  Matched on `&&`, deliberately and precisely. `ListView.tsx` contains four legitimate
  `if (!workflowMode || !selectedWorkflow) return` early-exits that ask a RENDERING question, not a
  role question; an `||`-tolerant pattern would report all four as regressions and the guard would
  be switched off within a card or two for being noisy.

  Scoped to COMPONENTS on purpose. `utils/columnRoles.ts` compares against `"done"`, `"in-progress"`
  and `"in-review"` as its documented no-metadata degrade, which is the ONE legal home for those
  literals; scanning it here would make the guard punish the file that exists to hold them.
  */
  it.each(COMPONENTS)("%s degrades to a legacy column id only through the shared helper", (file) => {
    const code = readComponentCode(file);

    const inlineLegacyDegrades = code.match(/!\s*workflowMode\s*&&\s*column(?:Id)?\s*===\s*"/g);

    expect(
      inlineLegacyDegrades,
      `${file}: a legacy-id degrade belongs in utils/columnRoles.ts, where its absence-of-traits condition is named; `
        + `an inline \`!workflowMode && column === "..."\` answers a per-column question with a board-level boolean`,
    ).toBeNull();
  });

  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-02:20 (PR #2738 review — greptile P1):
  A PER-TASK role question must not be answered from the cross-workflow UNION.

  `columnFlagsById` in ListView is built from `listColumns`, which is a union across workflows keyed
  by column id — the file already documents this for `moveTargets`. The union was harmless while the
  Flags originally answered column-level questions. The row context menu and progress bar ask per-task
  questions, and two workflows reusing an id with different traits must not share semantics.

  Pinned at the seam that decides it, because the divergence only exists when the two maps disagree.
  */
  it("resolves a task's role from ITS workflow when two workflows reuse a column id", () => {
    const unionFlags = { complete: true };
    const ownWorkflowFlags = { complete: false, countsTowardWip: true };

    expect(isCompleteColumnRole(unionFlags, "wrapped")).toBe(true);
    expect(isCompleteColumnRole(ownWorkflowFlags, "wrapped")).toBe(false);
  });

  /* The ratchet: the per-task sites must not read the union map directly. */
  it("ListView.tsx resolves per-task roles through the per-task accessor", () => {
    const source = readFileSync(resolve(__dirname, "../components/ListView.tsx"), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

    expect(code, "the per-task accessor must exist").toMatch(/const getTaskColumnFlags\s*=/);

    /*
    Any per-TASK read of the id-keyed union is the regression — not just an inline one.

    The first version of this guard matched only `isXColumnRole(columnFlagsById.get(task.column)`,
    and mutation testing walked straight through it: assigning the union to a local
    (`const taskColumnFlags = columnFlagsById.get(task.column)`) and passing that reproduces the bug
    while the guard stays green. So the rule is about the LOOKUP, wherever its result goes.

    `getTaskColumnFlags` is the one legitimate site — it is the accessor that falls back to the union
    on purpose — so it is excised before matching rather than special-cased in the regex.
    */
    const accessorStart = code.indexOf("const getTaskColumnFlags");
    expect(accessorStart, "the per-task accessor must exist").toBeGreaterThan(-1);
    const accessorEnd = code.indexOf("[columnFlagsById, taskContextMenuColumnsByTaskId]", accessorStart);
    expect(accessorEnd, "expected the accessor's dependency list to bound it").toBeGreaterThan(accessorStart);
    const outsideAccessor = code.slice(0, accessorStart) + code.slice(accessorEnd);

    const unionReadsForATask = outsideAccessor.match(/columnFlagsById\.get\(\s*task\.column/g);
    expect(
      unionReadsForATask,
      "a per-task flag lookup must go through getTaskColumnFlags, not the cross-workflow union",
    ).toBeNull();

    /*
    ROUND THREE OF THE SAME DEFECT, so the rule is restated at the level that actually holds.

    Round one forbade `isXColumnRole(columnFlagsById.get(task.column))` — an inline read. Round two
    widened it to the LOOKUP wherever its result goes, after a local variable walked through it.
    Round three: thirteen call sites reached the union through the COLUMN-LEVEL callbacks
    (`isCompleteColumn(task.column)`), which contain no lookup of their own at the call site at all.

    The invariant is not about syntax. It is: a question asked ABOUT A TASK must be answered from
    that task's own workflow. So passing `task.column` to a predicate that takes a bare column id is
    the violation, regardless of how the union is reached.
    */
    const columnLevelPredicatesAskedPerTask = outsideAccessor.match(
      /\bis(?:Complete|Intake|Review|Wip)Column\(\s*task\.column\s*\)/g,
    );
    expect(
      columnLevelPredicatesAskedPerTask,
      "a per-task question must use the per-task predicate (for example isTaskCompleteColumn), "
        + "not the column-level one — the column-level pair reads the cross-workflow union",
    ).toBeNull();
  });

  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-03:30 (PR #2738 review — greptile P1):
  The stranded-card case, pinned as source because it is a resolution-precedence rule.

  `getTaskColumnFlags` has three states and they are NOT two:
    1. the task's workflow declares the column   -> those flags
    2. the task's workflow is KNOWN but does not declare it -> undefined (legacy-id degrade)
    3. no per-task metadata at all               -> the union, an admitted approximation

  Collapsing 2 into 3 reinstates the bug one level down: a card stranded in a column its OWN workflow
  no longer declares — the exact card this change exists for — would take a neighbouring workflow's
  traits for the same id.
  */
  it("treats a known workflow that does not declare the column as ABSENT flags, not a union hit", () => {
    const source = readFileSync(resolve(__dirname, "../components/ListView.tsx"), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

    expect(
      code,
      "the union may only answer when there is NO per-task metadata (state 3), never when the task's own workflow simply lacks the column (state 2)",
    ).toMatch(/fromOwnWorkflow\s*\?\?\s*\(\s*own\s*\?\s*undefined\s*:\s*columnFlagsById\.get\(\s*task\.column\s*\)\s*\)/);
  });

  /* And the behaviour that rule produces: absent flags degrade to the legacy id, per column. */
  it("absent flags degrade per column rather than granting a neighbour's role", () => {
    expect(isCompleteColumnRole(undefined, "wrapped")).toBe(false);
    expect(isCompleteColumnRole(undefined, "done")).toBe(true);
  });

  /*
  FNXC:WorkflowResolvedColumns 2026-10-04-22:40:
  A live ListView must recompute row actions when the board refresh changes a task's workflow
  mapping. Reused column ids intentionally have different traits here, so the same card changes role
  without remounting and the row face follows its OWN workflow.

  FNXC:TaskArchiveRemoval 2026-11-23-12:41 (RUFU-998): what this row used to assert, and why it cannot.

  It was authored on 2026-10-04 against a board that still had an Archive menu entry, and it drove the
  remap `complete -> wip -> archived`, asserting Archive appears, vanishes, and is replaced by Revert.
  FN-295 (`d3204c1eeb`, "remove task archiving") had already deleted the affordance this test names:
  `ListView.tsx` carries no `onArchiveTask`, no `isArchivedColumnRole`, and no `archive` menu action,
  and `archived` is gone from `BoardWorkflowColumnFlags` altogether. The test stayed green for its own
  author because FN-9486 was written on a tree predating that deletion; merge `9ecab8cae6` (2026-10-05)
  put the new test and the removal into one tree for the first time, and every card since has inherited
  a red it did not cause.

  A test asserting a deliberately removed contract guards nothing, so the repair is the invariant, not
  the affordance. Which menu entry a row owns is still a per-task role question, decided by
  `isCompleteColumnRole(taskColumnFlags, task.column)` at ListView's Revert entry; so is whether the
  row shows a step count, which the WIP trait grants and the review trait withholds. Those two are
  therefore driven across three real traits, terminal, WIP and review, which is the original test's
  whole point, and the third stage now ends on a live lane instead of a deleted one.
  */
  it("updates rendered row actions when a task remaps between colliding workflow columns", async () => {
    let currentPayload = mappingPayload("workflow-complete");
    fetchBoardWorkflowsMock.mockImplementation(async () => currentPayload);
    window.localStorage.setItem(
      `kb:${PROJECT_ID}:kb-dashboard-board-workflow-selection`,
      "__all_workflows__",
    );
    window.localStorage.setItem(
      `kb:${PROJECT_ID}:kb-dashboard-list-columns`,
      JSON.stringify(["title", "status", "progress"]),
    );
    renderMappingList();

    await screen.findByText("Mapping-sensitive task");
    const row = document.querySelector("[data-id='FN-mapped']");
    expect(row).not.toBeNull();
    fireEvent.contextMenu(row!, { clientX: 24, clientY: 24 });
    /*
    The card carries a landed commit (`mergeDetails.commitSha`), so the terminal lane offers Revert as an
    ENABLED entry. An enabled entry is the stronger witness: it means the per-task lookup resolved THIS
    task's own workflow, since a neighbouring workflow's union could only have produced it by accident.
    */
    expect(await screen.findByRole("menuitem", { name: "Revert" })).toBeEnabled();
    /* The terminal lane reports the stage through badges, not a step count. */
    expect(row!.querySelector(".list-progress-label")).toBeNull();

    currentPayload = mappingPayload("workflow-wip");
    await act(async () => {
      workflowSseHandlers["workflow:updated"]?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      /* The same row element, not a remount: the recompute must reach the node already on screen. */
      expect(screen.queryByRole("menuitem", { name: "Revert" })).toBeNull();
      expect(row!.querySelector(".list-progress-label")).toHaveTextContent("0/1");
    });

    currentPayload = mappingPayload("workflow-review");
    await act(async () => {
      workflowSseHandlers["workflow:updated"]?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      /* The review lane answers with its running-gate badge, so the WIP step count must go away again. */
      expect(row!.querySelector(".list-progress-label")).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "Revert" })).toBeNull();
    });
    /*
    FNXC:WorkflowResolvedColumns 2026-11-23-13:58 (RUFU-998): the review lane withdraws the terminal
    lane's entry too, so the three stages answer the same question in three different ways --
    `complete` offers Revert, `countsTowardWip` withdraws it and shows a step count, and the review
    traits withdraw both. Nothing is re-mounted between the stages: `row` is captured once, before the
    first remap, and every later assertion reads it through that same handle -- if React replaced the
    row instead of reconciling it, the captured node would be detached and the stage-2 step-count
    assertion would be reading an orphaned subtree. That is what makes this a live-recomputation test
    rather than a render-once test.

    Mid-task correction, recorded because the opposite was asserted first and then logged: an earlier
    draft of this file claimed an already-open context menu keeps a stale entry list across a remap.
    That was wrong and this assertion is the proof -- the claim came from a broken fixture of this
    card's own making, which named a third workflow id the payload never declared, so the per-task
    lookup fell through and offered the cross-workflow union (whose `complete` re-added Revert). A
    missing fixture entry looked exactly like a stale menu. Do not re-add that claim without first
    checking that the payload declares the workflow the task points at.
    */

    /*
    FNXC:TaskArchiveRemoval 2026-11-23-12:41 (RUFU-998): this test used to end with
    `expect(checkbox "Select FN-mapped").toBeDisabled()`, and that assertion's subject no longer exists.
    In the tree its author wrote it against, the row checkbox carried
    `disabled={isTaskArchivedColumn(task)}`, so an archived row could not be bulk-selected. FN-295
    (`d3204c1eeb`) deleted the archived role, and with it both `isTaskArchivedColumn` and the `disabled`
    prop: neither of ListView's two row checkboxes has a disabled path at all today. Asserting
    `toBeEnabled()` in its place would be unfalsifiable, a green that no product change could turn red,
    so the assertion is gone rather than weakened. Selectability itself is covered by the bulk-edit
    suites that can still make it fail.
    */
  });
});
