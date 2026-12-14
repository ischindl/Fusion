// Real-git characterization of findAlreadyMergedTaskCommit's ownership
// anchoring. These tests pin the 2026-05-23 lost-work incident's bug #2:
// the detector must NOT attribute a task to a commit that merely *mentions*
// the task ID in prose (the historical `git log --grep` first-hit bug).
import { afterEach, describe, expect, it } from "vitest";
import { execSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { findAlreadyMergedTaskCommit } from "../merge/already-merged-detector.js";

const hasGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0;
const describeIfGit = hasGit ? describe : describe.skip;

function git(repo: string, command: string): string {
  return execSync(command, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

describeIfGit("findAlreadyMergedTaskCommit ownership anchoring (real git)", () => {
  const repos: string[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  function setupRepo(): string {
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-amd-"));
    repos.push(repo);
    git(repo, "git init -b main");
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "Test"');
    git(repo, "git commit --allow-empty -m 'init'");
    return repo;
  }

  it("attributes via trailer when the owned commit carries Fusion-Task-Id", async () => {
    const repo = setupRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "owned.txt"), "owned\n", "utf-8");
    git(repo, "git add src/owned.txt && git commit -m 'feat: landed work' -m 'Fusion-Task-Id: FN-AMD-1'");
    const landedSha = git(repo, "git rev-parse HEAD");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-1",
      repoDir: repo,
      baseBranch: "main",
    });

    expect(result).not.toBeNull();
    expect(result!.sha).toBe(landedSha);
    expect(result!.strategy).toBe("trailer");
    expect(result!.ownershipProof).toBe("task-trailer");
  });

  it("attributes legacy task-id trailer even when the commit also carries lineage but task has none", async () => {
    const repo = setupRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "legacy-lineage.txt"), "owned legacy lineage\n", "utf-8");
    git(
      repo,
      "git add src/legacy-lineage.txt && git commit -m 'feat: legacy lineage landed' -m 'Fusion-Task-Id: FN-AMD-LEGACY' -m 'Fusion-Task-Lineage: LINEAGE-OPTIONAL'",
    );
    const landedSha = git(repo, "git rev-parse HEAD");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-LEGACY",
      repoDir: repo,
      baseBranch: "main",
    });

    expect(result).not.toBeNull();
    expect(result!.sha).toBe(landedSha);
    expect(result!.strategy).toBe("trailer");
    expect(result!.ownershipProof).toBe("task-trailer");
  });

  it("attributes via lineage trailer when present", async () => {
    const repo = setupRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "lineage.txt"), "lineage\n", "utf-8");
    git(repo, "git add src/lineage.txt && git commit -m 'feat: lineage work' -m 'Fusion-Task-Lineage: LINEAGE-XYZ'");
    const landedSha = git(repo, "git rev-parse HEAD");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-LIN",
      lineageId: "LINEAGE-XYZ",
      repoDir: repo,
      baseBranch: "main",
    });

    expect(result).not.toBeNull();
    expect(result!.sha).toBe(landedSha);
    expect(result!.strategy).toBe("trailer");
    expect(result!.ownershipProof).toBe("lineage-trailer");
  });

  // Incident bug #2 regression: a commit that merely *mentions* the task ID in
  // its prose body (no anchored trailer) must NOT be attributed to the task,
  // even when the task's own branch tip is already an ancestor of base. The
  // ancestry `git log --grep=<taskId>` strategy historically accepted the first
  // such prose-mention hit and stranded/mis-attributed work.
  it("does NOT attribute to a commit that only mentions the task ID in prose (ancestry path)", async () => {
    const repo = setupRepo();

    // An unrelated commit whose BODY mentions FN-AMD-2 in prose only.
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "unrelated.txt"), "unrelated\n", "utf-8");
    git(
      repo,
      "git add src/unrelated.txt && git commit -m 'feat: unrelated change' -m 'This also touches things related to FN-AMD-2 in passing.'",
    );
    const proseSha = git(repo, "git rev-parse HEAD");

    // The task's own branch landed by being merged into main, but its commits
    // carry NO trailer and NO conventional-subject anchor — only a generic
    // message — so the only `--grep=FN-AMD-2` hit is the prose-mention above.
    git(repo, "git checkout -b fusion/fn-amd-2");
    writeFileSync(path.join(repo, "src", "task.txt"), "task work\n", "utf-8");
    git(repo, "git add src/task.txt && git commit -m 'wip: generic message with no anchor'");
    git(repo, "git checkout main");
    git(repo, "git merge --no-ff --no-edit fusion/fn-amd-2 -m 'merge generic branch'");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-2",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-amd-2",
    });

    // Hard invariant: the prose-mention commit must NEVER be attributed,
    // independent of which strategy (if any) the detector returns. Asserting
    // this directly prevents the test passing vacuously when result is null or
    // the regression surfaces via a non-ancestry strategy.
    const returnedSha = result ? result.sha : null;
    expect(returnedSha).not.toBe(proseSha);

    // It may legitimately attribute via patch-id/tree-equal to the REAL owned
    // content, but it must NEVER return the unrelated prose-mention commit.
    if (result && result.strategy === "ancestry") {
      const subject = git(repo, `git show -s --format=%s ${result.sha}`);
      const body = git(repo, `git show -s --format=%b ${result.sha}`);
      const ownedBySubject = /^(?:[A-Za-z]+\([^)]*FN-AMD-2[^)]*\):|FN-AMD-2:)/.test(subject);
      const ownedByTrailer = /(?:^|\n)Fusion-Task-Id: FN-AMD-2\s*(?:\n|$)/.test(body);
      expect(ownedBySubject || ownedByTrailer).toBe(true);
    }
  });

  it("treats a canonical no-op branch at a previous task trailer tip as no-diff", async () => {
    const repo = setupRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "previous.txt"), "previous landed task\n", "utf-8");
    git(repo, "git add src/previous.txt && git commit -m 'feat: previous landed' -m 'Fusion-Task-Id: FN-AMD-PREVIOUS'");
    const previousLandedSha = git(repo, "git rev-parse HEAD");
    git(repo, "git branch fusion/fn-amd-noop");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-NOOP",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-amd-noop",
    });

    expect(result).not.toBeNull();
    expect(result!.sha).toBe(previousLandedSha);
    expect(result!.strategy).toBe("no-diff");
    expect(result!.ownershipProof).toBe("canonical-branch-no-diff");
  });

  it("treats a canonical no-op branch behind main as no-diff despite inherited foreign trailer", async () => {
    const repo = setupRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "previous-advanced.txt"), "previous landed task\n", "utf-8");
    git(repo, "git add src/previous-advanced.txt && git commit -m 'feat: previous landed' -m 'Fusion-Task-Id: FN-AMD-PREVIOUS-ADVANCED'");
    const previousLandedSha = git(repo, "git rev-parse HEAD");
    git(repo, "git branch fusion/fn-amd-noop-advanced");
    writeFileSync(path.join(repo, "src", "unrelated-after-noop.txt"), "unrelated after branch\n", "utf-8");
    git(repo, "git add src/unrelated-after-noop.txt && git commit -m 'feat: unrelated after noop branch'");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-NOOP-ADVANCED",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-amd-noop-advanced",
    });

    expect(result).not.toBeNull();
    expect(result!.sha).toBe(previousLandedSha);
    expect(result!.strategy).toBe("no-diff");
    expect(result!.ownershipProof).toBe("canonical-branch-no-diff");
  });

  it("rejects a patch-id match when the landed candidate carries a foreign task trailer", async () => {
    const repo = setupRepo();
    git(repo, "git checkout -b fusion/fn-amd-foreign");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "foreign-patch.txt"), "same-content\n", "utf-8");
    git(repo, "git add src/foreign-patch.txt && git commit -m 'work without owner'");
    const branchBase = git(repo, "git merge-base main fusion/fn-amd-foreign");
    git(repo, "git checkout main");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "foreign-patch.txt"), "same-content\n", "utf-8");
    git(repo, "git add src/foreign-patch.txt && git commit -m 'feat: foreign landed' -m 'Fusion-Task-Id: FN-AMD-OTHER'");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-FOREIGN",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-amd-foreign",
      baseCommitSha: branchBase,
    });

    expect(result).toBeNull();
  });

  it("rejects a patch-id match when the landed candidate carries a foreign lineage trailer", async () => {
    const repo = setupRepo();
    git(repo, "git checkout -b fusion/fn-amd-foreign-lineage");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "foreign-lineage-patch.txt"), "same-lineage-content\n", "utf-8");
    git(repo, "git add src/foreign-lineage-patch.txt && git commit -m 'work without owner'");
    const branchBase = git(repo, "git merge-base main fusion/fn-amd-foreign-lineage");
    git(repo, "git checkout main");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "foreign-lineage-patch.txt"), "same-lineage-content\n", "utf-8");
    git(repo, "git add src/foreign-lineage-patch.txt && git commit -m 'feat: foreign lineage landed' -m 'Fusion-Task-Lineage: LINEAGE-OTHER'");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-FOREIGN-LINEAGE",
      lineageId: "LINEAGE-OWN",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-amd-foreign-lineage",
      baseCommitSha: branchBase,
    });

    expect(result).toBeNull();
  });

  /*
  FNXC:CommitAttribution 2026-12-14-14:53 (RUFU-1329):
  Real-git reachability of the named marker states. The patch-id seam decides through
  commitHasForeignTaskOwnership -> commitOwnershipRejectsDelivery, so a base commit whose ONLY
  marker is a conventional-commit scope naming ANOTHER card is no longer creditable as this
  card's landing: before this change the foreign SUBJECT fell through with no rejection reason
  and the detector handed back the base commit as a delivery. The no-marker control must stay
  credited (absence is skipped, never refused), and the branch-tip guard must refuse a tip whose
  subject names another card while its own trailer is absent.
  */
  it("rejects a patch-id match when the landed candidate carries a foreign SUBJECT marker", async () => {
    const repo = setupRepo();
    git(repo, "git checkout -b fusion/fn-7777");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "foreign-subject-patch.txt"), "same-content\n", "utf-8");
    git(repo, "git add src/foreign-subject-patch.txt && git commit -m 'work without owner'");
    const branchBase = git(repo, "git merge-base main fusion/fn-7777");
    git(repo, "git checkout main");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "foreign-subject-patch.txt"), "same-content\n", "utf-8");
    git(repo, "git add src/foreign-subject-patch.txt && git commit -m 'feat(FN-9999): foreign subject landed'");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-7777",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-7777",
      baseCommitSha: branchBase,
    });

    expect(result).toBeNull();
  });

  it("still credits a patch-id match whose landed candidate carries NO marker at all (control)", async () => {
    const repo = setupRepo();
    git(repo, "git checkout -b fusion/fn-amd-self-control");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "control-patch.txt"), "same-content\n", "utf-8");
    git(repo, "git add src/control-patch.txt && git commit -m 'work without owner'");
    const branchBase = git(repo, "git merge-base main fusion/fn-amd-self-control");
    git(repo, "git checkout main");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "control-patch.txt"), "same-content\n", "utf-8");
    git(repo, "git add src/control-patch.txt && git commit -m 'feat: plain landed, no marker'");
    const baseHead = git(repo, "git rev-parse HEAD");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-SELF-CONTROL",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-amd-self-control",
      baseCommitSha: branchBase,
    });

    // Absence is skipped: the control keeps the pre-existing credit, exactly as before RUFU-1329.
    expect(result).not.toBeNull();
    expect(result!.sha).toBe(baseHead);
    expect(result!.strategy).toBe("patch-id");
  });

  it("refuses the branch-tip guard on a tip whose subject names another card", async () => {
    const repo = setupRepo();
    git(repo, "git checkout -b fusion/fn-8888");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "tipguard.txt"), "same-content\n", "utf-8");
    // The tip's only marker is a conventional-commit scope naming ANOTHER card; its own trailer is absent.
    git(repo, "git add src/tipguard.txt && git commit -m 'feat(FN-9999): tip names another card'");
    git(repo, "git checkout main");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "tipguard.txt"), "same-content\n", "utf-8");
    git(repo, "git add src/tipguard.txt && git commit -m 'feat: equivalent landed plain'");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-8888",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-8888",
    });

    // Before RUFU-1329 the tip guard passed (the foreign subject carried no rejection reason) and
    // the patch-id path credited the equivalent base commit; the named state now refuses at the tip.
    expect(result).toBeNull();
  });

  it("rejects branch-fallback attribution when task metadata points at another task branch", async () => {
    const repo = setupRepo();
    git(repo, "git checkout -b fusion/fn-amd-other-tip");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "other-tip.txt"), "other\n", "utf-8");
    git(repo, "git add src/other-tip.txt && git commit -m 'feat: other tip' -m 'Fusion-Task-Id: FN-AMD-OTHER-TIP'");
    git(repo, "git checkout main");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "other-tip.txt"), "other\n", "utf-8");
    git(repo, "git add src/other-tip.txt && git commit -m 'land equivalent other tip'");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-RECOVERED",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-amd-other-tip",
    });

    expect(result).toBeNull();
  });

  it("attributes via ancestry when the landed commit carries a conventional-subject anchor", async () => {
    const repo = setupRepo();

    // The merge into main carries a conventional subject anchored on the task
    // ID; ancestry attribution should accept it (it is genuinely owned).
    git(repo, "git checkout -b fusion/fn-amd-3");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "anchored.txt"), "anchored\n", "utf-8");
    git(repo, "git add src/anchored.txt && git commit -m 'feat(FN-AMD-3): real anchored work'");
    git(repo, "git checkout main");
    git(repo, "git merge --ff-only fusion/fn-amd-3");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "FN-AMD-3",
      repoDir: repo,
      baseBranch: "main",
      taskBranch: "fusion/fn-amd-3",
    });

    expect(result).not.toBeNull();
    // Trailer path won't match (no trailer); ownership-anchored ancestry should.
    const subject = git(repo, `git show -s --format=%s ${result!.sha}`);
    expect(subject).toContain("FN-AMD-3");
    expect(result!.ownershipProof).toBe("subject-anchor");
  });

  /*
  FNXC:CommitOwnership 2026-11-19-16:55 (RUFU-394):
  Real-git half of the anchor widening. The fast paths used to return the FIRST grep hit, so a
  candidate that named the id and was refused by project or clock ended the lookup instead of falling
  through to the next one. RUFU-394's measured case is the single-candidate shape: `36a88363e2` on
  `main` carried `Fusion-Task-Id: RUFU-391` and was committed 2h46m before that card existed, so the
  trailer grep credited RUFU-391 with a delivery it never made and the executor's already-on-main
  verdict released its branch, worktree and file-scope lease.
  */
  function commitDated(repo: string, name: string, messageArgs: string, committerDate: string): string {
    writeFileSync(path.join(repo, name), `${name}\n`, "utf-8");
    git(repo, `git add ${name}`);
    execSync(`git commit -m "${messageArgs}"`, {
      cwd: repo, encoding: "utf-8",
      env: { ...process.env, GIT_AUTHOR_DATE: committerDate, GIT_COMMITTER_DATE: committerDate },
      stdio: ["pipe", "pipe", "pipe"],
    });
    return git(repo, "git rev-parse HEAD");
  }

  it("refuses a task-trailer commit stamped before its card was created", async () => {
    const repo = setupRepo();
    const createdAt = new Date().toISOString();
    commitDated(repo, "anachronistic.txt", "fix(RUFU-391): not this card's work\n\nFusion-Task-Id: RUFU-391", "2020-01-01T00:00:00Z");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "RUFU-391", repoDir: repo, baseBranch: "main",
      ownership: { taskCreatedAtMs: Date.parse(createdAt) },
    });

    expect(result).toBeNull();
    // Without a birth time the same commit is creditable: unknown means skip, never refuse.
    expect(await findAlreadyMergedTaskCommit({ taskId: "RUFU-391", repoDir: repo, baseBranch: "main" })).not.toBeNull();
  });

  it("refuses a task-trailer commit that declares another project's identity", async () => {
    const repo = setupRepo();
    commitDated(repo, "foreign.txt", "fix(RUFU-391): written on another board\n\nFusion-Task-Id: RUFU-391\nFusion-Project-Id: proj_other", "2020-01-01T00:00:00Z");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "RUFU-391", repoDir: repo, baseBranch: "main",
      ownership: { projectNamespace: "proj_us", taskCreatedAtMs: Date.parse("2019-01-01T00:00:00Z") },
    });

    expect(result).toBeNull();
  });

  it("does not let a refused candidate end the search for a real one", async () => {
    const repo = setupRepo();
    // Newest first in `git log` order: the refused commit is what the grep hits first.
    const foreign = commitDated(repo, "foreign.txt", "fix(RUFU-391): another board\n\nFusion-Task-Id: RUFU-391\nFusion-Project-Id: proj_other", "2020-06-02T00:00:00Z");
    const owned = commitDated(repo, "owned.txt", "fix(RUFU-391): our own landing\n\nFusion-Task-Id: RUFU-391\nFusion-Project-Id: proj_us", "2020-06-01T00:00:00Z");
    expect(foreign).not.toBe(owned);

    const result = await findAlreadyMergedTaskCommit({
      taskId: "RUFU-391", repoDir: repo, baseBranch: "main",
      ownership: { projectNamespace: "proj_us", taskCreatedAtMs: Date.parse("2019-01-01T00:00:00Z") },
    });

    expect(result?.sha).toBe(owned);
  });

  it("credits a card's own commit when the project matches and the card predates it", async () => {
    const repo = setupRepo();
    const sha = commitDated(repo, "ours.txt", "fix(RUFU-391): ours\n\nFusion-Task-Id: RUFU-391\nFusion-Project-Id: proj_us", "2020-06-01T00:00:00Z");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "RUFU-391", repoDir: repo, baseBranch: "main",
      ownership: { projectNamespace: "proj_us", taskCreatedAtMs: Date.parse("2019-01-01T00:00:00Z") },
    });

    expect(result?.sha).toBe(sha);
  });

  it("still credits legacy commits that carry no project identity", async () => {
    const repo = setupRepo();
    const sha = commitDated(repo, "legacy.txt", "fix(RUFU-391): pre-trailer history\n\nFusion-Task-Id: RUFU-391", "2020-06-01T00:00:00Z");

    const result = await findAlreadyMergedTaskCommit({
      taskId: "RUFU-391", repoDir: repo, baseBranch: "main",
      ownership: { projectNamespace: "proj_us", taskCreatedAtMs: Date.parse("2019-01-01T00:00:00Z") },
    });

    expect(result?.sha).toBe(sha);
  });
});
