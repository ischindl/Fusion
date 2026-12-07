/*
FNXC:MergeProgressRead 2026-12-05-12:55 (RUFU-1341):
The lane-card half of the symptom: a card that is merging says nothing on the board face, so a card that
has stood in a merge phase for an hour reads exactly like a card where nothing is running.

Two things are pinned here that the panel test cannot reach.
1. The CANDIDATE SET. Each read is three `run_audit_events` queries against a 3-connection pool, so a
   card that is not merging must issue no request at all — that is also what keeps a board of
   never-merged cards byte-identical to today.
2. THE ROUTE TO THE CARD. `TaskCard` is rendered by six hosts (`Column`, `dashboard/MainContent`,
   `DockTaskList`, `TaskSearchResultsPopover`, `WorktreeGroup`, `useRightDockController`).
   `<TaskCard>` below is mounted with NO merge prop of any kind: the badge arrives from
   the module store, which is the whole reason a surface cannot forget to forward it.
*/
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import type { RunAuditEvent, Task } from "@fusion/core";
import { projectTaskMergeProgress } from "../../../src/merge/mergeProgress.js";

const fetchMergeProgressMock = vi.hoisted(() => vi.fn());

vi.mock("../../api/tasks/merge-progress.js", () => ({
  fetchTaskMergeProgress: (...args: unknown[]) => fetchMergeProgressMock(...args),
}));

vi.mock("../../hooks/useToast", () => ({
  useOptionalToast: () => null,
  useToast: () => ({ addToast: vi.fn(), removeToast: vi.fn(), toasts: [] }),
}));

vi.mock("lucide-react", () => ({
  AlertTriangle: () => null,
  Bot: () => null,
  Check: () => null,
  ChevronDown: () => null,
  Clock: () => null,
  Folder: () => null,
  GitBranch: () => null,
  GitPullRequest: () => null,
  Layers: () => null,
  Link: () => null,
  Loader: () => null,
  Lock: () => null,
  MoreHorizontal: () => null,
  Pencil: () => null,
  RotateCw: () => null,
  Sparkles: () => null,
  Target: () => null,
  Trash2: () => null,
  UserCheck: () => null,
  X: () => null,
  Eye: () => null,
  Zap: () => null,
}));

vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../PluginSlot", () => ({ PluginSlot: () => null }));
vi.mock("../../hooks/useTaskDiffStats", () => ({ useTaskDiffStats: () => ({ stats: null, loading: false }) }));
vi.mock("../../hooks/useAgentsMapCache", () => ({
  useAgentsMapCache: () => ({ agentsMap: new Map(), agents: [], loading: false, refresh: vi.fn() }),
}));

import { TaskCard } from "../TaskCard";
import { projectMergePhaseProgress } from "../../utils/mergePhaseProgress";
import {
  isMergeProgressCandidate,
  mergeProgressFetchPriority,
  useMergeProgressFanout,
  type MergeProgressColumnFlags,
} from "../../hooks/useMergeProgressFanout.js";
import {
  MERGE_PROGRESS_MAX_IDS_PER_REFRESH,
  __resetMergeProgressStoreForTests,
  markMergeProgressLaneSweep,
  refreshMergeProgress,
} from "../../hooks/mergeProgressStore.js";

const REVIEW_FLAGS: MergeProgressColumnFlags = { humanReview: true, mergeBlocker: true };
const PROGRESS_FLAGS: MergeProgressColumnFlags = { mergeOrchestration: true };
/**
 * A resolved lane that plays NO merge role. Presence of the object is what says "the traits resolved";
 * its emptiness is what says "this lane is not review and orchestrates no merge" — the three members
 * `isMergeProgressCandidate` actually consults are `humanReview`, `mergeBlocker` and `mergeOrchestration`.
 * This fixture used to read `{ countsTowardWip: true }`, a trait the fanout never reads, which was also a
 * TS2353 in the `tsconfig.test-check.json` program (that program is invisible to the app `tsc` run and to
 * `pnpm test`, and OOMs at the default 4 GiB heap on this host, so it sat unnoticed since the first half).
 */
