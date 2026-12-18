import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, beforeEach } from "vitest";
import type { Agent } from "@fusion/core";
import { resolveInstructionPartsForRole, resolveInstructionsForRole } from "../executor/resolve-instructions-for-role.js";
import { createMemoryAppendTool } from "../agent-tools.js";
import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { createMockStore, mockedCreateFnAgent, resetExecutorMocks } from "./executor-test-helpers.js";

/*
FNXC:AgentMemoryIdentity 2026-12-18-11:15:
RUFU-1178 invariant: for any session that can append to agent-scope durable memory, the durable file it
appends to is the SAME file its own prompt inlined under `## Agent Memory`, and no other agent's tree is
created, seeded, read, or written. The reported misfire (RUFU-705) had the prompt half inlining one
executor-role agent's memory (the pool pick in resolveInstructionPartsForRole) while fn_memory_append
wrote the card owner's file (identityAgent in run-implementation.ts) — two unrelated identities by
construction. This file pins the invariant at both seams with a two-agent fixture where the card's owner
(A) is NOT the agent the pool returns first (B).
*/

const tempDirs: string[] = [];

async function tempProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-memory-identity-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion"), { recursive: true });
  return root;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeAgent(overrides: Partial<Agent> & { id: string; name: string }): Agent {
  return {
    state: "active",
    runtimeConfig: {},
    ...overrides,
  } as unknown as Agent;
}

/**
 * The exact reproduction from the card's Symptom Verification: two executor-role agents with
 * instructions, each with its own `.fusion/agent-memory/<id>/MEMORY.md` body. B is FIRST in
 * listAgents order (so the pre-fix pool pick resolves B); A is the session's principal / the card's
 * owner (so the pre-fix write seam targets A).
 */
async function twoAgentFixture(root: string): Promise<{
  agentStore: {
    listAgents: (filter?: { role?: string }) => Promise<Agent[]>;
    getRatingSummary: (agentId: string) => Promise<undefined>;
  };
  agentA: Agent;
  agentB: Agent;
}> {
  const agentA = fakeAgent({ id: "agent-A", name: "Principal Executor", role: "executor", instructionsText: "A instructions" });
  const agentB = fakeAgent({ id: "agent-B", name: "Pool Executor", role: "executor", instructionsText: "B instructions" });
  await mkdir(join(root, ".fusion", "agent-memory", "agent-A"), { recursive: true });
  await mkdir(join(root, ".fusion", "agent-memory", "agent-B"), { recursive: true });
  await writeFile(join(root, ".fusion", "agent-memory", "agent-A", "MEMORY.md"), "# Agent Memory: A\n\nA-PRIVATE-BODY-MARKER\n", "utf-8");
  await writeFile(join(root, ".fusion", "agent-memory", "agent-B", "MEMORY.md"), "# Agent Memory: B\n\nB-PRIVATE-BODY-MARKER\n", "utf-8");
  const agents = [agentB, agentA];
  return {
    agentA,
    agentB,
    agentStore: {
      listAgents: async (filter?: { role?: string }) =>
        filter?.role ? agents.filter((agent) => agent.role === filter.role) : agents,
      getRatingSummary: async () => undefined,
    },
  };
}

