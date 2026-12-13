import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NodeDetailModal } from "../NodeDetailModal";
import { assertModalGeometryRecoveryAndSheetContracts, assertRenderedModalTouchGeometry } from "./floatingWindowMigration.test-helpers";
import { expectStableTyping } from "./typingStability.test-helpers";
import { fetchRemoteNodeMetrics, fetchRemoteNodeAgents } from "../../api-node";
/* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): static import of the mocked barrel member. */
import { fetchNodeWork } from "../../api";
import type { Agent, DockerNodeConfig, ManagedDockerNodeInfo, NodeInfo, ProjectInfo } from "../../api";

/*
FNXC:NodeRuntimePanel 2026-12-10-10:05:
The runtime section fetches through api-node on open; every pre-existing test in this
file renders a remote node, so the module is mocked with resolved defaults for the whole
file. The dedicated describe below overrides them per case.
*/
vi.mock("../../api-node", () => ({
  fetchRemoteNodeMetrics: vi.fn(),
  fetchRemoteNodeAgents: vi.fn(),
}));

const mockFetchMetrics = vi.mocked(fetchRemoteNodeMetrics);
const mockFetchAgents = vi.mocked(fetchRemoteNodeAgents);

/*
FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
The work view reads through the api barrel; spread the actual module so every other export the
modal graph uses stays real, and only fetchNodeWork becomes a per-test mock.
*/
vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return { ...actual, fetchNodeWork: vi.fn() };
});

const mockFetchNodeWork = vi.mocked(fetchNodeWork);

beforeEach(() => {
  mockFetchMetrics.mockReset();
  mockFetchAgents.mockReset();
  mockFetchMetrics.mockResolvedValue({ inFlightTasks: 0, activeAgents: 0, lastActivityAt: "2026-12-10T09:00:00.000Z" });
  mockFetchAgents.mockResolvedValue([]);
});

beforeEach(() => {
  mockFetchNodeWork.mockReset();
  mockFetchNodeWork.mockResolvedValue({
    node: { id: "node-1", name: "Node 1", type: "remote", status: "online", maxConcurrent: 2, maxPlanningConcurrency: null },
    projects: [],
  });
});

vi.mock("lucide-react", () => ({
  Activity: () => <span>activity</span>,
  Download: () => <span>download</span>,
  Eye: () => <span>eye</span>,
  EyeOff: () => <span>eye-off</span>,
  FileText: () => <span>file-text</span>,
  Pencil: () => <span>pencil</span>,
  Play: () => <span>play</span>,
  RotateCcw: () => <span>rotate</span>,
  Save: () => <span>save</span>,
  Shield: () => <span>shield</span>,
  Square: () => <span>square</span>,
  Upload: () => <span>upload</span>,
  X: () => <span>x</span>,
  ChevronDown: () => <span>chevron</span>,
}));

