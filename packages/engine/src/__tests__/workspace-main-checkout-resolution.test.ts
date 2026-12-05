/*
 * FNXC:WorkspaceFinalization 2026-12-04-05:20 (RUFU-653):
 * Where a workspace member's main checkout lives is RESOLVED, never assumed from `<root>/<member>`,
 * because proving a landing must not depend on where the checkout physically lives. RUFU-390 measured
 * the counter-case: the configured member directory can resolve to the workspace ROOT repository (git
 * walks up from `<root>/<member>`), and acquisition legitimately repoints the member at the registered
 * worktree already holding `fusion/<id>` instead of creating a second worktree of the same branch. The
 * join is then not where the member's work lives at all, and a guard measuring the join measures a
 * directory that owns no repository (RUFU-425: git answers for the ENCLOSING checkout, so every read
 * "succeeds" and describes the wrong repository).
 *
 * These are real-git cases because every claim here is about what git registers.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Settings } from "@fusion/core";
import { resolveWorkspaceMainCheckout } from "../worktree/workspace-main-checkout-resolution.js";
import { createWorkspaceFixture, hasGit, type WorkspaceFixture } from "./_workspace-fixture.js";

const describeIfGit = hasGit ? describe : describe.skip;
const settings = {} as Settings;

describeIfGit("resolveWorkspaceMainCheckout (RUFU-653)", () => {
  let fixture: WorkspaceFixture;

  afterEach(() => {
    fixture?.cleanup();
  });

  it("keeps measuring a member that is its own repository at the configured join", async () => {
    fixture = await createWorkspaceFixture(["lager-2026"]);
    const acquired = fixture.createLinkedTaskWorktree("lager-2026", "fusion/RUFU-653");

    const resolution = await resolveWorkspaceMainCheckout({
      rootDir: fixture.rootDir,
      repo: "lager-2026",
      entry: { worktreePath: acquired.worktreePath },
      settings,
      excludedPaths: [acquired.worktreePath],
    });

    expect(resolution).toEqual({ checkout: fixture.repoPath("lager-2026"), source: "workspace-root-join" });
  });

  it("resolves a root-member-reused member to that repository's registered main checkout (RUFU-390)", async () => {
    // A workspace whose ROOT is itself a repository, with a member directory that owns no repository:
    // `git rev-parse --show-toplevel` at `<root>/lager-2026` walks up and answers `<root>`.
    fixture = await createWorkspaceFixture([]);
    const rootDir = fixture.rootDir;
    fixture.git(".", "git init -q");
    fixture.git(".", "git config user.email test@example.com && git config user.name Test");
    writeFileSync(path.join(rootDir, "root-file.ts"), "export const root = true;\n");
    fixture.git(".", "git add root-file.ts && git commit -qm 'chore: root baseline'");
    const memberDir = path.join(rootDir, "lager-2026");
    mkdirSync(memberDir, { recursive: true });
    writeFileSync(path.join(memberDir, "notes.md"), "# member that is not a repository\n");

    // RUFU-390's repointing: acquisition reused the registered worktree already holding the branch.
    const reusedWorktree = path.join(rootDir, ".fusion", "worktrees", "RUFU-653", "lager-2026");
    fixture.git(".", `git worktree add -q -b fusion/RUFU-653 ${reusedWorktree} HEAD`);

    const resolution = await resolveWorkspaceMainCheckout({
      rootDir,
      repo: "lager-2026",
      entry: { worktreePath: reusedWorktree },
      settings,
      excludedPaths: [reusedWorktree],
    });

    expect(resolution.source).toBe("git-registration");
    // The registered main checkout of the root repository — not the member directory, and not the card's
    // own reused worktree, which is what a name-prefix match would have handed back.
    expect(resolution.checkout).toBe(rootDir);
    expect(resolution.measuredAsRootRepository).toBe(true);
    expect(resolution.checkout).not.toBe(reusedWorktree);
    expect(resolution.checkout).not.toBe(memberDir);
  });

  it("never substitutes a linked worktree for a main checkout it cannot prove", async () => {
    fixture = await createWorkspaceFixture([]);
    const rootDir = fixture.rootDir;
    fixture.git(".", "git init -q");
    fixture.git(".", "git config user.email test@example.com && git config user.name Test");
    writeFileSync(path.join(rootDir, "root-file.ts"), "export const root = true;\n");
    fixture.git(".", "git add root-file.ts && git commit -qm 'chore: root baseline'");
    mkdirSync(path.join(rootDir, "lager-2026"), { recursive: true });
    const sibling = path.join(rootDir, ".sibling-worktree");
    fixture.git(".", `git worktree add -q -b fusion/RUFU-653 ${sibling} HEAD`);

    // Exclude the real main checkout: a linked worktree's `--git-dir` is `<common>/worktrees/<name>`,
    // never `<common>`, so none of the remaining candidates may be called a main checkout.
    const resolution = await resolveWorkspaceMainCheckout({
      rootDir,
      repo: "lager-2026",
      entry: { worktreePath: sibling },
      settings,
      excludedPaths: [rootDir],
    });

    expect(resolution.checkout).toBe(path.join(rootDir, "lager-2026"));
    expect(resolution.source).toBe("workspace-root-join");
    // The fallback SAYS it is unproven. It is a different fact from "this member has no main checkout",
    // and the guard keeps inspecting the join rather than skipping the member.
    expect(resolution.inventoryUnreadable).toBe(true);
  });

  it("falls back to the join, flagged, when the repository cannot be read at all", async () => {
    fixture = await createWorkspaceFixture([]);
    const rootDir = fixture.rootDir;
    fixture.git(".", "git init -q");
    fixture.git(".", "git config user.email test@example.com && git config user.name Test");
    writeFileSync(path.join(rootDir, "root-file.ts"), "export const root = true;\n");
    fixture.git(".", "git add root-file.ts && git commit -qm 'chore: root baseline'");
    mkdirSync(path.join(rootDir, "lager-2026"), { recursive: true });
    const worktree = path.join(rootDir, ".fusion", "worktrees", "RUFU-653");
    fixture.git(".", `git worktree add -q -b fusion/RUFU-653 ${worktree} HEAD`);
    const memberDir = path.join(rootDir, "lager-2026");
    // The measured production condition (RUFU-357: five lanes of one project had vanished from disk while
    // their cards reported completion): the folders the registration names are gone, so neither the
    // common dir nor the worktree list can be consulted.
    rmSync(rootDir, { recursive: true, force: true });

    const resolution = await resolveWorkspaceMainCheckout({
      rootDir,
      repo: "lager-2026",
      entry: { worktreePath: worktree },
      settings,
      excludedPaths: [worktree],
    });

    // An unreadable repository never becomes "this member has no main checkout": the configured join is
    // returned and says it is unproven, so the guard keeps the member in play instead of skipping it.
    expect(resolution.source).toBe("workspace-root-join");
    expect(resolution.checkout).toBe(memberDir);
    expect(resolution.inventoryUnreadable).toBe(true);
  });
});
