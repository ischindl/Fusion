/*
FNXC:ReviewInputProofBase 2026-12-13-13:12:
RUFU-1066 (rescue of RUFU-342's layer `682afe65bf`, adapted onto trunk): a content fingerprint used to
be the whole content proof, so the merge door had exactly one diagnosis available for two different
facts: "the reviewed content moved" and "only the base the digest was measured from moved" both refused
with the same sentence, and a card whose two views disagreed about the base could never be told it was
not stale.

Reported reproduction (RUFU-301, 2026-09-26T17:56Z at main 3dc3c36d38): the recorded
`reviewInputFingerprint` was byte-identical to `sha256(git diff --binary <task.baseCommitSha>..HEAD)`,
the worktree was clean, and the merge door still parked the card on "task has a pre-merge approval
recorded against different content".

The tag shipped this layer as a `provesBaseIdentityDrift` predicate plus an additive `baseDrift: true`
on the `stale-content` approval. RUFU-734 landed the SAME class under a landed design that supersedes
that annotation half: the base is recorded with the approval (`reviewInputBaseSha`, the exact field
name RUFU-734's spec reserved for this port), the descriptor carries the base it measured from
(`baseSha`/`baseProvenance`, absence means unknown and never drift), and a recorded-vs-resolved base
disagreement is emitted as ONE deduped `task:review-input-base-drift` observability row plus one
History line — a platform defect signal with an owner, never a merge-blocker sentence handed to a
human. This file is the regression guard over the landed mechanism: it keeps the tag's decision-table
cases (the gate stays a refusal in every shape), replaces the annotation assertions with the drift
event, and proves absence never claims drift.

Why real git for the capture half: a mocked `exec` cannot produce a commit identity worth comparing;
the verdict half is a pure decision over recorded rows and stays mock-free.
*/
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MergeContentDescriptor, Task, WorkflowStepResult } from "@fusion/core";
import {
  evaluatePreMergeApprovals,
  getTaskMergeBlocker,
  STALE_CONTENT_APPROVAL_BLOCKER,
} from "@fusion/core";
import { captureMergeContentDescriptor, type ReviewInputBaseDriftStore } from "../merge/merge-content-capture.js";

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

const BASE = "a".repeat(7) + "1".repeat(33);
const HEAD = "b".repeat(7) + "2".repeat(33);

function stepResult(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: "code-review",
    name: "Code Review",
    status: "passed",
    verdict: "APPROVE",
    startedAt: "2026-11-08T09:00:00.000Z",
    completedAt: "2026-11-08T09:05:00.000Z",
    reviewKind: "code",
    reviewInputFingerprint: "sha256:reviewed-input",
    reviewInputBaseSha: BASE,
    reviewedCommitSha: HEAD,
    ...overrides,
  } as WorkflowStepResult;
}

function descriptorWith(overrides: Partial<Extract<MergeContentDescriptor, { kind: "singular" }>["diff"]> = {}): MergeContentDescriptor {
  return {
    kind: "singular",
    diff: { state: "fingerprint", fingerprint: "sha256:current-input", baseSha: BASE, baseProvenance: "recorded", ...overrides },
  };
}

function approvalsFor(result: WorkflowStepResult | undefined, descriptor: MergeContentDescriptor | undefined) {
  return evaluatePreMergeApprovals(
    { workflowStepResults: result ? [result] : [], repositoryScope: undefined },
    { requiredPreMergeStepIds: new Set(["code-review"]), mergeContent: descriptor },
  );
}

