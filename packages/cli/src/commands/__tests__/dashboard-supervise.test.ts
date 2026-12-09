import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  classifyDashboardFatalExit,
  createDashboardAgentStore,
  hasLiveSupervisingParent,
  resolveDashboardRestartMode,
  resolveSelfRespawnCommand,
  resolveSupervisorLivenessAction,
  resolveSupervisorRecycleAction,
  resolveDashboardRecycleSettingsFromEnv,
  DASHBOARD_RECYCLE_DEFAULT_MAX_AGE_MS,
  DASHBOARD_RECYCLE_DEFAULT_MAX_RSS_BYTES,
  resolveSupervisorRespawnCommand,
  runDashboardSupervised,
  signalExitCode,
  shouldSuperviseDashboard,
  SUPERVISOR_EXIT_CODE_NO_SERVICE,
  type AttachedChildExit,
  type SupervisedChildExitRecordInput,
  type SupervisedChildHandle,
} from "../dashboard.js";
import { FUSION_NON_RETRYABLE_EXIT_CODE, FUSION_RESTART_EXIT_CODE, FUSION_RECYCLE_EXIT_CODE, FUSION_RECYCLE_RESTART_ENV, type DashboardRecycleSettings } from "@fusion/core";
import {
  childSelfSamplePath,
  listPendingChildExitRecordPaths,
  pendingChildExitRecordsDir,
  readPendingChildExitRecordFile,
  writeChildSelfSample,
  type DashboardChildExitRecord,
} from "@fusion/core";
import type { TaskStore } from "@fusion/core";

/*
FNXC:SystemPanel 2026-07-12-14:25:
Supervision must be the DEFAULT for the dashboard across install shapes (bare
`fn`/`fusion`, npx, packaged binary) so the System panel restart works out of
the box, while never nesting supervisors (FUSION_RESTART_SUPERVISED=1 set by
the supervisor itself and by scripts/dev-with-memory.mjs), never fighting an
attached debugger, and honoring the --no-supervise opt-out.
*/
describe("shouldSuperviseDashboard", () => {
  it("defaults to supervised for a plain dashboard invocation", () => {
    expect(shouldSuperviseDashboard(["dashboard"], {}, [])).toBe(true);
  });

  it("defaults to supervised for a bare invocation (no explicit command)", () => {
    expect(shouldSuperviseDashboard([], {}, [])).toBe(true);
  });

  it("is disabled by --no-supervise", () => {
    expect(shouldSuperviseDashboard(["dashboard", "--no-supervise"], {}, [])).toBe(false);
  });

  it("never nests: disabled when a supervising parent already exists", () => {
    expect(shouldSuperviseDashboard(["dashboard"], { FUSION_RESTART_SUPERVISED: "1" }, [])).toBe(false);
  });

  /*
  FNXC:SystemPanel 2026-07-25-10:05:
  FUSION_RESTART_SUPERVISED is inherited by every process the dashboard spawns
  (agent terminals, dev servers). Running `fn dashboard` from one of those must
  still start a real supervisor — otherwise the new dashboard advertises restart
  support it does not have and a restart request kills it for good. The pid stamp
  distinguishes a real parent from an inherited copy.
  */
  it("never nests under the real supervising parent (pid matches)", () => {
    expect(
      shouldSuperviseDashboard(["dashboard"], { FUSION_RESTART_SUPERVISED: "1", FUSION_SUPERVISOR_PID: "4242" }, [], 4242),
    ).toBe(false);
  });

  it("supervises itself when the supervised flag was merely inherited from a non-parent", () => {
    expect(
      shouldSuperviseDashboard(["dashboard"], { FUSION_RESTART_SUPERVISED: "1", FUSION_SUPERVISOR_PID: "4242" }, [], 99),
    ).toBe(true);
  });
});

/*
FNXC:SystemPanel 2026-11-13-02:10 (RUFU-513):
The restart-capability matrix. Measured on the production host: the launch shape
`node --inspect=... packages/cli/bin.mjs dashboard --port 4040 --host 0.0.0.0` (ppid 1, zero `supervis` log
lines) answered `POST /api/system/restart` with 409, and the remedy that sentence named (`--supervise`) is a
compatibility no-op that cannot override the inspector skip, so an operator following it got the same 409 on
the next deploy. The rows below are the shapes that measurement produced: an unsupervised host that CAN
build a replacement is `self-respawn`, and only an explicit opt-out or an unresolvable entry point is `none`.

Note what these rows do NOT say: none of them changes `supervised`. The first row is the same input the
inspector-suppression case above asserts for supervision (`--inspect` in execArgv, no live parent) and both
verdicts must hold at once — that process must not become a supervisor AND it must be able to restart itself.
*/
describe("resolveDashboardRestartMode", () => {
  const PRODUCTION_LAUNCH_ARGS = ["node", "packages/cli/bin.mjs", "dashboard", "--port", "4040", "--host", "0.0.0.0"];

  it("routes a live-parent host to the supervisor path", () => {
    expect(
      resolveDashboardRestartMode({ supervised: true, cliArgs: PRODUCTION_LAUNCH_ARGS, respawnAvailable: true }),
    ).toBe("supervisor");
  });

  it("gives the reported production launch shape (inspect flag, no supervisor, no flag) a self-restart", () => {
    expect(
      resolveDashboardRestartMode({ supervised: false, cliArgs: PRODUCTION_LAUNCH_ARGS, respawnAvailable: true }),
    ).toBe("self-respawn");
  });

  it("gives a plain unsupervised launch the same self-restart", () => {
    expect(
      resolveDashboardRestartMode({ supervised: false, cliArgs: ["node", "bin.mjs", "dashboard"], respawnAvailable: true }),
    ).toBe("self-respawn");
  });

  it("honors the explicit --no-supervise opt-out even when a replacement could be built", () => {
    expect(
      resolveDashboardRestartMode({
        supervised: false,
        cliArgs: [...PRODUCTION_LAUNCH_ARGS, "--no-supervise"],
        respawnAvailable: true,
      }),
    ).toBe("none");
  });

  it("refuses when no replacement command can be resolved", () => {
    expect(
      resolveDashboardRestartMode({ supervised: false, cliArgs: PRODUCTION_LAUNCH_ARGS, respawnAvailable: false }),
    ).toBe("none");
  });

  it("prefers the live parent over the opt-out, so a supervisor child never self-respawns over its parent", () => {
    expect(
      resolveDashboardRestartMode({
        supervised: true,
        cliArgs: [...PRODUCTION_LAUNCH_ARGS, "--no-supervise"],
        respawnAvailable: true,
      }),
    ).toBe("supervisor");
  });
});

