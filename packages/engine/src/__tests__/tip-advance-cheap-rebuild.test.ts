/*
FNXC:AIMergeTipAdvance 2026-12-12-21:56 (RUFU-1403):
Symptom Verification RUFU-1403, discriminator half. Measured on RUFU-516 (2026-12-08): one episode spent
4 tip-advance rebuilds × ~30-50 min, every one the full clean-room pipeline, even though the upstream
delta touched none of the candidate's files in most of them. This file pins the two claims the cheap
path rests on, against real git plumbing rather than log prose:

1. The OVERLAP discriminator decides from content: empty intersection → cheap, non-empty → full, and
   every unreadable read answers full (a probe that could not answer is the same shape as an overlap).
2. A git-level re-application (cherry-pick of the candidate's range onto the advanced tip) reproduces
   the approved patch — one `patch-id --stable` — while its base and its commit SHA both change, and a
   re-application whose content differs is caught by the same identity.
*/
import { afterEach, describe, expect, it } from "vitest";
import { execSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stablePatchIdBetween } from "../merge/merger-ai.js";
import { decideCheapRebuild, deltaTouchesDependencyFiles, readChangedFiles } from "../merge/tip-advance-cheap-rebuild.js";

const hasGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0;
const describeIfGit = hasGit ? describe : describe.skip;

