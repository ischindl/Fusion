/*
FNXC:MergeDoorCheckoutFallback 2026-12-15-00:31:
RUFU-1479 — regression guard over the merge door's content-proof fallback.

Measured defect (2026-12-15, rufu board proj_9326d74a133b421a): 9 of 11 in-review cards sat in one
shape — `worktree = NULL` (cleared by worktree-session recovery, branch kept), a recorded code-review
approval WITH `reviewInputFingerprint`, and every merge attempt refused `unprovable-content`. The
mechanism: `probeSingularReviewDiffFingerprint` short-circuits on its first line when `worktreePath` is
falsy, before the RUFU-521 branch-measurement legs run, so the door could never recompute the content
proof and the recorded approval was worthless. No lane re-acquired the checkout first.

The fix: `captureMergeContentDescriptor` measures from the project checkout (`deps.workspaceRootDir`)
when the worktree pointer is gone but the effective branchRef is named. A commit-to-commit
`git diff base..branch` needs neither a dedicated checkout nor the branch checked out anywhere — the
local refs are shared across every worktree of the repository.

The suite pins all three contracts the fix must not violate:
1. the fix itself — a pointer-less card with a resolvable branch yields a real measurement (red before
   the fix: the first line answered `unavailable`);
2. negative-contract preservation — a pointer-less card whose branch does NOT resolve keeps the exact
   pre-fallback answer `unavailable`/`missing-worktree-or-base`, because the zero-commit approval
   (`CORE_MISSING_CHECKOUT_DIFF_REASON`) and the RUFU-365/RUFU-384 discharge key on that literal;
3. parity — the same branch measured from the card's own worktree and from the project checkout yields
   the SAME fingerprint, which is what lets the door accept a review recorded before the pointer was
   cleared (invariant 2 of the fix: the fingerprint comparison stays the only correctness authority).

Why real git: a mocked exec cannot produce a diff identity worth comparing (same rationale as
review-input-base-identity.test.ts). The fixtures mirror the engine's real geometry: the project
checkout carries the task branch as a LOCAL ref that is not checked out (verified in production:
`git -C <prod checkout> rev-parse fusion/rufu-847` resolves while the dedicated worktree is gone).
*/
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";
import { captureMergeContentDescriptor } from "../merge/merge-content-capture.js";

