import { describe, expect, it, vi, beforeEach } from "vitest";

/*
FNXC:ChatRosterApprovals 2026-11-28-02:44 (RUFU-1106):
RUFU-247 made the roster tool's board handle optional so an engine lane without a TaskStore still
compiles, and that optionality is what let the dashboard chat lane keep compiling while passing only
the agent store. A chat lane that reports `Pending Approvals: 0` for every teammate is telling an
operator that nobody is waiting while approvals are pending, because the approval reader was handed
`{ getAsyncLayer: () => null }` and zero-filled the whole roster. These tests pin the one fact that
distinguishes the two shapes: the roster factory receives the very board object the chat lane was
built with, and still receives nothing when the session genuinely has no board.
*/

const mockCreateListAgentsTool = vi.fn(() => ({
  name: "fn_list_agents",
  label: "List Agents",
  description: "captured by the RUFU-1106 reachability test",
  parameters: {},
  execute: async () => ({ content: [{ type: "text" as const, text: "captured" }], details: {} }),
}));

vi.mock("@fusion/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fusion/engine")>();
  return {
    ...actual,
    createListAgentsTool: (...args: unknown[]) => mockCreateListAgentsTool(...args) as never,
  };
});

const { createChatFusionToolset } = await import("../chat.js");

/** The board surface the approval read asks: `TaskStore` satisfies it, an in-memory fake only has to. */
function makeBoard() {
  return {
    getSettings: async () => ({ experimentalFeatures: {} }),
    getAsyncLayer: () => null,
  };
}

function makeAgentStore() {
  return {
    listAgents: async () => [],
    resolveCurrentTaskLink: async () => null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("createChatFusionToolset - roster tool board wiring", () => {
  it("hands the chat lane's board to the roster tool so approval counts are read, not invented", async () => {
    const board = makeBoard();
    const agentStore = makeAgentStore();

    const tools = await createChatFusionToolset({
      taskStore: board as never,
      agentStore: agentStore as never,
      rootDir: "/project",
    });

    expect(mockCreateListAgentsTool).toHaveBeenCalledTimes(1);
    const call = mockCreateListAgentsTool.mock.calls[0];
    expect(call[0]).toBe(agentStore);
    // Identity, not mere presence: the argument must be the same board the toolset was built with.
    expect(call[1]).toBe(board);
    expect(tools.map((tool) => tool.name)).toContain("fn_list_agents");
  });

  it("still passes no board for a chat session with none, keeping today's degraded answer", async () => {
    const agentStore = makeAgentStore();

    await createChatFusionToolset({
      agentStore: agentStore as never,
      rootDir: "/project",
    });

    expect(mockCreateListAgentsTool).toHaveBeenCalledTimes(1);
    const call = mockCreateListAgentsTool.mock.calls[0];
    expect(call[0]).toBe(agentStore);
    expect(call[1]).toBeUndefined();
  });
});
