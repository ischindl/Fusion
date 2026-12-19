/*
FNXC:CommitOwnership 2026-12-19-07:23 (RUFU-1113):
Real-git proof of the RUFU-394 review follow-up: the merger's finalize no-content recovery used to
credit a card as "already landed on main" from a task-id trailer match alone, without the birth-order
axis the caller already holds. These tests pin the pass-through into detectAlreadyLandedOnMain (the
entry point the existing detector tests never exercise), the new onOwnershipRefusal reporter, and the
arm itself through the exported commitOrAmendMergeWithFixes. Unknown facts skip, never refuse: the
credited control cases document that contract as tests instead of leaving it silent.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { execSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_SETTINGS, type TaskStore } from "@fusion/core";
import { detectAlreadyLandedOnMain } from "../merge/already-merged-detector.js";
import { commitOrAmendMergeWithFixes } from "../merger.js";
import { mergerLog } from "../logger.js";
import type { RunAuditor } from "../util/run-audit.js";

const hasGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0;
const describeIfGit = hasGit ? describe : describe.skip;

function git(repo: string, command: string): string {
  return execSync(command, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

/* Same committer-date pattern as already-merged-detector.real-git.test.ts: GIT_AUTHOR_DATE and
 * GIT_COMMITTER_DATE set together, so the anachronism axis reads the committer epoch. */
function commitDated(repo: string, name: string, messageArgs: string, committerDate: string): string {
  writeFileSync(path.join(repo, name), `${name}\n`, "utf-8");
  git(repo, `git add ${name}`);
  execSync(`git commit -m "${messageArgs}"`, {
    cwd: repo,
    encoding: "utf-8",
    env: { ...process.env, GIT_AUTHOR_DATE: committerDate, GIT_COMMITTER_DATE: committerDate },
    stdio: ["pipe", "pipe", "pipe"],
  });
  return git(repo, "git rev-parse HEAD");
}

