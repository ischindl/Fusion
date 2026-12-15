import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync, execFileSync } from "node:child_process";
import { commitOrAmendMergeWithFixes, filterStagedGitignoredPaths } from "../merger.js";
import { mergerLog } from "../logger.js";
import { DEFAULT_SETTINGS } from "@fusion/core";

function git(dir: string, cmd: string): string {
  return execSync(cmd, { cwd: dir, stdio: "pipe" }).toString().trim();
}

function initRepo(dir: string, ignoreContent = ".fusion/\nnode_modules/\n"): void {
  git(dir, "git init -b main");
  git(dir, 'git config user.email "test@example.com"');
  git(dir, 'git config user.name "Test"');
  writeFileSync(join(dir, ".gitignore"), ignoreContent);
  writeFileSync(join(dir, "README.md"), "seed\n");
  git(dir, "git add .gitignore README.md");
  git(dir, 'git commit -m "chore: init"');
}

const created = new Set<string>();
afterEach(() => {
  try {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.clear();
  } finally {
    vi.restoreAllMocks();
  }
});

function mkRepo(ignoreContent?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "fusion-test-gitignored-"));
  created.add(dir);
  initRepo(dir, ignoreContent);
  return dir;
}

/*
 * FNXC:GitignoreGuard 2026-12-13-21:50:
 * These cases pin both halves of the RUFU-1179 invariant: a staged path that exists in HEAD is never
 * dropped by the gitignore guard even when it matches an ignore rule, while a newly force-added ignored
 * path is still dropped. A plain `git add` on a tracked path is enough (no -f needed for a tracked file),
 * but the FIRST commit of an ignore-matching path requires `git add -f` because it is untracked-and-ignored.
 */
function commitSnapBaseline(dir: string): void {
  writeFileSync(join(dir, "baseline.snap"), "old baseline\n");
  git(dir, "git add -f -- baseline.snap");
  git(dir, 'git commit -m "chore: tracked baseline"');
}

describe("filterStagedGitignoredPaths tracked-path protection", () => {
  it("keeps a staged modification to a tracked path that matches an ignore rule", async () => {
    const dir = mkRepo("*.snap\n");
    commitSnapBaseline(dir);
    const warnSpy = vi.spyOn(mergerLog, "warn").mockImplementation(() => undefined);

    writeFileSync(join(dir, "baseline.snap"), "new baseline\n");
    git(dir, "git add baseline.snap");

    const result = await filterStagedGitignoredPaths(dir, "RUFU-1179");
    expect(result).toEqual({ unstaged: [], remainingStaged: 1 });
    expect(git(dir, "git diff --cached --name-only").trim()).toBe("baseline.snap");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('keeping tracked path "baseline.snap"'));
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('refusing to stage gitignored path "baseline.snap"'));
  });

  it("still unstages a newly force-added ignored path", async () => {
    const dir = mkRepo("*.snap\n");
    commitSnapBaseline(dir);

    writeFileSync(join(dir, "added.snap"), "new\n");
    git(dir, "git add -f -- added.snap");

    const result = await filterStagedGitignoredPaths(dir, "RUFU-1179");
    expect(result.unstaged).toEqual(["added.snap"]);
    expect(result.remainingStaged).toBe(0);
  });

  it("keeps a staged deletion of a tracked path that matches an ignore rule", async () => {
    const dir = mkRepo("*.snap\n");
    commitSnapBaseline(dir);
    const warnSpy = vi.spyOn(mergerLog, "warn").mockImplementation(() => undefined);

    git(dir, "git rm -- baseline.snap");

    const result = await filterStagedGitignoredPaths(dir, "RUFU-1179");
    expect(result).toEqual({ unstaged: [], remainingStaged: 1 });
    // The deletion is still staged: baseline.snap is gone from the worktree but the staged tree records it.
    expect(git(dir, "git diff --cached --name-only").trim()).toBe("baseline.snap");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('keeping tracked path "baseline.snap"'));
  });

  it("mixed index: drops the force-added path and keeps the tracked modification", async () => {
    const dir = mkRepo("*.snap\n");
    commitSnapBaseline(dir);
    vi.spyOn(mergerLog, "warn").mockImplementation(() => undefined);

    writeFileSync(join(dir, "baseline.snap"), "new baseline\n");
    git(dir, "git add baseline.snap");
    writeFileSync(join(dir, "added.snap"), "new\n");
    git(dir, "git add -f -- added.snap");

    const result = await filterStagedGitignoredPaths(dir, "RUFU-1179");
    expect(result.unstaged).toEqual(["added.snap"]);
    expect(result.remainingStaged).toBe(1);
    expect(git(dir, "git diff --cached --name-only").trim()).toBe("baseline.snap");
  });

  it("keeps a tracked ignored-pattern modification in the squash commit", async () => {
    const dir = mkRepo("*.snap\n");
    commitSnapBaseline(dir);
    const preAttemptHeadSha = git(dir, "git rev-parse HEAD");

    git(dir, "git checkout -b feat/snap-update");
    writeFileSync(join(dir, "baseline.snap"), "new baseline\n");
    git(dir, "git add baseline.snap");
    git(dir, 'git commit -m "feat: update baseline"');
    git(dir, "git checkout main");
    git(dir, "git merge --squash feat/snap-update");

    const result = await commitOrAmendMergeWithFixes(
      dir,
      "RUFU-1179",
      "feat/snap-update",
      "feat(RUFU-1179): test",
      true,
      preAttemptHeadSha,
      "",
      "1 file changed",
      { ...DEFAULT_SETTINGS, mergeIntegrationWorktree: "cwd-main" as const, commitAuthorEnabled: false },
      undefined,
      null,
      null,
      null,
      new Set(),
    );

    expect(result).toEqual({ ok: true, reason: "committed" });
    expect(git(dir, "git show --name-only HEAD")).toContain("baseline.snap");
    expect(git(dir, "git show HEAD -- baseline.snap")).toContain("new baseline");
  });
});

