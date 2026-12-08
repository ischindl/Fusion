/**
 * Tests for `fn project set-node` (RUFU-1328, Scope C).
 *
 * The command writes `RegisteredProject.nodeId` — the same field the dashboard's
 * Projects settings surface writes. These tests pin: unknown project/node refusal,
 * the --clear form, the remote-target refusal WITHOUT --force (both measured
 * consequences named), the --force acceptance, and the stable --json shape.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

function makeConstructibleMock<T extends (...args: any[]) => unknown>(impl?: T) {
  const mock = vi.fn(function () {});
  const originalMockImplementation = mock.mockImplementation.bind(mock);
  const originalMockImplementationOnce = mock.mockImplementationOnce.bind(mock);
  const wrap = (nextImpl: T) => function (this: unknown, ...args: Parameters<T>) {
    return nextImpl(...args);
  };
  mock.mockImplementation = ((nextImpl: T) => originalMockImplementation(wrap(nextImpl))) as typeof mock.mockImplementation;
  mock.mockImplementationOnce = ((nextImpl: T) => originalMockImplementationOnce(wrap(nextImpl))) as typeof mock.mockImplementationOnce;
  if (impl) {
    mock.mockImplementation(impl);
  }
  return mock;
}

const mockInit = vi.fn();
const mockClose = vi.fn();
const mockGetProject = vi.fn();
const mockListProjects = vi.fn();
const mockUpdateProject = vi.fn();
const mockGetNode = vi.fn();
const mockGetNodeByName = vi.fn();

const mockProject = {
  id: "proj-1",
  name: "demo",
  path: "/srv/demo",
  status: "active",
  isolationMode: "in-process",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const nodes = [
  { id: "node-local", name: "local", type: "local", status: "online" },
  { id: "node-remote", name: "helper", type: "remote", status: "online", url: "http://helper.local:9000" },
];

/*
FNXC:ProjectNodeAssignment 2026-12-08-10:37 (RUFU-1328):
`assignedNodeId` is the fake persistence: updateProject records the write and
getProject reads it back, so the command's post-write read-back is genuinely
under test rather than asserting against a stubbed constant.
*/
let assignedNodeId: string | undefined = undefined;

/*
FNXC:CliTests 2026-07-30-23:10 pattern: spread the REAL @fusion/core and override
only the central store, so the command exercises real helpers where they exist.
*/
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  CentralCore: makeConstructibleMock(() => ({
    init: mockInit.mockResolvedValue(undefined),
    close: mockClose.mockResolvedValue(undefined),
    getProject: mockGetProject,
    listProjects: mockListProjects,
    updateProject: mockUpdateProject,
    getNode: mockGetNode,
    getNodeByName: mockGetNodeByName,
  })),
}));

vi.mock("../claude-skills-runner.js", () => ({
  maybeInstallClaudeSkillForNewProject: vi.fn(() => []),
  ensureClaudeSkillsForAllProjectsOnStartup: vi.fn(() => []),
}));

vi.mock("../../project-context.js", () => ({
  formatProjectLine: vi.fn(),
  detectProjectFromCwd: vi.fn(),
  setDefaultProject: vi.fn(),
  DEFAULT_PROJECT_TOKEN: "@default",
  resolveProject: vi.fn(),
}));

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

/*
FNXC:ProjectNodeAssignment 2026-12-08-10:37 (RUFU-1328):
Import the command ONCE at module scope. The real `@fusion/core` load (spread by
the mock factory) exceeds the 5 s per-test timeout when it happens inside the
first test; a module-scope import pays that cost outside any test clock.
*/
const { runProjectSetNode } = await import("../project.js");

