/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:09 (RUFU-516):
The IO half of the review-entry delivery proof. This file owns every read the proof needs — the
own-commit probe, the written-justification evaluators, the workspace member legs — and hands the
pure module in `workflows/review-entry-delivery-proof.ts` a pair of observations. The split is the
point: the verdict is a total function of those observations, so every breakout class is testable
without a repository, and a probe that cannot answer is representable as `null` instead of being
collapsed into a `0` that would refuse a card the gate never measured.

Measurement discipline (RUFU-425 / RUFU-476): a workspace card is proven PER RECORDED MEMBER
REPOSITORY, never through a literal `.fusion/worktrees/<id>` path and never by letting git walk up
to the enclosing checkout. Each member leg is first verified to be its own repository
(`rev-parse --show-toplevel` must equal the recorded path); a member that is not its own repository
is `proof-unavailable`, NOT `0 commits`. Collapsing an unmeasured leg to zero is exactly the false
refusal this class exists to prevent.

Degrade-open (RUFU-516): the only refusal is a MEASURED zero own commits with no accepted written
justification. An empty `task.worktree`, an unresolvable branch, any git probe failure, or a
justification leg that cannot be read all resolve to `proof-unavailable` and allow the crossing.
*/
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { isWorkspaceTask, type Task, type TaskStore } from "@fusion/core";
import { isBranchAheadOfBase, resolveLocalBaseRef } from "../healing/self-healing-branch.js";
import { resolveIntegrationBranch } from "../merge/integration-branch.js";
import { getNoCommitEligibilityReason } from "./no-commit-eligibility.js";
import { evaluatePromptDerivedNoCommitEligibility } from "./prompt-derived-eligibility.js";
import { readTaskArtifact } from "./read-task-artifact.js";
import {
  evaluateReviewEntryDeliveryProof,
  type ReviewEntryDeliveryProofObservations,
  type ReviewEntryDeliveryProofVerdict,
} from "../workflows/review-entry-delivery-proof.js";

const execFileAsync = promisify(execFile);

export type ReviewEntryDeliveryProofIo = {
  store: TaskStore;
  /**
   * Optional git working directory. Defaults to the task's own checkout (`task.worktree`), which is
   * the leg the proof must measure rather than the enclosing checkout. Branch refs are repository-
   * global, so any checkout of the same repository answers the own-commit count identically.
   */
  rootDir?: string;
};

/** Run a git command in `cwd`, returning trimmed stdout, or `null` when git did not answer. */
async function gitOutput(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, timeout: 30_000 });
    return stdout.trim();
  } catch {
    return null;
  }
}

/** Normalize a filesystem path for an own-repository comparison (trailing separators must not matter). */
function normalizePath(p: string): string {
  return path.resolve(p).replace(/[/\\]+$/, "");
}

/**
 * Measure a single workspace member leg: verify it is its own repository, then count the commits
 * its branch carries over its base. Returns `null` (proof-unavailable) for any leg that is not its
 * own repository, whose branch or base cannot be resolved, or whose probe fails — never a `0` that
 * would be read as delivered-and-absent.
 */
async function measureWorkspaceMemberAhead(task: Task, entryBranch: string, entry: {
  worktreePath: string;
  branch: string;
  baseBranch?: string;
}): Promise<number | null> {
  const legPath = entry.worktreePath;
  if (!legPath) return null;

  // Measure the leg, not the folder: the recorded path must BE its own repository.
  const toplevel = await gitOutput(legPath, ["rev-parse", "--show-toplevel"]);
  if (toplevel === null) return null;
  if (normalizePath(toplevel) !== normalizePath(legPath)) return null;

  const branch = entryBranch;
  if (!branch) return null;

  // The member's base: its recorded baseBranch, else the repository's integration branch.
  // Derived to a LOCAL ref via resolveLocalBaseRef — a recorded remote-tracking base would
  // inflate the ahead count (a stale ancestor base reads positive for a branch with zero own
  // commits) and produce the false `own-commits` allow in the delivery proof. See the
  // FNXC:LocalBaseIdentity note on isBranchAheadOfBase (RUFU-1297). No local base resolves ->
  // null -> proof-unavailable, the module's documented degrade-open contract.
  const base = entry.baseBranch || (await resolveIntegrationBranch(legPath, undefined));
  if (!base) return null;
  const baseRef = await resolveLocalBaseRef(legPath, base);
  if (!baseRef) return null;

  const aheadOut = await gitOutput(legPath, ["rev-list", "--count", `${baseRef}..${branch}`]);
  if (aheadOut === null) return null;
  const ahead = Number.parseInt(aheadOut, 10);
  if (!Number.isFinite(ahead)) return null;
  return ahead;
}