describe("repo .gitignore snapshot-baseline negation (AC2)", () => {
  it("does not report the committed engine snapshot baseline as an ignore-rule match", () => {
    // vitest chdirs per worker, so the repo root is derived from this file's own location.
    const repoRoot = resolve(__dirname, "../../../..");
    const baselinePath = "packages/engine/src/__tests__/__snapshots__/agent-heartbeat-procedures.test.ts.snap";

    // The guard's exact invocation form: WITHOUT -v, ignored paths are listed; a path negated by a later
    // rule is not ignored and check-ignore exits 1 with empty stdout. With -v git would print the matching
    // negation rule itself (prefixed !), which is a decision line, not an ignored path.
    let ignored: { status: number | null; stdout: string } = { status: null, stdout: "" };
    try {
      const stdout = execFileSync("git", ["check-ignore", "--no-index", "--", baselinePath], { cwd: repoRoot, stdio: "pipe" }).toString();
      ignored = { status: 0, stdout };
    } catch (err) {
      const e = err as { status?: number | null; stdout?: Buffer };
      ignored = { status: e.status ?? null, stdout: (e.stdout ?? Buffer.from("")).toString() };
    }
    expect(ignored.status).toBe(1);
    expect(ignored.stdout.trim()).toBe("");
    expect(git(repoRoot, `git ls-files --error-unmatch -- ${baselinePath}`).trim()).toBe(baselinePath);

    // A .snap OUTSIDE the negated directory must still be reported, so the negation stayed scoped (D1).
    const otherSnap = "some/other/x.snap";
    expect(execFileSync("git", ["check-ignore", "--no-index", "--", otherSnap], { cwd: repoRoot, stdio: "pipe" }).toString().trim()).toBe(otherSnap);
  });
});

/*
 * FNXC:RepoScratchHygiene 2026-12-14-03:15 (RUFU-1159):
 * Hazard-seam witness for the root scratch rules this card added. The pre-RUFU-1179 shape was silent
 * content loss: a tracked file later matched by an ignore rule had its staged modification unstaged by
 * `filterStagedGitignoredPaths` (check-ignore --no-index cannot see the tracked/untracked difference).
 * The landed guard protects tracked paths, so this case asserts the protection at THIS card's rule
 * shape (root-anchored /.up.patch and /artifacts/): a tracked file's staged modification is kept, while
 * a NEWLY force-added ignored scratch path is still dropped. It exists so the repository-level
 * "no rule matches a tracked path beyond the recorded baseline" assertion in
 * packages/cli/src/__tests__/root-scratch-hygiene.test.ts has a behavioral counterpart at the real seam.
 */
describe("filterStagedGitignoredPaths root scratch hazard seam (RUFU-1159)", () => {
  it("keeps a tracked file matched by a root-anchored rule and drops newly force-added scratch", async () => {
    const dir = mkRepo("/.up.patch\n/artifacts/\n");
    // First commit of an ignore-matching path requires -f (untracked-and-ignored at first add).
    writeFileSync(join(dir, ".up.patch"), "stale patch\n");
    git(dir, "git add -f -- .up.patch");
    git(dir, 'git commit -m "chore: tracked sync patch"');
    const warnSpy = vi.spyOn(mergerLog, "warn").mockImplementation(() => undefined);

    // The hazard shape: the tracked file is later matched by an ignore rule and its change is staged.
    writeFileSync(join(dir, ".up.patch"), "updated patch\n");
    git(dir, "git add .up.patch");
    // A NEW ignored scratch path force-added in the same index must still be dropped.
    mkdirSync(join(dir, "artifacts", "FN-1"), { recursive: true });
    writeFileSync(join(dir, "artifacts", "FN-1", "shot.png"), "png\n");
    git(dir, "git add -f -- artifacts/FN-1/shot.png");

    const result = await filterStagedGitignoredPaths(dir, "RUFU-1159");
    expect(result.unstaged).toEqual(["artifacts/FN-1/shot.png"]);
    expect(result.remainingStaged).toBe(1);
    expect(git(dir, "git diff --cached --name-only").trim()).toBe(".up.patch");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('keeping tracked path ".up.patch"'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('refusing to stage gitignored path "artifacts/FN-1/shot.png"'));
  });
});

