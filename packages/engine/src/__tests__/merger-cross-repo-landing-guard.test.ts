import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getTaskHardMergeBlocker, getTaskMergeBlocker, type Task } from "@fusion/core";

/*
 * STAS-286 — the landing guard.
 *
 * A card declaring `targetRepository` gets its lane provisioned in THAT
 * repository, so its branch carries a history the board project's trunk has
 * never shared. Merging it would graft foreign history onto main. The delivery
 * door therefore refuses with an explicit reason, and only an operator ruling
 * may overrule it.
 *
 * RED PROOF: against unfixed `core/merge/task-merge.ts` the declared-task
 * clauses below fail — both blockers answer `undefined`, i.e. automatic
 * delivery would have walked a foreign branch straight into the integration
 * branch.
 */

const CROSS_REPO_REASON = /declares targetRepository/;

function reviewLaneTask(overrides: Record<string, unknown> = {}): Task {
  return {
    id: "ST-9",
    column: "in-review",
    steps: [{ name: "implementation", status: "done" }],
    workflowStepResults: [{ workflowStepId: "code-review", status: "passed", verdict: "APPROVE" }],
    ...overrides,
  } as unknown as Task;
}

describe("cross-repo landing guard (getTaskMergeBlocker / getTaskHardMergeBlocker)", () => {
  it("refuses automatic delivery for a declared task, naming the declaration and the ruling needed", () => {
    const declared = reviewLaneTask({ targetRepository: "/srv/other-repo" });
    expect(getTaskMergeBlocker(declared)).toMatch(CROSS_REPO_REASON);
    expect(getTaskMergeBlocker(declared)).toContain("/srv/other-repo");
    expect(getTaskMergeBlocker(declared, { manual: true })).toMatch(CROSS_REPO_REASON);
  });

  it("holds the recovery-scanner authority too (getTaskHardMergeBlocker delegates here)", () => {
    expect(getTaskHardMergeBlocker(reviewLaneTask({ targetRepository: "/srv/other-repo" }))).toMatch(CROSS_REPO_REASON);
  });

  it("leaves an undeclared task untouched", () => {
    const undeclared = reviewLaneTask();
    expect(getTaskMergeBlocker(undeclared)).toBeUndefined();
    expect(getTaskHardMergeBlocker(undeclared)).toBeUndefined();
  });

  it("treats a blank declaration as no declaration (byte-identical no-op)", () => {
    expect(getTaskMergeBlocker(reviewLaneTask({ targetRepository: "   " }))).toBeUndefined();
  });

  /*
  FNXC:CrossRepoLanding 2026-12-13-09:05 (RUFU-847): a declaration EQUAL to the project root is a
  deliberate fail-closed drift, pinned here so it cannot be "fixed" by accident in either direction.
  The provisioning resolver treats root equality as no declaration (the lane is the project's own
  checkout, nothing to re-anchor), but this guard reads the RAW declaration and has no project-root
  context — threading one through the merge blocker would make the delivery door depend on a path
  comparison it cannot canonicalize (symlinks, case, trailing slashes). A card declared at its own
  project root therefore gets an ordinary single-repo lane but its automatic delivery stays refused
  until the operator clears the declaration (PATCH null) or rules on it. Fail-closed and recoverable
  is the intended disposition; a test pinning equality-as-undeclared at THIS layer would encode the
  opposite of the door's contract.
  */
  it("refuses a declaration equal to the project root too (fail-closed, cleared by PATCH null)", () => {
    const rootDeclared = reviewLaneTask({ targetRepository: "/srv/board-project" });
    expect(getTaskMergeBlocker(rootDeclared)).toMatch(CROSS_REPO_REASON);
    expect(getTaskHardMergeBlocker(rootDeclared)).toMatch(CROSS_REPO_REASON);
  });
});

describe("cross-repo landing guard, measured in real git repositories", () => {
  let root: string;
  let projectRoot: string;
  let targetRoot: string;
  let foreignBranchOid: string;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  }

  function initRepository(path: string, trunkFile: string): void {
    mkdirSync(path, { recursive: true });
    git(path, "init", "-b", "main");
    git(path, "config", "user.email", "stas286@example.com");
    git(path, "config", "user.name", "STAS-286");
    writeFileSync(join(path, "README.md"), `# ${trunkFile}\n`);
    git(path, "add", "-A");
    git(path, "commit", "-m", "seed");
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "stas286-landing-"));
    projectRoot = join(root, "project");
    targetRoot = join(root, "target");
    initRepository(projectRoot, "board project");
    initRepository(targetRoot, "target repository");

    // The declared target repository's own integration branch carries work the
    // project trunk has never contained, under a path that does not exist there.
    git(targetRoot, "checkout", "-b", "fusion/st-9");
    mkdirSync(join(targetRoot, "packages", "engine", "src"), { recursive: true });
    writeFileSync(join(targetRoot, "packages", "engine", "src", "agent-tools.ts"), "export const x = 1;\n");
    git(targetRoot, "add", "-A");
    git(targetRoot, "commit", "-m", "foreign work");
    foreignBranchOid = git(targetRoot, "rev-parse", "fusion/st-9");

    // Make the foreign commits reachable *inside* the project repository, the
    // way a hand-run fetch would: this is the exact state a landing attempt
    // would start from, with the declared lane's branch sitting right there.
    git(projectRoot, "fetch", targetRoot, "fusion/st-9");
    git(projectRoot, "update-ref", "refs/heads/foreign-st-9", git(projectRoot, "rev-parse", "FETCH_HEAD"));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("the fetched branch carries history the project trunk has never shared, so it has no merge base", () => {
    expect(git(projectRoot, "rev-parse", "HEAD")).not.toEqual(foreignBranchOid);
    // `merge-base` exits non-zero when the histories are unrelated; the branch
    // is present in the repository but cannot be integrated into the trunk.
    let mergeBase = "NOT-RUN";
    try {
      mergeBase = git(projectRoot, "merge-base", "foreign-st-9", "HEAD");
    } catch {
      mergeBase = "";
    }
    expect(mergeBase).toBe("");
  });

  it("a merge of the declared lane's branch into the project trunk fails mid-flight, which is what the guard refuses up front", () => {
    let mergeOutput = "";
    try {
      mergeOutput = git(projectRoot, "merge", "--no-commit", "--no-ff", "foreign-st-9");
    } catch (error) {
      mergeOutput = String(error);
    }
    expect(mergeOutput).toMatch(/unrelated histories|refusing to merge/i);
    // Nothing landed: the trunk still carries only its own seed commit.
    expect(git(projectRoot, "rev-parse", "HEAD")).not.toEqual(git(projectRoot, "rev-parse", "foreign-st-9"));
    try {
      git(projectRoot, "merge", "--abort");
    } catch {
      // The refusal happens before a merge starts, so there is nothing to abort.
    }
  });

  it("refuses the declared card at the shared authority instead of offering that branch for landing", () => {
    const declared = reviewLaneTask({
      targetRepository: targetRoot,
      branch: "fusion/st-9",
      worktree: join(targetRoot, ".worktrees", "st-9"),
    });
    expect(getTaskMergeBlocker(declared)).toMatch(CROSS_REPO_REASON);
    expect(getTaskHardMergeBlocker(declared)).toMatch(CROSS_REPO_REASON);
  });

  it("leaves the undeclared card in the project repository unaffected", () => {
    const undeclared = reviewLaneTask({ branch: "fusion/st-9", worktree: join(projectRoot, ".worktrees", "st-9") });
    expect(getTaskMergeBlocker(undeclared)).toBeUndefined();
  });
});
