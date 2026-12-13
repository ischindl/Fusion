/*
FNXC:ReviewInputProofBase 2026-12-13-13:09:
RUFU-1066 (rescue of RUFU-342's layer `226dd42b54`, adapted onto trunk): the invariant this pins is
that ONE card answers ONE content fingerprint. Two views of the same card — the review side's input
proof (`resolveContentReviewInputProof`, recorded as `reviewInputFingerprint`) and the merge door's
capture (`captureMergeContentDescriptor`, compared against it) — are produced by independent code
paths, and the merge door refuses with "task has a pre-merge approval recorded against different
content" whenever they disagree.

Reported reproduction (RUFU-301, measured 2026-09-26T17:56Z at main 3dc3c36d38): the card's recorded
`reviewInputFingerprint` was byte-identical to `sha256(git diff --binary <task.baseCommitSha>..HEAD)`,
its worktree was clean, and the merge door still refused, because the two paths reached two different
bases and computed 495cca369c… where the proof said 169d2d0b3f…. RUFU-445 removed the origin-first
ORDERING that made `origin/main` a second answer; RUFU-734 landed the single authority
(`resolveDiffBaseRef` / `resolveDiffBaseRefWithProvenance`, frozen with the approval as
`reviewInputBaseSha`). The residual RUFU-342 contributed and this file keeps pinning is the OTHER way
the two paths could disagree: the authority's terminal `git rev-parse HEAD~1` fallback, which is a
scoping convenience and must never be the base of a content proof. The tag shipped this as a second
resolver (`resolveContentProofBaseRef`); the port instead extends the landed authority with
`allowHeadFallback: false`, so no second answer to "the base a proof is taken against" exists.

Why real git: a string-matched `exec` mock cannot distinguish which ref a shell chain resolved, and
the whole claim is about ref resolution (docs/solutions/logic-errors/
files-changed-inflated-by-origin-first-base-commit.md, "Real-git test pattern"). Assertions are
structural: fingerprints, SHAs, and state/kind fields — never message prose.
*/
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";
import { resolveDiffBaseRef, resolveDiffBaseRefWithProvenance } from "../executor/worktree-git-refs.js";
import { captureMergeContentDescriptor } from "../merge/merge-content-capture.js";
import { resolveContentReviewInputProof } from "../worktree/review-diff-fingerprint.js";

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

