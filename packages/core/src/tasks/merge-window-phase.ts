/*
FNXC:MergeWindowPhase 2026-12-09-17:31 (RUFU-1392):
The read/write contract for the durable open-merge-window phase episode, in the shape RUFU-393 and
RUFU-273 established for the two admission lanes: one module holding BOTH halves so a writer and the
read path can never drift, one fixed refresh floor owned by code rather than by a setting, and a
decision function that returns NOTHING when a write would add no information.

Why each rule below exists:

- **The floor.** Every authoring site inside a merge pass can fire repeatedly (a deferral ladder, a
  poll arm, a rebuild loop). Without a floor the episode re-writes at the observation rate and every
  write bumps `task.updatedAt` — which `isRetryCooldownElapsed` measures elapsed time from, so an
  unguarded refresh would silently EXTEND the cooldown the episode is supposed to describe. The floor
  bounds an unchanged episode to one write per `MERGE_WINDOW_REFRESH_FLOOR_MS`; a code CHANGE always
  overwrites, because a new phase is new information.
- **Age comes from `firstAt`/`lastAt`, never `updatedAt`.** RUFU-350 measured that naming a card bumps
  the shared row clock, so an age claim built on `updatedAt` retracts its own badge one pass after it
  appeared.
- **Fail-open validation.** This episode is read on every task hydration. A stored payload with an
  unknown `code` or a non-ISO timestamp degrades to "no episode" rather than surfacing a code the
  dashboard has no copy for — the same posture `readWipAdmissionStallEpisode` takes.
- **No lifecycle writes.** The episode is a key-level `sourceMetadataPatch` only. It never writes
  `status`, `error`, `pausedReason`, or a column: the merge window's phases are observations, and the
  merge door keeps asking its own authorities directly.
*/
import {
  MERGE_WINDOW_PHASE_METADATA_KEY,
  type MergeWindowPhaseCode,
  type MergeWindowPhaseProvenance,
  type TaskMergeWindowPhaseEpisode,
} from "../types.js";

/**
 * How long an unchanged phase episode must hold before a writer may refresh it. Same value and same
 * reasoning as the two admission lanes' floors: one write per window bounds the write amplification,
 * and a code change is never held back by the floor because a new phase is new information.
 */
export const MERGE_WINDOW_REFRESH_FLOOR_MS = 15 * 60_000;

/*
FNXC:MergeWindowPhase 2026-12-09-17:40 (RUFU-1392):
How long a writer-driven episode may go without a refresh before the read side reaps it as a dead
writer's residue. Deliberately SHORTER than a merge pass can run (measured passes ran 51 to 64
minutes) is NOT possible — a live pass re-stamps at its own observation points — so the reap is keyed
on `lastAt`, the most recent observation, not on `firstAt`: a pass that started an hour ago and is
still being observed keeps a fresh `lastAt`, while a pass whose writer died leaves `lastAt` frozen and
is reaped once it ages past this floor. The cooldown code is exempt (its own `untilAt` bounds it) and
the abandoned code is exempt (it is a terminal record the next pass or the landed patch retires).
*/
export const MERGE_WINDOW_AGE_ESCALATION_MS = 30 * 60_000;

/** Fixed vocabulary guard: a stored code outside this set is treated as no episode at all. */
export const MERGE_WINDOW_PHASE_CODES: readonly MergeWindowPhaseCode[] = [
  "merge-pass-running",
  "merge-land-claim-queued",
  "merge-cooldown-hold",
  "merge-tip-rebuilding",
  "merge-pass-abandoned",
];

/** True when `code` is one the row may carry. Keeps the union the single source of truth. */
export function isMergeWindowPhaseCode(code: unknown): code is MergeWindowPhaseCode {
  return typeof code === "string" && (MERGE_WINDOW_PHASE_CODES as readonly string[]).includes(code);
}

/*
FNXC:MergeWindowPhase 2026-12-09-17:45 (RUFU-1392):
The writer-driven codes whose episodes are reaped when the authoring lane goes quiet. `merge-cooldown-hold`
is bounded by its own `untilAt` and `merge-pass-abandoned` is a terminal record, so neither belongs here.
*/
const MERGE_WINDOW_REAPED_CODES: readonly MergeWindowPhaseCode[] = [
  "merge-pass-running",
  "merge-land-claim-queued",
  "merge-tip-rebuilding",
];

/** True when the derivation may reap the episode for age (a dead writer's residue). */
export function mergeWindowPhaseIsReapable(code: MergeWindowPhaseCode): boolean {
  return MERGE_WINDOW_REAPED_CODES.includes(code);
}

/**
 * Validate a stored episode. Fail-open: anything unrecognised degrades to `undefined` rather than
 * surfacing a code the dashboard has no copy for. Optional forensics (`holderTaskId`, `untilAt`,
 * `rebuildCount`, `maxRebuilds`) degrade as FIELDS, never as the whole episode — the same asymmetry
 * `readWipAdmissionStallEpisode` applies to its holder list: the identity fields are load-bearing, the
 * decoration is not.
 */
