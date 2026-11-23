// @vitest-environment node
/*
FNXC:OperatorClosurePark 2026-11-23-00:17 (RUFU-648 Step 8):
The wake path itself, for the RUFU-292 shape - the one card of the eight that did not live in `todo`.

RUFU-292 sat `in-review` + `status: failed`, bound to an executor agent, carrying no `userPaused`, and its
`agent-log.jsonl` reached 918 rows with 4 done-marker rows. Its disposition was prose. Whatever fence a
later build gives it, the loop it was actually caught in is this one: `HeartbeatMonitor` resolves
`taskId = explicitTaskId ?? agent.taskId` and, per `LaneCapabilityRevalidation`, "the wake path simply
re-trusted the stored binding" - so a bound card is re-woken every heartbeat regardless of what its row
says, unless an arm inside `if (taskId)` refuses it.

WHAT THIS FILE DECIDES, and why it exists rather than a comment. The pre-existing arm is written as a
list of SUPPRESSIONS (`declineable`), and a suppression there means "do not run the capability decline",
which falls back to the pre-existing wake - NOT "do not wake the card". A predicate added to that list
therefore does the opposite of what its name suggests, and the only way to know which way a parked card
actually goes is to run a heartbeat over it and count sessions. That count is the assertion here, on both
sides, so the file cannot pass by both arms being wrong.

Harness shape reused from `heartbeat-reviewer-wake-candidacy.test.ts`: the real `HeartbeatMonitor`, real
wake resolution, and the session-creation seam mocked, so "no session" is the observable proof that no AI
run was bought for this card. The card is bound to an EXECUTOR so the bind verdict allows it - if the
lane-capability arm refused it instead, a green run would prove nothing about the disposition arm.
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Agent, AgentHeartbeatRun, AgentStore, TaskStore, WorkflowIr } from "@fusion/core";
import { buildOperatorClosurePatch } from "@fusion/core";
import { HeartbeatMonitor } from "../agent-heartbeat.js";
import * as worktreeAcquisition from "../worktree/worktree-acquisition.js";
import { createBudgetStatus } from "./heartbeat-test-helpers.js";

const WF = "custom:operator-closure-wake";

const sessionFactory = vi.hoisted(() => ({
  createResolvedAgentSession: vi.fn(),
  promptWithFallback: vi.fn(async (session: { prompt(text: string): Promise<unknown> }, text: string) => {
    await session.prompt(text);
  }),
}));

vi.mock("../agents/agent-session-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-session-helpers.js")>()),
  createResolvedAgentSession: sessionFactory.createResolvedAgentSession,
}));

vi.mock("../pi.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pi.js")>()),
  promptWithFallback: sessionFactory.promptWithFallback,
}));

/** `building` is the WIP lane, `assessing` the review lane, `shipped` terminal. */
function wakeIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", name: "todo", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "building", name: "building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "assessing", name: "assessing", traits: [{ trait: "merge-blocker" }] },
      { id: "shipped", name: "shipped", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

const AGENT_ID = "agent-closure-exec";

function agentFixture(patch: Record<string, unknown> = {}): Agent {
  return {
    id: AGENT_ID,
    name: "closure executor",
    role: "executor",
    roles: ["executor"],
    state: "active",
    taskId: "RUFU-292",
    createdAt: "",
    updatedAt: "",
    metadata: {},
    runtimeConfig: { enabled: true },
    ...patch,
  } as unknown as Agent;
}

/**
 * The RUFU-292 row: review lane, `failed`, no pause mirror, still bound. The disposition is applied by
 * the production patch builder so the field the predicate reads is the production field, and the
 * mirror-wiped shape is the default because that is what a failed step leaves behind.
 */
function taskFixture(patch: Record<string, unknown> = {}, opts: { park?: boolean } = {}) {
  const base: Record<string, unknown> = {
    id: "RUFU-292",
    title: "Already delivered - OPERATOR-ONLY",
    description: "d",
    prompt: "# PROMPT",
    column: "assessing",
    status: "failed",
    paused: false,
    assignedAgentId: AGENT_ID,
    worktree: "/wt/RUFU-292",
    branch: "fusion/rufu-292",
    dependencies: [],
    steps: [],
    log: [],
    reviewLevel: 2,
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [{ workflowStepId: "code-review", status: "passed", verdict: "APPROVE" }],
    ...patch,
  };
  if (!opts.park) return base;
  return {
    ...base,
    // Mirrors deliberately re-wiped: a failed step overwrote `status`, and this card never claimed `userPaused`.
    ...buildOperatorClosurePatch({
      source: "agent-declaration",
      resume: { column: "assessing", currentStep: 0 },
    }),
    status: "failed",
    paused: false,
  };
}

function createAgentStore(agent: Agent, overrides: Record<string, unknown> = {}): AgentStore {
  const run = {
    id: "run-closure",
    agentId: AGENT_ID,
    status: "active",
    startedAt: new Date().toISOString(),
    endedAt: null,
  } as unknown as AgentHeartbeatRun;
  return {
    getAgent: vi.fn().mockResolvedValue(agent),
    getAgentsByTaskId: vi.fn().mockResolvedValue([]),
    startHeartbeatRun: vi.fn(async (_agentId: string, initialMetadata: Record<string, unknown> = {}) => {
      Object.assign(run, initialMetadata);
      return run;
    }),
    saveRun: vi.fn(async (written: AgentHeartbeatRun) => {
      Object.assign(run, written);
      return run;
    }),
    getRunDetail: vi.fn().mockResolvedValue(run),
    endHeartbeatRun: vi.fn(),
    updateAgentState: vi.fn(),
    updateAgent: vi.fn(),
    assignTask: vi.fn(),
    recordHeartbeat: vi.fn(),
    getBudgetStatus: vi.fn().mockResolvedValue(createBudgetStatus()),
    getCachedAgent: vi.fn().mockReturnValue(null),
    getLastBlockedState: vi.fn().mockResolvedValue(null),
    setLastBlockedState: vi.fn(),
    clearLastBlockedState: vi.fn(),
    appendRunLog: vi.fn(),
    getAgentsByReportsTo: vi.fn().mockResolvedValue([]),
    getRecentRuns: vi.fn().mockResolvedValue([]),
    getActiveHeartbeatRun: vi.fn().mockResolvedValue(null),
    recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as AgentStore;
}

function createTaskStore(task: Record<string, unknown>): TaskStore {
  return {
    getSettings: vi.fn().mockResolvedValue({}),
    getTask: vi.fn().mockResolvedValue(task),
    getTasksByAssignedAgent: vi.fn().mockResolvedValue([]),
    listTasks: vi.fn().mockResolvedValue([]),
    selectNextTaskForAgent: vi.fn().mockResolvedValue(null),
    moveTask: vi.fn().mockResolvedValue(undefined),
    updateTask: vi.fn().mockResolvedValue(undefined),
    logEntry: vi.fn().mockResolvedValue(undefined),
    appendAgentLog: vi.fn().mockResolvedValue(undefined),
    recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: WF, stepIds: [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: WF, stepIds: [] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir: wakeIr() })),
  } as unknown as TaskStore;
}