function makeNode(overrides: Partial<NodeInfo> = {}): NodeInfo {
  return {
    id: "node-1",
    name: "Node 1",
    type: "remote",
    status: "online",
    url: "http://localhost:7777",
    maxConcurrent: 2,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeDockerNode(overrides: Partial<ManagedDockerNodeInfo> = {}): ManagedDockerNodeInfo {
  return {
    id: "mdn-1",
    nodeId: "node-1",
    name: "Docker Node",
    containerId: "abcdef1234567890",
    status: "running",
    hostConfig: { type: "local" },
    envVars: { FUSION_TOKEN: "secret", FUSION_LOG_LEVEL: "info" },
    reachableUrl: "http://localhost:7777",
    imageName: "runfusion/fusion",
    imageTag: "latest",
    volumeMounts: [{ hostPath: "/host", containerPath: "/data", readOnly: true }],
    persistentStorage: true,
    resourceSizing: { cpuLimit: "2", memoryLimit: "4GB" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-worker",
    name: "Worker Agent",
    roles: ["executor"],
    role: "executor",
    state: "running",
    taskId: "RUFU-1140",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    metadata: {},
    ...overrides,
  };
}

const baseProps = {
  isOpen: true,
  onClose: vi.fn(),
  node: makeNode(),
  projects: [] as ProjectInfo[],
  onUpdate: vi.fn().mockResolvedValue(undefined),
  onHealthCheck: vi.fn().mockResolvedValue(undefined),
  addToast: vi.fn(),
};

const dockerConfig: DockerNodeConfig = {
  image: "runfusion/fusion:latest",
  volumeMounts: [{ hostPath: "fusion-data", containerPath: "/app/.fusion", mode: "rw", type: "volume" }],
  environment: { FUSION_TOKEN: "secret" },
  configVersion: 1,
  lastUpdated: "2026-01-01T00:00:00.000Z",
};

describe("NodeDetailModal docker section", () => {

  /*
  FNXC:TypingStability 2026-07-26-22:15:
  Per-character typing guard. The FN-8606 floating-window migration made Planning Mode and Settings
  untypable and no test noticed, because field coverage here uses fireEvent.change, which never needs
  the input to stay mounted. This asserts the field keeps its DOM node, value, and focus while typed.
  */
  it("keeps the API key field mounted and focused while typing", async () => {
    render(<NodeDetailModal {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    const field = screen.getByPlaceholderText("Leave blank to keep unchanged") as HTMLInputElement;
    await expectStableTyping(field, "tok-123", () => screen.getByPlaceholderText("Leave blank to keep unchanged"));
  });

  it("does not render docker section without managedDockerNode", () => {
    render(<NodeDetailModal {...baseProps} />);
    expect(screen.queryByText("Docker Management")).not.toBeInTheDocument();
  });

  it("renders docker section and disabled lifecycle actions", () => {
    render(<NodeDetailModal {...baseProps} managedDockerNode={makeDockerNode()} />);
    expect(screen.getByText("Docker Management")).toBeInTheDocument();
    const lifecycleButtons = screen.getAllByTitle("Available after FN-3113");
    expect(lifecycleButtons).toHaveLength(3);
    lifecycleButtons.forEach((button) => expect(button).toBeDisabled());
  });

  it("loads and displays logs", async () => {
    const onFetchLogs = vi.fn().mockResolvedValue("line-1\nline-2");
    render(<NodeDetailModal {...baseProps} managedDockerNode={makeDockerNode()} onFetchLogs={onFetchLogs} />);
    fireEvent.click(screen.getByRole("button", { name: /view logs/i }));
    expect(await screen.findByText((content) => content.includes("line-1") && content.includes("line-2"))).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Close logs"));
    await waitFor(() => expect(screen.queryByText("Container Logs")).not.toBeInTheDocument());
  });

  it("renders status card and info grid values", () => {
    render(
      <NodeDetailModal
        {...baseProps}
        managedDockerNode={makeDockerNode()}
        containerStatus={{ running: true, status: "running", startedAt: "2026-01-01T00:00:00.000Z" }}
      />,
    );
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(screen.getByText(/Uptime:/)).toBeInTheDocument();
    expect(screen.getByText("runfusion/fusion:latest")).toBeInTheDocument();
    expect(screen.getByText("abcdef123456")).toBeInTheDocument();
    expect(screen.getByText("Local Docker")).toBeInTheDocument();
    expect(screen.getByText("Yes")).toBeInTheDocument();
    expect(screen.getByText("7777")).toBeInTheDocument();
    expect(screen.getByText("2 / 4GB")).toBeInTheDocument();
  });

  it("refreshes container status", async () => {
    const onFetchContainerStatus = vi.fn().mockResolvedValue({ running: false, status: "stopped", exitCode: 1 });
    render(
      <NodeDetailModal
        {...baseProps}
        managedDockerNode={makeDockerNode()}
        onFetchContainerStatus={onFetchContainerStatus}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /refresh status/i }));
    await waitFor(() => expect(onFetchContainerStatus).toHaveBeenCalledWith("mdn-1"));
    expect(await screen.findByText("Stopped")).toBeInTheDocument();
    expect(screen.getByText("Exit code: 1")).toBeInTheDocument();
  });

  it("shows an error toast when container status refresh fails", async () => {
    const addToast = vi.fn();
    const onFetchContainerStatus = vi.fn().mockRejectedValue(new Error("Docker host unreachable"));
    render(
      <NodeDetailModal
        {...baseProps}
        addToast={addToast}
        managedDockerNode={makeDockerNode()}
        onFetchContainerStatus={onFetchContainerStatus}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /refresh status/i }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith("Docker host unreachable", "error"));
  });

  it("renders docker config editor and saves", async () => {
    const onUpdateDockerConfig = vi.fn().mockResolvedValue({ ...dockerConfig, configVersion: 2 });
    const onFetchDockerConfigDiff = vi.fn().mockResolvedValue({ persistedVersion: 1, deployedVersion: null, needsRecreate: true });
    render(
      <NodeDetailModal
        {...baseProps}
        node={makeNode({ dockerConfig })}
        onUpdateDockerConfig={onUpdateDockerConfig}
        onFetchDockerConfigDiff={onFetchDockerConfigDiff}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /docker configuration/i }));
    expect(screen.getByText(/Config v1/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Needs Recreate")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /save docker config/i }));
    await waitFor(() => expect(onUpdateDockerConfig).toHaveBeenCalledWith("node-1", expect.objectContaining({ image: "runfusion/fusion:latest" })));
  });

  it("shows an error toast when docker config save fails", async () => {
    const addToast = vi.fn();
    const onUpdateDockerConfig = vi.fn().mockRejectedValue(new Error("Invalid environment variable format"));
    render(
      <NodeDetailModal
        {...baseProps}
        addToast={addToast}
        node={makeNode({ dockerConfig })}
        onUpdateDockerConfig={onUpdateDockerConfig}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /docker configuration/i }));
    fireEvent.click(screen.getByRole("button", { name: /save docker config/i }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith("Invalid environment variable format", "error"));
  });

  it("shows an error toast when logs fetch fails", async () => {
    const addToast = vi.fn();
    const onFetchLogs = vi.fn().mockRejectedValue(new Error("Timed out while reading container logs"));
    render(
      <NodeDetailModal
        {...baseProps}
        addToast={addToast}
        managedDockerNode={makeDockerNode()}
        onFetchLogs={onFetchLogs}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /view logs/i }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith("Timed out while reading container logs", "error"));
  });

  it("masks sensitive env values and shows read-only mount", () => {
    render(<NodeDetailModal {...baseProps} managedDockerNode={makeDockerNode()} />);
    fireEvent.click(screen.getByText("Environment Variables"));
    expect(screen.getByText("••••••••")).toBeInTheDocument();
    expect(screen.getByText("info")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Volume Mounts"));
    expect(screen.getByText("/host → /data")).toBeInTheDocument();
    expect(screen.getByText("Read-only")).toBeInTheDocument();
  });
});

describe("NodeDetailModal floating geometry", () => {
  it("uses its production header for touch drag and resize", () => {
    render(<NodeDetailModal {...baseProps} />);
    assertRenderedModalTouchGeometry("node-detail", screen.getByText("Node Details").closest(".modal-header") as HTMLElement);
    assertModalGeometryRecoveryAndSheetContracts("node-detail", () => render(<NodeDetailModal {...baseProps} />));
  });
});

/*
FNXC:NodeRuntimePanel 2026-12-10-10:05:
The panel's contract: (1) a remote node fetches metrics + roster on open through
api-node with the assigned project id; (2) one half's failure never erases the
other (allSettled); (3) a local node renders no section and fetches nothing (the
wildcard proxy refuses local nodes); (4) the refresh button re-fetches on demand.
*/
describe("NodeDetailModal node runtime section", () => {
  /*
  FNXC:NodeOwnershipMetric 2026-12-13-20:21:
  runtimeProjectId now derives from OWNED rows (projects.node_id), so the fixture must carry the
  owner nodeId on the row itself — a folded nodeMappings entry alone no longer assigns the project.
  */
  const runtimeProject = {
    id: "proj-1",
    name: "Fusion",
    nodeId: "node-1",
    nodeMappings: [{ nodeId: "node-1", path: "/workspace", available: true }],
  } as unknown as ProjectInfo;

  it("fetches metrics and roster on open and renders node-local values", async () => {
    mockFetchMetrics.mockResolvedValue({ inFlightTasks: 2, activeAgents: 1, lastActivityAt: "2026-12-10T09:00:00.000Z", memoryBytes: 1048576 });
    mockFetchAgents.mockResolvedValue([makeAgent(), makeAgent({ id: "agent-idle", name: "Idle Agent", state: "idle", taskId: undefined })]);

    render(<NodeDetailModal {...baseProps} projects={[runtimeProject]} />);

    await waitFor(() => expect(mockFetchMetrics).toHaveBeenCalledWith("node-1", "proj-1"));
    expect(mockFetchAgents).toHaveBeenCalledWith("node-1", "proj-1");
    expect(screen.getByText("Node Runtime (live)")).toBeInTheDocument();
    expect(screen.getByTestId("node-runtime-inflight")).toHaveTextContent("2");
    expect(screen.getByTestId("node-runtime-active")).toHaveTextContent("1");
    expect(screen.getByTestId("node-runtime-state-agent-worker")).toHaveTextContent("running");
    expect(screen.getByText("RUFU-1140")).toBeInTheDocument();
    // idle agents are not roster noise: only running/paused/error are listed
    expect(screen.queryByText("Idle Agent")).not.toBeInTheDocument();
  });

  it("shows the metrics error but still renders the roster when metrics fail", async () => {
    mockFetchMetrics.mockRejectedValue(new Error("No engine is running for this project"));
    mockFetchAgents.mockResolvedValue([makeAgent()]);

    render(<NodeDetailModal {...baseProps} />);

    expect(await screen.findByText("No engine is running for this project")).toBeInTheDocument();
    // roster row identity: the name span concatenates role/state/task, so assert the state cell
    expect(screen.getByTestId("node-runtime-state-agent-worker")).toBeInTheDocument();
    expect(screen.queryByTestId("node-runtime-inflight")).not.toBeInTheDocument();
  });

  it("renders no runtime section and fetches nothing for a local node", async () => {
    render(<NodeDetailModal {...baseProps} node={makeNode({ type: "local", url: undefined })} />);

    expect(screen.queryByText("Node Runtime (live)")).not.toBeInTheDocument();
    expect(mockFetchMetrics).not.toHaveBeenCalled();
    expect(mockFetchAgents).not.toHaveBeenCalled();
  });

  it("refetches on demand from the refresh button", async () => {
    render(<NodeDetailModal {...baseProps} />);

    await waitFor(() => expect(mockFetchMetrics).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /refresh node runtime/i }));
    await waitFor(() => expect(mockFetchMetrics).toHaveBeenCalledTimes(2));
  });
});