describe("filterStagedGitignoredPaths", () => {
  it("unstages forced .fusion task artifacts", async () => {
    const dir = mkRepo();
    mkdirSync(join(dir, ".fusion/tasks/FN-1"), { recursive: true });
    writeFileSync(join(dir, ".fusion/tasks/FN-1/note.md"), "note\n");
    git(dir, "git add -f -- .fusion/tasks/FN-1/note.md");

    const result = await filterStagedGitignoredPaths(dir, "FN-4309");
    expect(result).toEqual({ unstaged: [".fusion/tasks/FN-1/note.md"], remainingStaged: 0 });
  });

  it("unstages gitignored paths including spaces and keeps clean paths staged", async () => {
    const dir = mkRepo();
    const warnSpy = vi.spyOn(mergerLog, "warn").mockImplementation(() => undefined);

    mkdirSync(join(dir, ".fusion/tasks/FN-1"), { recursive: true });
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, ".fusion/tasks/FN-1/a b.md"), "note\n");
    writeFileSync(join(dir, "node_modules/foo.js"), "module.exports = 1;\n");
    writeFileSync(join(dir, "kept.txt"), "keep\n");

    git(dir, 'git add -f -- ".fusion/tasks/FN-1/a b.md" node_modules/foo.js kept.txt');

    const result = await filterStagedGitignoredPaths(dir, "FN-4309");
    expect(result.unstaged.sort()).toEqual([".fusion/tasks/FN-1/a b.md", "node_modules/foo.js"]);
    expect(result.remainingStaged).toBe(1);
    expect(git(dir, "git diff --cached --name-only").trim()).toBe("kept.txt");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('refusing to stage gitignored path ".fusion/tasks/FN-1/a b.md"'));

    const second = await filterStagedGitignoredPaths(dir, "FN-4309");
    expect(second).toEqual({ unstaged: [], remainingStaged: 1 });
  });

  it("returns empty result with empty index", async () => {
    const dir = mkRepo();
    await expect(filterStagedGitignoredPaths(dir, "FN-4309")).resolves.toEqual({ unstaged: [], remainingStaged: 0 });
  });
});

describe("commitOrAmendMergeWithFixes gitignored guard", () => {
  it("strips already-committed .fusion path from squash and returns no-content when all staged files are ignored", async () => {
    const dir = mkRepo();
    const preAttemptHeadSha = git(dir, "git rev-parse HEAD");

    git(dir, "git checkout -b feat/ignored");
    mkdirSync(join(dir, ".fusion/tasks/FN-X"), { recursive: true });
    writeFileSync(join(dir, ".fusion/tasks/FN-X/findings.md"), "findings\n");
    git(dir, 'git add -f -- .fusion/tasks/FN-X/findings.md');
    git(dir, 'git commit -m "feat: ignored artifact"');
    git(dir, "git checkout main");
    git(dir, "git merge --squash feat/ignored");

    const result = await commitOrAmendMergeWithFixes(
      dir,
      "FN-4309",
      "feat/ignored",
      "feat(FN-4309): test",
      true,
      preAttemptHeadSha,
      "",
      undefined,
      { ...DEFAULT_SETTINGS,
      mergeIntegrationWorktree: "cwd-main" as const, commitAuthorEnabled: false },
      undefined,
      null,
      null,
      null,
      new Set(),
    );

    expect(result).toEqual({ ok: false, reason: "fix-produced-no-content" });
    expect(git(dir, "git diff --cached --name-only").trim()).toBe("");
  });

  it("preserves aiBody in finalize commit message", async () => {
    const dir = mkRepo();
    const preAttemptHeadSha = git(dir, "git rev-parse HEAD");

    git(dir, "git checkout -b feat/body");
    writeFileSync(join(dir, "feature.txt"), "hello\n");
    git(dir, "git add feature.txt");
    git(dir, 'git commit -m "feat: add feature file"');
    git(dir, "git checkout main");
    git(dir, "git merge --squash feat/body");

    const result = await commitOrAmendMergeWithFixes(
      dir,
      "FN-4309",
      "feat/body",
      "- feat: add feature file",
      true,
      preAttemptHeadSha,
      "",
      "1 file changed",
      { ...DEFAULT_SETTINGS, mergeIntegrationWorktree: "cwd-main" as const, commitAuthorEnabled: false },
      undefined,
      "Narrative line.",
      "- kept bullet one\n- kept bullet two",
      "preserve body",
      new Set(),
    );

    expect(result).toEqual({ ok: true, reason: "committed" });
    const fullMessage = git(dir, "git log -1 --pretty=%B");
    expect(fullMessage).toContain("Narrative line.");
    expect(fullMessage).toContain("- kept bullet one");
    expect(fullMessage).toContain("- kept bullet two");
  });
});