describe("pre-merge approval stays a refusal when the recorded base identity is missing or moved", () => {
  it("keeps a byte-identical fingerprint approved, identity present or not", () => {
    const sameContent = stepResult({ reviewInputFingerprint: "sha256:current-input" });
    expect(approvalsFor(sameContent, descriptorWith())[0]).toEqual({ workflowStepId: "code-review", state: "approved" });
  });

  it("refuses a fingerprint disagreement as plain stale content, in every identity shape", () => {
    // The tag's annotation half (baseDrift: true) was superseded by the landed drift EVENT (asserted in
    // the real-git describe below); the gate-side contract the tag protected is unchanged: a differing
    // fingerprint is NEVER an approval, and the gate row carries no drift annotation of its own.
    const gate = approvalsFor(stepResult(), descriptorWith({ baseSha: undefined, baseProvenance: undefined }))[0];
    expect(gate.state).toBe("stale-content");
    expect(gate.state).not.toBe("approved");
    expect((gate as { baseDrift?: true }).baseDrift).toBeUndefined();
  });

  it.each([
    ["a gate row with no recorded base", stepResult({ reviewInputBaseSha: undefined }), "stale-content" as const],
    ["a gate row with no reviewed commit", stepResult({ reviewedCommitSha: undefined }), "stale-content" as const],
    ["no gate row at all", undefined, "missing" as const],
  ])("refuses — never approves — for %s", (_label, result, expected) => {
    const gate = approvalsFor(result, descriptorWith({ baseSha: undefined }))[0];
    // Absence of a base identity is never an approval and never a drift verdict: the gate answers the
    // same refusal shape it always did (a fingerprint disagreement is stale content; a required gate
    // with zero rows is `missing`).
    expect(gate.state).toBe(expected);
    expect(gate.state).not.toBe("approved");
  });

  it("still refuses with the canonical stale-content sentence whatever the descriptor's base identity says", async () => {
    // The diagnosis is observability, not a new blocker: the operator-facing sentence stays canonical,
    // so every existing classifier and copy surface keeps reading one vocabulary.
    const blocker = getTaskMergeBlocker({
      id: "RUFU-1066",
      column: "in-review",
      steps: [],
      workflowStepResults: [stepResult()],
    } as unknown as Task, { requiredPreMergeStepIds: new Set(["code-review"]), mergeContent: descriptorWith({ baseSha: "d".repeat(40) }) });
    expect(blocker).toContain(STALE_CONTENT_APPROVAL_BLOCKER);
  });
});

/** A fake drift store: captures the audit input and satisfies the History half synchronously. */
function driftStore(): ReviewInputBaseDriftStore & { auditInputs: Array<Record<string, unknown>>; historyLines: string[] } {
  const auditInputs: Array<Record<string, unknown>> = [];
  const historyLines: string[] = [];
  return {
    auditInputs,
    historyLines,
    recordRunAuditEvent: (input: Record<string, unknown>) => {
      auditInputs.push(input);
      return Promise.resolve();
    },
    logEntry: (_taskId: string, message: string) => {
      historyLines.push(message);
      return Promise.resolve();
    },
  };
}

