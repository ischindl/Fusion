import { exec } from "node:child_process";
import { promisify } from "node:util";
import { quoteShellArg } from "../executor/shell-quote.js";
import type { MergeContentDescriptor, Task, WorkflowStepResult, RunAuditEventInput } from "@fusion/core";
import { describeMergeContentShape } from "@fusion/core";
import { resolveDiffBaseRef } from "../executor/worktree-git-refs.js";
import { resolveIntegrationBranch } from "./integration-branch.js";
import { probeSingularReviewDiffFingerprint } from "../worktree/review-diff-fingerprint.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import {
  captureWorkspaceReviewEvidence,
  WorkspaceMemberEvidenceError,
} from "../worktree/workspace-review-evidence.js";

const execAsync = promisify(exec);

export type MergeContentCaptureDeps = {
  workspaceRootDir: string;
  settings: Record<string, unknown>;
};

/**
 * Controls which ref the SINGULAR leg measures. Workspace members are unaffected either way — they
 * already measure `entry.branch` in `captureWorkspaceReviewEvidence`.
 *
 * - `undefined` (no options passed): derive `task.branch`. Every door that asks "does this match what
 *   the reviewer approved?" must measure the same ref the dispatch lane measured, or a drifted checkout
 *   makes one honest side look stale and the card reroutes forever.
 * - a string: measure that branch.
 * - `null`: stay on `HEAD`. The explicit opt-out for a caller that deliberately captures a different
 *   tree than the card's branch; naming it here keeps the exception reviewable instead of a silent
 *   caller that simply forgot the branch.
 */
export type MergeContentCaptureOptions = {
  branchRef?: string | null;
  /*
  FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
  Optional store for the base-drift observability. When present and the door's freshly resolved base
  disagrees with the base recorded on the approval row, ONE deduped `task:review-input-base-drift` audit
  row plus one History line are emitted. A store-less capture (existing callers) changes no outcome —
  the disagreement is observable, never a merge decision.
  */
  store?: ReviewInputBaseDriftStore;
};

/** Minimal store surface the drift emit needs; production passes the real TaskStore. */
export type ReviewInputBaseDriftStore = {
  recordRunAuditEvent?: (input: RunAuditEventInput) => unknown;
  logEntry: (taskId: string, message: string) => Promise<unknown> | unknown;
  logEntryOnce?: (taskId: string, entry: { action: string; outcome: string; dedupeKey: string; windowMs: number }) => Promise<unknown> | unknown;
};

/*
FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
The base-drift signal. ONE deduped audit row per (card, gate, recorded/resolved pair) episode with a
refresh floor, plus ONE History line through the once-seam — a disagreement between the base recorded
with the approval and the base the door resolves is a platform defect signal with an owner, never a
merge-blocker sentence handed to a human. Metadata is ids/SHAs/fixed enums only: no diff, no file list,
no error prose, no remote URL. Emission is best-effort through `emitBoundedRunAudit`, so an absent,
throwing, rejecting, hanging, or late-settling sink cannot change the door's answer or delay it.
*/
const REVIEW_INPUT_BASE_DRIFT_REFRESH_FLOOR_MS = 15 * 60 * 1000;
const REVIEW_INPUT_BASE_DRIFT_DEDUPE_CAP = 256;
const reviewInputBaseDriftLastEmittedAt = new Map<string, number>();
const reviewInputBaseDriftLoggedKeys = new Set<string>();

export type ReviewInputBaseDriftInput = {
  store: ReviewInputBaseDriftStore;
  taskId: string;
  workflowStepId?: string;
  recordedBaseSha: string;
  resolvedBaseSha?: string;
  resolvedProvenance?: string;
};