export function readMergeWindowPhase(
  sourceMetadata: Record<string, unknown> | undefined,
): TaskMergeWindowPhaseEpisode | undefined {
  const raw = sourceMetadata?.[MERGE_WINDOW_PHASE_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Partial<TaskMergeWindowPhaseEpisode>;
  if (!isMergeWindowPhaseCode(candidate.code)) return undefined;
  if (typeof candidate.firstAt !== "string" || typeof candidate.lastAt !== "string") return undefined;
  if (Number.isNaN(Date.parse(candidate.firstAt)) || Number.isNaN(Date.parse(candidate.lastAt))) return undefined;
  const holderTaskId = typeof candidate.holderTaskId === "string" && candidate.holderTaskId.trim().length > 0
    ? candidate.holderTaskId
    : undefined;
  const untilAt = typeof candidate.untilAt === "string" && !Number.isNaN(Date.parse(candidate.untilAt))
    ? candidate.untilAt
    : undefined;
  const rebuildCount = typeof candidate.rebuildCount === "number" && Number.isFinite(candidate.rebuildCount)
    ? candidate.rebuildCount
    : undefined;
  const maxRebuilds = typeof candidate.maxRebuilds === "number" && Number.isFinite(candidate.maxRebuilds)
    ? candidate.maxRebuilds
    : undefined;
  const provenance = typeof candidate.provenance === "string"
    ? candidate.provenance as MergeWindowPhaseProvenance
    : "merge-pass-entry";
  return {
    code: candidate.code,
    provenance,
    firstAt: candidate.firstAt,
    lastAt: candidate.lastAt,
    ...(untilAt ? { untilAt } : {}),
    ...(holderTaskId ? { holderTaskId } : {}),
    ...(rebuildCount !== undefined ? { rebuildCount } : {}),
    ...(maxRebuilds !== undefined ? { maxRebuilds } : {}),
  };
}

/** The observation a writer supplies. */
export interface MergeWindowPhaseObservation {
  code: MergeWindowPhaseCode;
  provenance: MergeWindowPhaseProvenance;
  /** `merge-cooldown-hold` only: when the cooldown hold expires. */
  untilAt?: string;
  /** `merge-land-claim-queued` only: the task id holding the integration-landing claim. */
  holderTaskId?: string;
  /** `merge-tip-rebuilding` only: consecutive rebuilds carried so far. */
  rebuildCount?: number;
  /** `merge-tip-rebuilding` only: the rebuild ceiling. */
  maxRebuilds?: number;
}

/**
 * Decide whether an observation justifies a record, and produce the episode to write.
 *
 * Returns `undefined` when the write must be skipped — an unchanged episode inside the refresh floor.
 * The caller writes the returned episode through `sourceMetadataPatch` keyed by
 * `MERGE_WINDOW_PHASE_METADATA_KEY`, which is what keeps every unrelated provenance key alive.
 *
 * A code CHANGE always overwrites (a new phase is new information and resets the clock); a refresh of
 * the SAME code inside the floor is skipped, and past the floor it preserves `firstAt` (so an episode
 * that has run for two days reads as two days old) while re-stamping `lastAt` and sharpening the
 * optional forensics in place.
 */
export function mergeWindowPhaseWrite(
  existing: TaskMergeWindowPhaseEpisode | undefined,
  observation: MergeWindowPhaseObservation,
  observedAt: number = Date.now(),
): TaskMergeWindowPhaseEpisode | undefined {
  const nowIso = new Date(observedAt).toISOString();
  if (!existing || existing.code !== observation.code) {
    // A new phase (or the first one): author fresh. The clock restarts because the fact did.
    return {
      code: observation.code,
      provenance: observation.provenance,
      firstAt: nowIso,
      lastAt: nowIso,
      ...(observation.untilAt ? { untilAt: observation.untilAt } : {}),
      ...(observation.holderTaskId ? { holderTaskId: observation.holderTaskId } : {}),
      ...(observation.rebuildCount !== undefined ? { rebuildCount: observation.rebuildCount } : {}),
      ...(observation.maxRebuilds !== undefined ? { maxRebuilds: observation.maxRebuilds } : {}),
    };
  }
  const lastAtMs = Date.parse(existing.lastAt);
  if (Number.isFinite(lastAtMs) && observedAt - lastAtMs < MERGE_WINDOW_REFRESH_FLOOR_MS) {
    // Unchanged episode inside the floor: no write. This is the bound that keeps a poll arm or a
    // deferral ladder from re-writing (and re-bumping `updatedAt`) on every observation.
    return undefined;
  }
  // Same phase, past the floor: refresh in place. `firstAt` is preserved so the age claim survives.
  return {
    code: observation.code,
    provenance: observation.provenance,
    firstAt: existing.firstAt,
    lastAt: nowIso,
    ...(observation.untilAt ? { untilAt: observation.untilAt } : {}),
    ...(observation.holderTaskId ? { holderTaskId: observation.holderTaskId } : {}),
    ...(observation.rebuildCount !== undefined ? { rebuildCount: observation.rebuildCount } : {}),
    ...(observation.maxRebuilds !== undefined ? { maxRebuilds: observation.maxRebuilds } : {}),
  };
}

/**
 * The key-level patch that retires the episode. Applied through `sourceMetadataPatch` so sibling
 * provenance keys survive; the landed-patch site folds it into the SAME `updateTask` call that
 * already persists `mergeDetails`, which is what makes "landed clears the window" atomic.
 */
export function clearMergeWindowPhasePatch(): { [MERGE_WINDOW_PHASE_METADATA_KEY]: null } {
  return { [MERGE_WINDOW_PHASE_METADATA_KEY]: null };
}

/**
 * Elapsed wait of the episode, measured from its OWN `firstAt` — never from `updatedAt`. Returns
 * `undefined` when the clock is unreadable rather than guessing a zero.
 */
export function mergeWindowPhaseAgeMs(
  episode: TaskMergeWindowPhaseEpisode,
  nowMs: number = Date.now(),
): number | undefined {
  const firstMs = Date.parse(episode.firstAt);
  if (!Number.isFinite(firstMs)) return undefined;
  return Math.max(0, nowMs - firstMs);
}