const NON_MERGE_LANE_FLAGS: MergeProgressColumnFlags = {};

/** The frozen wall clock: 14 minutes after the review verdict was recorded. */
const CLOCK_AT = "2026-12-04T14:00:00.000Z";

function row(
  overrides: Partial<RunAuditEvent> & { mutationType: RunAuditEvent["mutationType"]; timestamp: string },
): RunAuditEvent {
  return {
    id: `row-${Math.random().toString(36).slice(2)}`,
    taskId: "RUFU-1104",
    agentId: "merger",
    runId: "merge-RUFU-1104",
    domain: "git",
    target: "main",
    metadata: {},
    ...overrides,
  };
}

/**
 * RUFU-1104's shape with the rebuilds BEFORE the newest verdict, so the open phase is `review` itself:
 * approved 13:46, nothing newer, therefore 14 minutes in AI review with two earlier discards.
 */
const REVIEW_OPEN_ROWS: RunAuditEvent[] = [
  row({
    mutationType: "merge:ai-review-verdict",
    timestamp: "2026-12-04T13:46:00.000Z",
    metadata: { taskId: "RUFU-1104", verdict: "APPROVE", squashSha: "candidate-on-eeeeffff" },
  }),
  row({
    mutationType: "merge:ai-tip-advance-rebuild",
    timestamp: "2026-12-04T13:40:00.000Z",
    metadata: { taskId: "RUFU-1104", priorTipSha: "ccccdddd", liveTipSha: "eeeeffff", rebuildCount: 2, reason: "tip-advanced" },
  }),
  row({
    mutationType: "merge:ai-tip-advance-rebuild",
    timestamp: "2026-12-04T13:35:00.000Z",
    metadata: { taskId: "RUFU-1104", priorTipSha: "aaaabbbb", liveTipSha: "ccccdddd", rebuildCount: 1, reason: "tip-advanced" },
  }),
  row({ mutationType: "merge:ai-clean-room", timestamp: "2026-12-04T13:30:00.000Z", metadata: { taskId: "RUFU-1104", tipSha: "aaaabbbb" } }),
  row({
    mutationType: "mergeQueue:enqueue",
    timestamp: "2026-12-04T13:20:00.000Z",
    domain: "database",
    metadata: { taskId: "RUFU-1104", enqueuedAt: "2026-12-04T13:20:00.000Z" },
  }),
];

/** The same card where the tip moved AFTER the verdict: the drift arm of the face. */
const TIP_DRIFT_ROWS: RunAuditEvent[] = [
  row({
    mutationType: "merge:ai-tip-advance-rebuild",
    timestamp: "2026-12-04T13:55:00.000Z",
    metadata: { taskId: "RUFU-1104", priorTipSha: "1111aaaa", liveTipSha: "2222bbbb", rebuildCount: 3, reason: "tip-advanced" },
  }),
  ...REVIEW_OPEN_ROWS,
];

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1104",
    title: "Merge progress on the UI",
    column: "in-review",
    status: "merging" as Task["status"],
    steps: [],
    dependencies: [],
    description: "",
    ...overrides,
  } as Task;
}

/** Module scope: a component declared inside a test's render would remount on every parent update. */
function FanoutHarness({ tasks, flags }: { tasks: Task[]; flags: Map<string, MergeProgressColumnFlags> }) {
  useMergeProgressFanout(tasks, { projectId: "proj-1", columnFlagsByTaskId: flags });
  return null;
}

