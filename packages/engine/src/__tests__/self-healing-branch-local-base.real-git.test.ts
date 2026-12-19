/*
FNXC:LocalBaseIdentity 2026-12-19-10:09 (RUFU-1297):
Real-git regression for the ahead-of-base probes (code-review finding B1). Fixture: an upstream is
cloned, then commits are added to the LOCAL trunk so `refs/heads/main` is strictly ahead of
`refs/remotes/origin/main` (a stale ancestor, never a divergent branch). A task branch carries
exactly ONE own commit on top of the local trunk; a second branch sits exactly ON the local trunk
tip with ZERO own commits.

The ahead-count `base..branch` must be measured against the LOCAL trunk:
  - against `refs/heads/main` the own-commit branch is 1 ahead (the own commit);
  - against the stale `refs/remotes/origin/main` the same branch reads 1 + 2 = 3 (inflated).
Pre-fix, a recorded base of `origin/main` was probed verbatim and measured the inflated number —
in the review-entry delivery proof (RUFU-516) that inflation is a FALSE ALLOW with reason
`own-commits` for a branch that delivered nothing (case C). Post-fix every recorded remote-spelled
base is derived to a `refs/heads/` ref, and a base with no local ref answers `null` (case E)
instead of falling back to a remote-tracking ref.
*/
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";
import { isBranchAheadOfBase } from "../healing/self-healing-branch.js";
import {
  collectReviewEntryDeliveryProofObservations,
  resolveReviewEntryDeliveryProof,
} from "../executor/review-entry-delivery-proof.js";

const execFileAsync = promisify(execFile);

const hasGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0;
const describeIfGit = hasGit ? describe : describe.skip;

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return stdout.trim();
}

async function scratch(tag: string): Promise<string> {
  const base = await mkdtemp(path.join(tmpdir(), `rufu-1297-${tag}-`));
  tempRoots.push(base);
  return await realpath(base);
}

async function configure(dir: string): Promise<void> {
  await git(["-C", dir, "config", "user.email", "leg@example.com"], dir);
  await git(["-C", dir, "config", "user.name", "Leg Fixture"], dir);
}

async function initRepo(dir: string, fileName = "note.txt"): Promise<string> {
  await mkdir(dir, { recursive: true });
  await git(["init", "-q", "-b", "main", dir], path.dirname(dir));
  await configure(dir);
  await writeFile(path.join(dir, fileName), "base\n", "utf-8");
  await git(["add", "-A"], dir);
  await git(["commit", "-q", "-m", "chore: base"], dir);
  return await git(["rev-parse", "HEAD"], dir);
}

/**
 * The stale-ancestor fixture: local trunk strictly ahead of the remote-tracking ref, one
 * own-commit task branch, one zero-own-commit branch on the trunk tip, one multi-segment
 * dependency branch pinned below the trunk tip, and a release branch that exists ONLY as a
 * remote-tracking ref.
 */
async function buildStaleRemoteTrunkRepo(tag: string): Promise<{
  rootDir: string;
  localMainSha: string;
  remoteMainSha: string;
}> {
  const base = await scratch(tag);
  const upstream = path.join(base, "upstream");
  await initRepo(upstream, "u.txt");

  // A release branch that exists only upstream: after the clone it is a remote-tracking ref
  // with NO local counterpart.
  await git(["-C", upstream, "checkout", "-q", "-b", "release"], base);
  await writeFile(path.join(upstream, "rel.txt"), "release\n", "utf-8");
  await git(["add", "-A"], upstream);
  await git(["commit", "-q", "-m", "chore: release branch"], upstream);
  await git(["-C", upstream, "checkout", "-q", "main"], base);

  const rootDir = path.join(base, "repo");
  await git(["clone", "-q", upstream, rootDir], base);
  await configure(rootDir);

  // Advance the LOCAL trunk so refs/heads/main is strictly ahead of refs/remotes/origin/main.
  for (let i = 1; i <= 2; i++) {
    await writeFile(path.join(rootDir, `local${i}.txt`), `local ${i}\n`, "utf-8");
    await git(["add", "-A"], rootDir);
    await git(["commit", "-q", "-m", `feat: local advance ${i}`], rootDir);
  }

  const localMainSha = await git(["rev-parse", "refs/heads/main"], rootDir);
  const remoteMainSha = await git(["rev-parse", "refs/remotes/origin/main"], rootDir);

  // Assert the fixture's own premise before asserting any verdict.
  expect(localMainSha).not.toBe(remoteMainSha);
  await git(["merge-base", "--is-ancestor", "refs/remotes/origin/main", "refs/heads/main"], rootDir);
  expect(await git(["rev-list", "--count", "refs/remotes/origin/main..refs/heads/main"], rootDir)).toBe("2");

  // Task branch with exactly ONE own commit on top of the local trunk.
  await git(["-C", rootDir, "checkout", "-q", "-b", "fusion/rufu-1297"], base);
  await writeFile(path.join(rootDir, "own.txt"), "own work\n", "utf-8");
  await git(["add", "-A"], rootDir);
  await git(["commit", "-q", "-m", "feat(RUFU-1297): own commit"], rootDir);

  // A zero-own-commit branch sitting exactly on the local trunk tip.
  await git(["-C", rootDir, "branch", "fusion/zero", "refs/heads/main"], base);

  // A multi-segment dependency branch pinned one commit BELOW the local trunk tip.
  const mainMinusOne = await git(["rev-parse", "refs/heads/main~1"], rootDir);
  await git(["-C", rootDir, "branch", "feature/main", mainMinusOne], base);

  return { rootDir, localMainSha, remoteMainSha };
}

