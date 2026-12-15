/*
FNXC:BranchContribution 2026-12-15-12:35 (RUFU-878):
Unit coverage for the branch-contribution classifier. Every verdict row in the RUFU-878 surface list
is driven by an injected git table (the empty-land test pattern) so the verdict logic is tested
without shelling git, plus a small real-repo describe that proves the production exec adapter
translates real `merge-tree --write-tree` output correctly.
*/
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyBranchContribution,
} from "../merge/branch-contribution.js";
import { execEmptyLandGit, type EmptyLandGitResult } from "../merge/empty-land-evidence.js";

type ScriptEntry = EmptyLandGitResult | Error;

/** Build an exec seam from a `git args -> result` table and record every call it receives. */
function scriptedGit(script: Array<{ match: string; result: ScriptEntry }>): {
  exec: (args: string[]) => Promise<EmptyLandGitResult>;
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    exec: async (args: string[]) => {
      calls.push(args);
      const joined = args.join(" ");
      const entry = script.find((candidate) => joined.includes(candidate.match));
      if (!entry) throw new Error(`unexpected git invocation: ${joined}`);
      if (entry.result instanceof Error) throw entry.result;
      return entry.result;
    },
  };
}

const ok = (stdout: string): EmptyLandGitResult => ({ ok: true, stdout, exitCode: 0 });
const fail = (exitCode: number, stdout = ""): EmptyLandGitResult => ({ ok: false, stdout, exitCode });

const BASE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BRANCH_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BASE_TREE = "cccccccccccccccccccccccccccccccccccccccc";
const MERGED_SAME = BASE_TREE;
const MERGED_DIFF = "dddddddddddddddddddddddddddddddddddddddd";

const verifyOk = { match: "rev-parse --verify", result: ok(`${BASE_SHA}\n`) };

describe("classifyBranchContribution", () => {
  it("proves at-integration-tip on zero commits over the target plus an identical tree, without simulating a merge", async () => {
    const git = scriptedGit([
      verifyOk,
      { match: "rev-list --count", result: ok("0\n") },
      { match: "diff --quiet", result: ok("") },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "none", basis: "at-integration-tip", aheadCount: 0 });
    // Cheapest-first: the merge simulation never runs once the identity proof lands.
    expect(git.calls.some((args) => args.join(" ").includes("merge-tree"))).toBe(false);
  });

  it("proves merge-identical when a clean merge reproduces the target tree", async () => {
    const git = scriptedGit([
      verifyOk,
      { match: "rev-list --count", result: ok("3\n") },
      { match: "merge-tree --write-tree", result: ok(`${MERGED_SAME}\n`) },
      { match: "rev-parse main^{tree}", result: ok(`${BASE_TREE}\n`) },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "none", basis: "merge-identical", aheadCount: 3 });
  });

  it("answers present when a clean merge produces a tree that differs from the target", async () => {
    const git = scriptedGit([
      verifyOk,
      { match: "rev-list --count", result: ok("3\n") },
      { match: "merge-tree --write-tree", result: ok(`${MERGED_DIFF}\n`) },
      { match: "rev-parse main^{tree}", result: ok(`${BASE_TREE}\n`) },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "present", aheadCount: 3 });
  });

  it("answers present with a conflicted-file count when the merge conflicts", async () => {
    const conflictStdout = [
      MERGED_DIFF,
      "",
      "100644 aaaaaaaa1111111111111111111111111111 1\tconfl.txt",
      "100644 bbbbbbbb2222222222222222222222222222 2\tconfl.txt",
      "100644 cccccccc3333333333333333333333333333 3\tconfl.txt",
      "100644 dddddddd4444444444444444444444444444 1\tother.txt",
      "100644 eeeeeeee5555555555555555555555555555 2\tother.txt",
    ].join("\n");
    const git = scriptedGit([
      verifyOk,
      { match: "rev-list --count", result: ok("2\n") },
      { match: "merge-tree --write-tree", result: fail(1, conflictStdout) },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "present", aheadCount: 2, conflictedFileCount: 5 });
  });

  it("answers unknown when merge-tree exits with any other code (no verdict)", async () => {
    const git = scriptedGit([
      verifyOk,
      { match: "rev-list --count", result: ok("3\n") },
      { match: "merge-tree --write-tree", result: fail(128) },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "unknown" });
  });

  it("answers unknown when the base ref is missing, and makes no further git call", async () => {
    const git = scriptedGit([
      { match: "rev-parse --verify", result: fail(1) },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "unknown" });
    expect(git.calls).toHaveLength(1);
  });

  it("refuses an implausible ref name with no git call at all", async () => {
    const git = scriptedGit([]);

    const result = await classifyBranchContribution({ branch: "../evil", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "unknown" });
    expect(git.calls).toHaveLength(0);
  });

  it("answers unknown when the exec seam itself fails (spawn or timeout)", async () => {
    const git = scriptedGit([
      { match: "rev-parse --verify", result: new Error("spawn git ENOENT") },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "unknown" });
  });

  it("falls through to the merge simulation when zero commits over target still differ in tree, and proves merge-identical", async () => {
    const git = scriptedGit([
      verifyOk,
      { match: "rev-list --count", result: ok("0\n") },
      { match: "diff --quiet", result: fail(1) },
      { match: "merge-tree --write-tree", result: ok(`${MERGED_SAME}\n`) },
      { match: "rev-parse main^{tree}", result: ok(`${BASE_TREE}\n`) },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "none", basis: "merge-identical", aheadCount: 0 });
  });

  it("answers unknown when the identical-tree probe answers with an unmeasurable exit code", async () => {
    const git = scriptedGit([
      verifyOk,
      { match: "rev-list --count", result: ok("0\n") },
      { match: "diff --quiet", result: fail(128) },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "unknown" });
    expect(git.calls.some((args) => args.join(" ").includes("merge-tree"))).toBe(false);
  });

  it("answers unknown when the clean merge reports no parseable tree OID", async () => {
    const git = scriptedGit([
      verifyOk,
      { match: "rev-list --count", result: ok("3\n") },
      { match: "merge-tree --write-tree", result: ok("") },
    ]);

    const result = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });

    expect(result).toEqual({ contribution: "unknown" });
  });

  it("never shells cherry or patch-id in any verdict scenario (squash rewrites patch ids)", async () => {
    const scenarios: Array<Array<{ match: string; result: ScriptEntry }>> = [
      [verifyOk, { match: "rev-list --count", result: ok("0\n") }, { match: "diff --quiet", result: ok("") }],
      [verifyOk, { match: "rev-list --count", result: ok("3\n") }, { match: "merge-tree --write-tree", result: ok(`${MERGED_SAME}\n`) }, { match: "rev-parse main^{tree}", result: ok(`${BASE_TREE}\n`) }],
      [verifyOk, { match: "rev-list --count", result: ok("2\n") }, { match: "merge-tree --write-tree", result: fail(1) }],
      [verifyOk, { match: "rev-list --count", result: ok("0\n") }, { match: "diff --quiet", result: fail(1) }, { match: "merge-tree --write-tree", result: ok(`${MERGED_SAME}\n`) }, { match: "rev-parse main^{tree}", result: ok(`${BASE_TREE}\n`) }],
    ];
    for (const script of scenarios) {
      const git = scriptedGit(script);
      await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec: git.exec });
      for (const args of git.calls) {
        const joined = args.join(" ");
        expect(joined).not.toContain("cherry");
        expect(joined).not.toContain("patch-id");
      }
    }
  });
});

