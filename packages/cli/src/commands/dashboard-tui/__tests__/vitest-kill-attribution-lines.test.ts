import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TUICallbacks } from "../state.js";

/*
FNXC:VitestKillScopeAttribution 2026-12-04-01:07 (RUFU-1136):
RUFU-760 left the TUI's two vitest kill paths failing open on purpose: where the process table cannot
be read, nothing is attributed and the kill reaches every vitest on the host. The direction was right;
the silence was not. Both paths reported only a count, so "Killed 2 vitest processes" read the same
whether the set was this project's two workers or every run on the machine — including a run in
another checkout — and the memory-pressure guard wrote that line unattended.

These cases hold the two lines to the invariant at the TUI's own seam: the real
`findVitestProcessInventory`, a relocated proc table via `FUSION_PROC_ROOT`, a stubbed `execFile` so no
real `pgrep`/`ps` runs, and a `process.kill` spy. The memory-pressure guard is driven by mocking only
`getAvailableMemoryInfo` — a used ratio of 1 crosses any threshold the operator can set, so no
wall-clock wait and no real memory pressure is involved.

The load-bearing pair is the last two cases: the SAME two candidates produce the SAME kill set and the
SAME count whether the host attributes them or not. Only the sentence changes.
*/
const execFileMock = vi.fn();

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: execFileMock };
});

vi.mock("@fusion/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fusion/core")>();
  return {
    ...actual,
    // Used ratio = (total - 0) / total = 1, which exceeds every settable threshold (max 0.99).
    getAvailableMemoryInfo: () => ({ bytes: 0, reliable: true }),
  };
});

const { DashboardTUI } = await import("../controller.js");

const defaultCallbacks = {
  onRefreshStats: async () => {},
  onClearLogs: () => {},
  onTogglePause: async (paused: boolean) => ({
    maxConcurrent: 1,
    maxWorktrees: 2,
    autoMerge: false,
    mergeStrategy: "direct" as const,
    pollIntervalMs: 60_000,
    enginePaused: paused,
    globalPause: false,
    remoteActiveProvider: null,
    remoteShortLivedEnabled: false,
    remoteShortLivedTtlMs: 900_000,
  }),
};

const cleanupDirs: string[] = [];
let probeProcRoot = "";

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  cleanupDirs.push(dir);
  return dir;
}

/** Lay down `<procRoot>/<pid>/cwd -> target`, the procfs(5) shape the resolver reads. */
function linkProcessCwd(pid: number, target: string): void {
  const pidDir = join(probeProcRoot, String(pid));
  mkdirSync(pidDir, { recursive: true });
  symlinkSync(target, join(pidDir, "cwd"));
}

/** Serve one scan: `pgrep -f vitest` returns pids, then `ps -o pid=,comm=` says all are node. */
function stubProbe(pids: number[]): void {
  execFileMock
    .mockImplementationOnce((_cmd: unknown, _args: unknown, _opts: unknown, cb: (err: unknown, out?: string) => void) => {
      cb(null, `${pids.map((pid) => String(pid)).join("\n")}\n`);
    })
    .mockImplementationOnce((_cmd: unknown, _args: unknown, _opts: unknown, cb: (err: unknown, out?: string) => void) => {
      cb(null, pids.map((pid) => `  ${pid} node`).join("\n"));
    });
}

function makeController(
  projectPath: string | null,
  extraCallbacks: Partial<TUICallbacks> = {},
): InstanceType<typeof DashboardTUI> {
  const controller = new DashboardTUI();
  controller.setCallbacks({ ...defaultCallbacks, ...extraCallbacks });
  if (projectPath) controller.setBoardScopedProjectPath(projectPath);
  return controller;
}

function loggedMessages(controller: InstanceType<typeof DashboardTUI>): string {
  return controller.getSnapshot().logEntries.map((entry) => entry.message).join("\n");
}

/** Point the resolver at a directory that is not a process table: nothing is attributable. */
function withoutProcTable(run: () => Promise<void>): Promise<void> {
  const previous = process.env.FUSION_PROC_ROOT;
  process.env.FUSION_PROC_ROOT = join(probeProcRoot, "does-not-exist");
  return run().finally(() => {
    if (previous === undefined) delete process.env.FUSION_PROC_ROOT;
    else process.env.FUSION_PROC_ROOT = previous;
  });
}

beforeAll(() => {
  probeProcRoot = makeDir("tui-vitest-attribution-proc-");
  process.env.FUSION_PROC_ROOT = probeProcRoot;
});

