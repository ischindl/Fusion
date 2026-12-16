/*
FNXC:MergeNoProgressBound 2026-12-16-11:40 (RUFU-1289):
The merge lane's bounded no-progress verdict — the FN-7863 analogue for merges. The execute loop's
`task:execution-dispatch-loop-terminalized` bounds an execute loop by an unchanged progress signature;
the merge lane had no equivalent, so a merge that repeats one failing command forever was
indistinguishable from one running a long verification (measured: RUFU-864 spent 50 minutes merging
with zero queryable evidence). This module decides, from MONOTONIC WORK SIGNALS rather than elapsed
time, whether consecutive merge attempts advanced the plan; at the ceiling the lane terminalizes the
card with a named audit event instead of re-arming forever.

The signature anchors on terminal-step progress for the same reason FN-7941 anchored the execute loop
there: `currentStep`/status oscillation between attempts must not reset the streak, while real
done/skipped progress does. The episode lives on the `sourceMetadata` key-level carrier (the
RUFU-246/273/393 pattern), never under `mergeDetails`, because `cleanupMergeStateForReverification`
writes `mergeDetails: null` and a bound whose host can be erased by an unrelated cleanup can never be
reached.
*/
import type { Task } from "@fusion/core";
import { MERGE_NO_PROGRESS_METADATA_KEY } from "@fusion/core";

/** Maximum consecutive no-progress merge attempts before the lane terminalizes the card. */
export const MAX_MERGE_NO_PROGRESS_CYCLES = 6;

/** Error prefix the terminal park writes; the sentence names the remedy the way FN-7863's does. */
export const MERGE_NO_PROGRESS_EXHAUSTED_PREFIX = "MERGE_NO_PROGRESS_EXHAUSTED:";

/**
 * The no-progress episode register, stored at `sourceMetadata[MERGE_NO_PROGRESS_METADATA_KEY]`.
 * `signature` is the high-water work signature the streak was measured against; `cycleCount` counts
 * attempts that produced no forward progress; `firstAt`/`lastAt` bracket the episode.
 */
export interface MergeNoProgressEpisode {
  signature: string;
  cycleCount: number;
  firstAt: string;
  lastAt: string;
}

/**
 * The typed refusal the merge drain recognizes. Detect by `err.name` (the
 * VerificationError/MergeAbortedError/WorkspaceTaskMergeError convention, robust across the
 * @fusion/core→@fusion/engine package boundary): the terminal park was already written at the gate,
 * so the drain must not consume merge retries or re-enqueue the card.
 */
export class MergeNoProgressExhaustedError extends Error {
  override name = "MergeNoProgressExhaustedError";
  constructor(message: string) {
    super(message);
  }
}

/** Count plan-level terminal steps: the monotonic progress signal the streak anchors on. */
function countTerminalSteps(task: Task): number {
  return task.steps?.filter((step) => step.status === "done" || step.status === "skipped").length ?? 0;
}

/**
 * Build the merge work signature. Deliberately task-derived only (no git reads): a signature that
 * needs a repository read to compute would make the bound depend on infrastructure that can fail,
 * and an unreadable repository must never mass-terminalize real merges.
 */
export function buildMergeWorkSignature(task: Task): string {
  return JSON.stringify({
    terminalStepCount: countTerminalSteps(task),
    totalSteps: task.steps?.length ?? 0,
  });
}

function parseSignature(signature: string | null | undefined): { terminalStepCount: number; totalSteps: number } | null {
  if (!signature) return null;
  try {
    const parsed = JSON.parse(signature) as { terminalStepCount?: unknown; totalSteps?: unknown };
    if (typeof parsed.terminalStepCount !== "number" || typeof parsed.totalSteps !== "number") return null;
    return { terminalStepCount: parsed.terminalStepCount, totalSteps: parsed.totalSteps };
  } catch {
    return null;
  }
}

/**
 * High-water derivation, mirroring FN-7941's execute-loop shape: current progress is derived by
 * parsing the signature builder's own output (so the two cannot drift), and forward progress is
 * strictly-greater terminal-step count. The stored signature never regresses.
 */