/**
 * Own-commit observation. A workspace card sums the ahead counts of every recorded member repository;
 * any member that cannot be measured makes the whole proof `proof-unavailable`. A single-repository
 * card uses the shipped `isBranchAheadOfBase` against the task's own checkout (or `io.rootDir`).
 */
async function measureOwnCommitsAhead(task: Task, io: ReviewEntryDeliveryProofIo): Promise<number | null> {
  if (isWorkspaceTask(task)) {
    const worktrees = task.workspaceWorktrees ?? {};
    const entries = Object.values(worktrees);
    if (entries.length === 0) return null;
    let total = 0;
    for (const entry of entries) {
      const ahead = await measureWorkspaceMemberAhead(task, entry.branch, entry);
      if (ahead === null) return null;
      total += ahead;
    }
    return total;
  }

  const cwd = io.rootDir || task.worktree;
  if (!cwd) return null; // No recorded checkout: short-circuit before touching git.
  const result = await isBranchAheadOfBase(task, cwd);
  return result === null ? null : result.aheadCount;
}

/**
 * Whether the card's written no-commit justification is accepted by a shipped evaluator. The cheap
 * task-field source is consulted first; the prompt-derived evaluator runs only when that answers
 * nothing, so the document read is spent only where it can change the verdict. A read failure is
 * surfaced as an exception the caller degrades open on — it is never read as "no justification".
 */
async function noCommitClaimAccepted(task: Task, store: TaskStore): Promise<boolean> {
  if (getNoCommitEligibilityReason(task) !== null) return true;
  const promptContent = await readTaskArtifact({ store }, task.id, "PROMPT.md");
  if (promptContent === undefined) return false;
  return evaluatePromptDerivedNoCommitEligibility(task, promptContent).eligible === true;
}

/**
 * Fill the pure module's observations. The justification is consulted only when the own-commit count
 * is a MEASURED zero — the only case where it can change the verdict — so a card that delivered
 * commits never spends a document read, and an unmeasured count never reaches the justification leg.
 */
export async function collectReviewEntryDeliveryProofObservations(
  task: Task,
  io: ReviewEntryDeliveryProofIo,
): Promise<ReviewEntryDeliveryProofObservations> {
  const ahead = await measureOwnCommitsAhead(task, io);
  if (ahead !== null && ahead > 0) {
    return { ownCommitsAhead: ahead, noCommitClaimAccepted: false };
  }
  if (ahead === null) {
    // The own-commit leg did not answer; the justification is moot and the module degrades open.
    return { ownCommitsAhead: null, noCommitClaimAccepted: false };
  }
  try {
    const accepted = await noCommitClaimAccepted(task, io.store);
    return { ownCommitsAhead: 0, noCommitClaimAccepted: accepted };
  } catch {
    // The justification leg could not be read. The proof is incomplete, so it degrades open rather
    // than refuse on a transient read: a refusal must rest on a completed measurement.
    return { ownCommitsAhead: null, noCommitClaimAccepted: false };
  }
}

/**
 * Convenience: fill the observations and render the verdict. Any unexpected measurement failure
 * degrades open; a refusal is only ever produced from a completed measurement.
 */
export async function resolveReviewEntryDeliveryProof(
  task: Task,
  io: ReviewEntryDeliveryProofIo,
): Promise<ReviewEntryDeliveryProofVerdict> {
  try {
    return evaluateReviewEntryDeliveryProof(await collectReviewEntryDeliveryProofObservations(task, io));
  } catch {
    return { allowed: true, reason: "proof-unavailable" };
  }
}