afterAll(() => {
  delete process.env.FUSION_PROC_ROOT;
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  execFileMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DashboardTUI vitest kill lines — attribution visibility", () => {
  it("carries the attribution state out of the kill so no caller has to re-derive it", async () => {
    const project = makeDir("tui-attr-a-");
    linkProcessCwd(4201, project);
    stubProbe([4201]);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    const result = await makeController(project).killVitestProcesses();

    expect(result).toEqual({ killed: 1, pids: [4201], attribution: "attributed", unattributedCount: 0 });
    killSpy.mockRestore();
  });

  it("says on the [k] line that the set was not this project's when the host cannot attribute anything", async () => {
    const project = makeDir("tui-attr-a-");
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const controller = makeController(project);

    await withoutProcTable(async () => {
      stubProbe([4211, 4212]);
      await controller.handleUtilityAction("k");
    });

    // The kill set and the count are untouched by the degraded host: every candidate still dies.
    expect(killSpy).toHaveBeenCalledTimes(2);
    expect(killSpy).toHaveBeenCalledWith(4211, "SIGKILL");
    expect(killSpy).toHaveBeenCalledWith(4212, "SIGKILL");

    const line = loggedMessages(controller);
    expect(line).toContain("Killed 2 vitest processes: 4211, 4212");
    expect(line).toContain("NOT scoped to this project");
    expect(line).toContain("every vitest process the probe can see");
    expect(line).toContain("not only this project's");
    killSpy.mockRestore();
  });

  it("says the memory-guard line unattended, naming what it touched and that isolation was absent", async () => {
    const project = makeDir("tui-attr-a-");
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const controller = makeController(project);

    await withoutProcTable(async () => {
      stubProbe([4221, 4222]);
      controller.sampleSystemStats();
      await vi.waitFor(() => {
        expect(loggedMessages(controller)).toContain("Auto-killed");
      });
    });

    const line = loggedMessages(controller);
    expect(line).toContain("Auto-killed 2 vitest processes");
    // Nobody pressed a key for this one, so the sentence is the only account of the kill's scope.
    expect(line).toContain("NOT scoped to this project");
    expect(line).toContain("every vitest process the probe can see");
    expect(killSpy).toHaveBeenCalledTimes(2);
    killSpy.mockRestore();
  });

  it("names an unknown owner on a partially scoped scan without dropping it from the kill set", async () => {
    const project = makeDir("tui-attr-a-");
    linkProcessCwd(4231, project);
    stubProbe([4231, 4232]);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const controller = makeController(project);

    await controller.handleUtilityAction("k");

    // 4232 has no readable cwd: unknown is not foreign, so it stays killable.
    expect(killSpy).toHaveBeenCalledTimes(2);
    const line = loggedMessages(controller);
    expect(line).toContain("Killed 2 vitest processes: 4231, 4232");
    expect(line).toContain("partially scoped");
    killSpy.mockRestore();
  });

  it("says nothing about scope when attribution is in force and nothing was dropped", async () => {
    const project = makeDir("tui-attr-a-");
    linkProcessCwd(4241, project);
    stubProbe([4241]);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const controller = makeController(project);

    await controller.handleUtilityAction("k");

    const line = loggedMessages(controller);
    expect(line).toContain("Killed 1 vitest process: 4241");
    expect(line).not.toContain("scoped");
    killSpy.mockRestore();
  });

  it("changes only the sentence between an attributed host and an unattributable one", async () => {    // The pair that proves the count is not the signal: the same two candidates, the same kill set,
    // the same number, on two hosts that differ only in whether anyone can say whose they are.
    const project = makeDir("tui-attr-a-");
    linkProcessCwd(4251, project);
    linkProcessCwd(4252, join(project, "packages"));
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    stubProbe([4251, 4252]);
    const hosted = await makeController(project).killVitestProcesses();

    let degraded: Awaited<ReturnType<InstanceType<typeof DashboardTUI>["killVitestProcesses"]>> | undefined;
    await withoutProcTable(async () => {
      stubProbe([4251, 4252]);
      degraded = await makeController(project).killVitestProcesses();
    });

    expect(degraded!.killed).toBe(hosted.killed);
    expect(degraded!.pids).toEqual(hosted.pids);
    expect(hosted).toEqual({ killed: 2, pids: [4251, 4252], attribution: "attributed", unattributedCount: 0 });
    expect(degraded).toEqual({ killed: 2, pids: [4251, 4252], attribution: "unavailable", unattributedCount: 2 });
    expect(killSpy).toHaveBeenCalledTimes(4);
    killSpy.mockRestore();
  });

  /*
  The line an operator reads is bounded by a scrollback buffer, so "how often did we kill
  machine-wide?" has to be answerable from the store. These cases prove each TUI path names itself in
  the record it hands the host, and that a host unable to record it costs the kill nothing.
  */
  it("hands the host a record naming the pressed-key path and the state of the set it signalled", async () => {
    const project = makeDir("tui-attr-a-");
    const records: unknown[] = [];
    const controller = makeController(project, {
      onRecordVitestKillAttribution: async (record) => {
        records.push(record);
      },
    });

    // The spy stands in for a real SIGKILL so `killedCount` counts delivered signals, not ESRCH.
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    await withoutProcTable(async () => {
      stubProbe([4261, 4262]);
      await controller.handleUtilityAction("k");
    });
    killSpy.mockRestore();

    expect(records).toEqual([
      { source: "tui-kill", state: "unavailable", killedCount: 2, candidateCount: 2, unattributedCount: 2 },
    ]);
  });

  it("records the unattended auto-kill as its own source", async () => {
    const project = makeDir("tui-attr-a-");
    const records: unknown[] = [];
    const controller = makeController(project, {
      onRecordVitestKillAttribution: async (record) => {
        records.push(record);
      },
    });

    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    await withoutProcTable(async () => {
      stubProbe([4271]);
      controller.sampleSystemStats();
      await vi.waitFor(() => {
        expect(records).toHaveLength(1);
      });
    });
    killSpy.mockRestore();

    // Distinct from `tui-kill`: a kill with no operator at the keyboard answers a different question.
    expect(records[0]).toEqual({
      source: "tui-auto-kill",
      state: "unavailable",
      killedCount: 1,
      candidateCount: 1,
      unattributedCount: 1,
    });
  });

  it("still hands over an attributed kill, whose record the recorder itself declines to write", async () => {
    const project = makeDir("tui-attr-a-");
    linkProcessCwd(4281, project);
    const records: unknown[] = [];
    const controller = makeController(project, {
      onRecordVitestKillAttribution: async (record) => {
        records.push(record);
      },
    });
    stubProbe([4281]);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    await controller.handleUtilityAction("k");

    // The no-write rule for an attributed kill belongs to the recorder, at one seam, rather than to
    // each caller's opinion about whether to ask.
    expect(records).toEqual([
      { source: "tui-kill", state: "attributed", killedCount: 1, candidateCount: 1, unattributedCount: 0 },
    ]);
    killSpy.mockRestore();
  });

  it("cannot lose a kill to a host that fails to record it", async () => {
    const project = makeDir("tui-attr-a-");
    const controller = makeController(project, {
      onRecordVitestKillAttribution: async () => {
        throw new Error("host store unreachable");
      },
    });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    await withoutProcTable(async () => {
      stubProbe([4291]);
      await controller.handleUtilityAction("k");
    });

    // The signal already went out; a host that cannot write the row reports its own health, not this
    // kill's, and the operator-facing line is still there to read.
    expect(killSpy).toHaveBeenCalledWith(4291, "SIGKILL");
    expect(loggedMessages(controller)).toContain("Killed 1 vitest process: 4291");
    expect(loggedMessages(controller)).toContain("NOT scoped to this project");
    killSpy.mockRestore();
  });

  /*
  FNXC:VitestKillScopeAttribution 2026-12-04-01:39 (RUFU-1136):
  "No vitest processes found." is the branch an operator reads when the button did nothing, and before
  this case the two hosts that can produce it read the same: a scoped scan that found none of THIS
  project's workers, and a machine-wide scan that found none anywhere. The scope clause therefore has to
  appear on the empty branch too, which is also why the clause describes the set rather than the act -
  nothing was killed here, so an act-worded clause would be false on the branch that needs it most.
  */
  it("states the machine-wide scope even when the press found nothing to kill", async () => {
    const project = makeDir("tui-attr-a-");
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const controller = makeController(project);

    await withoutProcTable(async () => {
      stubProbe([]);
      await controller.handleUtilityAction("k");
    });

    const line = loggedMessages(controller);
    expect(line).toContain("No vitest processes found.");
    expect(line).toContain("NOT scoped to this project");
    expect(line).toContain("this set covers");
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it("keeps the empty-press line byte-identical to before when attribution is in force", async () => {
    // The no-notice half of the same branch: a scoped host that found nothing must gain no clause, or
    // this card would trade two-identical-states for a warning that fires on a healthy host.
    const project = makeDir("tui-attr-a-");
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const controller = makeController(project);

    stubProbe([]);
    await controller.handleUtilityAction("k");

    const line = loggedMessages(controller);
    expect(line).toContain("No vitest processes found.");
    expect(line).not.toContain("scoped");
    expect(line).not.toContain("UNKNOWN");
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });
});