function makeTask(branch: string): Task {
  return { id: "RUFU-1297", branch } as Task;
}

describeIfGit("isBranchAheadOfBase — local-only base identity (RUFU-1297)", () => {
  it("A: a recorded remote-tracking base is derived to the local trunk ref", async () => {
    const { rootDir } = await buildStaleRemoteTrunkRepo("a");
    // Pre-fix this measured `origin/main..fusion/rufu-1297` = 3 and named baseRef "origin/main".
    const result = await isBranchAheadOfBase(makeTask("fusion/rufu-1297"), rootDir, "origin/main");
    expect(result).toEqual({ aheadCount: 1, baseRef: "refs/heads/main" });
  });

  it("B: the full refs/remotes/ spelling derives the same local ref", async () => {
    const { rootDir } = await buildStaleRemoteTrunkRepo("b");
    const result = await isBranchAheadOfBase(makeTask("fusion/rufu-1297"), rootDir, "refs/remotes/origin/main");
    expect(result).toEqual({ aheadCount: 1, baseRef: "refs/heads/main" });
  });

  it("C: a zero-own-commit branch measures zero against the local trunk, never the inflated count", async () => {
    const { rootDir } = await buildStaleRemoteTrunkRepo("c");
    // Pre-fix this read 2 (the local-trunk commits the stale base lacks) — the false `own-commits`
    // allow in the delivery proof. Post-fix the branch carries zero own commits over the local trunk.
    const result = await isBranchAheadOfBase(makeTask("fusion/zero"), rootDir, "origin/main");
    expect(result).toEqual({ aheadCount: 0, baseRef: "refs/heads/main" });
  });

  it("D: a recorded commit SHA stays an acceptable base anchor", async () => {
    const { rootDir, localMainSha } = await buildStaleRemoteTrunkRepo("d");
    const result = await isBranchAheadOfBase(makeTask("fusion/rufu-1297"), rootDir, localMainSha);
    expect(result).toEqual({ aheadCount: 1, baseRef: localMainSha });
  });

  it("E: a base with no local ref reports null instead of falling back to a remote-tracking ref", async () => {
    const { rootDir } = await buildStaleRemoteTrunkRepo("e");
    // Pre-fix the `origin/<name>` fallback resolved origin/release and counted against it.
    const result = await isBranchAheadOfBase(makeTask("fusion/rufu-1297"), rootDir, "release");
    expect(result).toBeNull();
  });

  it("F: a multi-segment dependency branch is read in its full form, never as its last segment", async () => {
    const { rootDir } = await buildStaleRemoteTrunkRepo("f");
    // feature/main sits one commit below the trunk tip: the count over it is 2, over main it is 1.
    const result = await isBranchAheadOfBase(makeTask("fusion/rufu-1297"), rootDir, "feature/main");
    expect(result).toEqual({ aheadCount: 2, baseRef: "refs/heads/feature/main" });
  });
});

describeIfGit("measureWorkspaceMemberAhead — recorded remote-tracking base (RUFU-1297)", () => {
  it("G: a workspace member leg with a recorded remote-tracking base measures the local distance", async () => {
    const { rootDir } = await buildStaleRemoteTrunkRepo("g");
    const task = {
      id: "RUFU-1297",
      branch: "fusion/rufu-1297",
      workspaceWorktrees: {
        "repo-a": { worktreePath: rootDir, branch: "fusion/rufu-1297", baseBranch: "origin/main" },
      },
    } as never;
    // Pre-fix the member leg counted `origin/main..fusion/rufu-1297` = 3 (inflated).
    const observations = await collectReviewEntryDeliveryProofObservations(task, { store: {} as never });
    expect(observations).toEqual({ ownCommitsAhead: 1, noCommitClaimAccepted: false });
    const verdict = await resolveReviewEntryDeliveryProof(task, { store: {} as never });
    expect(verdict).toEqual({ allowed: true, reason: "own-commits" });
  });
});
