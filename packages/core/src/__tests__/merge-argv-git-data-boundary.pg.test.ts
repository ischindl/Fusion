/*
FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077, Symptom Verification):

Original symptom: the merge door executed git through `spawn(..., { shell: true })`, so
a string read from stored data or configured in settings reached the operator's shell as
code. The reproduction is a real temporary git repository with a real TaskStore, a card
parked in its board's review lane with its own branch present, and `baseBranch` set to a
substitution-carrying string, e.g. `$(touch PWNED)`. On the shell path the shell expands
the substitution with cwd = the store root and PWNED appears in the project directory.

Three assertions together, per the spec:
1. no PWNED file exists in the store root after the call;
2. at the runner level, the argv capture shows the value as EXACTLY ONE element,
   byte-equal, and the shell path was never used for a data-carrying git call — with a
   real-git variant proving git received the literal string as a refname argument and
   answered a normal non-zero refusal;
3. the door still refuses with a named error (the unsafe-name guard sentence for a
   metacharacter value; the unchanged "Unable to checkout merge target branch" sentence
   for a name-check-passing value), proving the exit code still decides.

REVERT CHECK: with the shell path restored (runGitCommand + interpolated template),
assertion (1) must fail — the marker file appears. Green suite alone is not acceptance.

Source coverage note: `resolveTaskMergeTarget` is called at the door WITHOUT a
`branchGroup` option (merge-queue-ops.ts), so `branch-group-integration` is unreachable
from THIS door; the cases below cover every source the door can actually produce:
task-base-branch, task-branch-context, project-default, legacy-main.
*/
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pgDescribe, createTaskStoreForTest, type PgTestHarness } from "../__test-utils__/pg-test-harness.js";
import type { TaskStore, WorkflowIr } from "../types.js";

/*
Runner-level capture: record every argv invocation and every shell invocation, delegating
to the real implementations. The door must produce argv calls and zero shell calls for
data-carrying git commands.
*/
const argvCalls: Array<{ file: string; args: readonly string[] }> = [];
const shellCalls: string[] = [];

vi.mock("../process/run-command.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../process/run-command.js")>();
  return {
    ...mod,
    runArgvCommandAsync: vi.fn(async (file: string, args: readonly string[], options?: unknown) => {
      argvCalls.push({ file, args });
      return mod.runArgvCommandAsync(file, args, options as never);
    }),
    runCommandAsync: vi.fn(async (command: string, options?: unknown) => {
      shellCalls.push(command);
      return mod.runCommandAsync(command, options as never);
    }),
  };
});

