/*
FNXC:ReviewNothingToReview 2026-12-16-04:20 (RUFU-1263):
The census against REAL refs. The injected-probe table proves the resolver's LOGIC; this file proves the
resolver against the git it actually reads, because the lie this card exists to refuse is a git lie: a branch
ref that sits AT the trunk tip carries zero own commits, and the only honest way to prove that is the real
`show-ref` + `rev-list --count` pair through the canonical probes.

Three cases, one temporary repository each, narrow per "Do Not Add Slow Tests" (no polling, no network, no
real timers beyond git's own subprocess):
1. branch ref EQUAL to the trunk tip -> `proven-zero`, and the outstanding-commit count the probe read is
   asserted to be the resolved `0` (an empty read git answered, never an absent count);
2. branch ref ONE COMMIT AHEAD -> `has-delivery` (the positive control: a real, small diff stays reviewable);
3. branch ref DELETED -> `unknown`, and the containment count is asserted ABSENT rather than `0` — an
   absent count is never read as zero, which is the collapse the positive controls exist to catch.
*/
import { execSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Settings } from "@fusion/core";
import {
  probeBranchContainment,
  probeBranchPresence,
} from "../merge/branch-presence-probe.js";
import { resolveReviewDeliveryState } from "../review/review-delivery-state.js";

const hasGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0;
const describeIfGit = hasGit ? describe : describe.skip;

function git(repo: string, command: string): string {
  return execSync(command, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

const openFixtures: Array<() => void> = [];

function createRepo(label: string): string {
  const base = mkdtempSync(join(tmpdir(), `rdc-${label}-`));
  const repo = join(base, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "git init -b main");
  git(repo, 'git config user.email "census@example.com"');
  git(repo, 'git config user.name "Census User"');
  writeFileSync(join(repo, "tracked.txt"), "base\n", "utf8");
  git(repo, "git add tracked.txt");
  git(repo, "git commit -m 'chore: base'");
  openFixtures.push(() => rmSync(base, { recursive: true, force: true }));
  return repo;
}

/** The settings rung of the integration-branch ladder, kept deterministic for the temp repo. */
const SETTINGS = { integrationBranch: "main" } as unknown as Settings;

function card() {
  return {
    id: "RUFU-1242",
    branch: "fusion/rufu-1242",
    noCommitsExpected: false,
    workflowStepResults: [],
    workspaceWorktrees: undefined,
  };
}

afterAll(() => {
  for (const cleanup of openFixtures.splice(0)) cleanup();
});

describeIfGit("review delivery census against real refs", () => {
  it("proves a branch sitting at the trunk tip is proven-zero with a resolved zero count", async () => {
    const repo = createRepo("contained");
    git(repo, "git branch fusion/rufu-1242 main");

    const state = await resolveReviewDeliveryState(card(), SETTINGS, { workspaceRootDir: repo });
    expect(state.code).toBe("nothing-to-review");
    expect(state.census).toBe("proven-zero");
    expect(state.branchPresence).toBe("present");

    // The lie this refuses is measured directly: the count the probe read is the RESOLVED 0, not an absence.
    const containment = await probeBranchContainment(repo, "fusion/rufu-1242", "main");
    expect(containment.verdict).toBe("contained");
    expect(containment.uniqueCommitCount).toBe(0);
    expect(await probeBranchPresence(repo, "fusion/rufu-1242")).toBe("present");
  });

  it("keeps a one-commit-ahead branch a review candidate (POSITIVE CONTROL)", async () => {
    const repo = createRepo("divergent");
    git(repo, "git checkout -b fusion/rufu-1242 main");
    writeFileSync(join(repo, "work.txt"), "a real, small diff\n", "utf8");
    git(repo, "git add work.txt");
    git(repo, "git commit -m 'feat(RUFU-1242): a real, small diff'");
    git(repo, "git checkout main");

    const state = await resolveReviewDeliveryState(card(), SETTINGS, { workspaceRootDir: repo });
    expect(state.code).toBe("has-delivery");
    expect(state.census).toBe("has-delivery");

    const containment = await probeBranchContainment(repo, "fusion/rufu-1242", "main");
    expect(containment.verdict).toBe("divergent");
    expect(containment.uniqueCommitCount).toBe(1);
  });

  it("answers unknown for a deleted branch and never reads the absent count as zero", async () => {
    const repo = createRepo("deleted");
    git(repo, "git branch fusion/rufu-1242 main");
    git(repo, "git branch -D fusion/rufu-1242");

    const state = await resolveReviewDeliveryState(card(), SETTINGS, { workspaceRootDir: repo });
    expect(state.code).toBe("unknown");
    expect(state.census).toBe("unknown");
    expect(state.branchPresence).toBe("absent");

    // The containment read cannot answer about an absent ref; its count is ABSENT, never 0.
    const containment = await probeBranchContainment(repo, "fusion/rufu-1242", "main");
    expect(containment.verdict).toBe("unknown");
    expect(containment.uniqueCommitCount).toBeUndefined();
  });
});