describeIfGit("detectAlreadyLandedOnMain ownership pass-through (real git)", () => {
  const repos: string[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  function setupRepo(): string {
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-rufu1113-det-"));
    repos.push(repo);
    git(repo, "git init -b main");
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "Test"');
    git(repo, "git commit --allow-empty -m 'init'");
    return repo;
  }

  it("refuses a task-trailer commit stamped before its card was created, and credits it when the birth axis is unknown", async () => {
    const repo = setupRepo();
    const createdAt = new Date().toISOString();
    commitDated(repo, "anachronistic.txt", "feat: old work\n\nFusion-Task-Id: RUFU-9101", "2020-01-01T00:00:00Z");

    const refused = await detectAlreadyLandedOnMain({
      rootDir: repo,
      taskId: "RUFU-9101",
      baseBranch: "main",
      ownership: { taskCreatedAtMs: Date.parse(createdAt) },
    });
    expect(refused).toBeNull();

    // Unknown means skip, never refuse: no ownership at all, and an explicit null birth time,
    // both credit the very same commit.
    const withoutOwnership = await detectAlreadyLandedOnMain({
      rootDir: repo,
      taskId: "RUFU-9101",
      baseBranch: "main",
    });
    expect(withoutOwnership).not.toBeNull();
    const withNullBirth = await detectAlreadyLandedOnMain({
      rootDir: repo,
      taskId: "RUFU-9101",
      baseBranch: "main",
      ownership: { taskCreatedAtMs: null },
    });
    expect(withNullBirth).not.toBeNull();
  });

  it("refuses a commit declaring another project through the same entry point, and skips when the namespace is unknown", async () => {
    const repo = setupRepo();
    const sha = commitDated(
      repo,
      "foreign.txt",
      "feat: other board\n\nFusion-Task-Id: RUFU-9102\nFusion-Project-Id: proj_other",
      "2020-06-01T00:00:00Z",
    );

    const refused = await detectAlreadyLandedOnMain({
      rootDir: repo,
      taskId: "RUFU-9102",
      baseBranch: "main",
      ownership: { projectNamespace: "proj_us", taskCreatedAtMs: Date.parse("2019-01-01T00:00:00Z") },
    });
    expect(refused).toBeNull();

    // No projectNamespace in the context: the project check is skipped and the commit is credited.
    const credited = await detectAlreadyLandedOnMain({
      rootDir: repo,
      taskId: "RUFU-9102",
      baseBranch: "main",
      ownership: { taskCreatedAtMs: Date.parse("2019-01-01T00:00:00Z") },
    });
    expect(credited?.sha).toBe(sha);
  });

  it("reports the refusal reason and sha through onOwnershipRefusal, and a throwing reporter cannot change the outcome", async () => {
    const repo = setupRepo();
    const createdAt = new Date().toISOString();
    const sha = commitDated(repo, "anachronistic.txt", "feat: old work\n\nFusion-Task-Id: RUFU-9103", "2020-01-01T00:00:00Z");

    const refusals: { reason: string; sha: string }[] = [];
    const refused = await detectAlreadyLandedOnMain({
      rootDir: repo,
      taskId: "RUFU-9103",
      baseBranch: "main",
      ownership: { taskCreatedAtMs: Date.parse(createdAt) },
      onOwnershipRefusal: (reason, refusedSha) => {
        refusals.push({ reason, sha: refusedSha });
      },
    });
    expect(refused).toBeNull();
    expect(refusals).toEqual([{ reason: "anachronistic", sha }]);

    // The reporter is best-effort telemetry: a throw is swallowed and the null outcome stands.
    const refusedWithThrowingReporter = await detectAlreadyLandedOnMain({
      rootDir: repo,
      taskId: "RUFU-9103",
      baseBranch: "main",
      ownership: { taskCreatedAtMs: Date.parse(createdAt) },
      onOwnershipRefusal: () => {
        throw new Error("reporter boom");
      },
    });
    expect(refusedWithThrowingReporter).toBeNull();
  });
});

describeIfGit("finalize no-content arm ownership axes (real git)", () => {
  const repos: string[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) {
      rmSync(repo, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  function mkRepo(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "fn-rufu1113-arm-"));
    repos.push(dir);
    git(dir, "git init -b main");
    git(dir, 'git config user.email "test@example.com"');
    git(dir, 'git config user.name "Test"');
    writeFileSync(path.join(dir, ".gitignore"), ".fusion/\nnode_modules/\n");
    writeFileSync(path.join(dir, "README.md"), "seed\n");
    git(dir, "git add .gitignore README.md");
    git(dir, 'git commit -m "chore: init"');
    return dir;
  }

  /*
  Fixture shape (Symptom Verification): main carries an anachronistic commit stamped 2020-01-01
  whose body names the task id, followed by a LATER commit without any trailer so HEAD does not
  short-circuit on head-task-trailer. The task branch's only change is a force-added gitignored
  artifact, so after filterStagedGitignoredPaths the squash stages zero surviving paths and the
  no-content arm is entered with currentHead === preAttemptHeadSha. The branch is NOT the canonical
  fusion/<id> name, so only the trailer fast path can credit this fixture — exactly the path the
  hole lived on.
  */
  function buildNoContentFixture(taskId: string): {
    dir: string;
    preAttemptHeadSha: string;
    anachronisticSha: string;
    branch: string;
  } {
    const dir = mkRepo();
    const anachronisticSha = commitDated(
      dir,
      "anachronistic.txt",
      `feat: old work\n\nFusion-Task-Id: ${taskId}`,
      "2020-01-01T00:00:00Z",
    );
    // HEAD commit WITHOUT the trailer: headCarriesTaskIdTrailer must stay false.
    writeFileSync(path.join(dir, "later.txt"), "later\n");
    git(dir, "git add later.txt");
    git(dir, 'git commit -m "chore: later work"');
    const preAttemptHeadSha = git(dir, "git rev-parse HEAD");

    const branch = `feat/ignored-${taskId}`;
    git(dir, `git checkout -b ${branch}`);
    mkdirSync(path.join(dir, ".fusion/tasks/scratch"), { recursive: true });
    writeFileSync(path.join(dir, ".fusion/tasks/scratch/note.md"), "note\n");
    git(dir, "git add -f -- .fusion/tasks/scratch/note.md");
    git(dir, 'git commit -m "feat: ignored artifact"');
    git(dir, "git checkout main");
    git(dir, `git merge --squash ${branch}`);
    return { dir, preAttemptHeadSha, anachronisticSha, branch };
  }

  function fakeStore(taskId: string, createdAt: string | null): TaskStore {
    return {
      getTask: async () => (createdAt ? { id: taskId, createdAt } : { id: taskId }),
      getProjectId: () => "proj_us",
      logEntry: async () => undefined,
      emit: () => undefined,
    } as unknown as TaskStore;
  }

  function recordingAuditor(rows: { type?: string }[]): RunAuditor {
    return {
      database: async (input: { type?: string }) => {
        rows.push(input);
      },
      git: async () => undefined,
      filesystem: async () => undefined,
      sandbox: async () => undefined,
    } as unknown as RunAuditor;
  }

  function finalizeNoContent(
    dir: string,
    taskId: string,
    branch: string,
    preAttemptHeadSha: string,
    store: TaskStore,
    auditor: RunAuditor,
  ) {
    return commitOrAmendMergeWithFixes(
      dir,
      taskId,
      branch,
      `feat(${taskId}): test`,
      true,
      preAttemptHeadSha,
      "",
      undefined,
      { ...DEFAULT_SETTINGS, mergeIntegrationWorktree: "cwd-main" as const, commitAuthorEnabled: false },
      undefined,
      null,
      null,
      null,
      new Set(),
      store,
      auditor,
    );
  }

  it("refuses an anachronistic trailer commit: no delivery credited, no audit row, reason logged", async () => {
    const taskId = "RUFU-9104";
    const { dir, preAttemptHeadSha, anachronisticSha, branch } = buildNoContentFixture(taskId);
    const createdAt = new Date().toISOString();
    const rows: { type?: string }[] = [];
    const warnSpy = vi.spyOn(mergerLog, "warn").mockImplementation(() => undefined);

    const result = await finalizeNoContent(dir, taskId, branch, preAttemptHeadSha, fakeStore(taskId, createdAt), recordingAuditor(rows));

    expect(result).toEqual({ ok: false, reason: "fix-produced-no-content" });
    expect(rows.filter((row) => row.type === "task:auto-recover-finalize-already-on-main")).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("anachronistic"));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(anachronisticSha));
  });

  it("credits the same commit when the card's birth time is unknown (unknown means skip)", async () => {
    const taskId = "RUFU-9105";
    const { dir, preAttemptHeadSha, anachronisticSha, branch } = buildNoContentFixture(taskId);
    const rows: { type?: string }[] = [];
    vi.spyOn(mergerLog, "warn").mockImplementation(() => undefined);

    const result = await finalizeNoContent(dir, taskId, branch, preAttemptHeadSha, fakeStore(taskId, null), recordingAuditor(rows));

    expect(result).toEqual({
      ok: true,
      reason: "branch-already-merged-on-main",
      mergeSha: anachronisticSha,
      strategy: "trailer",
    });
    expect(rows.filter((row) => row.type === "task:auto-recover-finalize-already-on-main")).toHaveLength(1);
  });
});
