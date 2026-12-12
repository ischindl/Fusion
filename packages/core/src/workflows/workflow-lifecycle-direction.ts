import type { TraitFlags } from "./trait-types.js";

/** A task's trait-derived position in the forward lifecycle. */
export type LifecycleRole = "intake" | "hold" | "wip" | "review" | "complete" | "archived";

/** The only lifecycle ordering used for automatic-move containment. */
export const LIFECYCLE_ROLE_RANK: Readonly<Record<LifecycleRole, number>> = Object.freeze({
  intake: 0,
  hold: 1,
  wip: 2,
  review: 3,
  complete: 4,
  archived: 5,
});

export type LifecycleDirection = "forward" | "backward" | "lateral" | "unknown";

/*
FNXC:LifecycleContainment 2026-08-28-11:02:
Only a revision may move a card backward. Plan Review REVISE is the sole WIP-to-hold path; Code
Review, verification, or merge-fix REVISE may return review to WIP only with pending remediation.
Forward advancement from review through completion is explicitly permitted; F3 contains only the
rank-skipping review-to-archive departure, while F1 and F2 contain backward departures. Cleanup,
timeout, dependency, contamination, branch, capacity, merge failure, and graph retry paths repair in
their current lifecycle role. Graph node-column routing therefore has no blanket backward authority.
Roles come from each column's own trait flags so renamed and duplicate WIP/review lanes obey the same
rule.
*/
/**
 * Classify one column from its own effective flags. Higher lifecycle roles win
 * when a custom column intentionally carries several lifecycle traits.
 */
export function classifyLifecycleRole(flags: TraitFlags): LifecycleRole | undefined {
  if (flags.archived === true) return "archived";
  if (flags.complete === true) return "complete";
  if (flags.mergeOrchestration === true || flags.mergeBlocker === true || flags.humanReview === true) {
    return "review";
  }
  if (flags.countsTowardWip === true) return "wip";
  if (flags.hold === true) return "hold";
  if (flags.intake === true) return "intake";
  return undefined;
}

/** Classify an automatic move without inventing a role for trait-less columns. */
export function classifyLifecycleDirection(
  from: LifecycleRole | undefined,
  to: LifecycleRole | undefined,
): LifecycleDirection {
  if (from === undefined || to === undefined) return "unknown";
  const difference = LIFECYCLE_ROLE_RANK[to] - LIFECYCLE_ROLE_RANK[from];
  if (difference > 0) return "forward";
  if (difference < 0) return "backward";
  return "lateral";
}

export interface ForbiddenLifecyclePath {
  rule: "F1" | "F2" | "F3" | "F4" | "F5";
  detail: string;
}

/*
FNXC:PlanArtifactIntegrity 2026-11-13-05:10 (RUFU-693):
ONE list of the reasons that may take a WIP card back to planning, consulted by the F5 deny rule and by
`ENGINE_BACKWARD_MOVE_REASONS` below. Two separate literals for "who may open this door" is how a
sanctioned reason ends up registered but still refused by the structural rule -- or the reverse: F5
widened while the registry says nothing, which hands every caller a backward route it never declared.
*/
const WIP_TO_HOLD_AUTHORIZED_REASONS: ReadonlySet<string> = new Set([
  "plan-review-revise-replan",
  "parse-missing-implementation-steps",
  /*
  FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
  The sibling planning-revision reason for the `invalid-plan-dependency:` refusal. Same door as the two
  reasons above: a plan whose step dependency graph the validator refuses is a planning defect whose
  remedy is a rewritten plan, and a status-only `needs-replan` parked in an execution lane was measured
  unclaimed (the planning claimant reads the planning lane, not the status from wherever the card sits).
  */
  "plan-invalid-step-dependencies",
]);

 /**
 * The structural lifecycle deny-list. It intentionally runs independently of
 * reason registration: an engine reason may explain a legal step backward but
 * can never authorize a structurally forbidden route.
 */
export function evaluateForbiddenLifecyclePath(
  from: LifecycleRole | undefined,
  to: LifecycleRole | undefined,
  reason?: string,
): ForbiddenLifecyclePath | null {
  if (from === undefined || to === undefined) return null;
  const direction = classifyLifecycleDirection(from, to);
  if (to === "intake") {
    return { rule: "F1", detail: "Automatic moves may not target the intake lifecycle role" };
  }
  if (LIFECYCLE_ROLE_RANK[from] - LIFECYCLE_ROLE_RANK[to] > 1) {
    return { rule: "F2", detail: "Automatic moves may not step backward more than one lifecycle rank" };
  }
  if (from === "wip" && to === "hold" && !WIP_TO_HOLD_AUTHORIZED_REASONS.has(reason ?? "")) {
    return { rule: "F5", detail: "A WIP card may return to planning only for an authorized planning-revision reason" };
  }
  /* DELIBERATE-LITERAL: LifecycleRole values are policy roles, not column ids — same as F4 below. */
  if (from === "review" && to === "archived") {
    return { rule: "F3", detail: "A review-lane card may not skip completion and move directly to archive" };
  }
  /* DELIBERATE-LITERAL: LifecycleRole values are policy roles, not column ids. */
  if ((from === "complete" || from === "archived") && direction === "backward") {
    return { rule: "F4", detail: "A terminal-lane card may not move backward automatically" };
  }
  return null;
}