describeIfGit("merge capture records the base its digest was measured from and signals a moved base (RUFU-342 / RUFU-734)", { timeout: 120_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A task worktree forked from local `main` with its own commit, and a lagging `origin/main`. */
  function fixture(): { worktree: string; forkPoint: string; head: string } {
    const origin = mkdtempSync(join(tmpdir(), "rufu-1066-id-origin-"));
    dirs.push(origin);
    git(origin, "git init -q --bare -b main .");

    const worktree = mkdtempSync(join(tmpdir(), "rufu-1066-id-wt-"));
    dirs.push(worktree);
    git(worktree, `git clone ${JSON.stringify(origin)} .`);
    git(worktree, 'git config user.email "test@example.com"');
    git(worktree, 'git config user.name "RUFU-1066 Fixture"');
    writeFileSync(join(worktree, "seed.txt"), "seed\n");
    git(worktree, "git add seed.txt && git commit -qm 'seed: initial commit'");
    git(worktree, "git push -q origin main");
    writeFileSync(join(worktree, "unpushed.txt"), "unpushed\n");
    git(worktree, "git add unpushed.txt && git commit -qm 'feat(FN-OTHER): unpushed main work'");

    const forkPoint = git(worktree, "git merge-base HEAD main");
    git(worktree, "git checkout -q -B fusion/rufu-1066-identity main");
    writeFileSync(join(worktree, "own.ts"), "export const own = 1;\n");
    git(worktree, "git add own.ts && git commit -qm 'feat(RUFU-1066): own task change'");
    return { worktree, forkPoint, head: git(worktree, "git rev-parse HEAD") };
  }

  it("names its base when the digest was measured, and not the stale remote or HEAD~1", async () => {
    const { worktree, forkPoint } = fixture();
    const descriptor = await captureMergeContentDescriptor({ id: "RUFU-1066", worktree } as Task, {
      workspaceRootDir: worktree,
      settings: {},
    });
    expect(descriptor.kind).toBe("singular");
    if (descriptor.kind !== "singular" || descriptor.diff.state !== "fingerprint") {
      throw new Error(`expected a fingerprint descriptor, got ${descriptor.kind}/${descriptor.diff.state}`);
    }
    // The recorded base is the integration fork point, not `origin/main`'s stale one and not `HEAD~1`.
    expect(descriptor.diff.baseSha).toBe(forkPoint);
  });

  it("records no identity it cannot prove, keeping the descriptor digest-only or unavailable", async () => {
    // No repository, no base: the capture must answer the same unavailable descriptor it always did rather
    // than invent an identity, because an identity that cannot be read is the false proof this field exists
    // to avoid.
    const descriptor = await captureMergeContentDescriptor({ id: "RUFU-1066", column: "in-review" } as Task, {
      workspaceRootDir: process.cwd(),
      settings: {},
    });
    expect(descriptor).toEqual({ kind: "singular", diff: { state: "unavailable", reason: "missing-worktree-or-base" } });
  });

  it("emits ONE base-moved drift signal when the door re-measures from a base other than the recorded one", async () => {
    const { worktree, forkPoint } = fixture();
    // A recorded base that EXISTS in the repository but is NOT an ancestor of the task branch tip (a
    // diverged-history shape): the probe refuses it and re-measures from the descendant fork point, so
    // the door's base disagrees with the base recorded with the approval.
    git(worktree, "git checkout -q -b stranded");
    git(worktree, "echo stranded > stranded.txt && git add stranded.txt && git commit -qm 'chore: stranded line'");
    const strandedSha = git(worktree, "git rev-parse HEAD");
    git(worktree, "git checkout -q fusion/rufu-1066-identity");

    const task = {
      id: "RUFU-1066",
      worktree,
      branch: "fusion/rufu-1066-identity",
      workflowStepResults: [stepResult({ reviewInputBaseSha: strandedSha, reviewInputFingerprint: "sha256:reviewed-input" })],
    } as unknown as Task;
    const store = driftStore();
    const descriptor = await captureMergeContentDescriptor(task, {
      workspaceRootDir: worktree,
      settings: {},
    }, { store });
    expect(descriptor.kind).toBe("singular");

    // The emit is fire-and-forget behind the bounded seam; wait for the fake store to observe it.
    await vi.waitFor(() => expect(store.auditInputs.length).toBe(1));
    const audit = store.auditInputs[0];
    expect(audit.mutationType).toBe("task:review-input-base-drift");
    const metadata = audit.metadata as Record<string, unknown>;
    expect(metadata.taskId).toBe("RUFU-1066");
    expect(metadata.recordedBaseSha).toBe(strandedSha);
    expect(metadata.resolvedBaseSha).toBe(forkPoint);
    expect(metadata.outcome).toBe("base-moved");
    // The History half lands after the audit write inside the same bounded emission; wait for it too.
    await vi.waitFor(() => expect(store.historyLines.join("\n")).toContain("review-input-base-drift"));
  });

  it("never treats an absent recorded base as drift", async () => {
    const { worktree } = fixture();
    // Legacy shape: a content-review row with a fingerprint but NO recorded base. The door measures from
    // its own derivation and emits nothing — absence means unknown, never drift.
    const task = {
      id: "RUFU-1066",
      worktree,
      branch: "fusion/rufu-1066-identity",
      workflowStepResults: [stepResult({ reviewInputBaseSha: undefined })],
    } as unknown as Task;
    const store = driftStore();
    const descriptor = await captureMergeContentDescriptor(task, {
      workspaceRootDir: worktree,
      settings: {},
    }, { store });
    expect(descriptor.kind).toBe("singular");
    // Give the fire-and-forget emit a chance to land; it must not.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.auditInputs).toEqual([]);
    expect(store.historyLines).toEqual([]);
  });
});