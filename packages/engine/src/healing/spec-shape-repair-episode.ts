/*
FNXC:SpecShapeRepair 2026-12-16-18:10 (RUFU-752):
A planning-lane duplicate-section refusal had NO recovery owner (RUFU-489 sat five days `failed`,
bound to an agent, its spec one the revision seam calls "nothing to change"). This card ships a
content-preserving repair at two seams; this module is the BOUND on that repair so a regenerating
planner cannot loop it forever, plus the operator-named terminal it earns when the bound is spent.

Modelled on `deterministic-spec-rejection.ts` (RUFU-485), with the one difference that matters: that
episode bounds a REFUSAL (identical verdict over unchanged bytes), this one bounds a REPAIR (a
granted content-preserving collapse over the same spec fingerprint). Both share the same discipline:
- keyed on a spec fingerprint, NOT on `task.status` (the repair/park writes status, so a
  status-keyed bound would restart on every escalation - RUFU-246's lesson);
- a genuinely different spec (the operator fixed the duplicate at its source) is a fresh episode
  with a full budget - the `input-changed` door RUFU-485 established, and the only door this park
  needs, because a card whose spec is genuinely fixed never reaches the lock-catch arm again;
- written at KEY level through `updateTaskAtomic`'s `sourceMetadataPatch`, never a whole-object
  replace, so a concurrent write to another `sourceMetadata` key is not clobbered.

This is deliberately NOT the shared `recoveryRetryCount` budget: a granted repair leaves the shared
three-strike budget untouched (a repair must not eat the retries a real transient failure needed),
so the repair carries its own count (`SPEC_SHAPE_REPAIR_METADATA_KEY`) and its own terminal
(`SPEC_SHAPE_REPAIR_EXHAUSTED:`).
*/
import {
  SPEC_SHAPE_REPAIR_METADATA_KEY,
  type SpecLockSection,
  type Task,
  type TaskSpecShapeRepairEpisode,
} from "@fusion/core";
import { SPEC_SHAPE_REPAIR_EXHAUSTED } from "../refusal-park-tokens.js";
import { emitBoundedRunAudit, type RunAuditSinkHost } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";
import { computeSpecFingerprint } from "./deterministic-spec-rejection.js";

/** Re-exported so engine readers can name the episode without reaching past this lane's module. */
export type { TaskSpecShapeRepairEpisode } from "@fusion/core";

/**
 * The repair-episode cap. Three granted repairs over ONE spec fingerprint means the planner keeps
 * regenerating the same duplicate and the repair, though granted each time, is not converging - the
 * bound RUFU-489 never had. Named here, not inline, so the park predicate and the test read one number.
 */
export const SPEC_SHAPE_REPAIR_CAP = 3;

/** mergedSectionNames is capped in audit metadata to keep the row bounded (ids/counts only). */
const MERGED_SECTION_NAMES_CAP = 8;

/**
 * Sentinel prefix of the terminal park error, re-exported from the single-writer token module so the
 * producer and every matcher consume the SAME literal (AGENTS.md "RefusalOwnership").
 */
export { SPEC_SHAPE_REPAIR_EXHAUSTED };

function isEpisodeShape(value: unknown): value is TaskSpecShapeRepairEpisode {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.specFingerprint === "string"
    && typeof candidate.repairCount === "number"
    && Number.isInteger(candidate.repairCount)
    && (candidate.escalation === "hold" || candidate.escalation === "park")
    && typeof candidate.firstAt === "string"
    && typeof candidate.lastAt === "string";
}

/**
 * Reads the durable episode from a task row. A malformed or legacy value reads as `null`, a deliberate
 * fail-OPEN: an unreadable episode must not short-circuit a card the repair lane can still fix, so the
 * card falls back to today's paths instead of crashing or parking on a corrupt read.
 */
export function readSpecShapeRepairEpisode(
  task: Pick<Task, "sourceMetadata"> | undefined,
): TaskSpecShapeRepairEpisode | null {
  const raw = task?.sourceMetadata?.[SPEC_SHAPE_REPAIR_METADATA_KEY];
  return isEpisodeShape(raw) ? raw : null;
}

/** One step of the repair-episode ladder, with the verdict the caller must act on. */
export interface SpecShapeRepairStep {
  episode: TaskSpecShapeRepairEpisode;
  /** True when this granted repair is the one that spends the cap (repairCount reached SPEC_SHAPE_REPAIR_CAP). */
  capReached: boolean;
  /** Why a prior episode was not carried: `input-changed` is a genuinely different spec, which earns a fresh budget. */
  resetReason?: "input-changed";
}

function freshEpisode(specFingerprint: string, now: string): TaskSpecShapeRepairEpisode {
  return {
    specFingerprint,
    repairCount: 1,
    escalation: "hold",
    firstAt: now,
    lastAt: now,
  };
}

/**
 * Advances the episode for ONE granted repair of `specContent`.
 *
 * Ladder (RUFU-752):
 * - the FIRST granted repair over a fingerprint records `escalation: "hold"` and `repairCount: 1`;
 * - a further granted repair over the SAME fingerprint increments `repairCount`, and the one that
 *   reaches `SPEC_SHAPE_REPAIR_CAP` flips `escalation` to `"park"` (the caller then writes the park);
 * - a DIFFERENT fingerprint is a different spec - the operator's fix - and earns a fresh episode with
 *   `repairCount: 1` and the full budget (the `input-changed` door), so legitimate iteration over new
 *   bytes is never penalised;
 * - a refused or no-op attempt never calls this, so `repairCount` counts repairs actually applied.
 */
