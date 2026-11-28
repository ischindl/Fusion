import { LEGACY_NULL_PLAN_HANDOFF_STALE_MS } from "../planning-handoff-recovery.js";

export type PlanningLivenessProbe = (taskId: string) => boolean;
const probes = new Set<PlanningLivenessProbe>();

/*
FNXC:TaskReset 2026-08-22-04:32:
Planning probes are process-wide and multi-project safe. Any true or throwing probe refuses removal: ambiguity must preserve a possibly live planner; no probe means no in-process planner exists.
*/

/*
FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
Before this change the registry answered one boolean, and the two consumers of that boolean needed
opposite answers to the SAME unknown. A throwing probe returned `true`, so the capacity read charged a
`maxConcurrent` slot for a liveness it had just failed to observe — while the reclaim lane, for which
"assume alive" is the safe refusal, was the only place that disposition was correct. Measured on this
host: `claimed==maxConcurrent` with `processingCount: 0`, i.e. the cap full of planning claims and no
planner in the process, repeated across 20+ projects.

The registry now answers a tri-state question ONCE (`readPlanningClaimLiveness`) and each lane picks its
disposition from it by name:

- `isPlanningClaimLive` — capacity. `unreadable` is NOT live: a slot is charged only on positive proof.
- `isPlanningClaimLiveRefusingUnreadable` — refusal lanes (reclaim, worktree removal, handoff recovery).
  `unreadable` refuses the destructive action, which is the pre-existing FN-299 contract.

`isPlanningLive` remains as the refusal-lane spelling so the eight existing call sites keep their
semantics; it is a thin binding over the same walk, not a second opinion about what "live" means.
*/

/** The result of ONE probe walk. `unreadable` is a failed observation, never a verdict about the planner. */
export type PlanningLivenessRead = "live" | "not-live" | "unreadable";

export const planningLivenessRegistry = {
  registerPlanningLivenessProbe(probe: PlanningLivenessProbe): () => void {
    probes.add(probe);
    return () => probes.delete(probe);
  },
  /**
   * The single reading every consumer of "is a planning claim live" must go through.
   *
   * It is TOTAL: no probe's failure can make it throw, and it never silently promotes a failed read
   * into a verdict. A probe that throws is remembered and only wins if no other probe proved liveness,
   * because a second healthy probe saying "not live" is a real observation while a throw is not.
   */
  readPlanningClaimLiveness(taskId: string): PlanningLivenessRead {
    let sawUnreadableProbe = false;
    for (const probe of probes) {
      try {
        if (probe(taskId)) return "live";
      } catch {
        sawUnreadableProbe = true;
      }
    }
    return sawUnreadableProbe ? "unreadable" : "not-live";
  },
  isPlanningLive(taskId: string): boolean {
    // Refusal-lane disposition: a probe that could not be read keeps a possibly-live planner alive.
    return planningLivenessRegistry.readPlanningClaimLiveness(taskId) !== "not-live";
  },
  hasRegisteredProbe(): boolean { return probes.size > 0; },
};

/**
 * The bounded proof a planning claim must carry to count as live, shared by EVERY consumer — the
 * capacity read in `concurrency.ts`, the reclaim classifier in `stranded-continuation-reclaim.ts`, and
 * triage's own ownership guard. `planningClaimIsLive` is the only place this bound is read.
 */
export const PLANNING_CLAIM_LIVENESS_BOUND_MS = LEGACY_NULL_PLAN_HANDOFF_STALE_MS;

/** What an owner may claim about a planning card, and nothing more. */
export interface PlanningClaimEvidence {
  /** Wall clock at which THIS claim was taken, stamped by its owner at acquisition. */
  claimedSinceMs?: number;
  /** A live runtime handle backs the claim (a planner session or a Plan Review subagent). */
  hasLiveHandle?: boolean;
  /** A Plan Review → column handoff is in flight. It owns no runtime handle of its own. */
  finalizeInFlight?: boolean;
  /**
   * A stuck-kill raced this handoff, so the runtime handle may already be gone while finalize is
   * still moving the card. FN-1312's shape, and the one handoff that keeps unbounded retention.
   */
  killRacedHandoff?: boolean;
}

/*
FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
A claim used to be live because a `Set` still named the card, which is not a proof of life: RUFU-470
measured a retained `activeSessions` handle pinning a card for 73 minutes on a live engine, and a
`finalizing` entry has no runtime handle behind it at all, so nothing bounded it short of a restart.

The rule keeps every protection that exists today and refuses only the unbounded remainder:
- a live runtime handle is the proof, and a session streaming past the wall clock stays protected
  (the FN-1312 / FN-299 contract — bounding it would let a poll start a second planner mid-turn);
- a handoff with no handle behind it is live only while its own acquisition stamp is inside the bound;
- a claim that carries no stamp at all has no proof and is therefore not live. Owners stamp at
  acquisition, so the unstamped branch is the leak, not a legitimate state;
- ONE handoff keeps unbounded retention: a stuck kill that raced the handoff (`killRacedHandoff`).
  FN-1312 fires near this very threshold and leaves no handle behind, so bounding that shape is what
  re-created the double-planner defect there: the kill, not the clock, is that card's evidence.
*/
/** True only while the claim carries a proof of life. Never fail-live: no evidence, no claim. */
export function planningClaimIsLive(
  evidence: PlanningClaimEvidence,
  now: number = Date.now(),
  boundMs: number = PLANNING_CLAIM_LIVENESS_BOUND_MS,
): boolean {
  if (evidence.hasLiveHandle === true) return true;
  if (evidence.finalizeInFlight !== true) return false;
  if (evidence.killRacedHandoff === true) return true;
  const claimedSinceMs = evidence.claimedSinceMs;
  if (typeof claimedSinceMs !== "number" || !Number.isFinite(claimedSinceMs)) return false;
  return now - claimedSinceMs <= boundMs;
}

/**
 * Capacity-lane disposition. A slot is charged only on positive proof, so `unreadable` releases:
 * an unobservable liveness read must never be what fills the planning-admission cap.
 */
export function isPlanningClaimLive(
  taskId: string,
  read: PlanningLivenessRead = planningLivenessRegistry.readPlanningClaimLiveness(taskId),
): boolean {
  return read === "live";
}

/**
 * Refusal-lane disposition (reclaim, worktree removal, handoff recovery): only a read that positively
 * proves "no planner" permits the destructive action.
 */
export function isPlanningClaimLiveRefusingUnreadable(
  taskId: string,
  read: PlanningLivenessRead = planningLivenessRegistry.readPlanningClaimLiveness(taskId),
): boolean {
  return read !== "not-live";
}

export const registerPlanningLivenessProbe = planningLivenessRegistry.registerPlanningLivenessProbe.bind(planningLivenessRegistry);
export const isPlanningLive = planningLivenessRegistry.isPlanningLive.bind(planningLivenessRegistry);
export const readPlanningClaimLiveness = planningLivenessRegistry.readPlanningClaimLiveness.bind(planningLivenessRegistry);