/*
FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
The per-node planning cap field and the node-scoped work view. These are the operator-facing half
of the card: the cap edit must round-trip through onUpdate (set AND clear), and the work view must
name which leg made each project visible (owner vs mapped) because a stray path mapping is the
operator's data decision, not something the view may hide.
*/
describe("NodeDetailModal planning cap and node work (RUFU-1446)", () => {
  it("shows the project-default fallback when no per-node cap is set", () => {
    render(<NodeDetailModal {...baseProps} />);
    expect(screen.getByText("Planning Cap (node)")).toBeInTheDocument();
    expect(screen.getByText("not set (project default)")).toBeInTheDocument();
  });

  it("edits and saves a per-node planning cap", async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    render(<NodeDetailModal {...baseProps} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    const input = screen.getByPlaceholderText("empty = project default") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith("node-1", expect.objectContaining({ maxPlanningConcurrency: 3 })),
    );
  });

  it("clears the per-node planning cap with an empty input", async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    render(<NodeDetailModal {...baseProps} node={makeNode({ maxPlanningConcurrency: 4 })} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    const input = screen.getByPlaceholderText("empty = project default") as HTMLInputElement;
    expect(input.value).toBe("4");
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith("node-1", expect.objectContaining({ maxPlanningConcurrency: null })),
    );
  });

  it("refuses a non-integer planning cap before the round-trip", async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const addToast = vi.fn();
    render(<NodeDetailModal {...baseProps} onUpdate={onUpdate} addToast={addToast} />);
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    const input = screen.getByPlaceholderText("empty = project default") as HTMLInputElement;
    // A number input can carry "1.5" programmatically even though spinners step by 1.
    fireEvent.change(input, { target: { value: "1.5" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith(
      expect.stringContaining("Planning cap must be an integer"),
      "error",
    ));
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("renders the node work view with role legs, per-column counts and attributed done tasks", async () => {
    mockFetchNodeWork.mockResolvedValue({
      node: { id: "node-1", name: "Node 1", type: "remote", status: "online", maxConcurrent: 2, maxPlanningConcurrency: null },
      projects: [
        {
          id: "proj-runfusion",
          name: "RunFusion",
          path: "/srv/runfusion",
          status: "active",
          role: "mapped",
          /*
          FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
          RUFU-1458-D carries NO pin — it is in the list via execution attribution, and its column
          feeds the done count the operator asked for.
          */
          tasks: [
            { id: "RUFU-1392", title: "Pinned work", column: "in-progress", status: null },
            { id: "RUFU-1458-D", title: "Executed done work", column: "done", status: null },
          ],
          columnCounts: { "in-progress": 1, done: 1 },
          tasksTruncated: false,
          tasksError: false,
        },
        {
          id: "proj-other",
          name: "Other Project",
          path: "/srv/other",
          status: "active",
          role: "owner",
          tasks: [],
          columnCounts: {},
          tasksTruncated: false,
          tasksError: false,
        },
      ],
    });
    render(<NodeDetailModal {...baseProps} />);
    await waitFor(() => expect(screen.getByText("Node Work")).toBeInTheDocument());
    expect(screen.getByText("RunFusion")).toBeInTheDocument();
    expect(screen.getByText("mapped")).toBeInTheDocument();
    expect(screen.getByText("owner")).toBeInTheDocument();
    expect(screen.getByText("Pinned work")).toBeInTheDocument();
    // The attributed done card renders beside the pinned one.
    expect(screen.getByText("Executed done work")).toBeInTheDocument();
    // Per-column counts render, done chip included.
    expect(screen.getByText("in-progress: 1")).toBeInTheDocument();
    expect(screen.getByText("done: 1")).toBeInTheDocument();
    // The empty project still renders its empty line with the post-RUFU-1458 wording.
    expect(screen.getByText("No tasks for this node.")).toBeInTheDocument();
    expect(mockFetchNodeWork).toHaveBeenCalledWith("node-1");
  });

  it("renders an error line when the work view fails without breaking the modal", async () => {
    mockFetchNodeWork.mockRejectedValue(new Error("store unavailable"));
    render(<NodeDetailModal {...baseProps} />);
    await waitFor(() => expect(screen.getByText(/Failed to load node work/)).toBeInTheDocument());
    // The prop-driven parameters section stays live next to the failed fetch.
    expect(screen.getByText("Node 1")).toBeInTheDocument();
  });
});
