/*
FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
Symptom verification, measured on real git — no resolver mocks.

Original symptom: for ONE head the review input git base was re-derived independently at review
dispatch, at recapture, and at the merge door. With a behind `origin/main` and an advanced local
integration branch, the lanes resolved different bases, the approval's fingerprint never matched the
door's, and the card parked forever behind
`AUTO_MERGE_RETRY_REJECTED: ... task has a pre-merge approval recorded against different content`.

Assertion it is gone: with the base frozen with the approval (`reviewInputBaseSha`), the door measures
the SAME head from the SAME base and the fingerprint MATCHES — no park. A genuine post-approval change
still produces a different fingerprint (the `stale-content` classification is untouched), and a
recorded-vs-resolved base disagreement is observable (one deduped row + one History line) without
ever becoming a human blocker.

Real git because a string-matched exec mock cannot distinguish which base a lane resolved — the whole
defect lived in that invisible choice. Fixture style follows `worktree-diff-base-ordering.real-git.test.ts`.
*/
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunAuditEventInput, Task } from "@fusion/core";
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

describeIfGit("review-input base authority end to end (RUFU-734)", { timeout: 120_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tmp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  /** The reported fixture: behind origin mirror, advanced local main, branch cut from local main. */
  function fixture(): { repo: string; forkPoint: string; behindMirrorBase: string; head: string } {
    const origin = tmp("rufu-734-origin-");
    git(origin, "git init -q --bare -b main .");
    const repo = tmp("rufu-734-repo-");
    git(repo, `git clone ${JSON.stringify(origin)} .`);
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "RUFU-734 Fixture"');
    writeFileSync(join(repo, "seed.txt"), "seed\n");
    git(repo, "git add seed.txt && git commit -qm 'seed'");
    git(repo, "git push -q origin main");

    // Unpushed local integration work — the repo's normal state (merger lands on local main).
    for (let i = 0; i < 2; i += 1) {
      writeFileSync(join(repo, `unpushed-${String(i)}.txt`), `unpushed ${String(i)}\n`);
      git(repo, `git add unpushed-${String(i)}.txt && git commit -qm "feat(OTHER): local integration work ${String(i)}"`);
    }
    const forkPoint = git(repo, "git merge-base HEAD main");
    git(repo, "git checkout -q -B fusion/rufu-734 main");
    writeFileSync(join(repo, "own.ts"), "export const own = 1;\n");
    git(repo, "git add own.ts && git commit -qm 'feat(RUFU-734): own change'");
    const head = git(repo, "git rev-parse HEAD");
    const behindMirrorBase = git(repo, "git merge-base HEAD origin/main");
    expect(behindMirrorBase).not.toBe(forkPoint);
    return { repo, forkPoint, behindMirrorBase, head };
  }

  function driftStore() {
    const events: RunAuditEventInput[] = [];
    const history: Array<{ action: string; outcome: string; dedupeKey: string }> = [];
    return {
      events,
      history,
      store: {
        recordRunAuditEvent: async (input: RunAuditEventInput) => {
          events.push(input);
        },
        logEntry: async () => undefined,
        logEntryOnce: async (_taskId: string, entry: { action: string; outcome: string; dedupeKey: string; windowMs: number }) => {
          history.push(entry);
        },
      },
    };
  }

  it("the door's fingerprint MATCHES the approval when the base is frozen with it", async () => {
    const { repo, forkPoint } = fixture();

    // Review lane: the proof measures from the configured integration branch.
    const proof = await resolveContentReviewInputProof(repo, undefined, "fusion/rufu-734", undefined, { integrationBranch: "main" });
    expect(proof.kind).toBe("fingerprint");
    if (proof.kind !== "fingerprint") return;
    expect(proof.baseSha).toBe(forkPoint);

    // The approval row freezes BOTH the fingerprint and the base.
    const task = {
      id: "RUFU-734-AGREE",
      column: "in-review",
      worktree: repo,
      branch: "fusion/rufu-734",
      workflowStepResults: [{
        stepId: "code-review",
        workflowStepId: "code-review",
        reviewKind: "code",
        reviewInputFingerprint: proof.fingerprint,
        reviewInputBaseSha: proof.baseSha,
      }],
    } as unknown as Task;

    // The door measures the same head from the frozen base: the fingerprints AGREE.
    const { store, events } = driftStore();
    const descriptor = await captureMergeContentDescriptor(task, { workspaceRootDir: repo, settings: {} }, { store });
    expect(descriptor.kind).toBe("singular");
    if (descriptor.kind !== "singular") return;
    expect(descriptor.diff).toMatchObject({ state: "fingerprint", fingerprint: proof.fingerprint, baseSha: forkPoint });
    // Agreement is silence: no drift row, no History line.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(0);
  });

  it("the pre-fix shape is measured, not asserted away: one head, two candidate bases, two fingerprints", async () => {
    const { repo, forkPoint, behindMirrorBase } = fixture();
    const fromIntegration = await resolveContentReviewInputProof(repo, undefined, "fusion/rufu-734", undefined, { integrationBranch: "main" });
    const fromMirror = await resolveContentReviewInputProof(repo, undefined, "fusion/rufu-734", undefined, { integrationBranch: "main" });
    expect(fromIntegration.kind).toBe("fingerprint");
    if (fromIntegration.kind !== "fingerprint") return;

    // The defect's control: measuring the SAME head from the behind mirror's merge-base yields a
    // different fingerprint. That is the pair that parked the card forever before RUFU-734.
    const mirrorProof = { state: "fingerprint" as const };
    const mirrorFingerprint = await (async () => {
      const { probeSingularReviewDiffFingerprint } = await import("../worktree/review-diff-fingerprint.js");
      const probed = await probeSingularReviewDiffFingerprint({
        worktreePath: repo,
        recordedBaseCommitSha: behindMirrorBase,
        branchRef: "fusion/rufu-734",
      });
      return probed;
    })();
    expect(mirrorProof.state).toBe("fingerprint");
    expect(mirrorFingerprint.state).toBe("fingerprint");
    if (mirrorFingerprint.state !== "fingerprint") return;
    expect(mirrorFingerprint.fingerprint).not.toBe(fromIntegration.fingerprint);
    expect(mirrorFingerprint.baseSha).toBe(behindMirrorBase);
    expect(forkPoint).toBeTruthy();
  });

  it("a genuine post-approval change still disagrees — stale-content classification untouched", async () => {
    const { repo, forkPoint } = fixture();
    const proof = await resolveContentReviewInputProof(repo, undefined, "fusion/rufu-734", undefined, { integrationBranch: "main" });
    expect(proof.kind).toBe("fingerprint");
    if (proof.kind !== "fingerprint") return;

    // A legitimate new commit lands on the branch AFTER the approval.
    writeFileSync(join(repo, "later.ts"), "export const later = 1;\n");
    git(repo, "git add later.ts && git commit -qm 'feat(RUFU-734): post-approval change'");

    const task = {
      id: "RUFU-734-STALE",
      column: "in-review",
      worktree: repo,
      branch: "fusion/rufu-734",
      workflowStepResults: [{
        stepId: "code-review",
        workflowStepId: "code-review",
        reviewKind: "code",
        reviewInputFingerprint: proof.fingerprint,
        reviewInputBaseSha: proof.baseSha,
      }],
    } as unknown as Task;

    const { store, events } = driftStore();
    const descriptor = await captureMergeContentDescriptor(task, { workspaceRootDir: repo, settings: {} }, { store });
    expect(descriptor.kind).toBe("singular");
    if (descriptor.kind !== "singular") return;
    // Same base, different content: the door reports the NEW fingerprint — the honest mismatch the
    // stale-content lane owns. The base did not move, so no drift row is emitted.
    expect(descriptor.diff.state).toBe("fingerprint");
    if (descriptor.diff.state !== "fingerprint") return;
    expect(descriptor.diff.fingerprint).not.toBe(proof.fingerprint);
    expect(descriptor.diff.baseSha).toBe(forkPoint);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(0);
  });

  it("a recorded-vs-resolved base disagreement is observable, never a human blocker", async () => {
    /*
    The honest drift shape: the approval froze base F (the fork point when the branch was cut), but
    the recorded row carries a base from a LATER integration point the branch never contains (the
    pre-fix defect's signature: one lane resolved a newer base than the branch's actual fork point).
    F is not an ancestor of the branch tip, so the door recomputes with the descendant rule and lands
    on the REAL fork point: the disagreement is a platform defect signal, and the door still returns
    a usable descriptor for the caller to classify.
    */
    const repo = tmp("rufu-734-drift-repo-");
    git(repo, "git init -q -b main .");
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "RUFU-734 Fixture"');
    writeFileSync(join(repo, "seed.txt"), "seed\n");
    git(repo, "git add seed.txt && git commit -qm 'seed'");
    writeFileSync(join(repo, "integration.txt"), "integration line\n");
    git(repo, "git add integration.txt && git commit -qm 'feat(OTHER): integration work'");
    git(repo, "git checkout -q -B fusion/rufu-734 HEAD~1");
    writeFileSync(join(repo, "own.ts"), "export const own = 1;\n");
    git(repo, "git add own.ts && git commit -qm 'feat(RUFU-734): own change'");
    // The fork point the branch ACTUALLY carries.
    const realFork = git(repo, "git merge-base HEAD main~1");
    // A later integration commit the branch never contains: what a mis-resolved lane would record.
    const laterIntegration = git(repo, "git rev-parse main");
    expect(laterIntegration).not.toBe(realFork);
    let ancestor = true;
    try {
      git(repo, `git merge-base --is-ancestor ${laterIntegration} HEAD`);
    } catch {
      ancestor = false;
    }
    expect(ancestor).toBe(false);

    const task = {
      id: "RUFU-734-DRIFT",
      column: "in-review",
      worktree: repo,
      branch: "fusion/rufu-734",
      workflowStepResults: [{
        stepId: "code-review",
        workflowStepId: "code-review",
        reviewKind: "code",
        reviewInputFingerprint: "c".repeat(64),
        reviewInputBaseSha: laterIntegration,
      }],
    } as unknown as Task;

    const { store, events, history } = driftStore();
    const descriptor = await captureMergeContentDescriptor(task, { workspaceRootDir: repo, settings: {} }, { store });

    // The door's answer is a normal descriptor: the disagreement changes no outcome.
    expect(descriptor.kind).toBe("singular");
    // The disagreement IS observable: one deduped row with ids/SHAs/fixed enums, one History line.
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]?.metadata).toMatchObject({
      taskId: "RUFU-734-DRIFT",
      recordedBaseSha: laterIntegration,
      outcome: "base-moved",
    });
    const metadata = events[0]?.metadata as Record<string, unknown>;
    expect(metadata.resolvedBaseSha).toBe(realFork);
    await vi.waitFor(() => expect(history).toHaveLength(1));
    expect(history[0]?.outcome).toBe("review-input-base-drift");
    // No blocker sentence: the door returned a usable descriptor for the caller to classify.
    expect(JSON.stringify(descriptor)).not.toContain("AUTO_MERGE_RETRY_REJECTED");
  });
});