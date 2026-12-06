import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  addWorkspaceRepo,
  applyWorkspaceModeToggle,
  loadWorkspaceConfig,
  saveWorkspaceConfig,
  WorkspaceRepoValidationError,
} from "../git/git-repository.js";
import * as gitRepository from "../git/git-repository.js";

/*
FNXC:Workspace 2026-12-05-11:57 (RUFU-528):
Symptom evidence for the invariant "a workspace root is not itself a Git repository"
(docs/workspaces.md). The literals below are deliberately spelled out instead of imported from
the shipped constants so this file fails as a clean assertion (not a module-load error) on a tree
where the refusal does not exist yet, and so a later edit that renames the reason code or rewords
the operator sentence has to touch this contract on purpose.
*/
const REASON = "root-is-git-repository";
const REFUSAL =
  'Workspace mode requires a project root that is not itself a Git repository: a workspace is a plain parent directory whose direct children are independent Git repositories. Move the project root up to that parent directory (or remove the root\'s stray ".git"), then add the members again. See docs/workspaces.md.';

const exec = promisify(execFile);
const roots: string[] = [];
const temp = (): string => {
  const path = mkdtempSync(join(tmpdir(), "fusion-workspace-root-shape-"));
  roots.push(path);
  return path;
};

/** A real, committed child repository, matching the shape the other workspace fixtures build. */
async function childRepo(root: string, name: string): Promise<void> {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  await exec("git", ["init", "-b", "main"], { cwd });
  await exec("git", ["config", "user.email", "test@example.com"], { cwd });
  await exec("git", ["config", "user.name", "Test"], { cwd });
  writeFileSync(join(cwd, "README.md"), name);
  await exec("git", ["add", "."], { cwd });
  await exec("git", ["commit", "-m", "init"], { cwd });
}

/** Turn the workspace root ITSELF into a Git work tree with one commit on `main`. */
async function gitRoot(root: string): Promise<void> {
  await exec("git", ["init", "-b", "main"], { cwd: root });
  await exec("git", ["config", "user.email", "test@example.com"], { cwd: root });
  await exec("git", ["config", "user.name", "Test"], { cwd: root });
  writeFileSync(join(root, "README.md"), "root");
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["commit", "-m", "root"], { cwd: root });
}

const workspacePath = (root: string) => join(root, ".fusion", "workspace.json");
const configPath = (root: string) => join(root, ".fusion", "config.json");
const configMode = (root: string) =>
  JSON.parse(readFileSync(configPath(root), "utf8")).settings.workspaceMode;

afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