describe("agent memory identity invariant (RUFU-1178)", () => {
  /*
  FNXC:AgentMemoryIdentity 2026-12-18-12:12 (RUFU-1178) AC3:
  The card's owner is agent A while the pool returns agent B first. This case was observed RED on the
  unpatched seam (the prompt half inlined B's body; see the task log entry of 2026-12-18) before the
  wiring landed, and asserts the pair agrees on ONE identity after it: the request tail carries A's
  body and path and never B's, and the session's append target is A's tree.
  */
  it("AC3: card owner A differs from pool pick B; prompt inlines A and the append target is A's tree", async () => {
    const root = await tempProject();
    const { agentStore, agentA } = await twoAgentFixture(root);

    const parts = await resolveInstructionPartsForRole(
      { rootDir: root, agentStore: agentStore as never },
      "executor",
      undefined,
      agentA,
    );
    expect(parts.memorySection).toContain("A-PRIVATE-BODY-MARKER");
    expect(parts.memorySection).not.toContain("B-PRIVATE-BODY-MARKER");

    const tool = createMemoryAppendTool(root, undefined, {
      agentMemory: { agentId: "agent-A", agentName: "Principal Executor", memory: "", declaredPromptAgentId: "agent-A" },
    });
    const result = await tool.execute("call-1", { scope: "agent", layer: "long-term", content: "## Rule\nlanded under A" } as never);
    expect((result.content[0] as { text: string }).text).toContain("Appended to agent long-term memory");
    const landed = await readFile(join(root, ".fusion", "agent-memory", "agent-A", "MEMORY.md"), "utf-8");
    expect(landed).toContain("landed under A");
    // B's tree keeps exactly the bytes the fixture seeded: the append touched nothing of B's.
    const bFile = await readFile(join(root, ".fusion", "agent-memory", "agent-B", "MEMORY.md"), "utf-8");
    expect(bFile).toBe("# Agent Memory: B\n\nB-PRIVATE-BODY-MARKER\n");
  });

  it("the prompt half inlines the principal's memory, never the pool pick's (AC1/AC3)", async () => {
    const root = await tempProject();
    const { agentStore, agentA } = await twoAgentFixture(root);

    // The prompt half, exactly as the executor lane calls it. The principal (the card's owner) is
    // passed as the session identity; the pool returns agent-B first.
    const parts = await resolveInstructionPartsForRole(
      { rootDir: root, agentStore: agentStore as never },
      "executor",
      undefined,
      agentA,
    );

    // The inlined section names only the principal's body and path.
    expect(parts.memorySection).toContain("A-PRIVATE-BODY-MARKER");
    expect(parts.memorySection).toContain(".fusion/agent-memory/agent-A/MEMORY.md");
    expect(parts.memorySection).not.toContain("B-PRIVATE-BODY-MARKER");
    expect(parts.memorySection).not.toContain(".fusion/agent-memory/agent-B/MEMORY.md");
  });

  it("the write half lands under the principal and never seeds the pool agent's tree (AC2)", async () => {
    const root = await tempProject();
    const { agentA } = await twoAgentFixture(root);

    const tool = createMemoryAppendTool(root, undefined, {
      agentMemory: { agentId: "agent-A", agentName: "Principal Executor", memory: "", declaredPromptAgentId: "agent-A" },
    });
    const result = await tool.execute("call-1", { scope: "agent", layer: "daily", content: "## Note\nidentity check" } as never);

    expect((result.content[0] as { text: string }).text).toContain("Appended to agent daily memory.");
    const today = new Date().toISOString().slice(0, 10);
    const landed = await readFile(join(root, ".fusion", "agent-memory", "agent-A", `${today}.md`), "utf-8");
    expect(landed).toContain("identity check");
    // The foreign agent's tree is never created or seeded by this session's write: the directory
    // listing captured before the append is byte-identical after it.
    const beforeEntries = (await readdir(join(root, ".fusion", "agent-memory", "agent-B"))).sort();
    const tool2 = createMemoryAppendTool(root, undefined, {
      agentMemory: { agentId: "agent-A", agentName: "Principal Executor", memory: "", declaredPromptAgentId: "agent-A" },
    });
    await tool2.execute("call-2", { scope: "agent", layer: "long-term", content: "## Rule second write" } as never);
    const afterEntries = (await readdir(join(root, ".fusion", "agent-memory", "agent-B"))).sort();
    expect(afterEntries).toEqual(beforeEntries);
    expect(existsSync(join(root, ".fusion", "agent-memory", "agent-C"))).toBe(false);
  });
});