/*
FNXC:SystemPanel 2026-11-13-02:10 (RUFU-513):
The replacement for a self-restart must be the SAME process the operator launched, not a reconstruction.
This host needs `--inspect` (OOM forensics) plus `NODE_OPTIONS`/`FUSION_PG_POOL_MAX` (see the heap-growth
runbook), and `argv` carries `--port 4040 --host 0.0.0.0`; a replacement built from anything else reboots the
dashboard somewhere the operator is not looking. The ordering claim is the one a comment cannot carry: a V8
flag after the script name is a program argument, so execArgv must sit AHEAD of the entry script.
*/
describe("resolveSelfRespawnCommand", () => {
  it("re-execs the production launch with execArgv ahead of the entry script and argv preserved verbatim", () => {
    const command = resolveSelfRespawnCommand(
      "/usr/bin/node",
      ["node", "packages/cli/bin.mjs", "dashboard", "--port", "4040", "--host", "0.0.0.0"],
      ["--inspect=0.0.0.0:9229", "--max-old-space-size=16384"],
      false,
    );

    expect(command).toEqual({
      command: "/usr/bin/node",
      args: [
        "--inspect=0.0.0.0:9229",
        "--max-old-space-size=16384",
        "packages/cli/bin.mjs",
        "dashboard",
        "--port",
        "4040",
        "--host",
        "0.0.0.0",
      ],
    });
    expect(command!.args.indexOf("--inspect=0.0.0.0:9229")).toBeLessThan(command!.args.indexOf("packages/cli/bin.mjs"));
  });

  it("refuses to build a replacement when the entry script is missing", () => {
    expect(resolveSelfRespawnCommand("/usr/bin/node", ["node"], [], false)).toBeNull();
  });

  it("re-execs a bun-compiled binary with the user arguments only (no virtual embedded path)", () => {
    expect(
      resolveSelfRespawnCommand("/usr/local/bin/fn", ["/usr/local/bin/fn", "__embedded", "dashboard", "--port", "4040"], [], true),
    ).toEqual({ command: "/usr/local/bin/fn", args: ["dashboard", "--port", "4040"] });
  });
});

describe("hasLiveSupervisingParent", () => {
  it("requires the supervised flag", () => {
    expect(hasLiveSupervisingParent({}, 1)).toBe(false);
  });

  it("accepts a parent that predates the pid stamp (legacy dev wrapper)", () => {
    expect(hasLiveSupervisingParent({ FUSION_RESTART_SUPERVISED: "1" }, 1)).toBe(true);
  });

  it("accepts the stamped supervisor when it is our actual parent", () => {
    expect(hasLiveSupervisingParent({ FUSION_RESTART_SUPERVISED: "1", FUSION_SUPERVISOR_PID: "77" }, 77)).toBe(true);
  });

  it("rejects a stamped pid that is not our parent (leaked env / dead supervisor)", () => {
    expect(hasLiveSupervisingParent({ FUSION_RESTART_SUPERVISED: "1", FUSION_SUPERVISOR_PID: "77" }, 1)).toBe(false);
  });

  it("rejects an unparseable pid stamp", () => {
    expect(hasLiveSupervisingParent({ FUSION_RESTART_SUPERVISED: "1", FUSION_SUPERVISOR_PID: "nope" }, 1)).toBe(false);
  });

  it("is disabled when an inspector is attached (child would fight over the port)", () => {
    expect(shouldSuperviseDashboard(["dashboard"], {}, ["--inspect=9230"])).toBe(false);
    expect(shouldSuperviseDashboard(["dashboard"], {}, ["--inspect-brk"])).toBe(false);
  });
});