describe("workspace root shape invariant (RUFU-528)", () => {
  it("(i) enables workspace mode on a plain parent directory whose children are repositories", async () => {
    const root = temp();
    await childRepo(root, "api");
    await childRepo(root, "web");

    const result = await applyWorkspaceModeToggle(root, true);

    expect(result).toMatchObject({ enabled: true, repos: ["api", "web"] });
    expect(result.failureReason).toBeUndefined();
    expect((await loadWorkspaceConfig(root))?.repos).toEqual(["api", "web"]);
    expect(configMode(root)).toBe(true);
  });

  it("(ii) refuses a Git-rooted workspace at both writers and writes nothing", async () => {
    const root = temp();
    await gitRoot(root);
    await childRepo(root, "lager-2026");
    await childRepo(root, "lager-manager");

    const toggle = await applyWorkspaceModeToggle(root, true);

    expect(toggle).toMatchObject({ enabled: false, repos: [] });
    expect(toggle.failureReason).toBe(REASON);
    expect(existsSync(workspacePath(root))).toBe(false);
    expect(existsSync(configPath(root))).toBe(false);

    // The shape a pre-invariant registration saved: members on disk under a Git root. Growing it
    // is what the membership writer must refuse, with the shared operator sentence.
    await saveWorkspaceConfig(root, { repos: ["lager-manager"] });
    const before = readFileSync(workspacePath(root), "utf8");
    await expect(addWorkspaceRepo(root, "lager-2026")).rejects.toMatchObject<Partial<WorkspaceRepoValidationError>>({
      reason: REASON,
      message: REFUSAL,
    });
    expect(readFileSync(workspacePath(root), "utf8")).toBe(before);
  });

  it("(ii-b) refuses growing membership even when the member is already listed", async () => {
    const root = temp();
    await gitRoot(root);
    await childRepo(root, "api");
    // A hand-repaired or previously-saved membership list may not be re-confirmed by a write.
    await saveWorkspaceConfig(root, { repos: ["api"] });
    const before = readFileSync(workspacePath(root), "utf8");

    await expect(addWorkspaceRepo(root, "api")).rejects.toMatchObject<Partial<WorkspaceRepoValidationError>>({
      reason: REASON,
      message: REFUSAL,
    });
    expect(readFileSync(workspacePath(root), "utf8")).toBe(before);
  });

  it("(iii) refuses a superproject-shaped root and decides it without reading .gitmodules", async () => {
    const root = temp();
    await childRepo(root, "lager-2026");
    await gitRoot(root);
    // The declaration reproduces the saneca shape; the refusal must not depend on parsing it.
    writeFileSync(
      join(root, ".gitmodules"),
      '[submodule "lager-2026"]\n\tpath = lager-2026\n\turl = https://example.invalid/lager-2026\n',
    );
    await exec("git", ["add", ".gitmodules"], { cwd: root });
    await exec("git", ["commit", "-m", "declare submodule"], { cwd: root });

    const declared = await applyWorkspaceModeToggle(root, true);
    expect(declared.failureReason).toBe(REASON);
    expect(existsSync(workspacePath(root))).toBe(false);

    // Same root, no submodule declaration at all: an identical verdict proves the decision is the
    // root's own work-tree ownership, not a metadata read this card forbids.
    const bare = temp();
    await childRepo(bare, "lager-2026");
    await gitRoot(bare);
    const undeclared = await applyWorkspaceModeToggle(bare, true);
    expect(undeclared).toEqual(declared);

    // Structural guard on the probe itself (a code construct, not prose): it must never learn
    // submodules from a declaration file.
    const probe = gitRepository.isWorkspaceRootGitRepository;
    expect(typeof probe).toBe("function");
    expect(probe.toString()).not.toContain("gitmodules");
    await expect(probe(root)).resolves.toBe(true);
  });

  it("(iv) still removes configuration on disable, so an already-saved nonconforming project is not bricked", async () => {
    const root = temp();
    await gitRoot(root);
    await childRepo(root, "api");
    await saveWorkspaceConfig(root, { repos: ["api"] });
    await applyWorkspaceModeToggle(root, false);

    expect(existsSync(workspacePath(root))).toBe(false);
    expect(configMode(root)).toBe(false);
  });

  it("(iv-b) keeps an already-enabled nonconforming project's enable path unchanged", async () => {
    const root = temp();
    await gitRoot(root);
    await childRepo(root, "api");
    await saveWorkspaceConfig(root, { repos: ["api"] });
    const before = readFileSync(workspacePath(root), "utf8");

    const result = await applyWorkspaceModeToggle(root, true);

    // The refusal exists to stop the shape being CREATED; a persisted config keeps reconciling
    // exactly as before, because refusing there would take the board down instead of naming the shape.
    expect(result).toMatchObject({ enabled: true, repos: ["api"] });
    expect(result.failureReason).toBeUndefined();
    expect(readFileSync(workspacePath(root), "utf8")).toBe(before);
  });

  it("(v) leaves the existing reason codes in charge where they apply", async () => {
    const empty = temp();
    const emptyResult = await applyWorkspaceModeToggle(empty, true);
    expect(emptyResult).toMatchObject({ enabled: false, repos: [], failureReason: "no-sub-repositories" });
    expect(existsSync(workspacePath(empty))).toBe(false);

    // On a nonconforming root, an argument-shape reason still reports the caller's own mistake.
    const root = temp();
    await gitRoot(root);
    await expect(addWorkspaceRepo(root, "../escape")).rejects.toMatchObject<Partial<WorkspaceRepoValidationError>>({
      reason: "invalid-path",
    });
    // A git root that never configured a workspace keeps its pre-existing answer, not the new one.
    await childRepo(root, "lager-2026");
    await expect(addWorkspaceRepo(root, "lager-2026")).rejects.toMatchObject<Partial<WorkspaceRepoValidationError>>({
      reason: "not-a-workspace",
    });
  });

  it("shares one reason code and one operator sentence across the exported surface", async () => {
    expect(gitRepository.WORKSPACE_ROOT_GIT_REPOSITORY_REASON).toBe(REASON);
    expect(gitRepository.WORKSPACE_ROOT_GIT_REPOSITORY_REFUSAL).toBe(REFUSAL);
    // The sentence is the operator's only explanation at write time, so both halves are contract.
    expect(REFUSAL).toMatch(/plain parent directory/);
    expect(REFUSAL).toMatch(/Move the project root/);
    expect(REFUSAL).toContain("docs/workspaces.md");
  });
});