function requestedIds(): string[] {
  return fetchMergeProgressMock.mock.calls.map((call) => String(call[0])).sort();
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  __resetMergeProgressStoreForTests();
  fetchMergeProgressMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("merge progress lane fanout", () => {
  /*
  FNXC:MergePhasePoints 2026-12-07-01:26 (RUFU-1341, found on RUFU-1380):
  This test used to state the whole contract with one word — "merge-active" — and that word is what broke
  in production. RUFU-1380 sat `in-review` with `status: NULL`, no stall code, and an OPEN
  `merge:ai-clean-room` audit row carrying a real `tipSha`; it was refused a read, so it had no payload to
  render, and a merge stuck since yesterday looked identical to a card that never merged. The contract is
  now two classes on two clocks, and only the pair of them explains that card.
  */
  it("reads the whole review lane, with the lane-owned cards on the fast clock and the rest on the sweep", async () => {
    fetchMergeProgressMock.mockResolvedValue(projectTaskMergeProgress(REVIEW_OPEN_ROWS, { taskId: "x" }));
    const merging = makeTask({ id: "RUFU-ONE", status: "merging" as Task["status"] });
    const stalled = makeTask({
      id: "RUFU-TWO",
      status: null as unknown as Task["status"],
      stallReason: { code: "merge-blocker", reason: "merge refused" },
    } as Partial<Task>);
    // RUFU-1380's shape: a review-role lane, nothing live on the row. Its audit is the only witness.
    const idleInReview = makeTask({ id: "RUFU-THREE", status: null as unknown as Task["status"] });
    const mergingButNotInReview = makeTask({ id: "RUFU-FOUR", column: "in-progress", status: "merging" as Task["status"] });
    const tasks = [merging, stalled, idleInReview, mergingButNotInReview];
    const flags = new Map<string, MergeProgressColumnFlags>([
      ["RUFU-ONE", REVIEW_FLAGS],
      ["RUFU-TWO", REVIEW_FLAGS],
      ["RUFU-THREE", REVIEW_FLAGS],
      ["RUFU-FOUR", NON_MERGE_LANE_FLAGS],
    ]);

    // The sweep has just run, so this pass may read only the cards the merge lane owns right now.
    markMergeProgressLaneSweep(Date.now());
    render(<FanoutHarness tasks={tasks} flags={flags} />);
    await flush();

    expect(requestedIds()).toEqual(["RUFU-ONE", "RUFU-TWO"]);
    expect(mergeProgressFetchPriority(merging, REVIEW_FLAGS, "proj-1")).toBe(0);
    expect(mergeProgressFetchPriority(idleInReview, REVIEW_FLAGS, "proj-1")).toBe(1);
    // A card in a lane with no merge trait is never read, at either cadence.
    expect(isMergeProgressCandidate(mergingButNotInReview, NON_MERGE_LANE_FLAGS, "proj-1")).toBe(false);
    expect(requestedIds()).not.toContain("RUFU-FOUR");
  });

  it("reads the review-lane card that has nothing live on its row once the lane sweep is due", async () => {
    fetchMergeProgressMock.mockResolvedValue(projectTaskMergeProgress(REVIEW_OPEN_ROWS, { taskId: "x" }));
    const merging = makeTask({ id: "RUFU-ONE", status: "merging" as Task["status"] });
    const idleInReview = makeTask({ id: "RUFU-THREE", status: null as unknown as Task["status"] });
    const flags = new Map<string, MergeProgressColumnFlags>([
      ["RUFU-ONE", REVIEW_FLAGS],
      ["RUFU-THREE", REVIEW_FLAGS],
    ]);

    render(<FanoutHarness tasks={[merging, idleInReview]} flags={flags} />);
    await flush();

    expect(requestedIds()).toEqual(["RUFU-ONE", "RUFU-THREE"]);
  });

  it("bounds one refresh to the declared card ceiling", async () => {
    fetchMergeProgressMock.mockResolvedValue(projectTaskMergeProgress([], { taskId: "x" }));
    const count = MERGE_PROGRESS_MAX_IDS_PER_REFRESH + 4;
    const tasks = Array.from({ length: count }, (_unused, index) =>
      makeTask({ id: `RUFU-${index}`, status: "merging" as Task["status"] }),
    );
    const flags = new Map<string, MergeProgressColumnFlags>(tasks.map((task) => [task.id, REVIEW_FLAGS]));

    render(<FanoutHarness tasks={tasks} flags={flags} />);
    await flush();

    expect(fetchMergeProgressMock.mock.calls.length).toBe(MERGE_PROGRESS_MAX_IDS_PER_REFRESH);
  });

  it("reads the review-role lane through each card's own workflow flags", () => {
    const merging = makeTask({ status: "merging" as Task["status"] });
    // A lane carrying any of the three review roles qualifies; an execution lane does not.
    expect(isMergeProgressCandidate(merging, REVIEW_FLAGS)).toBe(true);
    expect(isMergeProgressCandidate(merging, PROGRESS_FLAGS)).toBe(true);
    // An empty-but-present flags object is "resolved, and no merge trait": narrower than `undefined`,
    // which is the unresolved case and keeps the legacy column-literal answer.
    expect(isMergeProgressCandidate(merging, NON_MERGE_LANE_FLAGS)).toBe(false);
    // With no resolved traits the card keeps the legacy lane answer rather than a fabricated role.
    expect(isMergeProgressCandidate(merging, undefined)).toBe(true);
    expect(isMergeProgressCandidate(makeTask({ column: "in-progress" }), undefined)).toBe(false);
  });
});

describe("merge progress lane indicator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CLOCK_AT));
  });

  async function prime(taskId: string, rows: RunAuditEvent[]) {
    fetchMergeProgressMock.mockResolvedValue(projectTaskMergeProgress(rows, { taskId }));
    await act(async () => {
      await refreshMergeProgress([taskId], "proj-1");
    });
  }

  it("shows the phase, its live age and the discard count without a single merge prop", async () => {
    await prime("RUFU-1104", REVIEW_OPEN_ROWS);

    const { container } = render(
      <TaskCard task={makeTask({ column: "in-review" })} projectId="proj-1" onOpenDetail={vi.fn()} addToast={vi.fn()} />,
    );

    const face = container.querySelector<HTMLElement>("[data-testid='card-merge-progress']");
    expect(face).toBeTruthy();
    expect(face?.querySelector(".card-merge-progress-phase")?.textContent).toBe("AI review");
    expect(face?.querySelector(".card-merge-progress-age")?.textContent).toBe("14m 0s");
    // The discard count is the RUFU-1104 shape: two review passes thrown away inside one pass.
    expect(face?.querySelector(".card-merge-progress-rebuilds")?.textContent).toBe("⟳2");
    expect(face?.getAttribute("data-tip-drifted")).toBeNull();
    // The compact glyphs are not the only place the meaning exists.
    expect(face?.getAttribute("title")).toContain("Review discarded ×2");
  });

  it("switches to the loss accent when the tip moved after the review ran", async () => {
    await prime("RUFU-1104", TIP_DRIFT_ROWS);

    const { container } = render(
      <TaskCard task={makeTask({ column: "in-review" })} projectId="proj-1" onOpenDetail={vi.fn()} addToast={vi.fn()} />,
    );

    const face = container.querySelector<HTMLElement>("[data-testid='card-merge-progress']");
    expect(face?.getAttribute("data-tip-drifted")).toBe("true");
    expect(face?.className).toContain("card-merge-progress--drift");
    expect(face?.querySelector(".card-merge-progress-phase")?.textContent).toBe("Rebuilt on the new tip");
    expect(face?.getAttribute("title")).toContain("The tip moved after the review ran");
  });

  it("renders nothing at all on a card whose merge read came back empty", async () => {
    fetchMergeProgressMock.mockResolvedValue(projectTaskMergeProgress([], { taskId: "RUFU-1104" }));
    await act(async () => {
      await refreshMergeProgress(["RUFU-1104"], "proj-1");
    });

    const { container } = render(
      <TaskCard task={makeTask({ column: "in-review" })} projectId="proj-1" onOpenDetail={vi.fn()} addToast={vi.fn()} />,
    );

    expect(container.querySelector("[data-testid='card-merge-progress']")).toBeNull();
    expect(container.textContent).not.toMatch(/⟳0/);
  });

  it("renders nothing on a card that was never read, so an unmerged card looks like today", () => {
    const { container } = render(
      <TaskCard task={makeTask({ column: "in-review" })} projectId="proj-1" onOpenDetail={vi.fn()} addToast={vi.fn()} />,
    );

    expect(container.querySelector("[data-testid='card-merge-progress']")).toBeNull();
  });

  it("does not claim a merge face on a landed card", async () => {
    await prime("RUFU-1104", REVIEW_OPEN_ROWS);

    const { container } = render(
      <TaskCard task={makeTask({ column: "done" })} projectId="proj-1" onOpenDetail={vi.fn()} addToast={vi.fn()} />,
    );

    expect(container.querySelector("[data-testid='card-merge-progress']")).toBeNull();
  });
});

