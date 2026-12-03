/**
 * FNXC:TaskReveal 2026-12-03-20:38:
 * RUFU-1233 — the Enter split, and what a failed reveal owes the operator.
 *
 * The contract under test is deliberately narrow, because FN-477 made Enter mean exactly one thing
 * ("search harder") and this card adds a second meaning for exactly one shape of input:
 *  - an exact id among the returned results reveals the card and does NOT spend an AI search;
 *  - everything else — a title fragment, a bare number, an id whose row has not arrived — keeps the AI
 *    lane byte-identical to today;
 *  - IME commits and auto-repeated keys are still not an Enter at all;
 *  - a host that offers no reveal sees no behaviour change whatsoever.
 *
 * The failed-reveal half is not a detail: clearing the field on failure would throw away the operator's
 * own search to report that a view action failed, which is the same dead end as a silent no-op.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Task } from "@fusion/core";
import { TaskSearchInput } from "../TaskSearchInput";

const fetchTaskPage = vi.hoisted(() => vi.fn());
const aiSearchTasks = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../../api", () => ({
  fetchTaskPage,
  addressPrFeedback: vi.fn(),
  fetchTaskDetail: vi.fn(),
  uploadAttachment: vi.fn(),
  fetchMission: vi.fn(),
  fetchAgent: vi.fn(),
  fetchAgents: vi.fn(async () => []),
  rebuildTaskSpec: vi.fn(),
  refreshPrStatus: vi.fn(),
  refineTask: vi.fn(),
  fetchBoardWorkflows: vi.fn().mockResolvedValue({ flagEnabled: true, defaultWorkflowId: "wf-a", workflows: [], taskWorkflowIds: {} }),
  fetchWorkflowSettingValues: vi.fn().mockResolvedValue({ stored: {}, effective: {}, orphaned: [] }),
}));
vi.mock("../../api/tasks/tasks-search", () => ({ aiSearchTasks }));
vi.mock("../../hooks/useToast", () => ({
  useOptionalToast: () => null,
  useToast: () => ({ addToast: vi.fn(), removeToast: vi.fn(), toasts: [] }),
}));
vi.mock("../../hooks/useConfirm", () => ({
  useConfirm: () => ({ confirm: vi.fn(), confirmWithChoice: vi.fn(), confirmWithSelect: vi.fn() }),
}));
vi.mock("../../hooks/useBatchBadgeFetch", () => ({ getFreshBatchData: vi.fn(() => null) }));
vi.mock("../../hooks/useTaskDiffStats", () => ({ useTaskDiffStats: () => ({ stats: null, loading: false }) }));

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Title ${id}`,
    column: "todo",
    steps: [],
    dependencies: [],
    description: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function page(tasks: Task[], nextCursor: string | null = null) {
  return { tasks, total: tasks.length, hasMore: Boolean(nextCursor), nextCursor };
}

function renderField(props: Partial<Parameters<typeof TaskSearchInput>[0]> & { query?: string } = {}) {
  const onSearchChange = props.onSearchChange ?? vi.fn();
  return {
    onSearchChange,
    ...render(
      <TaskSearchInput
        query={props.query ?? "rufu-1233"}
        projectId="project-a"
        onSearchChange={onSearchChange}
        {...props}
      />,
    ),
  };
}

async function settleDebounce() {
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fetchTaskPage.mockReset();
  aiSearchTasks.mockReset();
  aiSearchTasks.mockResolvedValue([]);
  fetchTaskPage.mockResolvedValue(page([]));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Enter on an exact task id", () => {
  it("reveals the card and does not spend an AI search on it", async () => {
    const onLocateTask = vi.fn(async () => true);
    fetchTaskPage.mockResolvedValue(page([makeTask("RUFU-1233"), makeTask("RUFU-1234")]));
    renderField({ onLocateTask });
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await settleDebounce();
    await waitFor(() => expect(document.querySelectorAll(".task-search-result .card")).toHaveLength(2));

    fireEvent.keyDown(input, { key: "Enter" });
    await settleDebounce();

    expect(onLocateTask).toHaveBeenCalledTimes(1);
    expect((onLocateTask.mock.calls[0][0] as Task).id).toBe("RUFU-1233");
    expect(aiSearchTasks).not.toHaveBeenCalled();
  });

  it("matches the id whatever case the operator typed", async () => {
    const onLocateTask = vi.fn(async () => true);
    fetchTaskPage.mockResolvedValue(page([makeTask("RUFU-1233")]));
    renderField({ query: "RUFU-1233", onLocateTask });
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await settleDebounce();
    await waitFor(() => expect(document.querySelectorAll(".task-search-result .card")).toHaveLength(1));

    fireEvent.keyDown(input, { key: "Enter" });
    await settleDebounce();
    expect(onLocateTask).toHaveBeenCalledTimes(1);
  });

  it("leaves every other query to the AI lane, exactly as FN-477 left it", async () => {
    const onLocateTask = vi.fn(async () => true);
    fetchTaskPage.mockResolvedValue(page([makeTask("RUFU-1233")]));
    renderField({ query: "collapse", onLocateTask });
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await settleDebounce();

    fireEvent.keyDown(input, { key: "Enter" });
    await settleDebounce();

    expect(aiSearchTasks).toHaveBeenCalled();
    expect(onLocateTask).not.toHaveBeenCalled();
  });

  it("leaves the AI lane in charge while the named id has not arrived yet", async () => {
    // The exactness test runs against what the server actually returned. An id still in flight must not
    // be guessed at, and must not swallow the Enter either.
    const onLocateTask = vi.fn(async () => true);
    fetchTaskPage.mockResolvedValue(page([makeTask("RUFU-9999")]));
    renderField({ query: "rufu-1233", onLocateTask });
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await settleDebounce();
    await waitFor(() => expect(document.querySelectorAll(".task-search-result .card")).toHaveLength(1));

    fireEvent.keyDown(input, { key: "Enter" });
    await settleDebounce();

    expect(onLocateTask).not.toHaveBeenCalled();
    expect(aiSearchTasks).toHaveBeenCalled();
  });

  it("stays silent for an IME commit and for an auto-repeated key", async () => {
    const onLocateTask = vi.fn(async () => true);
    fetchTaskPage.mockResolvedValue(page([makeTask("RUFU-1233")]));
    renderField({ onLocateTask });
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await settleDebounce();
    await waitFor(() => expect(document.querySelectorAll(".task-search-result .card")).toHaveLength(1));

    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    await settleDebounce();

    expect(onLocateTask).not.toHaveBeenCalled();
  });

  it("changes nothing at all for a host that offers no reveal", async () => {
    fetchTaskPage.mockResolvedValue(page([makeTask("RUFU-1233")]));
    renderField({ query: "rufu-1233" });
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await settleDebounce();
    await waitFor(() => expect(document.querySelectorAll(".task-search-result .card")).toHaveLength(1));

    fireEvent.keyDown(input, { key: "Enter" });
    await settleDebounce();

    expect(aiSearchTasks).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /on the board/i })).toBeNull();
  });
});

describe("what the field does with the reveal's answer", () => {
  it("clears the query and closes the surface once the card is on screen", async () => {
    const onLocateTask = vi.fn(async () => true);
    const onSearchChange = vi.fn();
    fetchTaskPage.mockResolvedValue(page([makeTask("RUFU-1233")]));
    renderField({ onLocateTask, onSearchChange });
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await settleDebounce();
    await waitFor(() => expect(document.querySelectorAll(".task-search-result .card")).toHaveLength(1));

    fireEvent.keyDown(input, { key: "Enter" });
    await settleDebounce();

    expect(onSearchChange).toHaveBeenCalledWith("");
    await waitFor(() => expect(document.querySelector(".task-search-results")).toBeNull());
  });

  it("keeps the field and the results when nothing could be revealed, so the row that opens the detail stays reachable", async () => {
    const onLocateTask = vi.fn(async () => false);
    const onSearchChange = vi.fn();
    fetchTaskPage.mockResolvedValue(page([makeTask("RUFU-1233")]));
    renderField({ onLocateTask, onSearchChange });
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    await settleDebounce();
    await waitFor(() => expect(document.querySelectorAll(".task-search-result .card")).toHaveLength(1));

    fireEvent.keyDown(input, { key: "Enter" });
    await settleDebounce();

    expect(onSearchChange).not.toHaveBeenCalledWith("");
    expect(document.querySelector(".task-search-results")).not.toBeNull();
    expect(screen.getAllByText("RUFU-1233").length).toBeGreaterThan(0);
  });
});