const hasGit = (() => {
  try {
    execSync("git --version", { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
})();
const describeIfGit = hasGit ? describe : describe.skip;

function git(repo: string, command: string): string {
  return execSync(command, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

const dirs: string[] = [];

/** A plain repository: `main` seeded, one task branch commit ahead, HEAD back on `main`, no origin. */
function plainRepo(): { root: string; forkPoint: string; branchTip: string } {
  const root = mkdtempSync(join(tmpdir(), "rufu-1479-repo-"));
  dirs.push(root);
  git(root, "git init -q -b main .");
  git(root, 'git config user.email "test@example.com"');
  git(root, 'git config user.name "RUFU-1479 Fixture"');
  writeFileSync(join(root, "seed.txt"), "seed\n");
  git(root, "git add seed.txt && git commit -qm 'seed: initial commit'");
  const forkPoint = git(root, "git rev-parse HEAD");
  git(root, "git checkout -q -b fusion/rufu-1479");
  writeFileSync(join(root, "change.txt"), "export const change = 1;\n");
  git(root, "git add change.txt && git commit -qm 'feat(RUFU-1479): task change'");
  const branchTip = git(root, "git rev-parse HEAD");
  git(root, "git checkout -q main");
  return { root, forkPoint, branchTip };
}

/**
 * The production parity geometry: one bare origin, two independent clones. Each clone carries the task
 * branch as a LOCAL ref that is NOT checked out (HEAD stays on `main`) — exactly the engine's shape
 * after worktree-session recovery cleared the pointer.
 */
function originWithBranch(): { origin: string; forkPoint: string; branchTip: string } {
  const origin = mkdtempSync(join(tmpdir(), "rufu-1479-origin-"));
  dirs.push(origin);
  git(origin, "git init -q --bare -b main .");

  const seed = mkdtempSync(join(tmpdir(), "rufu-1479-seed-"));
  dirs.push(seed);
  git(seed, `git clone -q ${JSON.stringify(origin)} .`);
  git(seed, 'git config user.email "test@example.com"');
  git(seed, 'git config user.name "RUFU-1479 Fixture"');
  writeFileSync(join(seed, "seed.txt"), "seed\n");
  git(seed, "git add seed.txt && git commit -qm 'seed: initial commit'");
  git(seed, "git push -q origin main");
  const forkPoint = git(seed, "git rev-parse HEAD");
  git(seed, "git checkout -q -b fusion/rufu-1479");
  writeFileSync(join(seed, "change.txt"), "export const change = 1;\n");
  git(seed, "git add change.txt && git commit -qm 'feat(RUFU-1479): task change'");
  const branchTip = git(seed, "git rev-parse HEAD");
  git(seed, "git push -q origin fusion/rufu-1479");
  return { origin, forkPoint, branchTip };
}

/** A clone of the origin whose HEAD is on `main` and which carries the task branch as an unchecked-out local ref. */
function checkoutOf(origin: string): string {
  const dir = mkdtempSync(join(tmpdir(), "rufu-1479-co-"));
  dirs.push(dir);
  git(dir, `git clone -q ${JSON.stringify(origin)} .`);
  git(dir, "git branch -q fusion/rufu-1479 origin/fusion/rufu-1479");
  return dir;
}

describeIfGit("merge door content proof when the worktree pointer is gone (RUFU-1479)", { timeout: 120_000 }, () => {
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("measures the recorded branch from the project checkout when the worktree pointer is gone", async () => {
    const { root } = plainRepo();
    const descriptor = await captureMergeContentDescriptor(
      { id: "RUFU-1479", column: "in-review", branch: "fusion/rufu-1479", worktree: undefined } as unknown as Task,
      { workspaceRootDir: root, settings: {} },
    );
    // Red before the fix: the probe's first line answered `{ state: "unavailable", reason:
    // "missing-worktree-or-base" }` for a falsy worktreePath, and the door refused the recorded
    // approval as `unprovable-content` forever.
    expect(descriptor.kind).toBe("singular");
    if (descriptor.kind !== "singular") throw new Error("unreachable");
    expect(descriptor.diff.state).toBe("fingerprint");
    if (descriptor.diff.state !== "fingerprint") throw new Error("unreachable");
    expect(descriptor.diff.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // The base is the integration fork point, measured from the project checkout exactly as the
    // RUFU-521 branch rule requires: what the card's own branch delivers.
    expect(descriptor.diff.baseSha).toBeDefined();
  });

  it("keeps the pre-fallback negative contract byte-for-byte when the named branch does not resolve", async () => {
    const { root } = plainRepo();
    const descriptor = await captureMergeContentDescriptor(
      { id: "RUFU-1479", column: "in-review", branch: "fusion/rufu-1479-gone", worktree: undefined } as unknown as Task,
      { workspaceRootDir: root, settings: {} },
    );
    expect(descriptor.kind).toBe("singular");
    if (descriptor.kind !== "singular") throw new Error("unreachable");
    expect(descriptor.diff).toEqual({ state: "unavailable", reason: "missing-worktree-or-base" });
    // The zero-commit approval keys on `CORE_MISSING_CHECKOUT_DIFF_REASON`; a fallback measurement may
    // never publish `branch-ref-unresolvable` for the no-worktree population, or the RUFU-365/RUFU-384
    // discharge loses its content evidence.
  });

  it("leaves the neither-worktree-nor-branch shape unchanged", async () => {
    const { root } = plainRepo();
    const descriptor = await captureMergeContentDescriptor(
      { id: "RUFU-1479", column: "in-review", worktree: undefined } as unknown as Task,
      { workspaceRootDir: root, settings: {} },
    );
    expect(descriptor).toEqual({
      kind: "singular",
      diff: { state: "unavailable", reason: "missing-worktree-or-base" },
    });
  });

  it("measures the SAME fingerprint from the card's own worktree and from the project checkout (parity)", async () => {
    const { origin } = originWithBranch();
    const taskBranch = "fusion/rufu-1479";
    // The review-time geometry: a dedicated worktree that carried the branch checked out.
    const worktree = checkoutOf(origin);
    git(worktree, `git checkout -q ${taskBranch}`);
    const withWorktree = await captureMergeContentDescriptor(
      { id: "RUFU-1479", column: "in-review", branch: taskBranch, worktree } as unknown as Task,
      { workspaceRootDir: worktree, settings: {} },
    );
    // The post-recovery geometry: the pointer is gone; an independent checkout of the same repository
    // carries the branch as an unchecked-out local ref.
    const projectRoot = checkoutOf(origin);
    const fallback = await captureMergeContentDescriptor(
      { id: "RUFU-1479", column: "in-review", branch: taskBranch, worktree: undefined } as unknown as Task,
      { workspaceRootDir: projectRoot, settings: {} },
    );
    expect(withWorktree.kind).toBe("singular");
    expect(fallback.kind).toBe("singular");
    if (withWorktree.kind !== "singular" || fallback.kind !== "singular") throw new Error("unreachable");
    expect(withWorktree.diff.state).toBe("fingerprint");
    expect(fallback.diff.state).toBe("fingerprint");
    if (withWorktree.diff.state !== "fingerprint" || fallback.diff.state !== "fingerprint") {
      throw new Error("unreachable");
    }
    // A commit-to-commit diff is repo-state independent: the door may accept the review recorded
    // before the pointer was cleared only when the two measurements are identical.
    expect(fallback.diff.fingerprint).toBe(withWorktree.diff.fingerprint);
  });
});