/** The digest the production proof computes for `base..HEAD`: sha256 over the RAW `git diff --binary` bytes. */
function diffDigest(repo: string, baseRef: string): string {
  const patch = execSync(`git diff --binary '${baseRef}..HEAD'`, { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
  return createHash("sha256").update(patch).digest("hex");
}

describeIfGit("review proof and merge capture share one diff base (RUFU-342 / RUFU-1066)", { timeout: 120_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tmp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  /**
   * A task worktree with its own commit and NO stored `baseCommitSha` — the shape where the base has to be
   * derived, which is where the two paths used to find different answers.
   *
   * `remote: true` seeds a real `origin` whose `main` deliberately LAGS local main (this repo's normal
   * state: the merger lands on local main and AGENTS.md forbids unsolicited pushes).
   */
  function fixture(options: { remote: boolean; unpushedLocalMainCommits?: number }): {
    worktree: string;
    /** The integration fork point the content proof must use. */
    forkPoint: string;
    /** The lagging remote answer, kept so an assert can prove it is NOT the one chosen. */
    originMergeBase?: string;
  } {
    let origin = "";
    if (options.remote) {
      origin = tmp("rufu-1066-origin-");
      git(origin, "git init -q --bare -b main .");
    }

    const worktree = tmp("rufu-1066-wt-");
    git(worktree, options.remote ? `git clone ${JSON.stringify(origin)} .` : "git init -q -b main .");
    git(worktree, 'git config user.email "test@example.com"');
    git(worktree, 'git config user.name "RUFU-1066 Fixture"');

    writeFileSync(join(worktree, "seed.txt"), "seed\n");
    git(worktree, "git add seed.txt && git commit -qm 'seed: initial commit'");
    if (options.remote) git(worktree, "git push -q origin main");

    for (let i = 0; i < (options.unpushedLocalMainCommits ?? 0); i += 1) {
      writeFileSync(join(worktree, `unpushed-${String(i)}.txt`), `unpushed ${String(i)}\n`);
      git(worktree, `git add unpushed-${String(i)}.txt && git commit -qm "feat(FN-OTHER): unpushed main work ${String(i)}"`);
    }

    const originMergeBase = options.remote ? git(worktree, "git merge-base HEAD origin/main") : undefined;
    const forkPoint = git(worktree, "git merge-base HEAD main");

    git(worktree, "git checkout -q -B fusion/rufu-1066-test main");
    writeFileSync(join(worktree, "own.ts"), "export const own = 1;\n");
    git(worktree, "git add own.ts && git commit -qm 'feat(RUFU-1066): own task change'");

    return { worktree, forkPoint, ...(originMergeBase ? { originMergeBase } : {}) };
  }

  /** The merge door's own view of the card, built exactly as `captureMergeContentDescriptor` receives it. */
  async function mergeDescriptorFingerprint(worktree: string, baseCommitSha?: string): Promise<string> {
    const descriptor = await captureMergeContentDescriptor(
      { id: "RUFU-1066", worktree, ...(baseCommitSha ? { baseCommitSha } : {}) } as Task,
      { workspaceRootDir: worktree, settings: {} },
    );
    if (descriptor.kind !== "singular" || descriptor.diff.state !== "fingerprint") {
      throw new Error(`expected a fingerprint-state singular descriptor, got ${descriptor.kind}/${descriptor.diff?.state}`);
    }
    return descriptor.diff.fingerprint;
  }

  async function proofFingerprint(worktree: string, baseCommitSha?: string): Promise<string> {
    const proof = await resolveContentReviewInputProof(worktree, baseCommitSha);
    if (proof.kind !== "fingerprint") throw new Error(`expected a fingerprint proof, got ${proof.kind}`);
    return proof.fingerprint;
  }

  it("answers one fingerprint when origin/main lags local main and no base is stored", async () => {
    const { worktree, forkPoint, originMergeBase } = fixture({ remote: true, unpushedLocalMainCommits: 3 });
    expect(originMergeBase, "the fixture must actually lag the remote, else it proves nothing").toBeDefined();
    expect(originMergeBase).not.toBe(forkPoint);

    // The proof-side authority leg answers the fork point, never the lagging remote answer.
    const proofBase = await resolveDiffBaseRefWithProvenance(worktree, { allowHeadFallback: false });
    expect(proofBase.base).toBe(forkPoint);

    const expected = diffDigest(worktree, forkPoint);
    await expect(proofFingerprint(worktree)).resolves.toBe(expected);
    await expect(mergeDescriptorFingerprint(worktree)).resolves.toBe(expected);
  });

  it("answers one fingerprint when the repository has no origin/main at all", async () => {
    const { worktree, forkPoint } = fixture({ remote: false });
    const expected = diffDigest(worktree, forkPoint);

    await expect(proofFingerprint(worktree)).resolves.toBe(expected);
    await expect(mergeDescriptorFingerprint(worktree)).resolves.toBe(expected);
  });

  it("answers one fingerprint from the stored base when both paths have it", async () => {
    const { worktree, forkPoint } = fixture({ remote: true, unpushedLocalMainCommits: 2 });
    const expected = diffDigest(worktree, forkPoint);

    await expect(proofFingerprint(worktree, forkPoint)).resolves.toBe(expected);
    await expect(mergeDescriptorFingerprint(worktree, forkPoint)).resolves.toBe(expected);
  });

  it("fails closed instead of measuring a content proof from HEAD~1", async () => {
    /*
    No local `main` and no `origin/main`: the ONLY ref below HEAD is its parent. The authority
    legitimately answers `HEAD~1` for its scoping callers, so this asserts the OPPOSITE contract for
    the proof paths — no base means no proof, never a fingerprint of one arbitrary commit.
    */
    const worktree = tmp("rufu-1066-orphan-");
    git(worktree, "git init -q -b trunk .");
    git(worktree, 'git config user.email "test@example.com"');
    git(worktree, 'git config user.name "RUFU-1066 Fixture"');
    writeFileSync(join(worktree, "a.txt"), "one\n");
    git(worktree, "git add a.txt && git commit -qm 'base commit'");
    writeFileSync(join(worktree, "a.txt"), "two\n");
    git(worktree, "git add a.txt && git commit -qm 'task commit'");

    // The proof caller refuses the fallback at the authority itself: `unresolved`, never `head-fallback`.
    const proofBase = await resolveDiffBaseRefWithProvenance(worktree, { allowHeadFallback: false });
    expect(proofBase.base).toBeUndefined();
    expect(proofBase.provenance).toBe("unresolved");
    // The fallback still exists for the callers whose contract is a falsy base, so the two contracts
    // cannot be satisfied by deleting it: this pins that it is simply not reachable from a proof.
    await expect(resolveDiffBaseRef(worktree, {})).resolves.toBe(git(worktree, "git rev-parse HEAD~1"));

    await expect(resolveContentReviewInputProof(worktree, undefined)).resolves.toEqual({
      kind: "unprovable",
      reason: "no-diff-base",
    });
    const descriptor = await captureMergeContentDescriptor({ id: "RUFU-1066", worktree } as Task, {
      workspaceRootDir: worktree,
      settings: {},
    });
    expect(descriptor.kind).toBe("singular");
    expect(descriptor.diff.state).not.toBe("fingerprint");
  });
});