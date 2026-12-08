/*
FNXC:AgentTooling 2026-12-07-22:40 (RUFU-731):
Negative control for the heartbeat lane's root selection. Before this card the monitor built
`const rootDir = this.rootDir ?? process.cwd()` and handed it to `createResearchTools`, and the idle
preflight session opened with `cwd: this.rootDir ?? process.cwd()` — so a host without a configured
rootDir gave the heartbeat lane the directory the server was launched from (the RUFU-334 incident
shape). The guard `requireHeartbeatRootDir` must now REFUSE with the named code HEARTBEAT_ROOT_MISSING
instead of inheriting, and must pass a configured root through byte-identically (trim only, never
resolve). These scenarios prove both directions and pin the configuration-state coverage: root set,
undefined, whitespace-only, and "configured root equals the process directory" (the guard never
compares against process.cwd(), so that fixture keeps working — which is what keeps the existing
heartbeat-idle-backoff / run-audit-sink-health-boundary / heartbeat-executor / heartbeat-error-recovery /
throttle-cooldown fixtures green).

The structural guard at the bottom is a code-construct check (no process.cwd() call survives in the
production file after comment stripping), never an assertion on comment text.
*/
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Agent, TaskStore } from "@fusion/core";
import { HeartbeatMonitor } from "../agent-heartbeat.js";
import { createResearchTools } from "../agent-tools.js";
import { createResolvedAgentSession } from "../agents/agent-session-helpers.js";

vi.mock("../logger.js", async () => {
  const { formatMockError } = await import("./heartbeat-test-helpers.js");
  const quietLogger = () => ({ log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() });
  return { createLogger: vi.fn(() => quietLogger()), heartbeatLog: quietLogger(), formatError: formatMockError };
});

/*
Partial mock of the research factory: capture the options every caller hands it and return an empty
tool list. Every other export of ../agent-tools.js stays functional, so the shared heartbeat helper
still builds its real tool set around the captured research call.
*/
const researchToolCalls: Array<{ rootDir: string }> = [];
vi.mock("../agent-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent-tools.js")>();
  return {
    ...actual,
    createResearchTools: vi.fn((options: { rootDir: string }) => {
      researchToolCalls.push({ rootDir: options.rootDir });
      return [];
    }),
  };
});

/*
The preflight session seam is mocked the way heartbeat-idle-preflight.test.ts mocks it, so the
captured `cwd` is a fact about what the lane PICKED, not about a real session.
*/
vi.mock("../agents/agent-session-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/agent-session-helpers.js")>();
  return { ...actual, createResolvedAgentSession: vi.fn() };
});

const mockedCreateResolvedSession = vi.mocked(createResolvedAgentSession);

const __dirname = dirname(fileURLToPath(import.meta.url));