export function emitReviewInputBaseDrift(input: ReviewInputBaseDriftInput): void {
  const now = Date.now();
  const dedupeKey = `${input.taskId}:${input.workflowStepId ?? "-"}:${input.recordedBaseSha}:${input.resolvedBaseSha ?? "none"}`;
  const last = reviewInputBaseDriftLastEmittedAt.get(dedupeKey);
  if (last !== undefined && now - last < REVIEW_INPUT_BASE_DRIFT_REFRESH_FLOOR_MS) return;
  if (reviewInputBaseDriftLastEmittedAt.size >= REVIEW_INPUT_BASE_DRIFT_DEDUPE_CAP) {
    const oldest = reviewInputBaseDriftLastEmittedAt.keys().next();
    if (!oldest.done) reviewInputBaseDriftLastEmittedAt.delete(oldest.value);
  }
  reviewInputBaseDriftLastEmittedAt.set(dedupeKey, now);

  const sentence = input.resolvedBaseSha
    ? `[review-base] The review approval recorded base ${input.recordedBaseSha.slice(0, 10)} but the merge door resolved ${input.resolvedBaseSha.slice(0, 10)}`
      + ` (${input.resolvedProvenance ?? "unknown"}) for the same head — the two lanes measured from different bases. Recorded as a platform defect signal (task:review-input-base-drift); no human action changes the answer.`
    : `[review-base] The review approval recorded base ${input.recordedBaseSha.slice(0, 10)} no longer resolves in the checkout — the door could not re-measure it. Recorded as a platform defect signal (task:review-input-base-drift).`;

  void (async () => {
    try {
      await emitBoundedRunAudit(input.store, {
        taskId: input.taskId,
        agentId: "review-base-authority",
        runId: `review-input-base-drift:${input.taskId}`,
        domain: "git",
        mutationType: "task:review-input-base-drift",
        target: input.taskId,
        metadata: {
          taskId: input.taskId,
          ...(input.workflowStepId ? { workflowStepId: input.workflowStepId } : {}),
          recordedBaseSha: input.recordedBaseSha,
          ...(input.resolvedBaseSha ? { resolvedBaseSha: input.resolvedBaseSha } : {}),
          ...(input.resolvedProvenance ? { resolvedProvenance: input.resolvedProvenance } : {}),
          outcome: input.resolvedBaseSha ? "base-moved" : "recorded-base-unresolvable",
        },
      });
    } catch {
      // Bounded seam already absorbs sink failure; this catch keeps the History half independent.
    }
    try {
      if (typeof input.store.logEntryOnce === "function") {
        await input.store.logEntryOnce(input.taskId, {
          action: sentence,
          outcome: "review-input-base-drift",
          dedupeKey: `review-input-base-drift:${dedupeKey}`,
          windowMs: REVIEW_INPUT_BASE_DRIFT_REFRESH_FLOOR_MS,
        });
      } else if (!reviewInputBaseDriftLoggedKeys.has(dedupeKey)) {
        reviewInputBaseDriftLoggedKeys.add(dedupeKey);
        await input.store.logEntry(input.taskId, sentence);
      }
    } catch {
      // History is best-effort observability; the door's answer is already decided.
    }
  })();
}

/*
FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
The base frozen with the latest content-review approval that recorded one. Absence (legacy rows, or a
card whose review never recorded a base) means unknown: the door falls back to today's derivation and
NEVER treats absence as drift.
*/
function recordedReviewInputBaseFromRows(task: Task): { baseSha: string; workflowStepId?: string } | undefined {
  const results: readonly WorkflowStepResult[] = task.workflowStepResults ?? [];
  for (let i = results.length - 1; i >= 0; i--) {
    const result = results[i];
    if (!result.reviewInputBaseSha) continue;
    if (result.reviewKind === "code" || result.reviewInputFingerprint !== undefined) {
      return { baseSha: result.reviewInputBaseSha, ...(result.workflowStepId ? { workflowStepId: result.workflowStepId } : {}) };
    }
  }
  return undefined;
}

