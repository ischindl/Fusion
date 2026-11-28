import type { OverlapWaitPhase } from "../types.js";

/*
FNXC:OverlapWaitCycle 2026-11-28-11:58 (RUFU-610 class, measured on production):
Two cards can each hold the file scope the other one is waiting to receive, and then each writes a true
sentence about the other and nothing else. Measured 2026-11-28T11:55Z on this board: RUFU-563 waited on
RUFU-610 while RUFU-610 waited on RUFU-563, RUFU-687 and RUFU-825 formed the same pair, and RUFU-627 plus
RUFU-572 hung one hop behind each of those pairs. Every one of the six reported only its own half —
`queued — waiting on <id> for file-scope delivery (execution withheld, no retry strike consumed)` — which is
why the board showed six withheld cards and no cycle, and why a reader could not tell a wait from a
deadlock. RUFU-466's law is the one this module answers: a refusal class with no name has no owner, and a
doc that describes the class while the code never emits it disguises the missing arm as a design decision.

Scope of this module, stated exactly: it NAMES the cycle and nothing else. It cancels no wait, clears no
marker, resumes no execution, and moves no lane. Releasing a wait edge is the dangerous half — a wait is
what withholds delivery onto a scope another live card is about to touch, and the release faces
(`overlap-wait-release.ts`) each require a positive proof (a concrete delivery, a terminal holder, a vacant
lane). A cycle satisfies none of those proofs by itself, so an automatic breaker here would authorize the
same unsound delivery RUFU-425 was written to refuse. Proving which side of a cycle may be released needs
the delivery-containment evidence, and that is a separate carrier (RUFU-1246), not this file.
*/

/**
 * How far the probe follows the wait edges before it stops calling the shape a cycle. Three hops is the
 * measured need (a pair is 1, the six-card shape above is 2 including its hung waiters) and a bounded
 * horizon is what keeps a large fan-in from being reported as a cycle it cannot prove.
 */
export const OVERLAP_WAIT_CYCLE_MAX_HOPS = 3;

/**
 * The one literal the History line is written with and the one a future matcher must consume. RUFU-519's
 * lesson is that a repeated string on the matching side is a drift that orphans every parked card, so it
 * is exported rather than inlined.
 */
export const OVERLAP_WAIT_CYCLE_LOG_MARKER = "Overlap wait cycle with ";

/**
 * Phases in which a wait still withholds execution, as the producer's own vocabulary (`overlap-wait-ops.ts`
 * writes exactly these). Kept for the census test; the live decision below is NOT built from this list.
 */
export const LIVE_OVERLAP_WAIT_PHASES: readonly OverlapWaitPhase[] = [
  "observed",
  "analyzing",
  "freshness-pending",
  "revalidation-pending",
  "repair-required",
];

/**
 * The spent obligations: a wait in one of these phases can never carry a deadlock.
 *
 * The predicate is built by EXCLUSION from this list rather than by inclusion over the live list above, and
 * that direction is the whole point: a phase a future build adds and nobody registers here must read as a
 * live wait, because the cost of that error is one extra true sentence on a card face. The opposite direction
 * would silently stop naming a deadlock the moment someone added a phase — the silent-freeze shape RUFU-341
 * and RUFU-882 both name in this file's own neighbours.
 */
export const SPENT_OVERLAP_WAIT_PHASES: readonly OverlapWaitPhase[] = ["ready", "delivered", "cancelled"];

/** True while an episode still holds its waiter. An unread or unknown phase is live (fail-closed for naming). */
export function isLiveOverlapWaitPhase(phase: OverlapWaitPhase | string | null | undefined): boolean {
  return phase == null ? true : !SPENT_OVERLAP_WAIT_PHASES.includes(phase as OverlapWaitPhase);
}

/** The distinct live predecessors of one card, sorted so every caller sees the same order. */
export function liveOverlapWaitBlockers(
  rows: readonly { blockerTaskId: string; phase: OverlapWaitPhase | string | null }[],
): string[] {
  return [...new Set(rows.filter((row) => isLiveOverlapWaitPhase(row.phase)).map((row) => row.blockerTaskId))]
    .filter((id) => id.length > 0)
    .sort();
}

/**
 * The direct predecessors of `taskId` that are themselves waiting on it, directly or within
 * `OVERLAP_WAIT_CYCLE_MAX_HOPS` hops, sorted and deduped.
 *
 * `partnerBlockers` maps a card id to the live predecessors IT waits on; it must cover every id reachable
 * from `ownBlockers` up to the hop bound — an id the caller could not read is simply absent, and absence
 * here means "no cycle proven", never "no cycle". That asymmetry is deliberate: an unproven cycle is
 * silence, while a false cycle accusation on a card face is a claim an operator acts on.
 */
export function findOverlapWaitCyclePartners(
  taskId: string,
  ownBlockers: readonly string[],
  partnerBlockers: ReadonlyMap<string, readonly string[]>,
): string[] {
  const partners: string[] = [];
  for (const direct of new Set(ownBlockers)) {
    // A self-wait is a cycle of length one and is reported as one: the card is withholding itself.
    if (direct === taskId) { partners.push(direct); continue; }
    let frontier: string[] = [direct];
    const seen = new Set<string>([direct]);
    let closesCycle = false;
    for (let hop = 0; hop < OVERLAP_WAIT_CYCLE_MAX_HOPS && frontier.length && !closesCycle; hop += 1) {
      const next: string[] = [];
      for (const node of frontier) {
        for (const up of partnerBlockers.get(node) ?? []) {
          if (up === taskId) { closesCycle = true; break; }
          if (seen.has(up)) continue;
          seen.add(up);
          next.push(up);
        }
        if (closesCycle) break;
      }
      frontier = next;
    }
    if (closesCycle) partners.push(direct);
  }
  return [...new Set(partners)].sort();
}

/**
 * One bounded History line per card per distinct cycle membership. The partner set is in the dedupe key,
 * so a stable cycle is announced once and a changed cycle is announced again — the same signature-not-
 * counter discipline that keeps RUFU-442's notice bounds from becoming a per-pass flood.
 *
 * The sentence names the partner and the ONE action that clears the pair (land or reset one side). It
 * deliberately names no command: RUFU-540's card looped forever on a History line pointing at an action
 * nobody in the loop could perform, and landing a card is the merger's own decision, not a shell command
 * this lane may issue.
 */
export function overlapWaitCycleNotice(
  partnerTaskIds: readonly string[],
  timestamp: string,
): { timestamp: string; dedupeKey: string; action: string; outcome: string } | null {
  const partners = [...new Set(partnerTaskIds)].filter((id) => id.length > 0).sort();
  if (!partners.length) return null;
  const signature = partners.join("+");
  return {
    timestamp,
    dedupeKey: `overlap-wait-cycle:${signature}`,
    action: `${OVERLAP_WAIT_CYCLE_LOG_MARKER}${partners.join(", ")}`,
    outcome: truncateCycleOutcome(partners.length),
  };
}

function truncateCycleOutcome(partnerCount: number): string {
  const text = partnerCount === 1
    ? "that card waits on this one for the same file scope; the wait has no automatic breaker, and landing or resetting either side releases both"
    : `each of these ${partnerCount} cards waits on this one for the same file scope; the wait has no automatic breaker, and landing or resetting either side releases both`;
  return text.slice(0, 240);
}