export type LifecycleRoleSet = readonly LifecycleRole[] | "any";

export interface EngineBackwardMoveReason {
  from: LifecycleRoleSet;
  to: LifecycleRoleSet;
  /** Recovery-only reasons may operate in several roles but never cross between them. */
  sameRoleOnly?: boolean;
  summary: string;
}

/** Every legal engine/scheduler backward move must use one of these revision reason ids. */
export const ENGINE_BACKWARD_MOVE_REASONS: Readonly<Record<string, EngineBackwardMoveReason>> = Object.freeze({
  "code-review-revise-remediation": {
    from: ["review"], to: ["wip"], summary: "Code Review REVISE requested implementation fixes",
  },
  "verification-failure-remediation": {
    from: ["review", "wip"], to: ["wip"], summary: "Verification REVISE requested implementation fixes",
  },
  "merge-fix-remediation": {
    from: ["review"], to: ["wip"], summary: "Merge review REVISE requested implementation fixes",
  },
  /*
  FNXC:WorkflowMergeRecovery 2026-09-24-06:03:
  A typed merge-boundary proof gap may re-enter only its durable implementation owner.
  This pair-limited reason lets that fenced recovery leave review without granting graph-wide backward routing.
  */
  "merge-boundary-evidence-recovery": {
    from: ["review"], to: ["wip"], summary: "Merge-boundary proof recovery resumes its proven implementation owner",
  },
  "plan-review-revise-replan": {
    from: ["wip"], to: ["hold"], summary: "Plan Review REVISE requested a planning revision",
  },
  /*
  FNXC:PlanArtifactIntegrity 2026-11-13-05:10 (RUFU-693):
  A published plan that yields zero executable steps is a planning defect discovered AFTER admission, and
  its remedy is a rewritten plan, not an execution retry. Before this reason existed the parse node's
  `missing-implementation-steps` had no sanctioned way back to planning, so the card was terminalized
  `failed` in WIP and the overseer re-ran it (measured: 55 interventions in one day on RUFU-518). Same
  rank, same F5 door as Plan Review REVISE, because it is the same decision witnessed differently.
  */
  "parse-missing-implementation-steps": {
    from: ["wip"], to: ["hold"], summary: "Parse found no step in the published plan, so the plan itself needs revision",
  },
  /*
  FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
  Step dependency validation refused the plan (self-or-forward edge, unknown label, or a persisted
  `dependsOn` that breaks the DAG), so the plan itself needs revision. Same single-rank WIP -> hold door
  as the two reasons above, because it is the same decision witnessed differently: the parse node and the
  foreach expansion both author the `invalid-plan-dependency:` value and the graph-failure boundary
  dispositions on the value alone, so ONE reason serves both producers. The id deliberately avoids a
  `parse-` prefix: the foreach refusal is attributed to the foreach node, and a parse-specific name would
  mis-attribute half the producers.
  */
  "plan-invalid-step-dependencies": {
    from: ["wip"], to: ["hold"], summary: "Step dependency validation refused the plan, so the plan itself needs revision",
  },
  "merge-failure-rebound": {
    from: ["review"], to: ["review"], summary: "Merge failure bookkeeping remains in review",
  },
  "self-healing-worktree-reclaim": {
    from: ["review", "wip"], to: ["review", "wip"], sameRoleOnly: true, summary: "Worktree recovery remains in its lifecycle role",
  },
  "self-healing-stranded-recovery": {
    from: ["review", "wip"], to: ["review", "wip"], sameRoleOnly: true, summary: "Stranded-state recovery remains in its lifecycle role",
  },
  "self-healing-dependency-rebound": {
    from: ["review", "wip"], to: ["review", "wip"], sameRoleOnly: true, summary: "Dependency recovery remains in its lifecycle role",
  },
  "self-healing-session-recovery": {
    from: ["review", "wip"], to: ["review", "wip"], sameRoleOnly: true, summary: "Session recovery remains in its lifecycle role",
  },
  "contamination-recovery": {
    from: ["review", "wip"], to: ["review", "wip"], sameRoleOnly: true, summary: "Contamination recovery remains in its lifecycle role",
  },
  "branch-worktree-recovery": {
    from: ["review", "wip"], to: ["review", "wip"], sameRoleOnly: true, summary: "Branch and worktree recovery remains in its lifecycle role",
  },
  "capacity-hold-return": {
    from: ["review", "wip"], to: ["review", "wip"], sameRoleOnly: true, summary: "Capacity recovery remains in its lifecycle role",
  },
});

function includesRole(roles: LifecycleRoleSet, role: LifecycleRole): boolean {
  return roles === "any" || roles.includes(role);
}

/** True only when a known reason explicitly permits this concrete role pair. */
export function isSanctionedEngineBackwardMove(
  reason: string | undefined,
  from: LifecycleRole | undefined,
  to: LifecycleRole | undefined,
): boolean {
  if (!reason || from === undefined || to === undefined) return false;
  const definition = ENGINE_BACKWARD_MOVE_REASONS[reason];
  return definition !== undefined
    && (!definition.sameRoleOnly || from === to)
    && includesRole(definition.from, from)
    && includesRole(definition.to, to);
}