export function advanceSpecShapeRepairEpisode(
  task: Pick<Task, "sourceMetadata"> | undefined,
  input: { specContent: string; now?: () => Date },
): SpecShapeRepairStep {
  const specFingerprint = computeSpecFingerprint(input.specContent);
  const now = (input.now ?? (() => new Date()))().toISOString();
  const prior = readSpecShapeRepairEpisode(task);

  if (prior === null || prior.specFingerprint !== specFingerprint) {
    return {
      episode: freshEpisode(specFingerprint, now),
      capReached: false,
      ...(prior !== null ? { resetReason: "input-changed" as const } : {}),
    };
  }

  const repairCount = prior.repairCount + 1;
  const capReached = repairCount >= SPEC_SHAPE_REPAIR_CAP;
  return {
    episode: {
      specFingerprint,
      repairCount,
      escalation: capReached ? "park" : "hold",
      firstAt: prior.firstAt,
      lastAt: now,
      ...(capReached ? { parkedAt: now } : {}),
    },
    capReached,
  };
}

/**
 * The park predicate Site B reads BEFORE attempting a repair: true when the episode is already spent
 * on THIS exact spec fingerprint. A changed fingerprint returns false (the door), so a genuinely
 * fixed spec is never parked on a stale count. This is the one discriminator the park arm and the
 * tests share.
 */
export function isRepairEpisodeExhausted(
  task: Pick<Task, "sourceMetadata"> | undefined,
  specContent: string,
): boolean {
  const episode = readSpecShapeRepairEpisode(task);
  if (episode === null) return false;
  return episode.repairCount >= SPEC_SHAPE_REPAIR_CAP
    && episode.specFingerprint === computeSpecFingerprint(specContent);
}

/**
 * The operator-facing terminal-park sentence. Every remedy it names is reachable by a human: edit the
 * on-disk PROMPT.md to remove the duplicate, fix the planner template or the card description that
 * quotes the section heading, then Retry. Because a changed spec fingerprint is the episode's door,
 * "this card is re-admitted once its spec changes" is literally true - the fresh episode earns a full
 * budget. It must never name a demand no lane can perform.
 */
export function buildSpecShapeRepairExhaustedError(input: { attempts: number }): string {
  return `${SPEC_SHAPE_REPAIR_EXHAUSTED} duplicate spec sections were repaired on ${input.attempts} `
    + `consecutive planning passes without the card converging. The planning lane owns the next step, `
    + `but the duplicate keeps regenerating: remove it at its source (edit the on-disk PROMPT.md, or `
    + `fix the planner template / this card's description so it no longer quotes a section heading), `
    + `then Retry - a changed spec earns a fresh repair budget.`;
}

/** True when a stored task error is this lane's terminal park. One discriminator for every reader. */
export function isSpecShapeRepairPark(
  error: string | null | undefined,
): boolean {
  return typeof error === "string" && error.startsWith(SPEC_SHAPE_REPAIR_EXHAUSTED);
}

/** Patch fragment that records the episode. Merge is KEY-level, like every other episode marker. */
export function specShapeRepairEpisodePatch(
  episode: TaskSpecShapeRepairEpisode,
): { sourceMetadataPatch: Record<string, TaskSpecShapeRepairEpisode> } {
  return { sourceMetadataPatch: { [SPEC_SHAPE_REPAIR_METADATA_KEY]: episode } };
}

/** The fixed `site` and `outcome` vocabularies the audit row carries. */
export type SpecShapeRepairSite = "finalization" | "lock-catch";
export type SpecShapeRepairAuditOutcome = "repaired" | "no-op" | "refused" | "write-failed";

/**
 * One bounded audit row per repair attempt. Emission is the FN-9175 bounded seam with a synthetic run
 * id, so an absent, throwing, rejecting, hanging, or late-settling sink can never alter the repair,
 * the park, or the emitted outcome. Metadata is ids/counts/fixed enums only - never spec text, paths,
 * or error strings; `mergedSectionNames` are the lock's own fixed section keys, capped.
 */
export function emitSpecShapeRepairAudit(
  store: RunAuditSinkHost,
  input: {
    taskId: string;
    site: SpecShapeRepairSite;
    outcome: SpecShapeRepairAuditOutcome;
    mergedSectionCount: number;
    mergedSectionNames: SpecLockSection[];
    regionRebound: boolean;
    episodeCount: number;
    runContext?: { agentId?: string; runId?: string };
  },
): Promise<void> {
  return emitBoundedRunAudit(store, {
    taskId: input.taskId,
    agentId: input.runContext?.agentId ?? "triage",
    runId: input.runContext?.runId ?? generateSyntheticRunId("spec-shape-repair", input.taskId),
    domain: "database",
    mutationType: "task:planning-spec-shape-repaired",
    target: input.taskId,
    metadata: {
      taskId: input.taskId,
      site: input.site,
      outcome: input.outcome,
      mergedSectionCount: input.mergedSectionCount,
      mergedSectionNames: input.mergedSectionNames.slice(0, MERGED_SECTION_NAMES_CAP),
      regionRebound: input.regionRebound,
      episodeCount: input.episodeCount,
    },
  });
}