/*
FNXC:MergeContentDescriptor 2026-08-23-07:14:
FN-180 requires every merge-start door to use content proof in the task's own
shape. This asynchronous capture stays outside synchronous queue ticks: Git
failure becomes an unavailable descriptor and the positive approval gate defers.
*/
export async function captureMergeContentDescriptor(
  task: Task,
  deps: MergeContentCaptureDeps,
  options?: MergeContentCaptureOptions,
): Promise<MergeContentDescriptor> {
  if (describeMergeContentShape(task) === "workspace") {
    try {
      const evidence = await captureWorkspaceReviewEvidence({
        task,
        workspaceRootDir: deps.workspaceRootDir,
        settings: deps.settings,
      });
      return {
        kind: "workspace",
        repositories: {
          state: "captured",
          fingerprints: Object.fromEntries(evidence.repositories
            .filter((repository) => repository.fingerprint)
            .map((repository) => [repository.repository, repository.fingerprint!])),
          inScopeModified: [...evidence.modifiedRepositories].sort(),
        },
      };
    } catch (error) {
      /*
      FNXC:WorkspaceReviewEvidence 2026-10-03-00:57 (RUFU-519): the reason is the only thing that survives
      into `getTaskMergeBlocker` and the sweep's `gatesSatisfied`, so a swallowed git error made a card
      that could never be merge look like a card that was merely not ready yet. Keep the generic bucket
      for unknown failures, name the known one.
      */
      return {
        kind: "workspace",
        repositories: {
          state: "unavailable",
          reason: error instanceof WorkspaceMemberEvidenceError
            ? error.classification
            : "workspace-evidence-capture-failed",
        },
      };
    }
  }

  /*
  FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
  The door no longer re-derives the base the approval's fingerprint was measured against. It reads the
  base FROZEN with the approval (`reviewInputBaseSha` on the latest content-review row) and measures the
  same head from it, falling back to today's derivation only when no base was recorded (legacy rows,
  where absence means unknown, never drift). Every base leg — the recorded-base leg, the merge-base
  fallback, and the remote-tracking descendant probe — measures from the CONFIGURED integration branch
  (`task.baseBranch` first, matching `resolveTaskMergeTarget`'s precedence; else the project's
  integration-branch ladder), never from whichever remote happens to resolve first.
  */
  const recordedReviewBase = recordedReviewInputBaseFromRows(task);
  let integrationBranch: string | undefined;
  try {
    integrationBranch = task.baseBranch?.trim()
      || await resolveIntegrationBranch(deps.workspaceRootDir, deps.settings as Parameters<typeof resolveIntegrationBranch>[1]);
  } catch {
    integrationBranch = undefined;
  }
  /*
  FNXC:MergeDoorCheckoutFallback 2026-12-15-00:31 (RUFU-1479):
  Recovery clears stale worktree pointers but keeps the re-derivable branch
  (auto-recover-worktree-session.ts), and `probeSingularReviewDiffFingerprint`'s FIRST line
  (`if (!worktreePath)` -> `unavailable`/`missing-worktree-or-base`) short-circuits before the RUFU-521
  branch legs ever run - so a card with a recorded fingerprinted approval and no checkout pointer was
  refused `unprovable-content` forever. Measured 2026-12-15: 9 of 11 in-review cards on the rufu board
  sat in exactly that shape (RUFU-847 and siblings) with no lane re-acquiring before the content proof.
  A commit-to-commit `git diff base..branch` needs neither a dedicated checkout nor the branch checked
  out anywhere - local refs are shared across every worktree of the repository - so when the pointer is
  gone but the effective branchRef is named, measure from the project checkout (`deps.workspaceRootDir`).
  Two invariants:
  1. Negative-contract preservation: for a card with NO worktree pointer, every `unavailable` answer
     keeps the pre-fallback reason `missing-worktree-or-base` byte-for-byte (the zero-commit approval
     keys on that literal; the RUFU-365/RUFU-384 discharge depends on it structurally). The fallback
     only ever ADDS positive measurements (fingerprint/empty).
  2. The correctness gate is unchanged: the fingerprint comparison against the recorded approval remains
     the only authority. A fallback measurement from the wrong repository (a cross-repo card whose branch
     is not in this one) cannot resolve the ref -> the refusal stands; a resolved-but-different diff
     cannot match the recorded fingerprint.
  */
  const branchRef = options?.branchRef === undefined ? task.branch : options.branchRef;
  const recordedWorktree = task.worktree?.trim() || undefined;
  const fallbackRoot = !recordedWorktree && branchRef?.trim() && deps.workspaceRootDir?.trim()
    ? deps.workspaceRootDir
    : undefined;
  const measurementPath = recordedWorktree ?? fallbackRoot;
  const baseRef = measurementPath
    ? await resolveDiffBaseRef(measurementPath, {
        baseCommitSha: recordedReviewBase?.baseSha ?? task.baseCommitSha,
        ...(integrationBranch !== undefined ? { integrationBranch } : {}),
        /*
        FNXC:ReviewInputProofBase 2026-12-13-12:58 (RUFU-1066):
        The merge door's capture is a CONTENT PROOF, so it refuses the authority's terminal `HEAD~1`
        fallback: a card with no recorded base and no resolvable fork point answers `unavailable`
        (fail closed) instead of a fingerprint measured from one arbitrary commit that the review side
        never approved. Ported from RUFU-342's `resolveContentProofBaseRef` as an option on the landed
        authority (RUFU-734), never as a second resolver.
        */
        allowHeadFallback: false,
      })
    : undefined;
  /*
  FNXC:ReviewInputProof 2026-11-10-23:31 (RUFU-521):
  The singular door measured `base..HEAD`, the mutable checkout tip, while the fingerprint it compares
  against came from the review. One reclaimed checkout parked off the branch made the two disagree: the
  card with commits read as the `empty-review-input:v1` sentinel and either auto-passed on a matching
  no-commit claim or raised a false `stale_content` REVISE (RUFU-290). The door now asks the same
  question the review answered — what does this card's own branch deliver — and an unresolvable branch
  names itself as `branch-ref-unresolvable` instead of ever resolving to `empty`. Workspace members
  already measured `entry.branch` here and at `merger-ai.ts`'s per-repository leg; this closes the
  singular half of that same rule.
  */
  const probe = await probeSingularReviewDiffFingerprint({
    worktreePath: measurementPath,
    recordedBaseCommitSha: baseRef,
    branchRef: branchRef ?? undefined,
    ...(integrationBranch !== undefined ? { integrationBranch } : {}),
  });
  /*
  FNXC:MergeDoorCheckoutFallback 2026-12-15-00:31 (RUFU-1479):
  Invariant 1 made structural: a no-worktree card's unavailable answers keep the pre-fallback reason
  byte-for-byte, so the zero-commit approval's `CORE_MISSING_CHECKOUT_DIFF_REASON` key and the
  RUFU-365/RUFU-384 discharge keep answering exactly what they answered before this fallback existed.
  */
  const settledProbe = !recordedWorktree && probe.state === "unavailable"
    ? ({ state: "unavailable", reason: "missing-worktree-or-base" } as const)
    : probe;
  /*
  FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
  When the base the probe actually measured differs from the base recorded with the approval, that is
  a platform defect signal (one deduped audit row + one History line), never a merge-blocker sentence
  for a human: the door's own classification stays byte-identical and the recovery lane owns the park.
  */
  if (recordedReviewBase && options?.store && settledProbe.state !== "unavailable" && settledProbe.baseSha !== recordedReviewBase.baseSha) {
    emitReviewInputBaseDrift({
      store: options.store,
      taskId: task.id,
      ...(recordedReviewBase.workflowStepId ? { workflowStepId: recordedReviewBase.workflowStepId } : {}),
      recordedBaseSha: recordedReviewBase.baseSha,
      ...(settledProbe.baseSha ? { resolvedBaseSha: settledProbe.baseSha } : {}),
      ...(settledProbe.baseProvenance ? { resolvedProvenance: settledProbe.baseProvenance } : {}),
    });
  }
  return { kind: "singular", diff: settledProbe };
}