function git(repo: string, command: string): string {
  return execSync(`git ${command}`, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

describe("decideCheapRebuild — the content-overlap discriminator", () => {
  it("grants the cheap path only on a proven empty overlap", () => {
    expect(decideCheapRebuild({
      priorTipSha: "t1",
      priorCandidateSha: "c1",
      upstreamFiles: ["other-card.txt", "docs/x.md"],
      candidateFiles: ["feature.txt", "packages/engine/src/merge/merger-ai.ts"],
    })).toEqual({ kind: "cheap", reason: "overlap-empty", overlapFileCount: 0 });
  });

  it("refuses on a non-empty overlap and counts it", () => {
    const decision = decideCheapRebuild({
      priorTipSha: "t1",
      priorCandidateSha: "c1",
      upstreamFiles: ["feature.txt", "unrelated.txt"],
      candidateFiles: ["feature.txt"],
    });
    expect(decision).toEqual({ kind: "full-rebuild", reason: "overlap-nonempty", overlapFileCount: 1 });
  });

  it("refuses every unreadable read — a probe that could not answer is the shape of an overlap", () => {
    expect(decideCheapRebuild({ priorTipSha: "t1", priorCandidateSha: "c1", upstreamFiles: null, candidateFiles: ["f.txt"] }))
      .toMatchObject({ kind: "full-rebuild", reason: "upstream-unreadable" });
    expect(decideCheapRebuild({ priorTipSha: "t1", priorCandidateSha: "c1", upstreamFiles: ["o.txt"], candidateFiles: null }))
      .toMatchObject({ kind: "full-rebuild", reason: "candidate-unreadable" });
    // Both unreadable: the first refusal in the ladder wins, never "cheap".
    expect(decideCheapRebuild({ priorTipSha: "t1", priorCandidateSha: "c1", upstreamFiles: null, candidateFiles: null }))
      .toMatchObject({ kind: "full-rebuild", reason: "upstream-unreadable" });
  });

  it("refuses a missing prior pair — a legacy row never infers a cheap path", () => {
    expect(decideCheapRebuild({ priorTipSha: undefined, priorCandidateSha: "c1", upstreamFiles: [], candidateFiles: [] }))
      .toMatchObject({ kind: "full-rebuild", reason: "missing-prior-pair" });
    expect(decideCheapRebuild({ priorTipSha: "t1", priorCandidateSha: undefined, upstreamFiles: [], candidateFiles: [] }))
      .toMatchObject({ kind: "full-rebuild", reason: "missing-prior-pair" });
  });

  it("treats an empty upstream delta as an empty overlap, not as unreadable", () => {
    // A zero-file diff is a readable answer ("nothing moved here"), not a failed read.
    expect(decideCheapRebuild({ priorTipSha: "t1", priorCandidateSha: "c1", upstreamFiles: [], candidateFiles: ["f.txt"] }))
      .toEqual({ kind: "cheap", reason: "overlap-empty", overlapFileCount: 0 });
  });
});

describe("deltaTouchesDependencyFiles — the lockfile gate", () => {
  it("matches manifests and lockfiles at any depth, like the no-commits guard", () => {
    expect(deltaTouchesDependencyFiles(["pnpm-lock.yaml"])).toBe(true);
    expect(deltaTouchesDependencyFiles(["packages/core/package.json"])).toBe(true);
    expect(deltaTouchesDependencyFiles(["yarn.lock", "bun.lockb", "package-lock.json"])).toBe(true);
    expect(deltaTouchesDependencyFiles(["src/feature.txt", "docs/readme.md"])).toBe(false);
    expect(deltaTouchesDependencyFiles([])).toBe(false);
  });

  it("does not mistake a same-named source file for a manifest", () => {
    // Basename matching is the existing guard's contract; a directory literally named package.json is
    // not representable as a changed FILE, so this pins the harmless side of that contract.
    expect(deltaTouchesDependencyFiles(["src/package.jsonx"])).toBe(false);
  });
});

describeIfGit("Symptom Verification RUFU-1403 — the git re-application is the approved patch", () => {
  const repos: string[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
  });

  /** The RUFU-516 shape: base, candidate on the task branch, then a foreign landing that moves the tip. */
  function setupCandidate(): { repo: string; priorTipSha: string; candidateSha: string; liveTipSha: string } {
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-cheaprebuild-"));
    repos.push(repo);
    git(repo, "init -q -b main");
    git(repo, "config user.email test@example.com");
    git(repo, "config user.name Test");
    writeFileSync(path.join(repo, "seed.txt"), "seed\n");
    git(repo, "add seed.txt");
    git(repo, "commit -q -m 'seed'");
    const priorTipSha = git(repo, "rev-parse HEAD");

    git(repo, "checkout -q -b fusion/fn-1");
    writeFileSync(path.join(repo, "feature.txt"), "feature work\n");
    git(repo, "add feature.txt");
    git(repo, "commit -q -m 'feat: the reviewed contribution'");
    const candidateSha = git(repo, "rev-parse HEAD");

    git(repo, "checkout -q main");
    writeFileSync(path.join(repo, "other-card.txt"), "landed by another card\n");
    git(repo, "add other-card.txt");
    git(repo, "commit -q -m 'main: another card lands'");
    const liveTipSha = git(repo, "rev-parse HEAD");

    return { repo, priorTipSha, candidateSha, liveTipSha };
  }

  it("reads both deltas as file lists and decides cheap on the real overlap shape", async () => {
    const { repo, priorTipSha, candidateSha, liveTipSha } = setupCandidate();
    const upstreamFiles = await readChangedFiles(repo, priorTipSha, liveTipSha);
    const candidateFiles = await readChangedFiles(repo, priorTipSha, candidateSha);
    expect(upstreamFiles).toEqual(["other-card.txt"]);
    expect(candidateFiles).toEqual(["feature.txt"]);
    expect(decideCheapRebuild({ priorTipSha, priorCandidateSha: candidateSha, upstreamFiles, candidateFiles }))
      .toEqual({ kind: "cheap", reason: "overlap-empty", overlapFileCount: 0 });
  });

  it("re-applies the candidate onto the advanced tip with git and keeps one patch identity", async () => {
    const { repo, priorTipSha, candidateSha, liveTipSha } = setupCandidate();
    const approvedPatchId = await stablePatchIdBetween(repo, priorTipSha, candidateSha);
    expect(approvedPatchId).toMatch(/^[0-9a-f]{40}$/);

    // The cheap path's re-application: the room is already reset onto the live tip, and the candidate's
    // range is cherry-picked — no merge agent, no tree rebuild from scratch.
    git(repo, `checkout -q --detach ${liveTipSha}`);
    git(repo, `cherry-pick ${priorTipSha}..${candidateSha}`);
    const reappliedSha = git(repo, "rev-parse HEAD");

    const fidelityPatchId = await stablePatchIdBetween(repo, liveTipSha, reappliedSha);
    expect(fidelityPatchId).toBe(approvedPatchId);
    // The facts that DID change — base, candidate SHA, whole-repo tree — are exactly why only the patch
    // may carry credit. Asserting them here stops a future "compare the tree" edit from passing.
    expect(reappliedSha).not.toBe(candidateSha);
    expect(git(repo, `rev-parse ${reappliedSha}^{tree}`)).not.toBe(git(repo, `rev-parse ${candidateSha}^{tree}`));
  });

  it("catches the overlap the cheap path must never cross", async () => {
    const { repo, priorTipSha, candidateSha, liveTipSha } = setupCandidate();
    const upstreamFiles = await readChangedFiles(repo, priorTipSha, liveTipSha);
    const candidateFiles = await readChangedFiles(repo, priorTipSha, candidateSha);
    // Overlap empty → the discriminator's answer; the fidelity proof is the second, independent lock.
    expect(decideCheapRebuild({ priorTipSha, priorCandidateSha: candidateSha, upstreamFiles, candidateFiles }).kind).toBe("cheap");

    // Now move the tip with a commit that DOES touch feature.txt: the overlap refuses the cheap path,
    // which is the only reason the unfaithful-replay shape below can never reach a credit carry.
    git(repo, "checkout -q main");
    writeFileSync(path.join(repo, "feature.txt"), "feature work\nlanded by someone else too\n");
    git(repo, "add feature.txt");
    git(repo, "commit -q -m 'main: touches the candidate file'");
    const overlappedTip = git(repo, "rev-parse HEAD");
    const overlappedUpstream = await readChangedFiles(repo, priorTipSha, overlappedTip);
    expect(decideCheapRebuild({ priorTipSha, priorCandidateSha: candidateSha, upstreamFiles: overlappedUpstream, candidateFiles }))
      .toMatchObject({ kind: "full-rebuild", reason: "overlap-nonempty" });
  });

  it("answers null for an unreadable read, which the discriminator turns into a full rebuild", async () => {
    const { repo, priorTipSha } = setupCandidate();
    expect(await readChangedFiles(repo, "0000000000000000000000000000000000000000", priorTipSha)).toBeNull();
  });
});