/*
FNXC:AgentMemoryIdentity 2026-12-18-12:12 (RUFU-1178):
Step-lane and spawned-child lanes stop reading a stranger's memory. The step session drives the real
production seam (TaskExecutor.executeWorkflowStep) over the same two-agent fixture and asserts the
request tail carries only the principal's memory, for both the routed-principal and the
assigned-agent-only shapes. The spawned child gets the COLLAPSED role instructions with no principal,
so the collapse must carry no `## Agent Memory` block at all.
*/
function stepHarnessTask(overrides: Record<string, unknown> = {}) {
  return {
    id: "RUFU-1178",
    title: "Step-session memory identity witness",
    description: "assert the step session's request tail carries its own card's agent memory",
    column: "in-progress" as const,
    worktree: "/tmp/wt",
    branch: "fusion/rufu-1178",
    baseCommitSha: "abc123",
    dependencies: [],
    steps: [{ name: "s", status: "in-progress" as const }],
    currentStep: 0,
    log: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function planReviewStepFixture() {
  return {
    id: "graph:plan-review-step",
    name: "Plan Review",
    description: "",
    mode: "prompt",
    phase: "pre-merge",
    gateMode: "gate",
    prompt: "Review the plan.",
    toolMode: "readonly",
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

async function runStepWithMemoryHarness(input: {
  root: string;
  task: Record<string, unknown>;
  agentStore: { getAgent: (id: string) => Promise<Agent | null>; listAgents: () => Promise<Agent[]> };
  stepOptions?: Record<string, unknown>;
}): Promise<{ prompt: string }> {
  const store = createMockStore();
  store.getTask.mockImplementation(async (id: string) => stepHarnessTask({ id }));
  const executor = new TaskExecutor(store as never, input.root, {
    agentStore: input.agentStore as never,
  } as never);
  const holder: { prompt?: string } = {};
  mockedCreateFnAgent.mockImplementation(async (opts: { prompt?: string } & Record<string, unknown>) => {
    const listeners: Array<(event: unknown) => void> = [];
    return {
      session: {
        state: {},
        subscribe: (fn: (event: unknown) => void) => {
          listeners.push(fn);
          return () => {};
        },
        prompt: async (text: string) => {
          holder.prompt = text ?? opts.prompt ?? "";
          const output = '{"verdict":"APPROVE","notes":"ok"}';
          for (const fn of listeners) {
            fn({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", partial: output, contentIndex: 0, delta: output },
            });
          }
        },
        dispose: () => {},
      },
    };
  });
  await (executor as never as {
    executeWorkflowStep: (task: unknown, step: unknown, worktree: string, settings: unknown, env: unknown, stepOptions: unknown) => Promise<unknown>;
  }).executeWorkflowStep(stepHarnessTask(input.task), planReviewStepFixture(), "/tmp/wt", {}, undefined, input.stepOptions);
  return { prompt: holder.prompt ?? "" };
}

describe("step-session and spawned-child memory identity (RUFU-1178)", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });

  it("the assigned-agent-only step session inlines its own card's agent memory, never the pool pick's", async () => {
    const root = await tempProject();
    await seedHarnessMemory(root);
    const agentA = fakeAgent({ id: "agent-A", name: "Card Owner", role: "executor", instructionsText: "A instructions" });
    const agentB = fakeAgent({ id: "agent-B", name: "Pool Executor", role: "executor", instructionsText: "B instructions" });

    const { prompt } = await runStepWithMemoryHarness({
      root,
      task: { assignedAgentId: "agent-A" },
      agentStore: {
        getAgent: async (id: string) => (id === "agent-A" ? agentA : null),
        listAgents: async () => [agentB, agentA],
      },
    });

    expect(prompt).toContain("A-PRIVATE-BODY-MARKER");
    expect(prompt).not.toContain("B-PRIVATE-BODY-MARKER");
  });

  it("the routed-principal step session inlines the principal's memory", async () => {
    const root = await tempProject();
    await seedHarnessMemory(root);
    const agentA = fakeAgent({ id: "agent-A", name: "Routed Principal", role: "executor", instructionsText: "A instructions" });
    const agentB = fakeAgent({ id: "agent-B", name: "Pool Executor", role: "executor", instructionsText: "B instructions" });

    const { prompt } = await runStepWithMemoryHarness({
      root,
      task: {},
      stepOptions: { principalAgentId: "agent-A" },
      agentStore: {
        getAgent: async (id: string) => (id === "agent-A" ? agentA : null),
        listAgents: async () => [agentB, agentA],
      },
    });

    expect(prompt).toContain("A-PRIVATE-BODY-MARKER");
    expect(prompt).not.toContain("B-PRIVATE-BODY-MARKER");
  });

  it("the spawned-child collapse carries no Agent Memory block", async () => {
    const root = await tempProject();
    await seedHarnessMemory(root);
    const agentB = fakeAgent({ id: "agent-B", name: "Pool Executor", role: "executor", instructionsText: "B instructions" });

    // The collapsed role instructions with NO principal: the child is a throwaway agent and must not
    // inherit a durable agent's private memory bytes.
    const collapsed = await resolveInstructionsForRole(
      { rootDir: root, agentStore: { listAgents: async () => [agentB] } as never },
      "executor",
    );

    expect(collapsed).toContain("B instructions");
    expect(collapsed).not.toContain("## Agent Memory");
    expect(collapsed).not.toContain("B-PRIVATE-BODY-MARKER");
  });
});

/** Seeds the two-agent memory fixture under a harness root. */
async function seedHarnessMemory(root: string): Promise<void> {
  await mkdir(join(root, ".fusion", "agent-memory", "agent-A"), { recursive: true });
  await mkdir(join(root, ".fusion", "agent-memory", "agent-B"), { recursive: true });
  await writeFile(join(root, ".fusion", "agent-memory", "agent-A", "MEMORY.md"), "# Agent Memory: A\n\nA-PRIVATE-BODY-MARKER\n", "utf-8");
  await writeFile(join(root, ".fusion", "agent-memory", "agent-B", "MEMORY.md"), "# Agent Memory: B\n\nB-PRIVATE-BODY-MARKER\n", "utf-8");
}