/*
FNXC:MergeLaneEvidence 2026-12-16-10:40 (RUFU-1289):
The AI merge lane consumed a whole budget while writing ZERO rows to the canonical activity stream:
the only `recordAgentActivity` call in the merge lane was merger.ts's single `task:completed` row, so
an operator watching the Activity panel saw nothing for 50 minutes of merge and a stuck merge was
indistinguishable from a slow one. This module is the merge lane's one narrow recorder: one row per
merge stage, tagged with the closed step and outcome enums, attributed through the `merger` lane
sentinel (already admitted by `AGENT_ACTIVITY_LANE_SENTINELS`) when no roster agent id exists, and
fail-soft by contract — monitoring must never block, delay, or fail a merge, which is why the one
existing merger activity write is already wrapped in a catch and the store write here is raced against
a code-owned timeout so a never-settling sink cannot wedge the lane either.

Metadata discipline (docs/agent-activity-contract.md): ids, counts, closed enums, and the landing sha
ONLY. No command text, no stderr, no diffs, no reviewer prose, no file paths — paths belong on the
task row, never on an activity row. Step identity rides the metadata enums; the derived event id's
`discriminator` combines step + outcome + attempt (+ repo key + sha) so a `started` row and its
terminal row can never collide on the derived id.
*/
import type { TaskStore } from "@fusion/core";
import { resolveAgentActivityAttribution } from "@fusion/core";
import { createLogger } from "../logger.js";

/** Closed merge-stage vocabulary; mirrors `AGENT_ACTIVITY_MERGE_STEPS` in core. */
export type MergeStepName = "clean-room" | "dependency-sync" | "apply" | "conflict-arbitration" | "land-proof";
/** Closed outcome vocabulary; mirrors `AGENT_ACTIVITY_MERGE_STEP_OUTCOMES` in core. */
export type MergeStepOutcome = "started" | "passed" | "failed" | "blocked" | "unavailable";

/**
 * Wall-clock bound on ONE activity emit. A monitoring row must never become a lifecycle dependency:
 * a store write that throws is swallowed after a warning, and a store write that never settles loses
 * only this row after this bound — the merge proceeds either way.
 */
export const MERGE_ACTIVITY_EMIT_TIMEOUT_MS = 2_000;

const mergeActivityLog = createLogger("merge-activity");

export interface MergeStepContext {
  store: TaskStore;
  taskId: string;
  step: MergeStepName;
  outcome: MergeStepOutcome;
  /** 0-based attempt counter: a corrective pass or a rebuild is the same step with a higher attempt. */
  attempt?: number;
  /** `land-proof` only: whether a landing was actually recorded (`false` on a refused landing). */
  landed?: boolean;
  /** `land-proof` only: the landing commit sha. Present ONLY on a passing row that has one. */
  sha?: string;
  /** Workspace lane: the repo-relative key, so each repository is distinguishable by the discriminator — never by a path in metadata. */
  repoKey?: string;
  /** The task's assigned agent id when the caller knows it; absent falls back to the `merger` lane sentinel. */
  assignedAgentId?: string | null;
}

/** The transition natural key for a merge step row. Never a fresh timestamp or random value. */
export function buildMergeStepDiscriminator(ctx: MergeStepContext): string {
  const parts = [ctx.step, ctx.outcome, String(ctx.attempt ?? 0)];
  if (ctx.repoKey !== undefined) parts.push(ctx.repoKey);
  if (ctx.sha !== undefined) parts.push(ctx.sha);
  return parts.join(":");
}

/** The sanitized-boundary payload: enums, counts, booleans, and the landing sha only. */
export function buildMergeStepMetadata(ctx: MergeStepContext): Record<string, unknown> {
  const metadata: Record<string, unknown> = { step: ctx.step, outcome: ctx.outcome };
  if (ctx.attempt !== undefined) metadata.attempt = ctx.attempt;
  if (ctx.landed !== undefined) metadata.landed = ctx.landed;
  if (ctx.sha !== undefined) metadata.sha = ctx.sha;
  return metadata;
}

/**
 * Record ONE merge step row on the activity stream. Never throws: a throwing store write is warned
 * and swallowed, and a never-settling store write loses only this row after
 * {@link MERGE_ACTIVITY_EMIT_TIMEOUT_MS}. Returns after the emit settles or is abandoned.
 */
export async function recordMergeStep(ctx: MergeStepContext): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const attributionClaim = resolveAgentActivityAttribution(
      [{ id: ctx.assignedAgentId ?? "merger", provenance: ctx.assignedAgentId ? "roster" : "lane" }],
      "merger",
    );
    const emit = ctx.store.recordAgentActivity({
      type: "merge:step",
      attributionClaim,
      taskId: ctx.taskId,
      occurredAt: new Date().toISOString(),
      discriminator: buildMergeStepDiscriminator(ctx),
      metadata: buildMergeStepMetadata(ctx),
    });
    const abandoned = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, MERGE_ACTIVITY_EMIT_TIMEOUT_MS);
      // The timer must never hold the event loop open on its own.
      if (typeof timer.unref === "function") timer.unref();
    });
    await Promise.race([emit.then(() => undefined), abandoned]);
  } catch (error) {
    // Monitoring never blocks, delays, or fails a merge: the row is lost, the lane is not.
    mergeActivityLog.warn(`merge step activity emit failed for ${ctx.taskId} step=${ctx.step} outcome=${ctx.outcome}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Map a dependency-sync outcome onto the closed activity vocabulary. A skipped stage is
 * `unavailable`, never `passed`: a stage that did not run must stay distinguishable from a stage
 * that ran and succeeded.
 */
export function mapDependencySyncActivity(
  decision: { installCommand?: string | null; skipped?: boolean; healed?: boolean },
): { outcome: MergeStepOutcome; attempt: number } {
  // `no-command` (installCommand === null) is `unavailable`: a stage with nothing to run is not a success.
  if (decision.installCommand === null) return { outcome: "unavailable", attempt: 0 };
  // `healed` is `ran` again after lockfile auto-heal: passed at a higher attempt of the same step.
  if (decision.healed === true) return { outcome: "passed", attempt: 1 };
  // `skipped-marker-match` is `unavailable`: a skipped stage stays distinguishable from one that ran.
  if (decision.skipped === true) return { outcome: "unavailable", attempt: 0 };
  return { outcome: "passed", attempt: 0 };
}

/** Wrap a merge agent so every invocation records an `apply` step pair (started, then passed/failed). */
export function withMergeStepActivity(
  agent: (cwd: string, prompt: string) => Promise<void>,
  base: Omit<MergeStepContext, "outcome" | "attempt" | "landed" | "sha">,
): (cwd: string, prompt: string) => Promise<void> {
  // Each invocation of the SAME injected agent is a higher attempt of the same step, never a new step.
  let attempt = 0;
  return async (cwd: string, prompt: string): Promise<void> => {
    const currentAttempt = attempt;
    attempt += 1;
    await recordMergeStep({ ...base, step: base.step, outcome: "started", attempt: currentAttempt });
    try {
      await agent(cwd, prompt);
    } catch (error) {
      await recordMergeStep({ ...base, step: base.step, outcome: "failed", attempt: currentAttempt });
      throw error;
    }
    await recordMergeStep({ ...base, step: base.step, outcome: "passed", attempt: currentAttempt });
  };
}