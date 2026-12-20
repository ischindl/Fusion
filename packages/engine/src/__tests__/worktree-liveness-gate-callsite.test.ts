import { afterEach, describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyTaskWorktreeLivenessFailure,
  evaluateTaskWorktreeLiveness,
} from "../worktree/worktree-repository.js";

/*
FNXC:CrossRepoProvisioning 2026-09-05-00:00:
STAS-286 / STAS-259. The executor's worktree-liveness gate is the place a
correctly anchored cross-repo lane used to be destroyed: containment measured
against the board project's checkout reports such a lane as
`outside_worktrees_dir`, and the gate's own consequence then nulls
worktree/branch/sessionFile and requeues, looping the card. So two things must
hold and both are pinned here:

1. the executor must route its gate through the seam (source-slice guard — a
   green verdict-level test alone could never catch the executor bypassing the
   seam, which is exactly how the old bug survived), and
2. the seam's verdicts and durable consequences must stay real (a lane that is
   genuinely broken still fails, and the null-and-requeue writes still happen
   exactly once).
*/

const GATE_OPEN = "if (!deps.workspaceConfig && !externalExecutionRoute.configured) {";
const GATE_CLOSE = "} // end !deps.workspaceConfig preflight gate (FNXC:Workspace KTD1)";

function livenessGateBlock(): string {
  const source = readFileSync(new URL("../executor/run-implementation.ts", import.meta.url), "utf-8");
  const start = source.indexOf(GATE_OPEN);
  if (start === -1) throw new Error(`liveness gate opening anchor disappeared from run-implementation.ts: ${GATE_OPEN}`);
  const end = source.indexOf(GATE_CLOSE, start);
  if (end === -1) throw new Error(`liveness gate closing anchor disappeared from run-implementation.ts: ${GATE_CLOSE}`);
  // Comments explain why the gate is scoped this way; they must not be counted
  // as call sites, so the guard reads code only.
  return source.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("executor liveness gate — every containment verdict is repository-scoped", () => {
  const block = livenessGateBlock();

  it.each([
    "isInsideWorktreesDir(deps.rootDir",
    "classifyTaskWorktree(deps.rootDir",
    "detectNestedWorktreeRoot(deps.rootDir",
    "describeRegisteredWorktrees(deps.rootDir",
    "resolveWorktreesDir(deps.rootDir",
    "canonicalizePath(deps.rootDir",
  ])("does not measure %s against the board project checkout", (forbidden) => {
    expect(block).not.toContain(forbidden);
  });

  it("hands the project root to the seam exactly once and references it nowhere else", () => {
    // The seam resolves the effective repository from (project root, task); a
    // third reference would mean the executor is measuring something itself.
    expect(block.match(/deps\.rootDir/g) ?? []).toHaveLength(2);
    expect(block).toContain("projectRootDir: deps.rootDir");
    expect(block).toContain("assertCleanBranchAtBase(deps.rootDir");
  });

  it("reaches its verdict and its consequences through the seam, exactly once each", () => {
    expect(block.match(/evaluateTaskWorktreeLiveness\(/g) ?? []).toHaveLength(1);
    expect(block.match(/applyTaskWorktreeLivenessFailure\(/g) ?? []).toHaveLength(1);
    // A pre-resolved root handed to the evaluator would re-open the mismatch.
    expect(block).not.toMatch(/evaluateTaskWorktreeLiveness\(\{[^}]*repoRoot/);
  });
});

/* -------------------------------------------------------------------------- */
/* Verdict + consequence level, against real git repositories                  */
/* -------------------------------------------------------------------------- */

const cleanup: string[] = [];
function git(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

function makeRepo(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `stas286-gate-${label}-`));
  cleanup.push(root);
  git(root, "git init -b main");
  git(root, 'git config user.email "test@example.com"');
  git(root, 'git config user.name "Test User"');
  writeFileSync(join(root, "README.md"), `${label}\n`, "utf-8");
  git(root, "git add README.md");
  git(root, 'git commit -m "init"');
  git(root, "mkdir -p .worktrees");
  return root;
}

function makeLane(repoRoot: string, name: string, branch: string, taskId: string): string {
  const lanePath = join(repoRoot, ".worktrees", name);
  git(repoRoot, `git worktree add -b ${branch} '${lanePath}'`);
  writeFileSync(join(lanePath, "work.txt"), "work\n", "utf-8");
  git(lanePath, "git add work.txt");
  git(lanePath, `git commit -m "work" -m "Fusion-Task-Id: ${taskId}"`);
  return lanePath;
}

function recordingSinks() {
  return {
    updateTask: vi.fn().mockResolvedValue(undefined),
    logEntry: vi.fn().mockResolvedValue(undefined),
    moveTask: vi.fn().mockResolvedValue(undefined),
    resolveRequeueColumn: vi.fn().mockResolvedValue("todo"),
    markSelfRequeued: vi.fn(),
    persistTokenUsage: vi.fn().mockResolvedValue(undefined),
    recordGitAudit: vi.fn().mockResolvedValue(undefined),
    onError: vi.fn(),
    logError: vi.fn(),
    logInfo: vi.fn(),
  };
}

function taskRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "ST-9",
    title: "Gate card",
    description: "",
    status: "in-progress",
    worktree: null,
    branch: null,
    taskDoneRetryCount: 0,
    ...overrides,
  } as any;
}

const MAX_REQUEUES = 3;

afterEach(() => {
  vi.restoreAllMocks();
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("evaluateTaskWorktreeLiveness — verdicts measured in the lane's own repository", () => {
  it("accepts a correctly anchored cross-repo lane that the project checkout would call outside the worktrees dir", async () => {
    const projectRoot = makeRepo("board-a");
    const targetRoot = makeRepo("target-a");
    const lane = makeLane(targetRoot, "st-9", "fusion/st-9", "ST-9");

    const verdict = await evaluateTaskWorktreeLiveness({
      task: taskRecord({ targetRepository: targetRoot }),
      projectRootDir: projectRoot,
      settings: { worktreesDir: ".worktrees" },
      worktreePath: lane,
      isResume: false,
      shouldGate: true,
    });

    expect(verdict.ok).toBe(true);
  });

  it("accepts the same declared lane on a resume, where classification also has to run in the declared repository", async () => {
    const projectRoot = makeRepo("board-a2");
    const targetRoot = makeRepo("target-a2");
    const lane = makeLane(targetRoot, "st-9", "fusion/st-9", "ST-9");

    const verdict = await evaluateTaskWorktreeLiveness({
      task: taskRecord({ targetRepository: targetRoot }),
      projectRootDir: projectRoot,
      settings: { worktreesDir: ".worktrees" },
      worktreePath: lane,
      isResume: true,
      shouldGate: true,
    });

    expect(verdict.ok).toBe(true);
  });

  it("names the DECLARED repository in the evidence it writes on failure", async () => {
    const projectRoot = makeRepo("board-a3");
    const targetRoot = makeRepo("target-a3");
    const stranger = makeRepo("stranger-a3");
    const strangerLane = makeLane(stranger, "st-9", "fusion/st-9", "ST-9");

    const verdict = await evaluateTaskWorktreeLiveness({
      task: taskRecord({ targetRepository: targetRoot }),
      projectRootDir: projectRoot,
      settings: { worktreesDir: ".worktrees" },
      worktreePath: strangerLane,
      isResume: false,
      shouldGate: true,
    });

    // An operator reading the card must be told which repository the lane was
    // expected in — naming the board checkout here would send them to the
    // wrong tree.
    expect(verdict.ok).toBe(false);
    expect(String(verdict.expected)).toContain(join(targetRoot, ".worktrees"));
    expect(String(verdict.expected)).not.toContain(projectRoot);
  });

  it("does not let a declaration rescue a lane that sits in the board project checkout", async () => {
    const projectRoot = makeRepo("board-a4");
    const targetRoot = makeRepo("target-a4");
    const projectLane = makeLane(projectRoot, "st-9", "fusion/st-9", "ST-9");

    // A moved reference must never disable the check: the declaration points at
    // another repository, so a lane inside the project checkout is still wrong.
    const verdict = await evaluateTaskWorktreeLiveness({
      task: taskRecord({ targetRepository: targetRoot }),
      projectRootDir: projectRoot,
      settings: { worktreesDir: ".worktrees" },
      worktreePath: projectLane,
      isResume: false,
      shouldGate: true,
    });

    expect(verdict).toMatchObject({ ok: false, failure: "outside_worktrees_dir" });
  });

  it("fails an UNDECLARED card whose lane lives in a foreign repository (no declaration, no rescue)", async () => {
    const projectRoot = makeRepo("board-a5");
    const other = makeRepo("other-a5");
    const foreignLane = makeLane(other, "st-9", "fusion/st-9", "ST-9");

    const verdict = await evaluateTaskWorktreeLiveness({
      task: taskRecord(),
      projectRootDir: projectRoot,
      settings: { worktreesDir: ".worktrees" },
      worktreePath: foreignLane,
      isResume: false,
      shouldGate: true,
    });

    expect(verdict).toMatchObject({ ok: false, failure: "outside_worktrees_dir" });
  });

  it("still accepts an undeclared card's lane (behavioral no-op on the project root)", async () => {
    const projectRoot = makeRepo("board-b");
    const lane = makeLane(projectRoot, "st-9", "fusion/st-9", "ST-9");

    const verdict = await evaluateTaskWorktreeLiveness({
      task: taskRecord(),
      projectRootDir: projectRoot,
      settings: { worktreesDir: ".worktrees" },
      worktreePath: lane,
      isResume: false,
      shouldGate: true,
    });

    expect(verdict.ok).toBe(true);
  });

  it("keeps failing the negatives, in the declared repository too", async () => {
    const projectRoot = makeRepo("board-c");
    const targetRoot = makeRepo("target-c");
    const settings = { worktreesDir: ".worktrees" };

    // A lane that belongs to neither repository.
    const stranger = makeRepo("stranger-c");
    const strangerLane = makeLane(stranger, "st-9", "fusion/st-9", "ST-9");
    const outside = await evaluateTaskWorktreeLiveness({
      task: taskRecord({ targetRepository: targetRoot }), projectRootDir: projectRoot, settings,
      worktreePath: strangerLane, isResume: false, shouldGate: true,
    });
    expect(outside).toMatchObject({ ok: false, failure: "outside_worktrees_dir" });

    // The repository root itself is never a usable lane.
    const repoRootVerdict = await evaluateTaskWorktreeLiveness({
      task: taskRecord({ targetRepository: targetRoot }), projectRootDir: projectRoot, settings,
      worktreePath: targetRoot, isResume: false, shouldGate: true,
    });
    expect(repoRootVerdict).toMatchObject({ ok: false, failure: "realpath_matches_repo_root" });

    // A directory that vanished since provisioning.
    const missing = await evaluateTaskWorktreeLiveness({
      task: taskRecord({ targetRepository: targetRoot }), projectRootDir: projectRoot, settings,
      worktreePath: join(targetRoot, ".worktrees", "gone"), isResume: false, shouldGate: true,
    });
    expect(missing.ok).toBe(false);
    expect(String(missing.failure)).toContain("not_usable_task_worktree");
  });
});

describe("applyTaskWorktreeLivenessFailure — the durable consequence is real and singular", () => {
  async function runGate(input: { worktreePath: string; targetRepository?: string; taskDoneRetryCount?: number }) {
    const projectRoot = makeRepo("board-d");
    const targetRoot = makeRepo("target-d");
    const sinks = recordingSinks();
    const task = taskRecord({ targetRepository: input.targetRepository, taskDoneRetryCount: input.taskDoneRetryCount ?? 0 });
    const verdict = await evaluateTaskWorktreeLiveness({
      task, projectRootDir: projectRoot, settings: { worktreesDir: ".worktrees" },
      worktreePath: input.worktreePath, isResume: false, shouldGate: true,
    });
    // This mirrors the executor's shape: consequences fire on a failed verdict only.
    if (!verdict.ok) {
      await applyTaskWorktreeLivenessFailure({ task, verdict, worktreePath: input.worktreePath, maxRequeues: MAX_REQUEUES, sinks });
    }
    return { projectRoot, targetRoot, sinks, verdict };
  }

  it("writes NOTHING for a correctly anchored cross-repo lane", async () => {
    const targetRoot = makeRepo("target-e");
    const lane = makeLane(targetRoot, "st-9", "fusion/st-9", "ST-9");
    const { sinks, verdict } = await runGate({ worktreePath: lane, targetRepository: targetRoot });

    expect(verdict.ok).toBe(true);
    expect(sinks.updateTask).not.toHaveBeenCalled();
    expect(sinks.moveTask).not.toHaveBeenCalled();
    expect(sinks.markSelfRequeued).not.toHaveBeenCalled();
    expect(sinks.recordGitAudit).not.toHaveBeenCalled();
    expect(sinks.onError).not.toHaveBeenCalled();
  });

  it("nulls the lane references and requeues exactly once for a failing lane", async () => {
    const stranger = makeRepo("stranger-f");
    const strangerLane = makeLane(stranger, "st-9", "fusion/st-9", "ST-9");
    const { sinks } = await runGate({ worktreePath: strangerLane, targetRepository: makeRepo("target-f") });

    expect(sinks.updateTask).toHaveBeenCalledTimes(1);
    expect(sinks.updateTask).toHaveBeenCalledWith("ST-9", expect.objectContaining({
      status: "queued",
      worktree: null,
      branch: null,
      sessionFile: null,
      taskDoneRetryCount: 1,
    }));
    expect(sinks.moveTask).toHaveBeenCalledTimes(1);
    expect(sinks.moveTask.mock.calls[0]?.[0]).toBe("ST-9");
    expect(sinks.moveTask.mock.calls[0]?.[1]).toBe("todo");
    expect(sinks.markSelfRequeued).toHaveBeenCalledTimes(1);
    expect(sinks.persistTokenUsage).not.toHaveBeenCalled();
    // Pre-existing behavior kept: the executor's onError hook fires on both
    // the requeue and the exhausted-budget exit.
    expect(sinks.onError).toHaveBeenCalledTimes(1);
    const logged = sinks.logEntry.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("outside_worktrees_dir");
    /*
    RUFU-1131 (2026-12-19): the narration is lane-neutral because the production sink routes the
    requeue through the containment seam, which retains a governed card in its own lane.
    */
    expect(logged).toContain("requeued for a fresh execution session immediately (1/3)");
  });

  it("fails the card once the requeue budget is spent instead of requeueing again", async () => {
    const stranger = makeRepo("stranger-g");
    const strangerLane = makeLane(stranger, "st-9", "fusion/st-9", "ST-9");
    const { sinks } = await runGate({ worktreePath: strangerLane, targetRepository: makeRepo("target-g"), taskDoneRetryCount: MAX_REQUEUES });

    expect(sinks.updateTask).toHaveBeenCalledTimes(1);
    expect(sinks.updateTask).toHaveBeenCalledWith("ST-9", expect.objectContaining({ status: "failed", worktree: null }));
    expect(sinks.moveTask).not.toHaveBeenCalled();
    expect(sinks.persistTokenUsage).toHaveBeenCalledTimes(1);
    expect(sinks.onError).toHaveBeenCalledTimes(1);
  });

  it("records structured evidence when the verdict carries a classification", async () => {
    const targetRoot = makeRepo("target-h");
    const { sinks } = await runGate({ worktreePath: targetRoot, targetRepository: targetRoot });

    expect(sinks.recordGitAudit).toHaveBeenCalledTimes(1);
    const event = sinks.recordGitAudit.mock.calls[0]?.[0] as any;
    expect(event.type).toBe("worktree:incomplete-detected");
    expect(event.target).toBe(targetRoot);
    expect(event.metadata).toMatchObject({ source: "executor-liveness-gate", taskId: "ST-9" });
  });
});