/*
FNXC:GateReleaseAuthority 2026-11-24-20:04 (RUFU-604):
Which git shape a stale approval is sitting in. The card that produced this measured one sentence in two
shapes - RUFU-558's reviewed commit IS an ancestor of the tip (the tip advanced over it) and RUFU-760's is
NOT (history diverged under a rebase, so the approved content is not in the branch at all). The release
refusal is identical either way; the operator remedy is not (re-review the new commits versus reconcile the
branch first), so the code that names the refusal names the shape too.

Tri-state by necessity: git's own exit code 1 is a PROVEN divergence, while any other failure (no such
object, unreadable repository, timeout) is `unknown`, and `unknown` must never be collapsed into
`diverged` - that would let an unreadable repository be reported as a history the engine proved. This is
the same reading `worktree-create-outer.ts` applies to its own ancestor checks.
*/
export type ReviewedCommitAncestry = "ancestor" | "diverged" | "unknown";

export async function probeReviewedCommitAncestry(
  rootDir: string,
  reviewedCommitSha: string,
  tipRef: string,
): Promise<ReviewedCommitAncestry> {
  if (!reviewedCommitSha || !tipRef) return "unknown";
  try {
    await execAsync(`git merge-base --is-ancestor ${quoteShellArg(reviewedCommitSha)} ${quoteShellArg(tipRef)}`, {
      cwd: rootDir,
      timeout: 10_000,
    });
    return "ancestor";
  } catch (err) {
    // Exit code 1 is git's definitive "not an ancestor"; anything else is an unprobed repository.
    return (err as { code?: number }).code === 1 ? "diverged" : "unknown";
  }
}
