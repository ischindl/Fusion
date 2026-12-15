/*
FNXC:TaskVerificationRequest 2026-12-14-13:20:
The chat-queued verification pipeline had exactly ONE consumer: the executor single-session path in
`run-implementation.ts` (the `runPendingTaskVerification` claim site). A card whose live session ended
(merged, deferred, post-merge hold) therefore left its `requested` row orphaned forever - measured on
STAS-552: request 316ad5c5 sat `requested` 10+ hours across two engine restarts with no runner claiming
it, while the finalize lane waited on evidence that condition excluded producing. This module is the
missing engine-owned owner.

Contract (RUFU-1442):
- aged `requested` rows whose task HAS a usable checkout are claimed via the existing CAS
  (`claimTaskVerificationRequest`, status="requested" guard - two concurrent sweeps dispatch one request
  exactly once) and run through the SAME resource-bounded `runVerificationCommand` the live-session claim
  site uses, finishing passed/failed exactly like it;
- aged `requested` rows whose task has NO usable checkout end terminal `rejected` with a fixed-vocabulary
  reason and ONE card History line - never a silent `requested` forever, never a fabricated `passed`;
- `running` rows older than a code-owned stale floor (a dead runner's orphan, e.g. after an engine
  restart between claim and finish) are reclaimed terminal `failed` with a named reason - never deleted;
- checkout usability is decided by the fork-free lane-leg probe (`inspectLaneLegLocal`), never bare
  `existsSync`: a folder that is not a repository root must classify as no-checkout (RUFU-425 "the path
  answers for itself").
*/

import type { TaskStore, TaskVerificationRequest } from "@fusion/core";
import { isTaskNotFoundError } from "@fusion/core";
import { inspectLaneLegLocal, type LaneLegLocalState } from "../worktree/lane-legs.js";
import { runVerificationCommand } from "./run-verification-tool.js";
import { emitBoundedRunAudit, type RunAuditSinkHost } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";
import * as logger from "../logger.js";

const log = logger.createLogger("detached-verification");

/*
FNXC:TaskVerificationRequest 2026-12-14-13:20:
Age floors are code-owned, not settings: the request floor exists so a request younger than one session
handoff belongs to the live-session claim path (which runs FIRST and keeps its byte-identical behavior),
and the stale-running floor must exceed the runner's own hard timeout ceiling (MAX_TIMEOUT_SEC = 1800 s)
so a genuinely-running detached command is never reclaimed under a live runner.
*/
/** A `requested` row younger than this may still be claimed by a live session; below the floor the sweep never touches it. */
export const DETACHED_VERIFICATION_REQUEST_AGE_FLOOR_MS = 10 * 60_000;
/** A `running` row older than this has no plausible live runner (max command bound is 30 min + margin). */
export const DETACHED_VERIFICATION_STALE_RUNNING_FLOOR_MS = 45 * 60_000;
/** Bounded page size: one pass touches at most this many candidates per status. */
export const DETACHED_VERIFICATION_PAGE_LIMIT = 5;
/** History-line dedupe window for the rejection narration (the row is terminal, so this only bounds re-narration). */
export const DETACHED_VERIFICATION_HISTORY_WINDOW_MS = 24 * 60 * 60_000;

/**
 * FNXC:TaskVerificationRequest 2026-12-14-13:20:
 * The rejection vocabulary is CLOSED: a fixed cause plus, for an unusable checkout, the lane-leg probe's
 * own closed state enum. No free text beyond these - the row is readable by anything with query access.
 */
export const DETACHED_VERIFICATION_REJECTION_CAUSES = [
  "no-checkout",
  "task-missing",
  "stale-runner-reclaimed",
] as const;
export type DetachedVerificationRejectionCause = (typeof DETACHED_VERIFICATION_REJECTION_CAUSES)[number];
/** `checkout-unusable:<state>` where <state> is the closed LaneLegLocalState enum minus `own-checkout`. */
export function detachedVerificationCheckoutRejectionReason(state: LaneLegLocalState): string {
  return `checkout-unusable:${state}`;
}

/** Audit event names. Outside the curated delivery-pipeline catalogue; prose-documented in docs/run-audit.md. */
export const DETACHED_VERIFICATION_RUN_EVENT = "task:detached-verification-run";
export const DETACHED_VERIFICATION_REJECTED_EVENT = "task:detached-verification-rejected";

export interface DetachedVerificationSettings {
  verificationCommandTimeoutMs?: number;
  verificationCpuQuotaPercent?: number;
  verificationCpuIoWeight?: number;
  verificationMemoryMaxMb?: number;
}