function createStore(): TaskStore {
  return {
    listTasks: vi.fn(async () => []),
    searchTasks: vi.fn(async () => []),
    getTask: vi.fn(async () => undefined),
    getSettings: vi.fn(async () => ({})),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as TaskStore;
}

interface SharedToolsAccess {
  createSharedHeartbeatWorkTools: (store: TaskStore) => unknown[];
  runIdlePreflightTurn: (
    agent: Agent,
    runId: string,
    settings: undefined,
    candidateIds: string[],
  ) => Promise<{ verdict: string }>;
}

function sharedTools(monitor: HeartbeatMonitor): SharedToolsAccess {
  return monitor as unknown as SharedToolsAccess;
}

function makeAgent(): Agent {
  return {
    id: "agent-root-1",
    name: "Root Control Agent",
    role: "executor",
    state: "active",
    runtimeConfig: {},
  } as unknown as Agent;
}

let tempRoot: string;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "rufu-731-root-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("RUFU-731 heartbeat research root and preflight cwd never inherit the serve root", () => {
  it("Scenario A: a monitor without rootDir refuses instead of handing createResearchTools the process directory", () => {
    researchToolCalls.length = 0;
    const monitor = new HeartbeatMonitor({ store: {} as never, taskStore: createStore() });
    expect(() => sharedTools(monitor).createSharedHeartbeatWorkTools(createStore())).toThrow(
      /HEARTBEAT_ROOT_MISSING/,
    );
    // Substance of the refusal, not one exact sentence: the code, the lane, the knob, and the card.
    let message = "";
    try {
      sharedTools(monitor).createSharedHeartbeatWorkTools(createStore());
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("HEARTBEAT_ROOT_MISSING");
    expect(message).toContain("research-tools");
    expect(message).toContain("rootDir");
    expect(message).toContain("RUFU-731");
    expect(researchToolCalls).toHaveLength(0);
  });

  it("Scenario B: a configured temp root reaches createResearchTools byte-identically through BOTH inputs", () => {
    // A root provably different from the process directory: mkdtemp under the OS temp root.
    expect(resolve(tempRoot)).not.toBe(process.cwd());

    researchToolCalls.length = 0;
    const store = createStore();
    const monitor = new HeartbeatMonitor({ store: {} as never, taskStore: store, rootDir: tempRoot });

    // Input 1: the private shared helper directly (the no-task production path).
    sharedTools(monitor).createSharedHeartbeatWorkTools(store);
    expect(researchToolCalls).toHaveLength(1);
    expect(researchToolCalls[0]!.rootDir).toBe(tempRoot);
    expect(researchToolCalls[0]!.rootDir).not.toBe(process.cwd());

    // Input 2: the public task-scoped factory (fixing only one call site would be a repro-only fix).
    researchToolCalls.length = 0;
    monitor.createHeartbeatTools("agent-root-1", store, "FN-001");
    expect(researchToolCalls).toHaveLength(1);
    expect(researchToolCalls[0]!.rootDir).toBe(tempRoot);
    expect(researchToolCalls[0]!.rootDir).not.toBe(process.cwd());
  });

  it("Scenario C: a whitespace-only rootDir refuses like a missing one instead of degrading to resolve('')", () => {
    researchToolCalls.length = 0;
    const monitor = new HeartbeatMonitor({ store: {} as never, taskStore: createStore(), rootDir: "   " });
    expect(() => sharedTools(monitor).createSharedHeartbeatWorkTools(createStore())).toThrow(
      /HEARTBEAT_ROOT_MISSING/,
    );
    expect(researchToolCalls).toHaveLength(0);
  });

  it("Scenario D: the idle-preflight session cwd is the configured root, and a missing root yields the unavailable verdict with no session", async () => {
    // Positive control: the session cwd equals the configured root and is not process.cwd().
    mockedCreateResolvedSession.mockResolvedValue({
      session: {
        subscribe: vi.fn(),
        dispose: vi.fn(),
        state: {},
        prompt: vi.fn(async () => { /* verdict text stays empty -> unavailable; cwd capture is the assertion */ }),
      },
    } as never);

    const configured = new HeartbeatMonitor({ store: {} as never, taskStore: createStore(), rootDir: tempRoot });
    const positive = await sharedTools(configured).runIdlePreflightTurn(makeAgent(), "run-1", undefined, []);
    expect(mockedCreateResolvedSession).toHaveBeenCalledTimes(1);
    const capturedCwd = mockedCreateResolvedSession.mock.calls[0]![0].cwd;
    expect(capturedCwd).toBe(tempRoot);
    expect(capturedCwd).not.toBe(process.cwd());
    expect(positive.verdict).toBe("unavailable");

    // Negative control: no rootDir -> the guard throws inside the existing try, the catch folds it
    // into the documented `unavailable` verdict, and the session factory is never called.
    mockedCreateResolvedSession.mockClear();
    const missing = new HeartbeatMonitor({ store: {} as never, taskStore: createStore() });
    const negative = await sharedTools(missing).runIdlePreflightTurn(makeAgent(), "run-2", undefined, []);
    expect(negative.verdict).toBe("unavailable");
    expect(mockedCreateResolvedSession).not.toHaveBeenCalled();
  });

  it("configuration state: a root equal to the process directory is passed through, never compared or substituted", async () => {
    // The guard never consults process.cwd(); a fixture that configures the process directory (the
    // existing heartbeat-idle-preflight / backoff / sink-health / executor fixtures) keeps working.
    researchToolCalls.length = 0;
    const monitor = new HeartbeatMonitor({ store: {} as never, taskStore: createStore(), rootDir: process.cwd() });
    sharedTools(monitor).createSharedHeartbeatWorkTools(createStore());
    expect(researchToolCalls).toHaveLength(1);
    expect(researchToolCalls[0]!.rootDir).toBe(process.cwd());

    mockedCreateResolvedSession.mockResolvedValue({
      session: { subscribe: vi.fn(), dispose: vi.fn(), state: {}, prompt: vi.fn(async () => undefined) },
    } as never);
    await sharedTools(monitor).runIdlePreflightTurn(makeAgent(), "run-3", undefined, []);
    expect(mockedCreateResolvedSession.mock.calls[0]![0].cwd).toBe(process.cwd());
  });

  it("structural guard: agent-heartbeat.ts carries no process.cwd() call after comment stripping", () => {
    // Same comment-stripping shape as legacy-tombstones.test.ts. This is a code-construct check,
    // never an assertion on comment or FNXC text.
    const source = readFileSync(resolve(__dirname, "../agent-heartbeat.ts"), "utf8");
    const stripped = source
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
    expect(stripped).not.toMatch(/process\s*\.\s*cwd\s*\(/);
  });
});