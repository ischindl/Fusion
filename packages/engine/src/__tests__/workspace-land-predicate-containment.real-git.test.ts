import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findProvenLandedCommit, isRepoLanded } from "../merge/workspace-land-predicate.js";
import { createTipAncestryProbe } from "../merge/workspace-commit-free-delivery.js";
import { hasGit } from "./_workspace-fixture.js";

/*
FNXC:WorkspacePartialLandProof 2026-12-09-18:41 (RUFU-677 Step 1):
Arm C credits a workspace member as landed when its task branch tip is CONTAINED in the member's
integration branch, the recorded base is an ancestor of the tip, and the branch carries >= 1 commit
over that base. The motivating measured failure: SANE-532's branch was contained in all three
Saneca members (`git rev-list --count HEAD..fusion/sane-532` = 0) while `findProvenLandedCommit`
answered undefined and the partial-land sweep re-enqueued the card every 11-23 minutes.
Every refusal shape here must stay refused: net-zero containment, branch still at base, omitted
base, revert boundary at/behind the tip, ahead-but-not-contained, and absent branch.
*/

const describeIfGit = hasGit ? describe : describe.skip;

function git(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: "utf8" }).trim();
}

function commit(repo: string, name: string): string {
  writeFileSync(join(repo, name), `${name}\n`);
  git(repo, `git add ${name}`);
  git(repo, `git commit -m "work ${name}"`);
  return git(repo, "git rev-parse HEAD");
}

describeIfGit("workspace land predicate containment arm C (real git)", () => {
  let repo = "";
  afterEach(() => repo && rmSync(repo, { recursive: true, force: true }));

  /** Builds the F1 shape: a base commit, a branch carrying own commits, tip fast-forwarded into main. */
  function buildContainedBranch(): { base: string; tip: string } {
    repo = mkdtempSync(join(tmpdir(), "rufu-677-containment-"));
    git(repo, "git init -b main");
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "Test"');
    const base = commit(repo, "base");
    // The task branch forks from base and carries the work; the member main is fast-forwarded
    // onto the branch tip (the fast-forward land shape).
    git(repo, "git checkout -q -b fusion/rufu-677");
    commit(repo, "work-one");
    const tip = commit(repo, "work-two");
    git(repo, "git checkout -q main");
    git(repo, "git merge --ff-only fusion/rufu-677");
    return { base, tip };
  }

  it("credits a contained branch with its own commits as landed (arm C returns the tip)", async () => {
    const { base, tip } = buildContainedBranch();
    expect(await findProvenLandedCommit(repo, "main", undefined, "RUFU-677", "fusion/rufu-677", undefined, undefined, undefined, base)).toBe(tip);
    expect(await isRepoLanded(repo, "main", undefined, "RUFU-677", "fusion/rufu-677", undefined, undefined, undefined, base)).toBe(true);
  });

  it("refuses containment with zero own commits over the recorded base (net-zero is not a delivery)", async () => {
    repo = mkdtempSync(join(tmpdir(), "rufu-677-netzero-"));
    git(repo, "git init -b main");
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "Test"');
    const base = commit(repo, "base");
    // A branch parked exactly at the recorded base: contained in main, but zero commits over base.
    git(repo, "git branch fusion/rufu-677-netzero");
    commit(repo, "main-advances");
    expect(await findProvenLandedCommit(repo, "main", undefined, "RUFU-677", "fusion/rufu-677-netzero", undefined, undefined, undefined, base)).toBeUndefined();
  });

  it("stays inert when baseCommitSha is omitted (fail-closed, legacy callers unchanged)", async () => {
    const { tip } = buildContainedBranch();
    expect(await findProvenLandedCommit(repo, "main", undefined, "RUFU-677", "fusion/rufu-677")).toBeUndefined();
    expect(await isRepoLanded(repo, "main", undefined, "RUFU-677", "fusion/rufu-677")).toBe(false);
    // And the tip is real, so the refusal is the missing base, not a broken fixture.
    expect(tip).toBeTruthy();
  });

  it("refuses a tip at or behind the revert boundary", async () => {
    const { base, tip } = buildContainedBranch();
    // A revert commit at the tip becomes the durable revert boundary; the OLD branch tip sits
    // behind it and arm C must not credit it.
    writeFileSync(join(repo, "revert-note"), "reverted\n");
    git(repo, "git add revert-note");
    git(repo, 'git commit -m "revert"');
    const revertSha = git(repo, "git rev-parse HEAD");
    expect(await findProvenLandedCommit(repo, "main", undefined, "RUFU-677", "fusion/rufu-677", revertSha, undefined, undefined, base)).toBeUndefined();
    expect(revertSha).not.toBe(tip);
  });

  it("refuses ahead-but-not-contained (RUFU-770's lost-work shape)", async () => {
    repo = mkdtempSync(join(tmpdir(), "rufu-677-ahead-"));
    git(repo, "git init -b main");
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "Test"');
    const base = commit(repo, "base");
    git(repo, "git checkout -q -b fusion/rufu-677-ahead");
    commit(repo, "work-one");
    commit(repo, "work-two");
    const aheadTip = git(repo, "git rev-parse fusion/rufu-677-ahead");
    // main advanced on its own line; the branch was never merged into it.
    git(repo, "git checkout -q main");
    commit(repo, "main-work");
    expect(await findProvenLandedCommit(repo, "main", undefined, "RUFU-677", "fusion/rufu-677-ahead", undefined, undefined, undefined, base)).toBeUndefined();
    expect(aheadTip).toBeTruthy();
  });

  it("agrees with createTipAncestryProbe on the same fixture (one measurement, two owners)", async () => {
    const { base, tip } = buildContainedBranch();
    const gitText = (args: string[], cwd: string): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const probe = createTipAncestryProbe(async (args, cwd) => gitText(args, cwd));
    // Containment: the probe answers zero-ahead and arm C credits the same tip.
    const containment = await probe({ repo: "member", repoRootDir: repo, branch: "fusion/rufu-677", integrationBranch: "main" });
    expect(containment.basis).toBe("zero-ahead");
    expect(containment.branchTipSha).toBe(tip);
    expect(await findProvenLandedCommit(repo, "main", undefined, "RUFU-677", "fusion/rufu-677", undefined, undefined, undefined, base)).toBe(tip);
    // Net-zero: a branch parked at the recorded base is still contained; the probe sees
    // containment, arm C refuses on the zero-commit count, and the two owners agree that
    // containment alone is not a delivery without own commits.
    git(repo, `git branch fusion/rufu-677-zero ${base}`);
    const netZero = await probe({ repo: "member", repoRootDir: repo, branch: "fusion/rufu-677-zero", integrationBranch: "main" });
    expect(netZero.basis).toBe("zero-ahead");
    expect(await findProvenLandedCommit(repo, "main", undefined, "RUFU-677", "fusion/rufu-677-zero", undefined, undefined, undefined, base)).toBeUndefined();
  });

  it("refuses when the branch ref is absent (arm C is inert, arms A0/A1 keep their contract)", async () => {
    const { base } = buildContainedBranch();
    expect(await findProvenLandedCommit(repo, "main", undefined, "RUFU-677", "fusion/missing-branch", undefined, undefined, undefined, base)).toBeUndefined();
  });
});