describe("a terminal-until-human park is not woken by the heartbeat (RUFU-648)", () => {
  let taskStore: TaskStore;
  let acquireSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    acquireSpy = vi.spyOn(worktreeAcquisition, "acquireTaskWorktree").mockImplementation(
      async () => ({ mode: "new", worktreePath: "/wt/RUFU-292", refreshedBase: "abcdef" }) as never,
    );
    sessionFactory.createResolvedAgentSession.mockImplementation(async () => ({
      session: { prompt: vi.fn(async () => {}), dispose: vi.fn(), subscribe: vi.fn(() => () => {}) },
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function monitor(task: Record<string, unknown>, agent: Agent = agentFixture()) {
    taskStore = createTaskStore(task);
    return new HeartbeatMonitor({ store: createAgentStore(agent), taskStore, rootDir: "/repo" });
  }

  it("buys no session for the review-lane closure park across repeated heartbeats", async () => {
    const m = monitor(taskFixture({}, { park: true }));

    await m.executeHeartbeat({ agentId: AGENT_ID, source: "timer" });
    await m.executeHeartbeat({ agentId: AGENT_ID, source: "manual", taskId: "RUFU-292" });

    expect(sessionFactory.createResolvedAgentSession).not.toHaveBeenCalled();
    expect(acquireSpy).not.toHaveBeenCalled();
    // Refusing to wake is not a lifecycle act: no move, no failure write, no unbind of the binding.
    expect(taskStore.moveTask).not.toHaveBeenCalled();
    expect(taskStore.updateTask).not.toHaveBeenCalled();
    const unbindWrites = (taskStore.updateTask as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter((call) => (call[0] as { userPaused?: unknown })?.userPaused === true);
    expect(unbindWrites).toEqual([]);
  });

  it("still wakes the identical card when no fence stands (control - the fixture would dispatch)", async () => {
    /*
    Non-vacuity, and the reason this control is a full session assertion rather than a spy count on the
    arm: without the fence the row is byte-identical to the case above in lane, status, binding, and role.
    If this wake did not run, the case above would be passing because the fixture never dispatches at all,
    which is the vacuous shape this program has repeatedly caught in its own tests.
    */
    const m = monitor(taskFixture());

    await m.executeHeartbeat({ agentId: AGENT_ID, source: "timer" });

    expect(sessionFactory.createResolvedAgentSession).toHaveBeenCalled();
  });

  it("does not spend the executor-release arm on a parked card it refuses", async () => {
    /*
    The decline ceremony's implementation branch ends by trying to release the card to Workflow Executor
    admission. A closure park must never be released into admission - that is the disposition - so a
    release attempt here would be a second door around the fence, arriving from the refusal path.
    */
    const m = monitor(taskFixture({}, { park: true }));
    const release = vi.fn(async () => ({ ok: false, reason: "not_queued" }));

    await new HeartbeatMonitor({
      store: createAgentStore(agentFixture(), { handoffTaskToWorkflowExecutor: release }),
      taskStore: createTaskStore(taskFixture({}, { park: true })),
      rootDir: "/repo",
    }).executeHeartbeat({ agentId: AGENT_ID, source: "timer" });

    expect(sessionFactory.createResolvedAgentSession).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });
});