beforeEach(() => {
  vi.clearAllMocks();
  assignedNodeId = undefined;
  mockGetProject.mockImplementation(async () => ({ ...mockProject, nodeId: assignedNodeId }));
  mockListProjects.mockImplementation(async () => [{ ...mockProject }]);
  mockUpdateProject.mockImplementation(async (_id: string, updates: { nodeId?: string }) => {
    if ("nodeId" in updates) assignedNodeId = updates.nodeId;
    return { ...mockProject, nodeId: assignedNodeId };
  });
  mockGetNode.mockImplementation(async (id: string) => nodes.find((n) => n.id === id));
  mockGetNodeByName.mockImplementation(async (name: string) => nodes.find((n) => n.name === name));
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  // This suite mocks process.exit to throw, which is how a refusal is observed
  // without killing the worker (same pattern as project.test.ts).
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code ?? 0}`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fn project set-node", () => {
  it("refuses a missing project name with usage and exit 1", async () => {
    await expect(runProjectSetNode("", "node-local", {})).rejects.toThrow("process.exit:1");
    expect(errorSpy.mock.calls.flat().join("\n")).toContain("Usage: fn project set-node");
  });

  it("refuses a missing node without --clear with usage and exit 1", async () => {
    await expect(runProjectSetNode("demo", undefined, {})).rejects.toThrow("process.exit:1");
    expect(errorSpy.mock.calls.flat().join("\n")).toContain("Usage: fn project set-node");
  });

  it("refuses an unknown project by name", async () => {
    mockGetProject.mockResolvedValue(undefined);
    mockListProjects.mockResolvedValue([]);
    await expect(runProjectSetNode("ghost", "node-local", {})).rejects.toThrow("process.exit:1");
    expect(errorSpy.mock.calls.flat().join("\n")).toContain("Project 'ghost' not found.");
    expect(mockUpdateProject).not.toHaveBeenCalled();
  });

  it("refuses an unknown node, resolved by neither id nor name", async () => {
    await expect(runProjectSetNode("demo", "node-x", {})).rejects.toThrow("process.exit:1");
    expect(errorSpy.mock.calls.flat().join("\n")).toContain("Node 'node-x' not found.");
    expect(mockUpdateProject).not.toHaveBeenCalled();
  });

  it("sets a local node assignment and reads it back", async () => {
    await runProjectSetNode("demo", "node-local", {});

    expect(mockUpdateProject).toHaveBeenCalledTimes(1);
    expect(mockUpdateProject.mock.calls[0][0]).toBe("proj-1");
    expect(mockUpdateProject.mock.calls[0][1]).toEqual({ nodeId: "node-local" });
    const prose = logSpy.mock.calls.flat().join("\n");
    expect(prose).toContain("local");
    // Read-back proves the write without a database query.
    expect(prose).toContain("node = node-local");
  });

  it("resolves a node by NAME when the id lookup misses", async () => {
    await runProjectSetNode("demo", "local", {});
    expect(mockGetNode).toHaveBeenCalledWith("local");
    expect(mockGetNodeByName).toHaveBeenCalledWith("local");
    expect(mockUpdateProject.mock.calls[0][1]).toEqual({ nodeId: "node-local" });
  });

  it("--clear reverts the assignment to undefined", async () => {
    assignedNodeId = "node-local";
    await runProjectSetNode("demo", undefined, { clear: true });

    expect(mockUpdateProject).toHaveBeenCalledTimes(1);
    expect(mockUpdateProject.mock.calls[0][1]).toEqual({ nodeId: undefined });
    const prose = logSpy.mock.calls.flat().join("\n");
    expect(prose).toContain("Cleared node assignment");
    expect(prose).toContain("node = (none)");
  });

  it("refuses a REMOTE target without --force and names both measured consequences", async () => {
    await expect(runProjectSetNode("demo", "helper", {})).rejects.toThrow("process.exit:1");

    const refusal = errorSpy.mock.calls.flat().join("\n");
    // Consequence 1: whole-project RemoteNodeRuntime selection whose store/scheduler throw.
    expect(refusal).toContain("RemoteNodeRuntime");
    expect(refusal).toContain("getTaskStore()");
    expect(refusal).toContain("getScheduler()");
    // Consequence 2: per-task dispatch routing goes through resolveEffectiveNode, unchanged.
    expect(refusal).toContain("resolveEffectiveNode");
    expect(refusal).toContain("--force");
    expect(mockUpdateProject).not.toHaveBeenCalled();
  });

  it("accepts a REMOTE target with --force", async () => {
    await runProjectSetNode("demo", "node-remote", { force: true });

    expect(mockUpdateProject).toHaveBeenCalledTimes(1);
    expect(mockUpdateProject.mock.calls[0][1]).toEqual({ nodeId: "node-remote" });
    const prose = logSpy.mock.calls.flat().join("\n");
    expect(prose).toContain("node = node-remote");
  });

  it("--json emits a stable object shape on success", async () => {
    await runProjectSetNode("demo", "node-local", { json: true });

    const payload = JSON.parse(String(logSpy.mock.calls.flat().join("")));
    expect(payload).toEqual({
      ok: true,
      cleared: false,
      projectId: "proj-1",
      projectName: "demo",
      nodeId: "node-local",
      nodeName: "local",
      nodeType: "local",
    });
  });

  it("--json emits a stable object shape on --clear", async () => {
    assignedNodeId = "node-local";
    await runProjectSetNode("demo", undefined, { clear: true, json: true });

    const payload = JSON.parse(String(logSpy.mock.calls.flat().join("")));
    expect(payload).toEqual({
      ok: true,
      cleared: true,
      projectId: "proj-1",
      projectName: "demo",
      nodeId: null,
      nodeName: null,
      nodeType: null,
    });
  });
});