describe.skipIf(process.platform === "win32")("classifyBranchContribution against a real repository", () => {
  function git(repo: string, command: string): void {
    execSync(command, { cwd: repo, stdio: "pipe" });
  }

  it("proves merge-identical for a stale squash-landed branch and at-integration-tip for a reset branch", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-878-classify-"));
    try {
      git(repo, "git init -b main");
      git(repo, 'git config user.email "test@example.com"');
      git(repo, 'git config user.name "Test"');
      git(repo, "git commit --allow-empty -m init");
      git(repo, "git checkout -b fusion/rufu-878x");
      writeFileSync(path.join(repo, "a.ts"), "old content\n");
      git(repo, "git add a.ts && git commit -m 'feat(FN-9304): pre-squash a.ts' -m 'Fusion-Task-Id: FN-9304'");
      writeFileSync(path.join(repo, "shared.txt"), "shared\n");
      git(repo, "git add shared.txt && git commit -m 'feat(FN-9304): shared file' -m 'Fusion-Task-Id: FN-9304'");
      git(repo, "git checkout main");
      writeFileSync(path.join(repo, "a.ts"), "old content\n");
      writeFileSync(path.join(repo, "shared.txt"), "shared\n");
      git(repo, "git add -A && git commit -m 'external squash landing' -m 'Fusion-Task-Id: FN-9304'");
      writeFileSync(path.join(repo, "newer.txt"), "newer unrelated work\n");
      git(repo, "git add newer.txt && git commit -m 'unrelated newer commit'");

      const exec = execEmptyLandGit(repo);
      const stale = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec });
      expect(stale).toEqual({ contribution: "none", basis: "merge-identical", aheadCount: 2 });

      git(repo, "git branch fusion/rufu-878y main");
      const atTip = await classifyBranchContribution({ branch: "fusion/rufu-878y", baseBranch: "main", exec });
      expect(atTip).toEqual({ contribution: "none", basis: "at-integration-tip", aheadCount: 0 });

      // A genuinely divergent branch stays `present`: the conflict shape refuses, by design.
      git(repo, "git checkout fusion/rufu-878x");
      writeFileSync(path.join(repo, "a.ts"), "branch-only divergent content\n");
      git(repo, "git add a.ts && git commit -m 'feat(FN-9304): divergent edit' -m 'Fusion-Task-Id: FN-9304'");
      const divergent = await classifyBranchContribution({ branch: "fusion/rufu-878x", baseBranch: "main", exec });
      expect(divergent.contribution).toBe("present");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});