/*
FNXC:MergePhasePoints 2026-12-06-00:55 (RUFU-1341 third half):
The lane precedence, asserted rather than commented. Three affordances can claim a card face — the WIP
lane's step progress, the half-1 merge strip, and the new review-lane phase points — and the rule is:
In Progress shows the card's own steps, In Review shows the merge phases, and neither lane shows the
other's. A regression here is the exact failure the operator rejected once already (`4e273916e6`,
reverted by `331a0e143b`): the In Progress fraction changed while the In Review lane stayed silent.
*/
describe("lane precedence between step progress and merge phases", () => {
  const WIP_STEPS = [
    { name: "Read the context", status: "done" },
    { name: "Implement the reader", status: "in-progress" },
    { name: "Verify", status: "pending" },
    { name: "Document", status: "pending" },
  ];

  /** Primes the store and returns the payload it now holds, so a test can predict the render. */
  async function prime(taskId: string, rows: RunAuditEvent[]) {
    const progress = projectTaskMergeProgress(rows, { taskId });
    fetchMergeProgressMock.mockResolvedValue(progress);
    await act(async () => {
      await refreshMergeProgress([taskId], "proj-1");
    });
    return progress;
  }

  /*
  FNXC:MergePhasePoints 2026-12-06-01:35 (RUFU-1341 third half):
  This case is named "both reading one projection", so it derives every number from
  `projectMergePhaseProgress` — the same function the component calls — and asserts the DOM agrees.
  Literal counts are NOT available here: the first draft of this test pinned `0/2` and two rows against
  a smaller fixture, and when the fixture grew the assertion went red while both surfaces stayed right.
  Hand-copied expectations make a fixture edit and a projection bug indistinguishable, which is the one
  thing this pairing exists to detect. What literals DO belong are the non-vacuity guards below: a
  fixture that projected to `0/0`, `N/N`, or all-zero repeats would satisfy a derived assertion against
  anything, including a component that prints a constant, so the fixture must be proved mid-pass first.
  */
  it("adds the phase points under the strip in the review lane, with both reading one projection", async () => {
    const progress = await prime("RUFU-1104", REVIEW_OPEN_ROWS);
    const view = projectMergePhaseProgress(progress, Date.parse(CLOCK_AT));
    expect(view).not.toBeNull();
    const expected = view!;

    // Non-vacuity: mid-pass with work already behind it and work still open ahead of it.
    expect(expected.pipelineCount).toBeGreaterThan(1);
    expect(expected.completedCount).toBeGreaterThan(0);
    expect(expected.completedCount).toBeLessThan(expected.pipelineCount);
    // Exactly one phase is still open, and it is the one the newest merge row names.
    expect(expected.phases.filter((phase) => phase.running).map((phase) => phase.phaseId)).toEqual(["review"]);
    expect(expected.currentPhase?.phaseId).toBe("review");
    // The fixture must actually carry a discarded phase, or the repeat assertion below reads zeros.
    expect(expected.phases.some((phase) => phase.repeatCount > 0)).toBe(true);

    const { container } = render(
      <TaskCard task={makeTask({ column: "in-review" })} projectId="proj-1" onOpenDetail={vi.fn()} addToast={vi.fn()} />,
    );

    // The strip keeps the one-line state sentence over the phase the projection says is open.
    const strip = container.querySelector<HTMLElement>("[data-testid='card-merge-progress']");
    expect(strip?.querySelector(".card-merge-progress-phase")?.textContent).toBe("AI review");
    // ...and the points add the count, the per-phase rows and the sensitivity line from that one reading.
    const points = container.querySelector<HTMLElement>("[data-testid='card-merge-phase-points']");
    expect(points).toBeTruthy();
    expect(points!.querySelector(".merge-phase-count")!.textContent).toBe(`${expected.completedCount}/${expected.pipelineCount}`);
    expect(points!.querySelector(".merge-phase-count")!.getAttribute("data-completed")).toBe(String(expected.completedCount));
    expect(points!.querySelectorAll(".merge-phase-row")).toHaveLength(expected.phases.length);
    // Same order, same identity, same per-phase repeat account — not a second reading of the rows.
    expect([...points!.querySelectorAll(".merge-phase-row")].map((row) => row.getAttribute("data-phase-id"))).toEqual(
      expected.phases.map((phase) => phase.phaseId),
    );
    expect([...points!.querySelectorAll(".merge-phase-row")].map((row) => Number(row.getAttribute("data-repeat-count")))).toEqual(
      expected.phases.map((phase) => phase.repeatCount),
    );
    expect(
      points!.querySelector("[data-testid='merge-phase-sensitivity']")!.getAttribute("data-sensitivity"),
    ).toBe(expected.sensitivity.kind);
    // `review` re-runs after a bounce, so a card standing in it is exposed, not merely unmeasurable.
    expect(expected.sensitivity.kind).toBe("exposed");
    // The strip's discard count is not restated inside the points as a second headline.
    expect(points!.querySelector(".card-merge-progress-rebuilds")).toBeNull();
  });

  it("leaves the In Progress fraction exactly as it was, with no merge face at all", async () => {
    // A cached merge projection IS present, so this asserts the lane gate rather than an empty store.
    await prime("RUFU-1104", REVIEW_OPEN_ROWS);

    const { container } = render(
      <TaskCard
        task={makeTask({ column: "in-progress", status: "executing" as Task["status"], steps: WIP_STEPS as Task["steps"] })}
        projectId="proj-1"
        onOpenDetail={vi.fn()}
        addToast={vi.fn()}
      />,
    );

    // The WIP affordance keeps its own denominator: four executor steps, one of them done.
    expect(container.querySelector(".card-progress-label")?.textContent).toBe("1/4");
    expect(container.querySelector(".card-progress-active")?.textContent).toBe("1 active");
    expect(container.querySelector(".card-steps-toggle")).toBeTruthy();
    // No merge phase markup, at any depth.
    expect(container.querySelector("[data-testid='card-merge-phase-points']")).toBeNull();
    expect(container.querySelectorAll(".merge-phase-row, .merge-phase-count, .merge-phase-sensitivity")).toHaveLength(0);
  });

  it("shows a card that is not merging exactly as it did before the points existed", async () => {
    fetchMergeProgressMock.mockResolvedValue(projectTaskMergeProgress([], { taskId: "RUFU-1104" }));
    await act(async () => {
      await refreshMergeProgress(["RUFU-1104"], "proj-1");
    });

    const { container } = render(
      <TaskCard
        task={makeTask({ column: "in-progress", status: "executing" as Task["status"], steps: WIP_STEPS as Task["steps"] })}
        projectId="proj-1"
        onOpenDetail={vi.fn()}
        addToast={vi.fn()}
      />,
    );

    expect(container.querySelector(".card-progress-label")?.textContent).toBe("1/4");
    expect(container.querySelectorAll(".merge-phase-row")).toHaveLength(0);
    // No shell, no orphan click target, no dangling label anywhere in the merge surfaces.
    expect(container.querySelector("[data-testid='card-merge-progress']")).toBeNull();
    expect(container.querySelector("[data-testid='card-merge-phase-points']")).toBeNull();
  });
});
