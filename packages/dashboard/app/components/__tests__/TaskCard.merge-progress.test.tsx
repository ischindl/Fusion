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
import {
  isMergeProgressCandidate,
  useMergeProgressFanout,
  type MergeProgressColumnFlags,
} from "../../hooks/useMergeProgressFanout.js";
import {
  MERGE_PROGRESS_MAX_IDS_PER_REFRESH,
  __resetMergeProgressStoreForTests,
  refreshMergeProgress,
} from "../../hooks/mergeProgressStore.js";

const REVIEW_FLAGS: MergeProgressColumnFlags = { humanReview: true, mergeBlocker: true };
const PROGRESS_FLAGS: MergeProgressColumnFlags = { mergeOrchestration: true };
const TODO_FLAGS: MergeProgressColumnFlags = { countsTowardWip: true };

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
  it("asks only for merge-active cards standing in a review-role lane", async () => {
    fetchMergeProgressMock.mockResolvedValue(projectTaskMergeProgress(REVIEW_OPEN_ROWS, { taskId: "x" }));
    const merging = makeTask({ id: "RUFU-ONE", status: "merging" as Task["status"] });
    const stalled = makeTask({
      id: "RUFU-TWO",
      status: null as unknown as Task["status"],
      stallReason: { code: "merge-blocker", reason: "merge refused" },
    } as Partial<Task>);
    const idleInReview = makeTask({ id: "RUFU-THREE", status: null as unknown as Task["status"] });
    const mergingButNotInReview = makeTask({ id: "RUFU-FOUR", column: "in-progress", status: "merging" as Task["status"] });
    const tasks = [merging, stalled, idleInReview, mergingButNotInReview];
    const flags = new Map<string, MergeProgressColumnFlags>([
      ["RUFU-ONE", REVIEW_FLAGS],
      ["RUFU-TWO", REVIEW_FLAGS],
      ["RUFU-THREE", REVIEW_FLAGS],
      ["RUFU-FOUR", TODO_FLAGS],
    ]);

    render(<FanoutHarness tasks={tasks} flags={flags} />);
    await flush();

    expect(requestedIds()).toEqual(["RUFU-ONE", "RUFU-TWO"]);
    // Every non-candidate issues ZERO requests: a never-merged card costs the audit pool nothing.
    expect(isMergeProgressCandidate(idleInReview, REVIEW_FLAGS, "proj-1")).toBe(false);
    expect(isMergeProgressCandidate(mergingButNotInReview, TODO_FLAGS, "proj-1")).toBe(false);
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
    expect(isMergeProgressCandidate(merging, TODO_FLAGS)).toBe(false);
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
