import type { Settings } from "@fusion/core";

/*
FNXC:PlanningRecencyAdmission 2026-11-23-00:13 (RUFU-1168):
A board with hundreds of unplanned cards queues a repair written TODAY behind every card created before it,
including weeks-old ones nobody is waiting for. RUFU-1167's starvation-deficit ordering cannot help here: it
orders the ARMED partition of the release sweep, and a card that has never been planned has no armed
continuation row and no starvation episode to register a deficit with.

This module is the ONE bounded partition that fixes that: a candidate created inside a recency WINDOW is
TRIED before the aged remainder, and the aged remainder keeps its exact existing order. It is an opt-in
project policy, OFF by default, and it is deliberately NOT a queue-order inversion:

- `compareTasksByQueueOrder` (FN-509) is the single chronological contract shared by core, the PostgreSQL
  readers, every admission producer/consumer, and the Dashboard, and SQL and TypeScript must produce the SAME
  order. Flipping it, or adding a direction parameter to it, would silently drift the store mirror and the
  board. This function takes an ALREADY-SORTED list and moves a bounded prefix of it; nothing downstream
  re-derives a different global order.
- The same FIFO comparator is also read by `executor/file-scope-lease-dispatch-gate.ts`,
  `healing/gridlock-detector.ts`, and `execution/hold-release-starvation.ts`. An inversion would change who
  wins a contested file-scope lease and how gridlock is attributed, which is not what this policy is for, so
  it is applied at the ONE call site that passes it (planning admission) and never inside the comparator.
- Unbounded newest-first is the classic starvation generator. Two ceilings bound it: the window itself
  (`MAX_RECENCY_WINDOW_HOURS`) and the partition size (`MAX_RECENCY_PARTITION`), so an aged card is admitted
  on the next pass as soon as no in-window card remains, and one pass can never spend its whole budget on the
  newest half.
- Not a priority level: FN-509 deleted those and left operator Boost as the only forward lever. This is a
  window predicate over creation time, not a rank a card can carry.
*/

/** Ceiling on the declared window, so a mistyped setting cannot make the policy unbounded. */
export const MAX_RECENCY_WINDOW_HOURS = 168;

/** How many in-window candidates one pass may promote, mirroring `MAX_ARMED_PRIORITY_IDS` in the release sweep. */
export const MAX_RECENCY_PARTITION = 20;

/**
 * Tolerated clock skew for the window test. A card created milliseconds ahead of the planner's clock is still
 * "just created"; refusing it would make the policy silently skip the newest work on a host whose clock is
 * marginally ahead. A candidate further ahead than this is treated as NOT in-window, so a bogus far-future
 * `createdAt` can never hold the partition open forever.
 */
export const RECENCY_CLOCK_SKEW_MS = 60_000;

/** A resolved, bounded policy. `null` from the resolver means "apply no partition". */
export interface PlanningRecencyPolicy {
  /** Age under which a candidate is treated as fresh work, in milliseconds. */
  windowMs: number;
  /** Maximum number of fresh candidates promoted ahead of the aged remainder. */
  maxCandidates: number;
}

/**
 * Resolve the two project settings into a bounded policy, or `null` when the policy is off.
 *
 * Off is the DEFAULT and stays the default for every project that does not opt in, so an upgrade changes
 * nothing for anybody. Invalid or missing window values fall back to the code default rather than to
 * "unbounded": a policy that cannot be parsed must not become the widest possible partition.
 */
export function resolvePlanningRecencyPolicy(
  settings: Pick<Settings, "planningRecencyAdmissionEnabled" | "planningRecencyWindowHours"> | undefined,
): PlanningRecencyPolicy | null {
  if (!settings || settings.planningRecencyAdmissionEnabled !== true) return null;
  const declared = settings.planningRecencyWindowHours;
  const hours =
    typeof declared === "number" && Number.isFinite(declared) && declared > 0
      ? Math.min(declared, MAX_RECENCY_WINDOW_HOURS)
      : DEFAULT_RECENCY_WINDOW_HOURS;
  return { windowMs: hours * 60 * 60 * 1000, maxCandidates: MAX_RECENCY_PARTITION };
}

/** Used when the policy is on but the window value is absent or unusable. */
export const DEFAULT_RECENCY_WINDOW_HOURS = 24;

/**
 * Move the bounded in-window prefix of an ALREADY-ORDERED candidate list to its front.
 *
 * Contract every caller and test relies on:
 * - `ordered` must already be in the project's queue order (Boost, then oldest-first, then id). This function
 *   never sorts the aged remainder, so AC3 (policy off / nothing in window => byte-identical order) holds by
 *   construction rather than by re-implementing the comparator.
 * - The returned array preserves the relative order inside BOTH halves, so a newer in-window card still
 *   cannot overtake a boosted one that is also in-window.
 * - Identity, not a copy, is returned whenever nothing is promoted.
 */
export function applyPlanningRecencyPartition<T extends { createdAt?: string; queueBoost?: unknown }>(
  ordered: readonly T[],
  policy: PlanningRecencyPolicy | null | undefined,
  nowMs: number,
): T[] {
  if (!policy || ordered.length < 2) return ordered as T[];
  /*
  FNXC:PlanningRecencyAdmission 2026-11-23-00:13 (RUFU-1168):
  A candidate carrying an operator Boost is IMMOVABLE to this policy: the partition is applied only to the
  suffix that follows the LAST boosted candidate, so a promoted card cannot cross a boosted one in any
  arrangement, not only the common head-of-list one. This is the invariant RUFU-807 already holds for the
  release sweep's starvation-deficit partition (Boost stays ordered ahead of it), and it is the reason this
  window is not the hidden priority level FN-509 deleted: the operator's explicit lever outranks any age rule.
  Measured before this clause: a boosted card aged 900h lost admission to a 2h-old card.
  */
  let anchoredThrough = -1;
  for (let index = 0; index < ordered.length; index += 1) {
    if (ordered[index].queueBoost) anchoredThrough = index;
  }
  const anchored = (anchoredThrough >= 0 ? ordered.slice(0, anchoredThrough + 1) : []) as T[];
  const movable = (anchoredThrough >= 0 ? ordered.slice(anchoredThrough + 1) : ordered) as T[];
  const promoted: T[] = [];
  const promoteSet = new Set<T>();
  for (const candidate of movable) {
    if (promoted.length >= policy.maxCandidates) break;
    if (isWithinRecencyWindow(candidate.createdAt, nowMs, policy.windowMs)) {
      promoted.push(candidate);
      promoteSet.add(candidate);
    }
  }
  if (promoted.length === 0) return ordered as T[];
  const remainder = movable.filter((candidate) => !promoteSet.has(candidate));
  const result = [...anchored, ...promoted, ...remainder];
  /*
  A partition that changes nothing returns the INPUT BY IDENTITY, so an off / nothing-in-window / already-in-
  place case is provably inert rather than merely equal — which is what every AC3 case asserts.
  */
  const unchanged = result.length === ordered.length && result.every((candidate, index) => candidate === ordered[index]);
  return unchanged ? (ordered as T[]) : result;
}

/** `createdAt` inside the window, tolerating small forward skew and refusing unparseable stamps. */
export function isWithinRecencyWindow(createdAt: string | undefined, nowMs: number, windowMs: number): boolean {
  if (typeof createdAt !== "string" || createdAt.length === 0) return false;
  const at = Date.parse(createdAt);
  if (!Number.isFinite(at)) return false;
  if (at > nowMs + RECENCY_CLOCK_SKEW_MS) return false;
  return nowMs - at < windowMs;
}