export function buildMergeWorkHighWaterSignature(
  task: Task,
  previousSignature: string | null | undefined,
): { signature: string; madeForwardProgress: boolean } {
  const current = parseSignature(buildMergeWorkSignature(task));
  const currentTerminalStepCount = current?.terminalStepCount ?? countTerminalSteps(task);
  const totalSteps = current?.totalSteps ?? (task.steps?.length ?? 0);
  const previous = parseSignature(previousSignature);
  const previousTerminalStepCount = previous?.terminalStepCount ?? currentTerminalStepCount;
  const madeForwardProgress = previous != null && currentTerminalStepCount > previousTerminalStepCount;
  return {
    signature: JSON.stringify({
      terminalStepCount: Math.max(previousTerminalStepCount, currentTerminalStepCount),
      totalSteps,
    }),
    madeForwardProgress,
  };
}

/** Read and validate the stored episode. A malformed register reads as absent (fail-open to a fresh episode). */
export function readMergeNoProgressEpisode(task: Task): MergeNoProgressEpisode | null {
  const raw = task.sourceMetadata?.[MERGE_NO_PROGRESS_METADATA_KEY];
  if (!raw || typeof raw !== "object") return null;
  const episode = raw as Record<string, unknown>;
  if (typeof episode.signature !== "string" || typeof episode.cycleCount !== "number") return null;
  if (typeof episode.firstAt !== "string" || typeof episode.lastAt !== "string") return null;
  if (!Number.isInteger(episode.cycleCount) || episode.cycleCount < 0) return null;
  return {
    signature: episode.signature,
    cycleCount: episode.cycleCount,
    firstAt: episode.firstAt,
    lastAt: episode.lastAt,
  };
}

/** The four structural exemptions. Each is a state where counting would punish the card for a condition it does not own. */
export type MergeNoProgressExemption =
  /** `autoMerge: false` — the human-review terminal contract; the merge lane must not terminalize what a human owns. */
  | "auto-merge-off"
  /** The card is paused (engine or operator); a paused card's merge is not an attempt by this lane. */
  | "task-paused"
  /** Shared-branch group members land through the group path; the per-card bound would misattribute group activity. */
  | "shared-branch-group"
  /** A live merge session already owns this card; this call is not a fresh attempt. */
  | "live-session";

/**
 * Classify structural exemptions. Evaluated BEFORE any signature work: an exempt card neither counts
 * nor resets — its episode (if any) stays exactly as it was, because the condition that exempts it is
 * not progress and not a loop.
 */
export function classifyMergeNoProgressExemption(
  task: Task,
  options: { liveSession: boolean },
): MergeNoProgressExemption | null {
  if (task.autoMerge === false) return "auto-merge-off";
  if (task.paused === true || task.userPaused === true) return "task-paused";
  if (task.branchContext?.assignmentMode === "shared") return "shared-branch-group";
  if (options.liveSession) return "live-session";
  return null;
}

export type MergeNoProgressDecision =
  | { action: "exempt"; reason: MergeNoProgressExemption }
  /** No episode yet, or the plan advanced: start (or restart) the streak at zero. */
  | { action: "reset"; signature: string }
  /** No forward progress: the streak grew; `terminalize` is true at the ceiling. */
  | { action: "count"; episode: MergeNoProgressEpisode; cycleCount: number; terminalize: boolean };

/**
 * The pure decision the merge entry point acts on. Pure by construction: no clock reads beyond the
 * optional `now` the caller injects, no store reads, no git — the same sample in, the same decision
 * out, which is what makes the ceiling testable and the audit row honest.
 */
export function evaluateMergeNoProgress(
  task: Task,
  options: { liveSession: boolean; now?: string },
): MergeNoProgressDecision {
  const exemption = classifyMergeNoProgressExemption(task, options);
  if (exemption) return { action: "exempt", reason: exemption };
  const now = options.now ?? new Date().toISOString();
  const episode = readMergeNoProgressEpisode(task);
  const { signature, madeForwardProgress } = buildMergeWorkHighWaterSignature(task, episode?.signature);
  if (!episode || madeForwardProgress) {
    return { action: "reset", signature };
  }
  const cycleCount = episode.cycleCount + 1;
  return {
    action: "count",
    episode: { signature, cycleCount, firstAt: episode.firstAt, lastAt: now },
    cycleCount,
    terminalize: cycleCount >= MAX_MERGE_NO_PROGRESS_CYCLES,
  };
}

/** The terminal error sentence, shaped after FN-7863's dispatch-loop park. */
export function buildMergeNoProgressExhaustedError(cycleCount: number, signature: string): string {
  return `${MERGE_NO_PROGRESS_EXHAUSTED_PREFIX} merge lane attempted ${cycleCount} consecutive merges with no forward progress (last signature=${signature}). No further automatic merge retries will run. Manually retry, decompose, or rescope the task.`;
}