/*
FNXC:HeartbeatOwnership 2026-11-11-00:07:
The dashboard host composes no agent runtime at all. It used to build a `HeartbeatMonitor` +
`HeartbeatTriggerScheduler` inline for `--no-engine`, so a UI process and the engine host sharing one
database both drove the same durable agents: measured 2026-11-10/11, six RunFusion agents were woken by
both in the same hour and 10 of the UI process's 17 runs ended `terminated` because each host reaped the
other's live run at the 120 s stale threshold. Wakes are DATABASE rows (assignment, comment, schedule);
the process that owns the project's engine consumes them, so a UI-only host has nothing to drive.

This is a composition-root invariant, and the only honest way to hold it is structurally: `runDashboard`
is a 3k-line boot sequence with no seam that a fake could exercise without booting a server and a
database (and a test that boots both is exactly the slow-test class this repo refuses).
`register-agent-runtime-routes.ts` covers the caller-visible half — a host with no executor refuses with
`agent-runtime-not-hosted-here` instead of fabricating a run row.
*/
describe("UI-only host owns no agent runtime", () => {
  const source = readFileSync(fileURLToPath(new URL("../dashboard.ts", import.meta.url)), "utf8");

  it("never constructs a heartbeat runtime in the dashboard host", () => {
    expect(source).not.toMatch(/new\s+HeartbeatMonitor\s*\(/);
    expect(source).not.toMatch(/new\s+HeartbeatTriggerScheduler\s*\(/);
  });

  it("leaves the monitor absent rather than a proxy over an unassigned reference", () => {
    expect(source).toContain("heartbeatMonitor: undefined");
  });
});

/*
FNXC:HeartbeatAgentStoreTaskStore 2026-11-19-19:38 (RUFU-626):
The 2026-10-10 heartbeat lane failed `fn_task_handoff_to_workflow_executor` twice with
"TaskStore not configured for task-handoff operations" because its host process had built the
AgentStore WITHOUT the constructor-only TaskStore mount, stranding an executor-class card that
could only be released through that lever. The UI-only `HeartbeatMonitor` composition of that
era was since removed (FNXC:HeartbeatOwnership 2026-11-11-00:07, pinned above), so the
composition-root invariant now holds at the surviving dashboard root: the process AgentStore
must be task-capable. A real AgentStore over a fake TaskStore proves the mount took: the
handoff reaches the PostgreSQL-layer guard and is NEVER refused by the mount guard, which is
the exact sentence that stranded RUFU-366.
*/
describe("dashboard composition root is task-capable", () => {
  const source = readFileSync(fileURLToPath(new URL("../dashboard.ts", import.meta.url)), "utf8");

  it("constructs the process AgentStore through the task-mounting factory", () => {
    expect(source).toContain(
      "createDashboardAgentStore({ rootDir: store.getFusionDir(), asyncLayer: dashboardLayer, taskStore: store })",
    );
  });

  it("hands AgentStore a TaskStore mount so the handoff never answers 'TaskStore not configured'", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-626-agentstore-"));
    try {
      const fakeTaskStore = { getSettings: async () => ({}) } as unknown as TaskStore;
      const store = createDashboardAgentStore({
        rootDir,
        // The layer stays unmounted on purpose: with the TaskStore mount in place the handoff
        // must fail one guard DEEPER ("PostgreSQL persistence"), proving the capability guard
        // itself passed. This mirrors the spec's accepted evidence shape.
        asyncLayer: undefined as unknown as NonNullable<ReturnType<TaskStore["getAsyncLayer"]>>,
        taskStore: fakeTaskStore,
      });
      expect(store.taskStoreConfigured).toBe(true);
      await expect(store.handoffTaskToWorkflowExecutor("agent-1", "FN-1")).rejects.toThrow(
        /TaskStore handoff requires PostgreSQL persistence/,
      );
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe("classifyDashboardFatalExit", () => {
  it("stops unique-constraint failures without consuming restart attempts", () => {
    expect(classifyDashboardFatalExit({ cause: { code: "23505" } })).toEqual({
      exitCode: FUSION_NON_RETRYABLE_EXIT_CODE,
      nonRetryable: true,
    });
  });

  it("leaves ordinary startup failures retryable", () => {
    expect(classifyDashboardFatalExit(new Error("port unavailable"))).toEqual({ exitCode: 1, nonRetryable: false });
  });
});

/*
FNXC:SystemPanel 2026-11-13-08:45 (RUFU-513 Invariant 7):
A parent must not present as healthy while its child does not serve.

Measured on the production host: a manual `SIGTERM` to a supervised child reached the `stopping` latch or the
`SIGINT`/`SIGTERM`/`exitCode === 0` leg and BOTH merely returned, so the parent kept a live pid over a service
that had stopped existing. A pid-based liveness check therefore reported health across a ~90 s invisible
outage — a live pid is exactly what an external watchdog reads as "up". Service is HTTP 200 from
`/api/health` on the REQUESTED port (never an ephemeral port a process silently rebinded to, never inferred
from a pid), so the criterion below is that probe and nothing else.

What the rows must NOT do: turn a stop into a respawn. The operator-stop contract survives by the parent
DYING, not by restarting the child, and `128 + signum` keeps an operator stop reading as a stop.
*/
describe("resolveSupervisorLivenessAction", () => {
  const served = (over: Partial<Parameters<typeof resolveSupervisorLivenessAction>[0]>) =>
    resolveSupervisorLivenessAction({
      childExitedWithoutRestartIntent: true,
      servedRequestedPort: false,
      childSignal: null,
      childExitCode: 0,
      ...over,
    });

  it("honours an operator restart request as a respawn", () => {
    expect(served({ childExitedWithoutRestartIntent: false })).toEqual({ action: "respawn", exitCode: 0 });
  });

  it("a child killed by SIGTERM sends the parent out at 143, not into a respawn", () => {
    expect(served({ childSignal: "SIGTERM", childExitCode: 1 })).toEqual({ action: "exit-honest", exitCode: 143 });
  });

  it("a child killed by SIGINT sends the parent out at 130", () => {
    expect(served({ childSignal: "SIGINT", childExitCode: 1 })).toEqual({ action: "exit-honest", exitCode: 130 });
  });

  it("the operator's own signal stays honest when the child handled the forwarded TERM and exited 0", () => {
    expect(served({ operatorStopSignal: "SIGTERM" })).toEqual({ action: "exit-honest", exitCode: 143 });
  });

  it("propagates a child's own failure code instead of masking it", () => {
    expect(served({ childExitCode: 5 })).toEqual({ action: "exit-honest", exitCode: 5 });
  });

  it("a clean exit over a dark requested port is NOT a clean shutdown", () => {
    const decision = served({});
    expect(decision.action).toBe("exit-honest");
    expect(decision.exitCode).not.toBe(0);
    expect(decision.exitCode).toBe(SUPERVISOR_EXIT_CODE_NO_SERVICE);
  });

  it("a clean exit is only clean when the requested port verifiably still serves", () => {
    expect(served({ servedRequestedPort: true })).toEqual({ action: "exit-clean", exitCode: 0 });
  });

  it("signal exit codes follow the 128 + signum convention the parent's handlers already use", () => {
    expect(signalExitCode("SIGINT")).toBe(130);
    expect(signalExitCode("SIGTERM")).toBe(143);
    expect(signalExitCode("SIGKILL")).toBe(137);
    expect(signalExitCode("SIGSTKFLT" as NodeJS.Signals)).toBe(1);
  });
});

/*
FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
Shared loop harness, hoisted to module scope so both the post-child-exit decision suite and the
production child-exit recorder suite below drive the SAME loop wiring.
*/
interface FakeChild {
  pid?: number;
  /** Every signal the loop sent this child, in order (recycle triggers are SIGUSR2). */
  killSignals: NodeJS.Signals[];
  close: (exit: AttachedChildExit) => void;
}

async function driveSupervisor(opts: {
  serve: boolean;
  script: AttachedChildExit[];
  /**
   * FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
   * Simulated child lifetime in milliseconds. The fake clock advances by this much inside each fake
   * close, so the loop measures the child's own lifetime (not an exit-gap) exactly as production does.
   * Default 0 keeps every pre-RUFU-460 case an instant-crash child.
   */
  lifeMsPerChild?: number;
  /**
   * FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
   * Default true: the injected recorder captures inputs for assertions. When false, the PRODUCTION
   * default recorder runs against `fusionDir` (a temporary directory the harness owns and returns),
   * which is what the durable-record tests drive.
   */
  captureRecorded?: boolean;
  fusionDir?: string;
  /**
   * FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
   * Recycle policy, pressure reading, and check cadence passed through to the loop, plus the fake-child
   * behavior switch: with `recycleExitsOnSignal` set, the fake child closes itself with
   * FUSION_RECYCLE_EXIT_CODE when signalled SIGUSR2, exactly like a real child running its guarded
   * recycle shutdown.
   */
  dashboardRecycle?: DashboardRecycleSettings;
  readChildRss?: (pid: number | null) => number | null;
  recycleCheckIntervalMs?: number;
  recycleExitsOnSignal?: boolean;
}): Promise<{
  exits: number[];
  errors: string[];
  spawned: FakeChild[];
  /** The extraEnv each attachChild call received; only the planned-recycle respawn carries the marker. */
  extraEnvs: Array<Record<string, string> | undefined>;
  recorded: SupervisorChildExitRecordInput[];
  fusionDir: string;
  probeCount: () => number;
  sleepCount: () => number;
  sendSignal: (signal: NodeJS.Signals) => void;
  /** Advance the fake clock so age-bound recycle checks fire without real waiting. */
  advanceClock: (ms: number) => void;
  run: Promise<void>;
}> {
  const exits: number[] = [];
  const errors: string[] = [];
  const spawned: FakeChild[] = [];
  const extraEnvs: Array<Record<string, string> | undefined> = [];
  const recorded: SupervisorChildExitRecordInput[] = [];
  const signals = new Map<NodeJS.Signals, () => void>();
  let probes = 0;
  let sleeps = 0;
  // Fake clock: advances only inside a fake close, by the simulated child lifetime.
  let clock = 0;
  const captureRecorded = opts.captureRecorded ?? true;
  const fusionDir = opts.fusionDir ?? mkdtempSync(join(tmpdir(), "rufu-460-supervise-"));

  const run = runDashboardSupervised(4040, {}, {
    attachChild: (_command: string, _args: string[], extraEnv?: Record<string, string>): SupervisedChildHandle => {
      extraEnvs.push(extraEnv);
      let settle!: (exit: AttachedChildExit) => void;
      const waitExit = new Promise<AttachedChildExit>((resolve) => { settle = resolve; });
      const fake: FakeChild = {
        pid: 4242,
        killSignals: [],
        close: (exit) => {
          clock += opts.lifeMsPerChild ?? 0;
          settle(exit);
        },
      };
      spawned.push(fake);
      return {
        child: {
          pid: 4242,
          kill: (signal?: NodeJS.Signals | number) => {
            fake.killSignals.push(typeof signal === "string" ? (signal as NodeJS.Signals) : "SIGTERM");
            if (signal === "SIGUSR2" && opts.recycleExitsOnSignal) {
              fake.close({ code: FUSION_RECYCLE_EXIT_CODE, signal: null });
            }
            return true;
          },
        },
        waitExit,
      };
    },
    probeService: async () => { probes += 1; return opts.serve; },
    registerSignal: (signal, handler) => { signals.set(signal, handler); },
    registerExitHandler: () => {},
    exit: (code) => { exits.push(code); },
    sleep: async () => { sleeps += 1; },
    log: () => {},
    error: (message) => { errors.push(message); },
    now: () => clock,
    fusionDir,
    ...(opts.dashboardRecycle !== undefined ? { dashboardRecycle: opts.dashboardRecycle } : {}),
    ...(opts.readChildRss !== undefined ? { readChildRss: opts.readChildRss } : {}),
    ...(opts.recycleCheckIntervalMs !== undefined ? { recycleCheckIntervalMs: opts.recycleCheckIntervalMs } : {}),
    ...(captureRecorded ? { recordChildExit: (input: SupervisorChildExitRecordInput) => { recorded.push(input); } } : {}),
  });

  // The loop attaches its first child synchronously; wait for whichever child the script expects.
  await vi.waitFor(() => expect(spawned.length).toBeGreaterThan(0));
  for (const exit of opts.script) {
    const pendingIndex = spawned.length - 1;
    spawned[pendingIndex].close(exit);
    // The loop either reached an exit or attached the next child; wait for one of the two before stepping.
    await vi.waitFor(() => expect(exits.length > 0 || spawned.length > pendingIndex + 1).toBe(true));
  }

  return {
    exits,
    errors,
    spawned,
    extraEnvs,
    recorded,
    fusionDir,
    probeCount: () => probes,
    sleepCount: () => sleeps,
    sendSignal: (signal) => signals.get(signal)?.(),
    advanceClock: (ms) => { clock += ms; },
    run,
  };
}

/*
FNXC:SystemPanel 2026-11-13-08:45 (RUFU-513 Invariant 7):
The same contract driven through the real loop, because the shipped defect lived in the ordering of these
branches and not in any helper: a test of the pure matrix alone would pass on a loop that still `return`ed.
No processes, no sockets, no real timers — the child close, the health probe, the signal registration, the
sleep and the exit are all injected.

The legs this harness must keep green are the ones the spec names as unchanged: the non-retryable 87 exit,
the FUSION_RESTART_EXIT_CODE respawn that does not consume the crash budget, the bounded crash backoff, and
a child that is alive and serving — which nothing may disturb.
*/
describe("runDashboardSupervised post-child-exit decision", () => {
  it("a child killed by SIGTERM ends the parent at 143 with no second spawn", async () => {
    const h = await driveSupervisor({ serve: false, script: [{ code: null, signal: "SIGTERM" }] });

    expect(h.exits).toEqual([143]);
    expect(h.spawned).toHaveLength(1);
    expect(h.probeCount()).toBe(1);
    expect(h.errors.join("\n")).toContain("127.0.0.1:4040/api/health");
    await expect(h.run).resolves.toBeUndefined();
  });

  it("a clean child exit over a port that never serves exits non-zero and names the port", async () => {
    const h = await driveSupervisor({ serve: false, script: [{ code: 0, signal: null }] });

    expect(h.exits).toEqual([SUPERVISOR_EXIT_CODE_NO_SERVICE]);
    expect(h.exits[0]).not.toBe(0);
    expect(h.errors.join("\n")).toContain("nothing serves http://127.0.0.1:4040/api/health");
  });

  it("a clean child exit is only reported clean when the requested port verifiably serves", async () => {
    const h = await driveSupervisor({ serve: true, script: [{ code: 0, signal: null }] });

    expect(h.exits).toEqual([0]);
    expect(h.errors.join("\n")).toContain("answers 200");
  });

  it("an operator SIGTERM never respawns, and the parent dies honestly (143)", async () => {
    const h = await driveSupervisor({ serve: false, script: [] });

    h.sendSignal("SIGTERM");
    expect(h.exits).toEqual([]); // a live child still owns the shutdown; the loop must wait for it
    h.spawned[0].close({ code: 0, signal: null });

    await vi.waitFor(() => expect(h.exits).toEqual([143]));
    expect(h.spawned).toHaveLength(1);
  });

  it("a healthy, still-serving child is not disturbed while it runs", async () => {
    const h = await driveSupervisor({ serve: true, script: [] });

    await vi.waitFor(() => expect(h.spawned).toHaveLength(1));
    expect(h.exits).toEqual([]);
    expect(h.probeCount()).toBe(0);

    h.spawned[0].close({ code: null, signal: "SIGTERM" });
    await vi.waitFor(() => expect(h.exits).toEqual([143]));
  });

  it("the non-retryable arm still exits 87 with no respawn", async () => {
    const h = await driveSupervisor({ serve: false, script: [{ code: FUSION_NON_RETRYABLE_EXIT_CODE, signal: null }] });

    expect(h.exits).toEqual([FUSION_NON_RETRYABLE_EXIT_CODE]);
    expect(h.spawned).toHaveLength(1);
    expect(h.probeCount()).toBe(0);
  });

  it("a restart request respawns immediately without consuming the crash budget", async () => {
    const h = await driveSupervisor({
      serve: false,
      script: [
        { code: FUSION_RESTART_EXIT_CODE, signal: null },
        { code: null, signal: "SIGTERM" },
      ],
    });

    expect(h.spawned).toHaveLength(2);
    expect(h.sleepCount()).toBe(0);
    expect(h.exits).toEqual([143]);
  });

  it("the bounded crash backoff is unchanged: 4 crashes gives up with exit 1", async () => {
    const h = await driveSupervisor({
      serve: false,
      script: [
        { code: 2, signal: null },
        { code: 2, signal: null },
        { code: 2, signal: null },
        { code: 2, signal: null },
      ],
    });

    expect(h.spawned).toHaveLength(4);
    expect(h.sleepCount()).toBe(3);
    expect(h.exits).toEqual([1]);
    expect(h.errors.join("\n")).toContain("exited unexpectedly 4 times");
  });

  /*
  FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
  The budget cases the old exit-timestamp reset made unreachable. The counterfactual row is the one that
  matters: under SUPERVISE_STALE_RESET_MS every child living past 60 s produced an exit gap over 60 s,
  which reset the counter, so a child living ~10 minutes per crash looped forever and the give-up branch
  never ran. Each crash here lives 10 minutes; the budget must be consumed and the loop must give up.
  */
  it("a startup error is recorded and consumes no budget", async () => {
    const h = await driveSupervisor({ serve: false, script: [{ code: FUSION_NON_RETRYABLE_EXIT_CODE, signal: null }] });

    expect(h.exits).toEqual([FUSION_NON_RETRYABLE_EXIT_CODE]);
    expect(h.spawned).toHaveLength(1);
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]).toMatchObject({ cause: "startup-error", restartCount: 0, wasStopping: false, pid: 4242 });
  });

  it("two crashes restart with backoff and both are recorded as crashes", async () => {
    const h = await driveSupervisor({ serve: false, script: [{ code: 2, signal: null }, { code: 2, signal: null }] });

    expect(h.spawned).toHaveLength(3);
    // Each crash that does not give up pays one backoff sleep before the next spawn.
    expect(h.sleepCount()).toBe(2);
    expect(h.recorded.map((r) => r.cause)).toEqual(["crash", "crash"]);
    // The recorded restartCount is the budget consumed BEFORE this crash incremented it.
    expect(h.recorded[0].restartCount).toBe(0);
    expect(h.recorded[1].restartCount).toBe(1);

    h.spawned[h.spawned.length - 1].close({ code: null, signal: "SIGTERM" });
    await vi.waitFor(() => expect(h.exits).toEqual([143]));
  });

  it("the terminal give-up is itself recorded as a crash-loop-give-up event", async () => {
    const h = await driveSupervisor({
      serve: false,
      script: [
        { code: 2, signal: null },
        { code: 2, signal: null },
        { code: 2, signal: null },
        { code: 2, signal: null },
      ],
    });

    expect(h.exits).toEqual([1]);
    const giveUp = h.recorded.filter((r) => r.cause === "crash-loop-give-up");
    expect(giveUp).toHaveLength(1);
    // SUPERVISE_MAX_RESTARTS + 1 attempts were spent; the terminal record states the exhausted budget.
    expect(giveUp[0].restartCount).toBe(4);
    expect(h.recorded[h.recorded.length - 1]).toBe(giveUp[0]);
  });

  it("20 crashes each living ~10 minutes consume the budget and give up (old reset never ended)", async () => {
    const script = Array.from({ length: 20 }, () => ({ code: 2, signal: null } as AttachedChildExit));
    const h = await driveSupervisor({ serve: false, script, lifeMsPerChild: 10 * 60_000 });

    // The budget is real again: the loop gives up after SUPERVISE_MAX_RESTARTS + 1 attempts even though
    // every child lived far past the old 60 s exit-gap reset window.
    expect(h.spawned).toHaveLength(4);
    expect(h.exits).toEqual([1]);
    expect(h.recorded.filter((r) => r.cause === "crash")).toHaveLength(4);
  });

  it("a crash after a child outlived the healthy-run bound resets the budget and never gives up", async () => {
    const script = Array.from({ length: 8 }, () => ({ code: 2, signal: null } as AttachedChildExit));
    const h = await driveSupervisor({ serve: false, script, lifeMsPerChild: 31 * 60_000 });

    // Every crash follows a 31-minute healthy run, so the lifetime test restarts the budget each time:
    // the loop passes SUPERVISE_MAX_RESTARTS attempts and keeps serving instead of giving up.
    expect(h.exits).toEqual([]);
    expect(h.spawned.length).toBeGreaterThanOrEqual(8);
    expect(h.recorded.every((r) => r.restartCount === 0)).toBe(true);

    h.spawned[h.spawned.length - 1].close({ code: null, signal: "SIGTERM" });
    await vi.waitFor(() => expect(h.exits).toEqual([143]));
  });

  it("an intentional operator shutdown writes no crash record", async () => {
    const h = await driveSupervisor({ serve: false, script: [] });

    h.sendSignal("SIGTERM");
    h.spawned[0].close({ code: 0, signal: null });
    await vi.waitFor(() => expect(h.exits).toEqual([143]));
    expect(h.recorded).toEqual([]);
  });

  it("a child that died while the parent was stopping is still recorded with wasStopping", async () => {
    const h = await driveSupervisor({ serve: false, script: [] });

    h.sendSignal("SIGTERM");
    h.spawned[0].close({ code: 2, signal: null });
    await vi.waitFor(() => expect(h.exits).toEqual([143]));
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]).toMatchObject({ cause: "crash", wasStopping: true });
  });
});

/*
FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
The PRODUCTION default recorder (no recordChildExit injected): every recordable child death writes one
durable pending record into the project-directory handoff, episode identity spans a crash loop and ends
at an operator restart or a healthy run, the pid-match rule polices the child sample, and clean exits
write nothing.
*/
describe("production child-exit recorder (RUFU-460)", () => {
  function readRecords(fusionDir: string): DashboardChildExitRecord[] {
    return listPendingChildExitRecordPaths(fusionDir)
      .map((filePath) => readPendingChildExitRecordFile(filePath).record)
      .filter((record): record is DashboardChildExitRecord => record !== null);
  }

  it("writes one durable record per crash with the fields the drain consumes", async () => {
    const h = await driveSupervisor({
      serve: true,
      captureRecorded: false,
      script: [{ code: 1, signal: null }, { code: 0, signal: null }],
    });
    try {
      await h.run;
      const records = readRecords(h.fusionDir);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        pid: 4242,
        exitCode: 1,
        signal: null,
        restartCount: 0,
        wasStopping: false,
        cause: "crash",
      });
      expect(records[0].episodeId).toBeTruthy();
      expect(records[0].recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      // The host-pressure block is an object; each member is measured or null, never a coerced zero.
      expect(records[0].host).toBeTypeOf("object");
    } finally {
      rmSync(h.fusionDir, { recursive: true, force: true });
    }
  });

  it("keeps one episode identity across a whole crash loop and gives up inside it", async () => {
    // Four crashes: the fourth crosses SUPERVISE_MAX_RESTARTS and records the terminal give-up.
    const h = await driveSupervisor({
      serve: true,
      captureRecorded: false,
      script: [
        { code: 1, signal: null },
        { code: 1, signal: null },
        { code: 1, signal: null },
        { code: 1, signal: null },
      ],
    });
    try {
      await h.run;
      const records = readRecords(h.fusionDir);
      expect(records).toHaveLength(5);
      const causes = records.map((record) => record.cause);
      expect(causes).toEqual(["crash", "crash", "crash", "crash", "crash-loop-give-up"]);
      // One episode: every death of the loop, terminal one included, shares the notice identity.
      const episodeIds = new Set(records.map((record) => record.episodeId));
      expect(episodeIds.size).toBe(1);
      expect(records[4].restartCount).toBe(4);
      expect(h.exits).toEqual([1]);
    } finally {
      rmSync(h.fusionDir, { recursive: true, force: true });
    }
  });

  it("starts a new episode after an operator restart ends the old one", async () => {
    const h = await driveSupervisor({
      serve: true,
      captureRecorded: false,
      script: [
        { code: 1, signal: null },
        { code: FUSION_RESTART_EXIT_CODE, signal: null },
        { code: 1, signal: null },
        { code: 0, signal: null },
      ],
    });
    try {
      await h.run;
      const records = readRecords(h.fusionDir);
      expect(records).toHaveLength(2);
      expect(records[0].episodeId).not.toBe(records[1].episodeId);
      // The operator restart itself wrote nothing (no record between the two crashes).
    } finally {
      rmSync(h.fusionDir, { recursive: true, force: true });
    }
  });

  it("starts a new episode after a child outlived the healthy-run bound", async () => {
    const h = await driveSupervisor({
      serve: true,
      captureRecorded: false,
      lifeMsPerChild: 31 * 60_000,
      script: [
        { code: 1, signal: null },
        { code: 1, signal: null },
        { code: 0, signal: null },
      ],
    });
    try {
      await h.run;
      const records = readRecords(h.fusionDir);
      expect(records).toHaveLength(2);
      // Each healthy-run crash resets the budget AND opens its own episode.
      expect(records.map((record) => record.restartCount)).toEqual([0, 0]);
      expect(records[0].episodeId).not.toBe(records[1].episodeId);
    } finally {
      rmSync(h.fusionDir, { recursive: true, force: true });
    }
  });

  it("embeds the child sample only under the pid-match rule", async () => {
    const fusionDir = mkdtempSync(join(tmpdir(), "rufu-460-sample-"));
    try {
      // A sample the dying child itself wrote, pid matching the fake child.
      writeChildSelfSample(fusionDir, {
        pid: 4242,
        heapUsedBytes: 3_900_000_000,
        heapLimitBytes: 4_000_000_000,
        rssBytes: 4_100_000_000,
        source: "child-self-report",
        atMs: Date.now() - 5_000,
      });
      const matched = await driveSupervisor({
        serve: true,
        captureRecorded: false,
        fusionDir,
        script: [{ code: 1, signal: null }, { code: 0, signal: null }],
      });
      await matched.run;
      const matchedRecords = readRecords(fusionDir);
      expect(matchedRecords).toHaveLength(1);
      expect(matchedRecords[0].childSample).toMatchObject({ pid: 4242, heapUsedBytes: 3_900_000_000, source: "child-self-report" });
      expect(matchedRecords[0].sampleRejection).toBeNull();
      expect(matchedRecords[0].childSample!.ageMs).toBeTypeOf("number");

      // A stale sample from another generation: the record carries the rejection, never the sample.
      rmSync(pendingChildExitRecordsDir(fusionDir), { recursive: true, force: true });
      writeChildSelfSample(fusionDir, {
        pid: 9999,
        heapUsedBytes: 1,
        heapLimitBytes: 2,
        rssBytes: 3,
        source: "child-self-report",
        atMs: Date.now(),
      });
      const stale = await driveSupervisor({
        serve: true,
        captureRecorded: false,
        fusionDir,
        script: [{ code: 1, signal: null }, { code: 0, signal: null }],
      });
      await stale.run;
      const staleRecords = readRecords(fusionDir);
      expect(staleRecords).toHaveLength(1);
      expect(staleRecords[0].childSample).toBeNull();
      expect(staleRecords[0].sampleRejection).toBe("pid-mismatch");
    } finally {
      rmSync(fusionDir, { recursive: true, force: true });
    }
  });

  it("writes nothing for a clean exit", async () => {
    const h = await driveSupervisor({
      serve: false,
      captureRecorded: false,
      script: [{ code: 0, signal: null }],
    });
    try {
      await h.run;
      expect(listPendingChildExitRecordPaths(h.fusionDir)).toHaveLength(0);
    } finally {
      rmSync(h.fusionDir, { recursive: true, force: true });
    }
  });

  it("never lets a broken child-sample file break the loop that observed the death", async () => {
    const fusionDir = mkdtempSync(join(tmpdir(), "rufu-460-broken-"));
    try {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(pendingChildExitRecordsDir(fusionDir).replace("pending", ""), { recursive: true });
      writeFileSync(childSelfSamplePath(fusionDir), "{ not json", "utf8");
      const h = await driveSupervisor({
        serve: true,
        captureRecorded: false,
        fusionDir,
        script: [{ code: 1, signal: null }, { code: 0, signal: null }],
      });
      await h.run;
      const records = readRecords(fusionDir);
      expect(records).toHaveLength(1);
      expect(records[0].childSample).toBeNull();
      expect(records[0].sampleRejection).toBe("unreadable");
      // The loop still terminated honestly.
      expect(h.exits.length).toBeGreaterThan(0);
    } finally {
      rmSync(fusionDir, { recursive: true, force: true });
    }
  });
});

describe("resolveSupervisorRespawnCommand", () => {
  const originalBun = (globalThis as { Bun?: unknown }).Bun;

  afterEach(() => {
    if (originalBun === undefined) {
      delete (globalThis as { Bun?: unknown }).Bun;
    } else {
      (globalThis as { Bun?: unknown }).Bun = originalBun;
    }
  });

  it("re-execs the node entry script with execArgv preserved outside a compiled binary", () => {
    const respawn = resolveSupervisorRespawnCommand();
    expect(respawn).not.toBeNull();
    expect(respawn!.command).toBe(process.execPath);
    // Under a plain-node/vitest run, argv[1] is the entry script and must be
    // the last respawn arg, after any loader flags from execArgv.
    expect(respawn!.args[respawn!.args.length - 1]).toBe(process.argv[1]);
    expect(respawn!.args.slice(0, -1)).toEqual(process.execArgv);
  });

  /*
  FNXC:HeapCeilingObservability 2026-10-01-12:44 (RUFU-462):
  The ceiling a supervisor must not lose. An operator's `--max-old-space-size` reaches a child ONLY because the
  rebuild splices `execArgv` in AHEAD of the entry script — after it, V8 would read the flag as a program
  argument and the child would come up on the default ceiling while the supervisor's own log still claimed the
  host value. This is the crash-loop shape this host lived through (28 restarts at a 4.09 GiB default under a
  16 GiB launch environment), so the ordering claim is pinned as data rather than left in a comment.
  */
  it("carries a heap-ceiling execArgv flag ahead of the entry script", () => {
    const respawn = resolveSupervisorRespawnCommand(["--max-old-space-size=16384", "--experimental-loader=tsx"], "/opt/fusion/cli.mjs");

    expect(respawn).not.toBeNull();
    expect(respawn!.args).toEqual(["--max-old-space-size=16384", "--experimental-loader=tsx", "/opt/fusion/cli.mjs"]);
    expect(respawn!.args.indexOf("--max-old-space-size=16384")).toBeLessThan(respawn!.args.indexOf("/opt/fusion/cli.mjs"));
  });

  /*
  FNXC:HeapCeilingObservability 2026-10-01-12:44 (RUFU-462):
  The one install shape where the ceiling genuinely cannot ride: a bun-compiled single-file binary re-execs
  itself with no arguments at all, so only a NODE_OPTIONS ceiling survives a restart there. The supervisor's
  per-attempt line names the site precisely so an operator on that shape is not hunting for a lost execArgv
  flag that was never carrying anything.
  */
  it("carries no execArgv ceiling under a bun-compiled build", () => {
    (globalThis as { Bun?: { embeddedFiles: unknown[] } }).Bun = { embeddedFiles: [{}] };

    expect(resolveSupervisorRespawnCommand(["--max-old-space-size=16384"], "/opt/fusion/cli.mjs")).toEqual({
      command: process.execPath,
      args: [],
    });
  });

  it("re-execs the compiled binary itself (no args) under a bun-compiled build", () => {
    // A bun-compiled single-file `fn` binary exposes `Bun.embeddedFiles`; argv[1]
    // is then a virtual embedded path, so the binary must re-exec process.execPath
    // alone (empty args) rather than passing a bogus entry script.
    (globalThis as { Bun?: { embeddedFiles: unknown[] } }).Bun = { embeddedFiles: [{}] };
    const respawn = resolveSupervisorRespawnCommand();
    expect(respawn).toEqual({ command: process.execPath, args: [] });
  });
});

/*
FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
The planned-recycle contract through the pure decision, the env opt-in resolver, and the real loop.
A recycle is a SUPERVISED, intentional replacement: the parent signals the child (SIGUSR2), the child
exits with FUSION_RECYCLE_EXIT_CODE through its guarded shutdown, and the loop records cause
"recycle" - never a crash - consumes NO crash budget, leaves the crash episode untouched, and
respawns IMMEDIATELY with the one-shot re-attach marker (FUSION_RECYCLE_RESTART=1) so the child's
engine skips the full batch-1 startup recovery sweep. The marker is one-shot: a later crash respawns
without it. An unmeasured pressure reading (null) can never trigger a recycle, and a disabled policy
never signals anything.
*/
describe("planned recycle decision (RUFU-460 Step 4)", () => {
  it("never recycles when the policy is unset or disabled, whatever the child's age or pressure", () => {
    expect(resolveSupervisorRecycleAction({ settings: undefined, childUptimeMs: 10 * 86_400_000, childRssBytes: 100 * 1024 ** 3 })).toBe("none");
    expect(resolveSupervisorRecycleAction({ settings: {}, childUptimeMs: 10 * 86_400_000, childRssBytes: 100 * 1024 ** 3 })).toBe("none");
    expect(resolveSupervisorRecycleAction({ settings: { enabled: false }, childUptimeMs: 10 * 86_400_000, childRssBytes: 100 * 1024 ** 3 })).toBe("none");
  });

  it("recycles on the age bound when the child outlives it", () => {
    expect(
      resolveSupervisorRecycleAction({ settings: { enabled: true, maxAgeMs: 1_000 }, childUptimeMs: 1_000, childRssBytes: 0 }),
    ).toBe("recycle-age");
    expect(
      resolveSupervisorRecycleAction({ settings: { enabled: true, maxAgeMs: 1_000 }, childUptimeMs: 999, childRssBytes: 0 }),
    ).toBe("none");
  });

  it("recycles on the pressure bound when the pid-matched sample reaches it", () => {
    expect(
      resolveSupervisorRecycleAction({ settings: { enabled: true, maxRssBytes: 1_000 }, childUptimeMs: 0, childRssBytes: 1_000 }),
    ).toBe("recycle-pressure");
    expect(
      resolveSupervisorRecycleAction({ settings: { enabled: true, maxRssBytes: 1_000 }, childUptimeMs: 0, childRssBytes: 999 }),
    ).toBe("none");
  });

  it("treats an unmeasured pressure reading as never triggering", () => {
    // null means no sample or a pid mismatch - an honest unknown, never a fabricated 0 and never a trigger.
    expect(resolveSupervisorRecycleAction({ settings: { enabled: true }, childUptimeMs: 0, childRssBytes: null })).toBe("none");
  });

  it("falls back to the code-owned conservative bounds when the policy sets none", () => {
    expect(
      resolveSupervisorRecycleAction({ settings: { enabled: true }, childUptimeMs: DASHBOARD_RECYCLE_DEFAULT_MAX_AGE_MS, childRssBytes: 0 }),
    ).toBe("recycle-age");
    expect(
      resolveSupervisorRecycleAction({ settings: { enabled: true }, childUptimeMs: 0, childRssBytes: DASHBOARD_RECYCLE_DEFAULT_MAX_RSS_BYTES }),
    ).toBe("recycle-pressure");
    // Unusable bound values (zero, negative, NaN) fall back to the defaults rather than disabling the bound.
    expect(
      resolveSupervisorRecycleAction({ settings: { enabled: true, maxAgeMs: 0, maxRssBytes: Number.NaN }, childUptimeMs: DASHBOARD_RECYCLE_DEFAULT_MAX_AGE_MS, childRssBytes: 0 }),
    ).toBe("recycle-age");
  });

  it("resolves the env opt-in: unset and malformed stay closed, JSON carries bounds", () => {
    expect(resolveDashboardRecycleSettingsFromEnv({})).toEqual({});
    expect(resolveDashboardRecycleSettingsFromEnv({ FUSION_DASHBOARD_RECYCLE: "0" })).toEqual({});
    expect(resolveDashboardRecycleSettingsFromEnv({ FUSION_DASHBOARD_RECYCLE: "1" })).toEqual({ enabled: true });
    expect(resolveDashboardRecycleSettingsFromEnv({ FUSION_DASHBOARD_RECYCLE: "true" })).toEqual({ enabled: true });
    expect(
      resolveDashboardRecycleSettingsFromEnv({ FUSION_DASHBOARD_RECYCLE: '{"enabled":true,"maxAgeMs":3600000}' }),
    ).toEqual({ enabled: true, maxAgeMs: 3_600_000 });
    expect(resolveDashboardRecycleSettingsFromEnv({ FUSION_DASHBOARD_RECYCLE: "{not json" })).toEqual({});
  });
});

describe("runDashboardSupervised planned recycle legs (RUFU-460 Step 4)", () => {
  it("signals the child at the age bound, records cause recycle, and respawns with the one-shot marker", async () => {
    const h = await driveSupervisor({
      serve: false,
      script: [],
      dashboardRecycle: { enabled: true, maxAgeMs: 100 },
      recycleCheckIntervalMs: 10,
      recycleExitsOnSignal: true,
    });

    h.advanceClock(150);
    await vi.waitFor(() => expect(h.spawned).toHaveLength(2));

    // The trigger is the signal; the record is a recycle, never a crash, and never a budget consumer.
    expect(h.spawned[0].killSignals).toContain("SIGUSR2");
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0].cause).toBe("recycle");
    expect(h.recorded[0].restartCount).toBe(0);
    expect(h.recorded[0].wasStopping).toBe(false);
    // Immediate respawn: no crash backoff slept.
    expect(h.sleepCount()).toBe(0);
    // The marker rides ONLY the recycle respawn; the first spawn carries none.
    expect(h.extraEnvs[0]).toBeUndefined();
    expect(h.extraEnvs[1]).toEqual({ [FUSION_RECYCLE_RESTART_ENV]: "1" });

    // End the episode honestly: the replacement child stops on its own and the parent exits.
    h.spawned[1].close({ code: null, signal: "SIGTERM" });
    await vi.waitFor(() => expect(h.exits).toEqual([143]));
    await expect(h.run).resolves.toBeUndefined();
  });

  it("signals at most once per child even while the child stays alive", async () => {
    const h = await driveSupervisor({
      serve: false,
      script: [],
      dashboardRecycle: { enabled: true, maxAgeMs: 100 },
      recycleCheckIntervalMs: 10,
      // No recycleExitsOnSignal: the child stays alive after the signal, so every later tick that
      // still satisfies the bound must be refused by the per-child latch.
    });

    h.advanceClock(150);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.spawned[0].killSignals.filter((s) => s === "SIGUSR2")).toHaveLength(1);

    h.spawned[0].close({ code: null, signal: "SIGTERM" });
    await vi.waitFor(() => expect(h.exits).toEqual([143]));
  });

  it("recycles on the pressure bound when the pid-matched sample reaches it", async () => {
    // A recycled child is a FRESH process: its RSS drops. Model that honestly - the first sample
    // crosses the bound, later samples do not - instead of a constant reading that would recycle
    // every respawn forever (a real production shape only if the bound were set below the child's
    // steady-state RSS, which is an operator misconfiguration the audit rows expose).
    let pressureReads = 0;
    const h = await driveSupervisor({
      serve: false,
      script: [],
      dashboardRecycle: { enabled: true, maxRssBytes: 1_000 },
      recycleCheckIntervalMs: 10,
      readChildRss: () => {
        pressureReads += 1;
        return pressureReads === 1 ? 1_000 : 0;
      },
      recycleExitsOnSignal: true,
    });

    await vi.waitFor(() => expect(h.spawned).toHaveLength(2));
    expect(h.recorded[0].cause).toBe("recycle");
    expect(h.extraEnvs[1]).toEqual({ [FUSION_RECYCLE_RESTART_ENV]: "1" });

    h.spawned[1].close({ code: null, signal: "SIGTERM" });
    await vi.waitFor(() => expect(h.exits).toEqual([143]));
  });

  it("never signals a disabled policy, whatever the clock says", async () => {
    const h = await driveSupervisor({
      serve: false,
      script: [],
      dashboardRecycle: { enabled: false, maxAgeMs: 100 },
      recycleCheckIntervalMs: 10,
      recycleExitsOnSignal: true,
    });

    h.advanceClock(10 * 86_400_000);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0].killSignals).toHaveLength(0);

    h.spawned[0].close({ code: null, signal: "SIGTERM" });
    await vi.waitFor(() => expect(h.exits).toEqual([143]));
  });

  it("marks the marker one-shot: a crash after a recycle respawns without it and consumes budget", async () => {
    const h = await driveSupervisor({
      serve: false,
      script: [
        { code: FUSION_RECYCLE_EXIT_CODE, signal: null },
        { code: 2, signal: null },
        { code: null, signal: "SIGTERM" },
      ],
    });

    // First child exits with the recycle code (child-decided pressure recycle): recorded, no budget.
    // Second child crashes: respawn carries NO marker and the crash consumes budget with backoff.
    await vi.waitFor(() => expect(h.spawned).toHaveLength(3));
    expect(h.recorded.map((r) => r.cause)).toEqual(["recycle", "crash"]);
    expect(h.extraEnvs[1]).toEqual({ [FUSION_RECYCLE_RESTART_ENV]: "1" });
    expect(h.extraEnvs[2]).toBeUndefined();
    expect(h.sleepCount()).toBe(1);

    await vi.waitFor(() => expect(h.exits).toEqual([143]));
  });

  it("files a recycle that races an operator stop as planned, not as a crash", async () => {
    const h = await driveSupervisor({
      serve: false,
      script: [],
      dashboardRecycle: { enabled: true, maxAgeMs: 100 },
      recycleCheckIntervalMs: 10,
      recycleExitsOnSignal: true,
    });

    // Operator stop first; the recycle exit then races it. A planned swap is never filed as a crash.
    h.sendSignal("SIGTERM");
    h.spawned[0].close({ code: FUSION_RECYCLE_EXIT_CODE, signal: null });

    await vi.waitFor(() => expect(h.exits).toEqual([143]));
    expect(h.recorded).toHaveLength(0);
    expect(h.spawned).toHaveLength(1);
  });

  it("writes the durable record with cause recycle through the production recorder", async () => {
    const h = await driveSupervisor({
      serve: false,
      script: [
        { code: FUSION_RECYCLE_EXIT_CODE, signal: null },
        { code: null, signal: "SIGTERM" },
      ],
      captureRecorded: false,
    });

    await vi.waitFor(() => expect(h.exits).toEqual([143]));
    const paths = listPendingChildExitRecordPaths(h.fusionDir);
    expect(paths).toHaveLength(1);
    const { record } = readPendingChildExitRecordFile(paths[0]);
    expect(record).not.toBeNull();
    expect(record?.cause).toBe("recycle");
    expect(record?.exitCode).toBe(FUSION_RECYCLE_EXIT_CODE);
    expect(record?.restartCount).toBe(0);
  });
});