export interface DetachedVerificationRunnerDeps {
  store: Pick<TaskStore,
    "listTaskVerificationRequestsByStatus"
    | "claimTaskVerificationRequest"
    | "finishTaskVerificationRequest"
    | "getTask"
    | "logEntryOnce"
  >;
  settings?: DetachedVerificationSettings;
  /** Injectable clock so the age floors are testable without waiting. */
  now?: () => number;
  /** Test seam: the shared bounded runner. Production always uses the real one. */
  runVerification?: typeof runVerificationCommand;
  /** Test seam: the fork-free checkout classifier. Production always uses the real one. */
  inspectCheckout?: (path: string) => Promise<LaneLegLocalState>;
}

export interface DetachedVerificationSweepSummary {
  /** Aged `requested` rows examined this pass. */
  requestedSeen: number;
  /** Claimed and run to a terminal status this pass. */
  requestedRun: number;
  /** Terminally `rejected` for a missing/unusable checkout or a missing task row. */
  requestedRejected: number;
  /** Claims lost to a racing consumer (live session or a concurrent sweep) - a silent skip by design. */
  claimLost: number;
  /** Stale `running` rows reclaimed terminal `failed`. */
  staleRunningReclaimed: number;
  /** Candidates whose own handling threw; the pass continues past them. */
  candidateFailures: number;
}

function isoBefore(nowMs: number, floorMs: number): string {
  return new Date(nowMs - floorMs).toISOString();
}

async function emitDetachedAudit(
  deps: DetachedVerificationRunnerDeps,
  taskId: string,
  requestId: string,
  mutationType: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await emitBoundedRunAudit(deps.store as RunAuditSinkHost, {
    taskId,
    agentId: "self-healing",
    runId: generateSyntheticRunId("detached-verification", taskId),
    domain: "database",
    mutationType,
    target: taskId,
    // Ids and fixed enums only: never the command text, stdout, stderr, or paths.
    metadata: { taskId, requestId, ...metadata },
  });
}

/**
 * One pass of the detached verification owner. Aged `requested` rows are claimed and run (usable checkout)
 * or terminally rejected (no usable checkout); stale `running` rows are reclaimed. Each candidate is
 * isolated: a throw in one never fails the pass beyond the counted `candidateFailures`.
 */
export async function runDetachedVerificationSweep(
  deps: DetachedVerificationRunnerDeps,
): Promise<DetachedVerificationSweepSummary> {
  const now = (deps.now ?? Date.now)();
  const store = deps.store;
  const summary: DetachedVerificationSweepSummary = {
    requestedSeen: 0, requestedRun: 0, requestedRejected: 0, claimLost: 0, staleRunningReclaimed: 0, candidateFailures: 0,
  };

  // Dead-runner recovery FIRST: a reclaimed row frees the task for the requested arm below in the same pass.
  const staleRunning = await store.listTaskVerificationRequestsByStatus(
    "running", isoBefore(now, DETACHED_VERIFICATION_STALE_RUNNING_FLOOR_MS), DETACHED_VERIFICATION_PAGE_LIMIT,
  );
  for (const request of staleRunning) {
    try {
      const finished = await store.finishTaskVerificationRequest(
        request.taskId, request.requestId, "failed", undefined, "stale-runner-reclaimed",
      );
      if (!finished) continue; // Another consumer settled it first; a reclaim is not an attempt.
      summary.staleRunningReclaimed += 1;
      await emitDetachedAudit(deps, request.taskId, request.requestId, DETACHED_VERIFICATION_REJECTED_EVENT, {
        reason: "stale-runner-reclaimed" as const,
      });
    } catch {
      summary.candidateFailures += 1;
    }
  }

  const requested = await store.listTaskVerificationRequestsByStatus(
    "requested", isoBefore(now, DETACHED_VERIFICATION_REQUEST_AGE_FLOOR_MS), DETACHED_VERIFICATION_PAGE_LIMIT,
  );
  summary.requestedSeen = requested.length;

  // Candidates are independent cards, so they run concurrently; each command carries its own bounded
  // timeout, so the pass wall time stays near ONE command bound rather than page-size times it.
  await Promise.allSettled(requested.map(async (request) => {
    try {
      const outcome = await processRequestedCandidate(deps, request);
      if (outcome === "ran") summary.requestedRun += 1;
      else if (outcome === "rejected") summary.requestedRejected += 1;
      else summary.claimLost += 1;
    } catch {
      summary.candidateFailures += 1;
    }
  }));

  return summary;
}