/** A board with a renamed review lane carrying the merge trait, per the merge-blocker harness precedent. */
const RENAMED_IR = {
  version: "v2",
  id: "merge-lifecycle",
  name: "renamed",
  columns: [
    { id: "backlog", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
    { id: "building", name: "Wip", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "checking", name: "Review", traits: [{ trait: "merge-blocker" }, { trait: "human-review" }, { trait: "merge" }] },
    { id: "shipped", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [
    { id: "start", kind: "start", column: "backlog" },
    { id: "exec", kind: "prompt", column: "building", config: { seam: "execute" } },
    { id: "merge-gate", kind: "merge-gate", column: "checking", config: { gate: "auto-merge" } },
    { id: "end", kind: "end", column: "shipped" },
  ],
  edges: [
    { from: "start", to: "exec" },
    { from: "exec", to: "merge-gate", condition: "success" },
    { from: "merge-gate", to: "end", condition: "success" },
  ],
} as unknown as WorkflowIr;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

/** Initialize a real git repository at rootDir. `initialBranch` names the starting branch. */
function initRepo(rootDir: string, initialBranch: string): void {
  git(rootDir, "init", "-b", initialBranch);
  git(rootDir, "config", "user.email", "test@fusion.local");
  git(rootDir, "config", "user.name", "Fusion Test");
  writeFileSync(join(rootDir, "README.md"), "# fixture\n", "utf-8");
  git(rootDir, "add", "README.md");
  git(rootDir, "commit", "-m", "initial");
}

pgDescribe("merge door argv data boundary (RUFU-1077)", () => {
  let harness: PgTestHarness;
  let store: TaskStore;

  beforeEach(async () => {
    argvCalls.length = 0;
    shellCalls.length = 0;
    harness = await createTaskStoreForTest({ prefix: "fusion_merge_argv_boundary", projectId: "merge-argv-boundary" });
    store = harness.store;
  });

  afterEach(async () => {
    await harness?.teardown();
  });

  /** Create the workflow, a task with its branch present in the repo, parked in the review lane. */
  async function cardInReviewLane(options: { initialBranch?: string } = {}): Promise<{ id: string; branch: string }> {
    initRepo(harness.rootDir, options.initialBranch ?? "trunk");
    const created = await store.createWorkflowDefinition({ name: "renamed merge lanes", ir: RENAMED_IR as never });
    const task = await store.createTask({ description: "argv boundary fixture" });
    // The door derives the branch as `fusion/<id>` when task.branch is unset; the branch must
    // EXIST so `git rev-parse --verify` passes and the door proceeds to checkout.
    const branch = `fusion/${task.id.toLowerCase()}`;
    git(harness.rootDir, "branch", branch);
    await store.selectTaskWorkflow(task.id, created.id);
    for (const lane of ["backlog", "building", "checking"]) {
      await store.moveTask(task.id, lane as never, { moveSource: "user" } as never);
    }
    return { id: task.id, branch };
  }

  async function mergeError(id: string): Promise<string> {
    try {
      await store.mergeTask(id);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    throw new Error("mergeTask unexpectedly resolved");
  }

  it("refuses a metacharacter baseBranch by name and creates no PWNED file", async () => {
    const { id } = await cardInReviewLane();
    await store.updateTaskAtomic(id, (current) => ({ ...current, baseBranch: "$(touch PWNED)" }));

    const message = await mergeError(id);

    // Assertion (3): the door refuses with a NAMED error — the unsafe-name guard.
    expect(message).toContain("Unsafe git branch name");
    // Assertion (1): no side-effect file in the store root.
    expect(existsSync(join(harness.rootDir, "PWNED"))).toBe(false);
    // Assertion (2): the metacharacter value never reached git as a checkout argument at all —
    // the guard refused before any git ran, and no shell command carried it either.
    expect(argvCalls.some((call) => call.args.includes("checkout") && call.args.some((a) => a.includes("PWNED")))).toBe(false);
    expect(shellCalls.some((command) => command.includes("PWNED"))).toBe(false);
  });

  it("keeps the merge target as exactly one argv element for task-base-branch sources", async () => {
    const { id } = await cardInReviewLane();
    await store.updateTaskAtomic(id, (current) => ({ ...current, baseBranch: "missing-target-branch" }));

    const message = await mergeError(id);

    // Assertion (3): exit code still decides — the unchanged checkout sentence.
    expect(message).toContain("Unable to checkout merge target branch 'missing-target-branch'");
    // Assertion (2): the value is EXACTLY ONE argv element, byte-equal.
    const checkout = argvCalls.find((call) => call.args[0] === "checkout");
    expect(checkout?.args).toEqual(["checkout", "missing-target-branch"]);
    // The shell path was never used for a data-carrying git call at this door. The only
    // shell command allowed is the literal origin/HEAD probe, which carries no value.
    expect(shellCalls.filter((command) => command !== "git symbolic-ref --short refs/remotes/origin/HEAD")).toHaveLength(0);
    expect(existsSync(join(harness.rootDir, "PWNED"))).toBe(false);
  });

  it("keeps the merge target as exactly one argv element for task-branch-context sources", async () => {
    const { id } = await cardInReviewLane();
    // branchContext writes ride the branch write path (branchWriteOrigin is required there);
    // engine origin strips overrides but retains inheritedBaseBranch.
    await store.updateTaskAtomic(id, () => ({
      branch: null,
      branchWriteOrigin: "engine",
      branchContext: { source: "planning", assignmentMode: "per-task-derived", inheritedBaseBranch: "missing-inherited-base" },
    }));

    const message = await mergeError(id);

    expect(message).toContain("Unable to checkout merge target branch 'missing-inherited-base'");
    const checkout = argvCalls.find((call) => call.args[0] === "checkout");
    expect(checkout?.args).toEqual(["checkout", "missing-inherited-base"]);
    expect(shellCalls.filter((command) => command !== "git symbolic-ref --short refs/remotes/origin/HEAD")).toHaveLength(0);
  });

  it("keeps the merge target as exactly one argv element for project-default sources", async () => {
    const { id } = await cardInReviewLane();
    await store.updateSettings({ baseBranch: "missing-project-default" });

    const message = await mergeError(id);

    expect(message).toContain("Unable to checkout merge target branch 'missing-project-default'");
    const checkout = argvCalls.find((call) => call.args[0] === "checkout");
    expect(checkout?.args).toEqual(["checkout", "missing-project-default"]);
    expect(shellCalls.filter((command) => command !== "git symbolic-ref --short refs/remotes/origin/HEAD")).toHaveLength(0);
  });

  it("keeps the merge target as exactly one argv element for legacy-main sources", async () => {
    // Repo initialized on `trunk`, so the legacy fallback `main` does not exist and
    // checkout must refuse with the unchanged sentence.
    const { id } = await cardInReviewLane({ initialBranch: "trunk" });

    const message = await mergeError(id);

    expect(message).toContain("Unable to checkout merge target branch 'main'");
    const checkout = argvCalls.find((call) => call.args[0] === "checkout");
    expect(checkout?.args).toEqual(["checkout", "main"]);
    expect(shellCalls.filter((command) => command !== "git symbolic-ref --short refs/remotes/origin/HEAD")).toHaveLength(0);
  });

  it("real git receives a literal $(...) string as a refname argument and refuses it as data", async () => {
    initRepo(harness.rootDir, "trunk");
    const value = "$(touch PWNED)";

    // Direct runner-level call: git gets the literal as ONE refname argument.
    const result = await store.runGitArgvCommand(["checkout", value], 10_000);

    // Assertion (2): non-zero refusal, and git's own error quotes the literal — proof the
    // string arrived as a refname argument, not as expanded shell code.
    expect(result.exitCode).not.toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stderr).toContain(value);
    // Assertion (1): no side-effect file anywhere in the store root.
    expect(existsSync(join(harness.rootDir, "PWNED"))).toBe(false);
  });
});