async function processRequestedCandidate(
  deps: DetachedVerificationRunnerDeps,
  request: TaskVerificationRequest,
): Promise<"ran" | "rejected" | "claim-lost"> {
  const store = deps.store;

  // Resolve the task row ONCE. A PROVEN missing row is a named rejection; a read that merely failed is
  // unknown and must never terminalize the request (the RUFU-425 no-false-proof rule), so it throws into
  // the caller's per-candidate catch and the row stays for a later pass. `worktree` stays undefined while
  // the task row is unresolved; an empty string means the row resolved but records no checkout.
  let worktree: string | undefined;
  try {
    const task = await store.getTask(request.taskId);
    worktree = typeof task.worktree === "string" ? task.worktree.trim() : "";
  } catch (error) {
    if (!isTaskNotFoundError(error)) throw error;
    worktree = undefined;
  }

  let rejectionReason: string | undefined;
  if (worktree === undefined) {
    rejectionReason = "task-missing";
  } else if (!worktree) {
    rejectionReason = "no-checkout";
  } else {
    const inspect = deps.inspectCheckout ?? inspectLaneLegLocal;
    const state = await inspect(worktree);
    if (state !== "own-checkout") {
      rejectionReason = detachedVerificationCheckoutRejectionReason(state);
    }
  }

  if (rejectionReason) {
    // Claim BEFORE finishing: `finishTaskVerificationRequest`'s CAS only settles a `running` row, and
    // the claim CAS is the race protection against a live session or a concurrent sweep.
    const claimed = await store.claimTaskVerificationRequest(request.taskId, request.requestId);
    if (!claimed) return "claim-lost"; // Settled by another consumer first.
    const finished = await store.finishTaskVerificationRequest(
      request.taskId, claimed.requestId, "rejected", undefined, rejectionReason,
    );
    if (!finished) return "claim-lost";
    // ONE loud History line: a request that cannot run must never end silently.
    await store.logEntryOnce(request.taskId, {
      action: "detached-verification-rejected",
      outcome: rejectionReason,
      dedupeKey: `detached-verification-rejected:${request.requestId}`,
      windowMs: DETACHED_VERIFICATION_HISTORY_WINDOW_MS,
    });
    await emitDetachedAudit(deps, request.taskId, request.requestId, DETACHED_VERIFICATION_REJECTED_EVENT, {
      reason: rejectionReason,
    });
    return "rejected";
  }

  // Usable checkout: claim via CAS. A lost claim is a silent skip - the live-session path or a
  // concurrent sweep owns it now.
  const claimed = await store.claimTaskVerificationRequest(request.taskId, request.requestId);
  if (!claimed) return "claim-lost";
  // Unreachable by construction (an empty worktree was rejected above), but the guard keeps the type
  // honest instead of asserting it.
  if (!worktree) return "claim-lost";
  const checkoutDir = worktree;

  const startedAt = Date.now();
  try {
    const run = (deps.runVerification ?? runVerificationCommand);
    const result = await run({
      command: claimed.command,
      cwd: checkoutDir,
      timeoutMs: deps.settings?.verificationCommandTimeoutMs ?? 300_000,
      onHeartbeat: () => undefined, // No live session to nudge; the liveness seam covers the pending call.
      resourceBound: {
        cpuQuotaPercent: deps.settings?.verificationCpuQuotaPercent,
        cpuIoWeight: deps.settings?.verificationCpuIoWeight,
        memoryMaxMb: deps.settings?.verificationMemoryMaxMb,
      },
      auditHost: store as RunAuditSinkHost,
      taskId: request.taskId,
      resourceLane: "deterministic",
    });
    await store.finishTaskVerificationRequest(
      request.taskId, claimed.requestId, result.success ? "passed" : "failed",
      {
        success: result.success, exitCode: result.exitCode,
        durationMs: Date.now() - startedAt, timedOut: result.timedOut ?? false,
        stdoutTail: result.stdout.slice(-8_000), stderrTail: result.stderr.slice(-8_000),
      },
    );
    await emitDetachedAudit(deps, request.taskId, claimed.requestId, DETACHED_VERIFICATION_RUN_EVENT, {
      outcome: result.success ? "passed" : "failed",
    });
  } catch (error) {
    await store.finishTaskVerificationRequest(
      request.taskId, claimed.requestId, "failed", undefined,
      error instanceof Error ? error.message.slice(0, 1_000) : "Verification runner failed",
    );
    await emitDetachedAudit(deps, request.taskId, claimed.requestId, DETACHED_VERIFICATION_RUN_EVENT, {
      outcome: "failed",
    });
    log.debug(`detached-verification-runner: run failed for ${request.taskId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return "ran";
}