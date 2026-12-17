/*
FNXC:ResumePlacement 2026-11-01-17:33 (RUFU-300):
WHERE AN AUTOMATIC RE-ENTRY PLACES A RUN — one evidence-aware rule for every authority.

Before this module, resume placement came from one of two answers, neither of which looked at the
card's own gate evidence:
  - the durable continuation's node id (`execute-workflow-graph.ts`: `continuation?.nodeId`), and
  - the column entry contract (`resolveColumnResumeNode(ir, task.column)` in
    `workflow-graph-executor.ts`), which is deliberately column-only.
So a card whose `plan-review` row was already `passed` could re-run the planning prologue (the column
contract answers `start` for a `todo` card), and the seam-park shape (pin `parse`/`in-progress` while
`column: "todo"`) re-placed at `parse` every pass, churning `updatedAt` for hours with zero new
agent-log lines and zero recorded reason.

The rules encoded here:
  - A released gate is NEVER replayed. A gate node is released when its LATEST `workflowStepResults`
    row satisfies core's `isPlanReviewSatisfied` (the one satisfaction predicate — Plan Review), or is
    `passed`, or is an operator waiver (`skipped` + `bypassedBy`). A `remediationArchivedAt` collateral
    archive, `pending`, `failed`, an absent row, and a `supersededAt` row release NOTHING.
  - Placement is the first main-path node STRICTLY after the furthest released gate, over the same
    forward-only traversal (no `rework` edges, no non-`success` conditions) `resolveColumnResumeNode`
    documents. For the shipped `builtin:coding` IR that answer is `parse`, because
    `planReviewOptionalGroupNode("todo")` sits between `plan` and `parse` and the IR wires
    `plan-review -> parse` on success. That is the REQUIRED placement for that shape — the invariant
    is "no replay of the released gate", never "never `parse`".
  - Forward-only. Never at or behind a released gate, never at a foreach TEMPLATE node id (only
    top-level `ir.nodes` are legal resume points), and never forward without evidence: with no
    released gate and no pin this resolver answers exactly what the column contract answered.
  - This resolver MOVES NOTHING. Graph-owned column moves belong to `workflow-column-boundary.ts`;
    the `hold -> wip` crossing belongs to `execution/hold-release.ts` alone (KTD-2, pinned by
    `workflow-graph-column-moves.test.ts`, `builtin-workflows-lifecycle.test.ts`,
    `benchmark-six-column-workflow.test.ts`, `scheduler-trait-dispatch.test.ts`).
  - Pin/column disagreement is CLASSIFIED, never silent, and never a false alarm: a pin naming the wip
    lane while the card still sits in the hold lane is the seam's own evidence (the pin is written at
    node entry, before the KTD-2 refusal), so it reports `pin-at-release-seam`, not incoherence.
*/
import {
  PLAN_REVIEW_GROUP_ID,
  acceptedTerminalPlanReviewClose,
  detectWorkflowDrift,
  findWorkflowColumn,
  isCompleteColumnRole,
  isHoldToWipBoundary,
  isPlanReviewSatisfied,
  isReviewGateNode,
  evaluateGateRelease,
  hasWitnessedPriorSatisfaction,
  isStaleContentApprovalBlocker,
  isTerminalPlanReviewCloseRow,
  requiresContentReviewProof,
  resolveColumnFlags,
  type GateReleaseContentInput,
  type GateReleaseReasonCode,
  type Task,
  type WorkflowIr,
  type WorkflowIrNode,
  type WorkflowStepResult,
} from "@fusion/core";

import { resolveColumnResumeNode } from "./workflow-graph-executor.js";

/** What justified the chosen placement. Fixed vocabulary — safe for run-audit metadata. */
export type ResumePlacementSource =
  /** The durable continuation named this node and it is still a top-level graph node. */
  | "continuation"
  /** The column entry contract's answer (unchanged pre-RUFU-300 behaviour). */
  | "column"
  /** Gate evidence on the card placed the run strictly after a released gate. */
  | "after-released-gate"
  /** The ledger already carries progress, so the ledger-rewriting `parse-steps` node was traded for
   *  the `foreach` that consumes it. See `ledgerConsumerInsteadOfRewrite`. */
  | "ledger-progress"
  /*
   * FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
   * The card's own IR pin names a remediation node whose declared gate carries a LIVE refusal, and
   * entering that node needs no lane crossing the mover cannot make. The engine honouring its plan,
   * not a lane answer that skips the owed correction.
   */
  | "ir-pin"
  /** Nothing else resolved: the caller keeps its `start`-node fallback. */
  | "start";

/**
 * Fixed vocabulary for a pin/column disagreement.
 *
 * `pin-at-release-seam` is NOT a finding: it is the designed signature of a card parked at the
 * scheduler's release seam, which the KTD-2 refusal produces on purpose. Only the other two are
 * incoherence, and the announcement distinguishes them so a legal park never alarms.
 */
export type ResumePlacementMismatchKind =
  | "pin-at-release-seam"
  | "pin-ahead-of-column"
  | "pin-behind-column";

export interface ResumePlacementMismatch {
  kind: ResumePlacementMismatchKind;
  /** `task.column` at re-entry. */
  columnId: string;
  /** `task.workflowIrPinColumnId` — the column the pin believes the run is in. */
  pinColumnId?: string;
  /** `task.workflowIrPinNodeId` — the node the pin believes the run is at. */
  pinNodeId?: string;
}

export interface ResumePlacement {
  /** The node to enter, or undefined when the caller must keep its own fallback. */
  nodeId?: string;
  source: ResumePlacementSource;
  /** Gate node ids whose latest row releases them — never re-dispatched from this placement. */
  releasedNodeIds: string[];
  /**
   * Gate node ids that WOULD have released on status evidence alone and were withheld by the merge door's
   * recorded content refusal. This is RUFU-604's disagreement made visible: the two halves answered the
   * same question apart, and a gate sitting in this list used to be advanced past as if it were green.
   * Names the gate a re-entry must re-run, and names nothing when the two halves agree.
   */
  withheldNodeIds?: string[];
  /*
   * FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
   * The card's outstanding remediation obligation, when it has one — whether or not THIS placement
   * could execute it. A behind-lane obligation keeps the lane answer byte-identical and rides here so
   * both producers of the mismatch family report the same obligation with its owning seam instead of
   * an ownerless `pin-behind-column` complaint. Absent means the card owes nothing.
   */
  obligation?: RemediationObligation;
  mismatch?: ResumePlacementMismatch;
}

export interface ResumePlacementInput {
  ir: WorkflowIr;
  task: Task;
  /** The durable continuation's node id, when one exists. */
  continuationNodeId?: string;
  /*
   * The content standing in front of the merge door, supplied by a caller that CAN measure it (RUFU-604,
   * Step 2). The resolver never shells out, so this parameter is the only way a fresh content fact reaches a
   * placement; the door's recorded refusal is the fallback for callers that cannot. Both routes answer
   * through the same shared authority and produce the identical deferral - the fresh route prices the
   * content, the recorded route remembers having priced it. Absent means neither was possible, and that
   * withholds nothing: absence of an ask is not a refusal.
   */
  content?: GateReleaseContentInput;
  /** Injected clock for determinism; unused today, declared so a staleness rule cannot sneak in. */
  now?: () => number;
}

/** A gate node is a review gate (`optional-group` / `step-review`) or the Plan Review group node. */
const PLAN_REVIEW_NODE_ID = "plan-review";

function isGateNode(node: WorkflowIrNode): boolean {
  return isReviewGateNode(node) || node.id === PLAN_REVIEW_NODE_ID;
}

/** Newest row wins: duplicates are normal (retries, remediation), and the FIRST row is stale evidence. */
function latestRowFor(results: WorkflowStepResult[] | undefined, stepId: string): WorkflowStepResult | undefined {
  let best: WorkflowStepResult | undefined;
  let bestAt = -1;
  for (const row of results ?? []) {
    if (row.workflowStepId !== stepId) continue;
    const stamp = Date.parse(row.completedAt ?? row.startedAt ?? "") || 0;
    // `>=` keeps the LAST duplicate when timestamps tie or are unparseable.
    if (stamp >= bestAt) {
      best = row;
      bestAt = stamp;
    }
  }
  return best;
}

/**
 * Is this gate released? Three shapes only: the one Plan Review satisfaction predicate, a plain
 * `passed` row, or an audited operator waiver. A collateral archive (`remediationArchivedAt` with no
 * `bypassedBy`) is an archive, not a waiver, and releases nothing.
 *
 * FNXC:TerminalPlanReviewClose 2026-11-14-03:10 (RUFU-599 reproduction 3, SANE-532):
 * An ACCEPTED Plan Review close (`passed` + `CLOSE_NO_OP` + a leading sentinel) is the fourth exception and
 * it releases NOTHING. It was the leak: `isPlanReviewSatisfied` returns true for any `passed` row, so the
 * resume treated the card's END as a gate it had passed on the way forward, placed the run on the node after
 * Plan Review, and the card executed its steps and completed as ordinary work. A close authorises closing,
 * never executing.
 *
 * FNXC:GateReleaseAuthority 2026-11-24-19:51 (RUFU-604):
 * The fifth refusal is the merge door's own. This predicate used to answer the whole question from
 * `row.status === "passed"`, while the content half of the same question (`reviewInputFingerprint`) was
 * decided only in core's `evaluateStep`, so the two halves disagreed by construction and the disagreement
 * was the defect. Measured on RUFU-558: the door refused at 23:48:08 UTC, and four seconds later the review
 * WORK ITEM went `succeeded` with no reviewer session dispatched, because this leg released the gate,
 * `firstUnreleasedSuccessor` placed the run on the node AFTER Code Review, and the review node was never
 * re-entered to re-earn the approval.
 *
 * `contentRefusal` carries the door's recorded answer (see `recordedMergeContentRefusal`). It is
 * ADDITIVE ONLY: it can turn a row that would release into one that does not, and it can never release a
 * row the four status legs refused. That direction is what keeps RUFU-599 reproduction 3 closed while this
 * leg is live. A plan-domain gate is immune by `requiresContentReviewProof`, which is where the FN-9234
 * plan-text-versus-diff exclusion continues to hold.
 */
export function isGateReleased(
  row: WorkflowStepResult | undefined,
  contentRefusal?: GateReleaseReasonCode,
): boolean {
  if (!row) return false;
  if (row.supersededAt != null) return false;
  if (isTerminalPlanReviewCloseRow(row)) return false;
  if (contentRefusal && requiresContentReviewProof(row.workflowStepId, row)) return false;
  if (isPlanReviewSatisfied(row)) return true;
  if (row.status === "passed") return true;
  if (row.status !== "skipped") return false;
  /*
   * An operator waiver authorizes exactly as much here as the merge door allows: the same audited trio
   * `evaluateStep` demands. A waiver that names an operator but records no time and no reason was never an
   * audited decision, and RUFU-604's whole defect is one half reading a missing fact as approval.
   */
  return Boolean(row.bypassedBy?.trim() && row.bypassedAt && row.bypassReason);
}

/*
FNXC:GateReleaseAuthority 2026-11-24-19:51 (RUFU-604):
Reads the door's OWN recorded refusal off the card, which is what keeps `resolveResumePlacement` pure: the
resolver never shells out to git, it consumes a decision a door already measured and persisted. The door
already writes the class it decided into the durable refusal ("... pre-merge approval recorded against
different content") and `isStaleContentApprovalBlocker` is the classifier that already matches that wrapped
form, so this is a read of a record, not a second verdict.

Applying it to every content-binding gate rather than the single gate that refused is fail-closed on
purpose: the recorded sentence does not name the gate, and a re-review can only add evidence. It self-clears
when the durable error changes, so the worst a stale record can cost is one redundant review pass on a card
whose content is genuinely moving, which is the behaviour such a card needs anyway.
*/
/*
FNXC:GateReleaseAuthority 2026-11-24-19:52 (RUFU-604):
The one place the graph asks the door's content question, reached from BOTH routes so they cannot drift.

- The FRESH route: a caller that can measure content passes `content`, and the answer is the shared
  authority's own verdict - `evaluateGateRelease`, the very function the merge door's admission decision is
  composed from - which names the git shape. The two live victims were one sentence in two git shapes:
  RUFU-558's reviewed `9d51254ead` IS an ancestor of tip `df1f59956a` (the tip advanced), RUFU-760's
  `5e173f47ba` is NOT an ancestor of `0034d0cb97` (history diverged after a rebase, so the approved content
  is not in the branch at all). The codes separate them because the operator remedy differs - re-review the
  new commits versus reconcile the branch - while the release refusal itself is identical.
- The RECORDED route: a caller that cannot shell out passes nothing, and the door's own recorded refusal
  answers in its place. That sentence carries no git topology, and inventing one would be worse than
  admitting the gap, so it yields `content-mismatch-ancestry-unprobed`.

Both routes return one closed enum, pass one plan-domain guard, and apply in one direction - a refusal can
withdraw a release, never grant one - which is what makes the two routes produce an identical deferral. The
plan-domain guard runs FIRST: a plan fingerprint binds plan text and never a diff, so no content fact, fresh
or recorded, may withhold a plan gate (FN-9234).
*/
export function mergeContentRefusalFor(
  task: Task,
  workflowStepId: string,
  row: WorkflowStepResult | undefined,
  content?: GateReleaseContentInput,
): GateReleaseReasonCode | undefined {
  if (!requiresContentReviewProof(workflowStepId, row ?? {})) return undefined;
  if (content?.descriptor) {
    const release = evaluateGateRelease(task, { workflowStepId, content });
    return !release.releases && isContentRefusalCode(release.reasonCode) ? release.reasonCode : undefined;
  }
  // Nothing to price against, and a door that already refused: the recorded refusal is the fact this route holds.
  return isStaleContentApprovalBlocker(task.error ?? "") ? "content-mismatch-ancestry-unprobed" : undefined;
}

/** Reason codes that name the content in front of the door rather than the row's own status. */
export function isContentRefusalCode(code: GateReleaseReasonCode): boolean {
  return code === "content-mismatch-tip-advanced"
    || code === "content-mismatch-history-diverged"
    || code === "content-mismatch-ancestry-unprobed"
    || code === "content-unprovable";
}

/** Cheap pre-check for whether capturing a descriptor could possibly change anything on this card. */
export function hasContentBearingGateEvidence(task: Task): boolean {
  return (task.workflowStepResults ?? []).some((row) => requiresContentReviewProof(row.workflowStepId, row));
}

/*
FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
THE REMEDIATION OBLIGATION, and why the lane answer alone was wrong for a card the reviewer sent back.

RUFU-565 sat in `in-review` with a fresh `failed`/`REVISE` `code-review` row and an IR pin naming its
own remediation node (`code-review-remediation` @ `in-progress`). Placement answered by lane
(`resolveColumnResumeNode`), which put the run AHEAD of the owed correction: the remediation node was
skipped on every resume, the remaining steps froze, and the only board-visible symptom was
`merge-blocker: task has incomplete steps`. The mismatch family (RUFU-300) classified the
pin/column contradiction twice and repaired nothing, because the classification was the whole report.

This predicate computes the obligation from POSITIVE evidence only, at the single placement authority:
a remediation node (declared by `config.forWorkflowStepId`, never a gate node itself) whose declared
gate step's LATEST row is a live refusal — `status: "failed"` or `verdict: "REVISE"`, not superseded,
not operator-waived. Every "no evidence" shape (no row, `pending`, approved, superseded, waived, a
drifted pin, a human-held card, a complete-role column) owes nothing, and absence is never read as an
obligation. The predicate returns the facts a consumer needs to decide executability (node id, gate
step id, declared column, card column) and decides NOTHING about ordering or lane crossings — the
placement arm owns that, and the lane crossing itself belongs to the sanctioned remediation seams
(`code-review-revise-remediation` in `ENGINE_BACKWARD_MOVE_REASONS`), never to this module.
*/
export interface RemediationObligation {
  /** The remediation node the card's own plan names for the refused gate. */
  nodeId: string;
  /** The gate step the remediation node declares (`config.forWorkflowStepId`). */
  gateStepId: string;
  /** The column the remediation node declares, when the IR declares one. */
  columnId?: string;
  /** The column the card physically stands in. */
  cardColumnId: string;
}

export function outstandingRemediationObligation(input: {
  ir: WorkflowIr;
  task: Task;
  /** Defaults to the card's pinned node — the node the run itself claims to sit at. */
  nodeId?: string;
}): RemediationObligation | undefined {
  const { ir, task } = input;
  if (ir.version !== "v2") return undefined;
  /*
   * Human control first: a paused card, an operator hold, or an external-block fence owns the card now.
   * An obligation computed under a hand is a claim about a decision a human has suspended.
   */
  if (task.paused === true || task.userPaused === true || task.externalBlock != null) return undefined;
  const nodeId = input.nodeId ?? task.workflowIrPinNodeId;
  if (!nodeId) return undefined;
  const node = ir.nodes.find((candidate) => candidate.id === nodeId);
  // A pin naming no IR node is a mid-edit or KTD-3 drifted pin, not an obligation (and never a placement).
  if (!node || isGateNode(node)) return undefined;
  const gateStepId = typeof node.config?.forWorkflowStepId === "string" ? node.config.forWorkflowStepId : undefined;
  if (!gateStepId) return undefined;
  /*
   * The declared gate must exist as a top-level IR node: a remediation node remediating a step the
   * current graph never declared owes nothing — the graph it was authored against is gone.
   */
  if (!ir.nodes.some((candidate) => candidate.id === gateStepId)) return undefined;
  /*
   * Drift: the card's STORED pin must still resolve against the CURRENT graph. A matching irHash
   * short-circuits; a deleted node or column refuses the obligation (KTD-3's own vocabulary).
   */
  if (detectWorkflowDrift(ir, {
    nodeId: task.workflowIrPinNodeId ?? nodeId,
    irHash: task.workflowIrPin ?? "",
    ...(task.workflowIrPinColumnId ? { columnId: task.workflowIrPinColumnId } : {}),
  })) return undefined;
  /*
   * A complete-role column is finished work: a refusal row there is history, not an owed correction.
   */
  const column = findWorkflowColumn(ir, task.column);
  if (column && isCompleteColumnRole(resolveColumnFlags(column), task.column)) return undefined;
  /*
   * The refusal rule, positive evidence only, from the LATEST row for the gate step (the same reader
   * the release ladder uses — never a third reader). Two `REVISE` rows never cancel each other:
   * `latestRowFor` keeps the LAST duplicate, and the obligation stands on it.
   */
  const row = latestRowFor(task.workflowStepResults, gateStepId);
  if (!row) return undefined;
  if (row.supersededAt != null) return undefined;
  if (typeof row.bypassedBy === "string" && row.bypassedBy.trim()) return undefined;
  if (row.status !== "failed" && row.verdict !== "REVISE") return undefined;
  return {
    nodeId,
    gateStepId,
    ...(node.column ? { columnId: node.column } : {}),
    cardColumnId: task.column,
  };
}

/**
 * Forward-only BFS order over the main path, exactly the traversal rule
 * `resolveColumnResumeNode` documents: `rework` back-edges and non-`success` conditions are excluded,
 * so a remediation node that merely sits in a lane is never counted as progress.
 */
function forwardOrder(ir: WorkflowIr): { index: Map<string, number>; nodes: WorkflowIrNode[] } {
  const nodeById = new Map(ir.nodes.map((node) => [node.id, node]));
  const startNode = ir.nodes.find((node) => node.kind === "start");
  const index = new Map<string, number>();
  const nodes: WorkflowIrNode[] = [];
  if (!startNode) return { index, nodes };

  const queue: string[] = [startNode.id];
  const seen = new Set<string>([startNode.id]);
  while (queue.length > 0) {
    const id = queue.shift()!;
    const node = nodeById.get(id);
    if (!node) continue;
    index.set(id, nodes.length);
    nodes.push(node);
    for (const edge of ir.edges) {
      if (edge.from !== id || edge.kind === "rework") continue;
      if (edge.condition && edge.condition !== "success") continue;
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      queue.push(edge.to);
    }
  }
  return { index, nodes };
}

/** The first main-path node strictly after `fromId` that is not itself released. */
function firstUnreleasedSuccessor(ir: WorkflowIr, fromId: string, released: Set<string>): WorkflowIrNode | undefined {
  const nodeById = new Map(ir.nodes.map((node) => [node.id, node]));
  const queue: string[] = [fromId];
  const seen = new Set<string>([fromId]);
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const edge of ir.edges) {
      if (edge.from !== id || edge.kind === "rework") continue;
      if (edge.condition && edge.condition !== "success") continue;
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      const node = nodeById.get(edge.to);
      if (!node) continue;
      // A released gate further down must not be re-entered either — keep walking past it.
      if (released.has(node.id)) {
        queue.push(node.id);
        continue;
      }
      return node;
    }
  }
  return undefined;
}

/*
FNXC:ResumePlacement 2026-11-01-17:33 (RUFU-300):
Classifies the pin/column pair from column TRAITS rather than column ids, the same rule
`isHoldToWipBoundary` and the column-restart planner use, so a renamed or custom board classifies the
same way the release seam does. Undecidable shapes — no pinned column, or a column the IR no longer
declares — stay unclassified on purpose: a pin that no longer resolves is the KTD-3 drift guard's
subject, and inventing an incoherence verdict from an unreadable pair is how a false alarm is born.
*/
function classifyMismatch(task: Task, ir: WorkflowIr): ResumePlacementMismatch | undefined {
  const columnId = task.column;
  const pinColumnId = task.workflowIrPinColumnId;
  const pinNodeId = task.workflowIrPinNodeId;
  const mismatch = (kind: ResumePlacementMismatchKind): ResumePlacementMismatch => ({
    kind,
    columnId,
    ...(pinColumnId ? { pinColumnId } : {}),
    ...(pinNodeId ? { pinNodeId } : {}),
  });
  if (!columnId || !pinColumnId || pinColumnId === columnId) return undefined;

  const cardColumn = findWorkflowColumn(ir, columnId);
  const pinnedColumn = findWorkflowColumn(ir, pinColumnId);
  if (!cardColumn || !pinnedColumn) return undefined;

  const cardFlags = resolveColumnFlags(cardColumn);
  const pinFlags = resolveColumnFlags(pinnedColumn);
  // The designed seam: the pin names the execution lane a hold→wip release is about to cross into.
  if (isHoldToWipBoundary(cardFlags, pinFlags)) return mismatch("pin-at-release-seam");

  const laneOrder = (ir as unknown as { columns?: Array<{ id: string }> }).columns?.map((column) => column.id) ?? [];
  const cardIndex = laneOrder.indexOf(columnId);
  const pinIndex = laneOrder.indexOf(pinColumnId);
  if (cardIndex < 0 || pinIndex < 0) return undefined;
  return mismatch(pinIndex > cardIndex ? "pin-ahead-of-column" : "pin-behind-column");
}

export function resolveResumePlacement(input: ResumePlacementInput): ResumePlacement {
  const { ir, task, continuationNodeId, content } = input;
  if (ir.version !== "v2") {
    return { source: "start", releasedNodeIds: [] };
  }

  const order = forwardOrder(ir);
  const gateNodes = ir.nodes.filter((node) => isGateNode(node) && order.index.has(node.id));
  const releasedNodeIds: string[] = [];
  const withheldNodeIds: string[] = [];
  for (const node of gateNodes) {
    const row = latestRowFor(task.workflowStepResults, node.id);
    const contentRefusal = mergeContentRefusalFor(task, node.id, row, content);
    if (isGateReleased(row, contentRefusal)) {
      releasedNodeIds.push(node.id);
      continue;
    }
    /*
     * The one place the two halves' disagreement is observable, and the reason RUFU-604 exists: this row's
     * status evidence ALONE would have released the gate, and the content in front of the door refuses it.
     */
    if (row && contentRefusal && isGateReleased(row)) withheldNodeIds.push(node.id);
  }
  const released = new Set(releasedNodeIds);
  const mismatch = classifyMismatch(task, ir);

  /*
  FNXC:TerminalPlanReviewClose 2026-11-14-03:10 (RUFU-599 reproduction 3, SANE-532):
  A card whose latest Plan Review evidence is an accepted close is placed BACK on Plan Review, whatever lane
  it stands in. Dropping the row from the released set above is necessary but not sufficient: with no released
  gate to stand behind, the remaining candidates are the column entry and the continuation, and for a card
  parked in the execution lane both sit AHEAD of Plan Review — which is precisely how SANE-532 resumed.
  Re-entering the gate is cheap by construction (`workflow-graph-executor.ts` re-derives the marker from the
  durable row and traverses the existing `outcome:close-no-op` route without dispatching a reviewer), and it
  is the only placement that can terminalise. A workflow whose IR declares no Plan Review node on its main
  path keeps its ordinary placement — nothing may be pinned to a node this card never had.
  */
  const acceptedCloseNodeId = ir.nodes.find((node) => node.id === PLAN_REVIEW_GROUP_ID && order.index.has(node.id))?.id;
  if (acceptedCloseNodeId && acceptedTerminalPlanReviewClose(task.workflowStepResults)) {
    return {
      nodeId: acceptedCloseNodeId,
      source: "after-released-gate",
      releasedNodeIds,
      ...(withheldNodeIds.length ? { withheldNodeIds } : {}),
      ...(mismatch ? { mismatch } : {}),
    };
  }

  /*
  FNXC:GateReleaseAuthority 2026-11-24-19:53 (RUFU-604):
  A gate the merge door refused is NOT progress, so the run is placed AT it rather than behind it. Dropping
  the gate from the released set is necessary but not sufficient, for the same structural reason RUFU-599
  reproduction 3 needed the close rule: placement takes the FURTHEST legal candidate, and both the column
  entry for `in-review` and a continuation parked at the merge node sit past the refused gate. RUFU-558 and
  RUFU-760 each rode exactly that: the run landed on `merge-gate`, the review node was never entered, the
  work item closed `succeeded`, and the merge refused the same content a second time.

  The earliest withheld gate wins over any continuation, because honouring a continuation parked past it is
  the oscillation being removed. `source` stays `after-released-gate`: the placement is still gate evidence
  read strictly, and keeping the word keeps the existing skip announcement live so the deferral stays
  visible on the card instead of becoming a silent re-entry.

  A withheld gate standing BEFORE the furthest released gate pins nothing: the run that cleared a later gate
  already passed through it, and re-running a gate behind the released frontier is RUFU-292's replay defect,
  which stays closed.
  */
  const furthestReleasedSoFar = releasedNodeIds.reduce((best, id) => Math.max(best, order.index.get(id) ?? -1), -1);
  const withheldAhead = withheldNodeIds
    .map((id) => ({ id, at: order.index.get(id) ?? -1 }))
    .filter((entry) => entry.at > furthestReleasedSoFar)
    .sort((a, b) => a.at - b.at)[0];
  if (withheldAhead) {
    return {
      nodeId: withheldAhead.id,
      source: "after-released-gate",
      releasedNodeIds,
      ...(withheldNodeIds.length ? { withheldNodeIds } : {}),
      ...(mismatch ? { mismatch } : {}),
    };
  }

  /*
  FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
  THE REMEDIATION OBLIGATION ARM, and its two halves.

  Half one — EXECUTABLE obligation: the card's pin names a remediation node whose declared gate carries
  a live refusal, and entering that node needs no lane crossing the mover cannot make (same column, or
  forward, and never across the hold→wip seam). Place AT the obligation node with `source: "ir-pin"`:
  the engine honouring its own plan instead of a lane answer that skips the owed correction. This arm
  sits AFTER the accepted Plan Review close and the withheld-gate early returns and BEFORE the
  released-gate successor walk, so RUFU-1021's passed-plan-review skip stays intact.

  Half two — BEHIND the card's own lane: do NOT place there. Measurement A (2026-12-17, RUFU-1157
  Step 0) proved the core transition policy refuses an engine node-column entry from `in-review` into
  `in-progress` with reason `workflow-graph-node-column` as `transition.rejected.unsanctionedLifecycleMove`
  (`packages/core/src/workflows/workflow-transition-policy.ts` `evaluateLifecycleDirectionPostcondition` +
  `packages/core/src/workflows/workflow-lifecycle-direction.ts` `ENGINE_BACKWARD_MOVE_REASONS`, which
  deliberately omits that reason). Placing a review-lane card at its `in-progress` remediation node
  would convert today's silent stall into a hard per-dispatch failure. So the lane answer stays
  byte-identical and the obligation rides on the result for the mismatch family to report WITH its
  owning seam — the sanctioned remediation reasons (`code-review-revise-remediation`), never this module.
  */
  const obligation = outstandingRemediationObligation({ ir, task });
  if (obligation) {
    const obligationNode = ir.nodes.find((candidate) => candidate.id === obligation.nodeId);
    if (obligationNode && remediationEntryNeedsNoLaneCrossing(ir, task, obligationNode)) {
      return {
        nodeId: obligation.nodeId,
        source: "ir-pin",
        releasedNodeIds,
        obligation,
        ...(withheldNodeIds.length ? { withheldNodeIds } : {}),
        ...(mismatch ? { mismatch } : {}),
      };
    }
  }

  // The furthest released gate along the main path is the one the run must land behind.
  let furthest: string | undefined;
  let furthestIndex = -1;
  for (const id of releasedNodeIds) {
    const at = order.index.get(id) ?? -1;
    if (at > furthestIndex) {
      furthest = id;
      furthestIndex = at;
    }
  }

  const candidates: Array<{ nodeId: string; source: ResumePlacementSource }> = [];
  // A continuation naming a foreach TEMPLATE node is not a legal resume point; drop it here and let
  // the caller keep its own debug log for that case.
  if (continuationNodeId && order.index.has(continuationNodeId)) {
    candidates.push({ nodeId: continuationNodeId, source: "continuation" });
  }
  const columnNode = resolveColumnResumeNode(ir, task.column);
  if (columnNode) candidates.push({ nodeId: columnNode.id, source: "column" });
  if (furthest) {
    const after = firstUnreleasedSuccessor(ir, furthest, released);
    if (after) candidates.push({ nodeId: after.id, source: "after-released-gate" });
  }

  // Never place at or behind the released gate itself.
  const legal = candidates.filter((candidate) => (order.index.get(candidate.nodeId) ?? -1) > furthestIndex);
  const precedence: Record<ResumePlacementSource, number> = {
    continuation: 4,
    "after-released-gate": 3,
    // Never competes in this loop — the obligation arm RETURNS before selection — but ranked above
    // `continuation` so a future author who does add it to `candidates` gets the sane ordering: an
    // unmet refusal outranks a promise about where a run stopped.
    "ir-pin": 5,
    // Never competes in this loop — the ledger refinement runs AFTER selection — but ranked next to
    // `column` so a future author who does add it to `candidates` gets the sane ordering.
    "ledger-progress": 2,
    column: 1,
    start: 0,
  };
  let chosen = legal[0];
  for (const candidate of legal) {
    const candidateIndex = order.index.get(candidate.nodeId) ?? -1;
    const chosenIndex = chosen ? (order.index.get(chosen.nodeId) ?? -1) : -1;
    if (
      !chosen
      || candidateIndex > chosenIndex
      || (candidateIndex === chosenIndex && precedence[candidate.source] > precedence[chosen.source])
    ) {
      chosen = candidate;
    }
  }

  if (!chosen) {
    return { source: "start", releasedNodeIds, ...(obligation ? { obligation } : {}), ...(withheldNodeIds.length ? { withheldNodeIds } : {}), ...(mismatch ? { mismatch } : {}) };
  }

  /*
   * FNXC:ResumePlacement 2026-11-01-19:40 (RUFU-300):
   * A placement that lands a card back on a LEDGER-REWRITING node while its own ledger carries durable
   * progress destroys that progress. Measured before this guard: a card seeded
   * `done,done,done,pending…` with `currentStep: 3`, re-entered at `parse` alone, ended `pending` × 9
   * with `currentStep` STILL 3 — the parse runner rebuilds every step as `{ name, status: "pending" }`
   * and the production write seam patches `steps` wholesale, leaving a ledger/cursor disagreement no
   * operator can read off the card. A `parse-steps` placement is therefore legal only for a card with
   * nothing to lose, which is exactly RUFU-292's shape (parsed, never executed). With progress, hand
   * the run to the node that CONSUMES the ledger: the `foreach` a parse node's success edge points at
   * expands from the ledger itself and resumes at the first unfinished iteration (measured:
   * `steps#3:step-execute`, the three completed steps intact). Only resolver-inferred candidates are
   * refined here — an explicit caller `startNodeId` is a caller-owned replay, and a continuation-owned
   * work item is a node that genuinely holds a checkout.
   */
  if (chosen.source !== "continuation") {
    const consumer = ledgerConsumerInsteadOfRewrite(ir, ir.nodes.find((node) => node.id === chosen.nodeId), task);
    if (consumer) {
      return { nodeId: consumer.id, source: "ledger-progress", releasedNodeIds, ...(obligation ? { obligation } : {}), ...(withheldNodeIds.length ? { withheldNodeIds } : {}), ...(mismatch ? { mismatch } : {}) };
    }
  }
  return { nodeId: chosen.nodeId, source: chosen.source, releasedNodeIds, ...(obligation ? { obligation } : {}), ...(withheldNodeIds.length ? { withheldNodeIds } : {}), ...(mismatch ? { mismatch } : {}) };
}

/*
FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
May placement NAME this remediation node? Only when entering it needs no lane crossing the mover
cannot make: the node's declared column equals the card's column, or resolves FORWARD of it in lane
order, and the pair is not the KTD-2 hold→wip release seam (that crossing belongs to
`execution/hold-release.ts` alone). A backward crossing is refused by the core transition policy for
reason `workflow-graph-node-column` (Measurement A, RUFU-1157 Step 0), and an unresolvable column
answers no — placement never names a node whose entry the policy will refuse.
*/
function remediationEntryNeedsNoLaneCrossing(ir: WorkflowIr, task: Task, node: WorkflowIrNode): boolean {
  // A node with no declared column moves the card nowhere: entering it is never a lane crossing.
  if (!node.column) return true;
  if (node.column === task.column) return true;
  const columns = "columns" in ir ? ir.columns : undefined;
  if (!columns) return false;
  const cardColumn = columns.find((candidate) => candidate.id === task.column);
  const obligationColumn = columns.find((candidate) => candidate.id === node.column);
  if (!cardColumn || !obligationColumn) return false;
  if (isHoldToWipBoundary(resolveColumnFlags(cardColumn), resolveColumnFlags(obligationColumn))) return false;
  const laneOrder = columns.map((candidate) => candidate.id);
  const cardIndex = laneOrder.indexOf(task.column);
  const obligationIndex = laneOrder.indexOf(node.column);
  if (cardIndex < 0 || obligationIndex < 0) return false;
  return obligationIndex > cardIndex;
}

/*
FNXC:ResumePlacement 2026-11-01-19:40 (RUFU-300):
`true` when the ledger is past the point of being re-creatable from the artifact: any non-`pending`
status, or a cursor that has moved. Both signals count — a moved cursor over an all-`pending` ledger is
already an inconsistent card, and the conservative reading protects the progress the cursor claims.
*/
function hasLedgerProgress(task: Task): boolean {
  if ((task.currentStep ?? 0) > 0) return true;
  return (task.steps ?? []).some((step) => step.status !== "pending");
}

/**
 * The node to enter instead of a ledger-rewriting `parse-steps` node, or `undefined` when the graph
 * offers no ledger-consuming alternative — a workflow without a `foreach` keeps its parse placement,
 * because inventing a node the card's own IR never declared is a worse failure than the one guarded.
 */
function ledgerConsumerInsteadOfRewrite(
  ir: WorkflowIr,
  node: WorkflowIrNode | undefined,
  task: Task,
): WorkflowIrNode | undefined {
  if (!node || node.kind !== "parse-steps" || !hasLedgerProgress(task)) return undefined;
  const edge = ir.edges.find(
    (candidate) => candidate.from === node.id
      && candidate.kind !== "rework"
      && (!candidate.condition || candidate.condition === "success"),
  );
  if (!edge) return undefined;
  const target = ir.nodes.find((candidate) => candidate.id === edge.to);
  return target?.kind === "foreach" ? target : undefined;
}

/* ── The bounded announcement ───────────────────────────────────────────────── */

/** The flat descriptor callers map onto `emitBoundedRunAudit`. Ids and fixed enums only. */
export interface ResumePlacementMismatchEvent {
  mutationType: "task:resume-placement-mismatch";
  taskId: string;
  column: string;
  workflowIrPinColumnId?: string;
  workflowIrPinNodeId?: string;
  placedNodeId?: string;
  placementSource: ResumePlacementSource;
  mismatchKind: ResumePlacementMismatchKind;
  /*
   * FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
   * The obligation facts the resolver computed from the IR — ids and fixed enums only, never reviewer
   * prose, findings, verdict notes, blocker sentences or paths (the card's History line carries the
   * sentence; run-audit carries the ids). Absent when the card owes nothing.
   */
  obligationNodeId?: string;
  obligationColumnId?: string;
  obligationGateStepId?: string;
  /**
   * `awaiting-scheduler-release` marks the LEGAL seam park; `announced` marks real incoherence;
   * `obligation-reported` marks an outstanding remediation the placement could not execute (its
   * owning seam is named on the History line); `obligation-honored` marks a placement that entered
   * the obligation node itself — the engine honouring its plan, not incoherence.
   */
  outcome: "awaiting-scheduler-release" | "announced" | "obligation-reported" | "obligation-honored";
}

export interface ResumePlacementSinks {
  logEntry?: (taskId: string, message: string) => void | Promise<void>;
  emitAudit?: (event: ResumePlacementMismatchEvent) => void | Promise<void>;
}

/*
FNXC:ResumePlacement 2026-11-01-17:33 (RUFU-300):
One row per (card, mismatch signature), not one per pass. Without this bound the seam-park shape that
motivated RUFU-300 would announce on every scheduler poll forever and the signal would die the same
way `task:workflow-run-suspended` did at 185 rows an hour; with a changed signature the episode is
over and a NEW wedge must be able to announce, so the key carries the whole disagreement identity.
*/
const announcedEpisodes = new Map<string, string>();

/** Test seam: forget every recorded episode (module state is process-local by design). */
export function resetResumePlacementEpisodeForTesting(): void {
  announcedEpisodes.clear();
}

/** The signature of the CURRENT disagreement, or null when the card is coherent. */
export function resumePlacementMismatchSignature(placement: ResumePlacement): string | null {
  const mismatch = placement.mismatch;
  if (!mismatch) return null;
  const parts = [
    mismatch.kind,
    mismatch.pinNodeId ?? "none",
    mismatch.pinColumnId ?? "none",
    mismatch.columnId,
  ];
  /*
   * FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
   * An obligation outcome and an incoherence outcome for the same card are SEPARATE episodes: the
   * obligation identity (node, gate step) and the source that resolved it join the signature, so an
   * episode that begins as an ownerless complaint and ends as an honoured obligation (or the reverse)
   * announces again instead of being swallowed by its predecessor's marker.
   */
  if (placement.obligation) {
    parts.push(
      `obligation:${placement.obligation.nodeId}:${placement.obligation.gateStepId}:${placement.source}`,
    );
  }
  return parts.join("|");
}

/**
 * Announce a placement disagreement at most once per episode. Never throws and never changes the
 * placement: a hostile, rejecting, or absent sink is absorbed exactly like `emitBoundedRunAudit`
 * absorbs one (AGENTS.md FN-9175) — telemetry must not become a lifecycle dependency.
 *
 * @returns whether the COHERENCE notice was newly written. The self-healing coherence sweep reports a
 * count of cards it actually announced, and a value it computed from its own candidate list would
 * claim announcements that the episode bound suppressed — a count that lies is worse than no count.
 */
export async function announceResumePlacement(
  sinks: ResumePlacementSinks | undefined,
  args: {
    taskId: string;
    task: Task;
    ir?: WorkflowIr;
    placement: ResumePlacement;
  },
): Promise<{ mismatchAnnounced: boolean }> {
  const signature = resumePlacementMismatchSignature(args.placement);
  const mismatchAnnounced = signature && args.placement.mismatch
    ? await announceMismatch(sinks, args.taskId, args.placement, signature)
    : (announcedEpisodes.delete(args.taskId), false);
  /*
   * The skip fact is ORTHOGONAL to the coherence fact: a card parked at the release seam (the legal
   * `pin-at-release-seam` shape) still had a released gate skipped, and a coherent card placed behind a
   * released gate skipped one too. Both shapes need the same History line, so both get it.
   */
  await announceReleasedGateSkip(sinks, args.taskId, args.placement);
  return { mismatchAnnounced };
}

/** The bounded coherence notice. Split out so the orthogonal skip notice stays readable. */
async function announceMismatch(
  sinks: ResumePlacementSinks | undefined,
  taskId: string,
  placement: ResumePlacement,
  signature: string,
): Promise<boolean> {
  const mismatch = placement.mismatch!;
  /*
   * FNXC:ResumePlacement 2026-11-01-19:05 (RUFU-300):
   * With NO sink wired there is nothing to announce, and burning the episode anyway would be worse
   * than silent: the first sink-less pass would mark the episode and every later pass that DOES have
   * a sink would be swallowed by its own predecessor's marker. Only a pass that can actually emit
   * consumes the episode.
   */
  if (!sinks?.logEntry && !sinks?.emitAudit) return false;
  if (announcedEpisodes.get(taskId) === signature) return false;
  // Marked BEFORE the emits: a sink that explodes must not turn a bounded notice into a per-pass flood.
  announcedEpisodes.set(taskId, signature);

  /*
  FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
  An outstanding remediation obligation REPLACES the incoherence report for exactly this card. The
  pin/column pair alone said "contradiction, nobody's repair"; the obligation says WHICH correction is
  owed, from WHICH refusal, at WHICH node, and — when the lane crossing is not this authority's to
  make — WHOSE it is (the sanctioned remediation seams, reason `code-review-revise-remediation`). The
  KTD-2 `pin-at-release-seam` leg and the `pin-ahead-of-column`-without-obligation leg keep their
  existing shapes untouched.
  */
  const obligation = placement.obligation;
  const seamPark = mismatch.kind === "pin-at-release-seam";
  const honored = Boolean(obligation) && !seamPark
    && placement.source === "ir-pin" && placement.nodeId === obligation?.nodeId;
  let outcome: ResumePlacementMismatchEvent["outcome"];
  let message: string;
  if (seamPark) {
    outcome = "awaiting-scheduler-release";
    message
      = `[workflow-graph] ${taskId}: resume placed at '${placement.nodeId ?? "unknown"}'`
      + ` (source: ${placement.source}) while its IR pin says node '${mismatch.pinNodeId ?? "none"}'`
      + ` in column '${mismatch.pinColumnId ?? "none"}' and the card is in '${mismatch.columnId}'`
      + ` — legal release-seam park, waiting for the scheduler (the only hold→wip mover)`;
  } else if (obligation) {
    outcome = honored ? "obligation-honored" : "obligation-reported";
    message = honored
      ? `[workflow-graph] ${taskId}: resume placed at '${placement.nodeId ?? "unknown"}' (source: ${placement.source})`
        + ` to honour an outstanding remediation obligation — gate '${obligation.gateStepId}' carries a live refusal`
        + ` and its remediation node '${obligation.nodeId}' (declared column '${obligation.columnId ?? "none"}')`
        + ` is reachable from the card's column '${obligation.cardColumnId}'`
      : `[workflow-graph] ${taskId}: outstanding remediation obligation — gate '${obligation.gateStepId}' carries a`
        + ` live refusal and its remediation node '${obligation.nodeId}' sits in column '${obligation.columnId ?? "none"}',`
        + ` behind the card's lane '${obligation.cardColumnId}'. Resume placement keeps the lane answer`
        + ` '${placement.nodeId ?? "unknown"}' (source: ${placement.source}) because the core transition policy refuses`
        + ` a backward node-column entry with reason 'workflow-graph-node-column'; the lane crossing is owned by the`
        + ` sanctioned remediation seams (reason 'code-review-revise-remediation'), not by resume placement`;
  } else {
    outcome = "announced";
    message
      = `[workflow-graph] ${taskId}: resume placed at '${placement.nodeId ?? "unknown"}'`
      + ` (source: ${placement.source}) while its IR pin says node '${mismatch.pinNodeId ?? "none"}'`
      + ` in column '${mismatch.pinColumnId ?? "none"}' and the card is in '${mismatch.columnId}'`
      + ` — pin/column incoherence: ${mismatch.kind}`;
  }

  try {
    await sinks?.logEntry?.(taskId, message);
  } catch {
    /* a dead log sink must not change the placement */
  }
  try {
    await sinks?.emitAudit?.({
      mutationType: "task:resume-placement-mismatch",
      taskId,
      column: mismatch.columnId,
      ...(mismatch.pinColumnId ? { workflowIrPinColumnId: mismatch.pinColumnId } : {}),
      ...(mismatch.pinNodeId ? { workflowIrPinNodeId: mismatch.pinNodeId } : {}),
      ...(placement.nodeId ? { placedNodeId: placement.nodeId } : {}),
      placementSource: placement.source,
      mismatchKind: mismatch.kind,
      ...(obligation ? {
        obligationNodeId: obligation.nodeId,
        ...(obligation.columnId ? { obligationColumnId: obligation.columnId } : {}),
        obligationGateStepId: obligation.gateStepId,
      } : {}),
      outcome,
    });
  } catch {
    /* a dead audit sink must not change the placement */
  }
  return true;
}

/*
FNXC:ResumePlacement 2026-11-01-21:25 (RUFU-300):
The OTHER half of the announcement, and the one a passing run needs: when placement puts the run
BEHIND a released gate, that gate is never entered, so the graph's own per-node pre-merge gate — which
used to log `[pre-merge] Workflow step already satisfied: <name>` because the node was entered and then
short-circuited — has nothing to report. "Why didn't Plan Review run?" would become unanswerable from
the card, which is the observability RUFU-300 must not trade away for correctness. So the skip is
recorded where it now happens.

Task log only, deliberately: a released gate is skipped on nearly every resume of a planned card, so an
audit row per skip is the 185-rows-an-hour flood shape AGENTS.md warns about, while the card's own
History line is exactly where an operator looks for a skipped gate. Bounded per (gate set, placement)
signature — a card that resumes into the same placement again says it once.
*/
export async function announceReleasedGateSkip(
  sinks: ResumePlacementSinks | undefined,
  taskId: string,
  placement: ResumePlacement,
): Promise<void> {
  const skipped = placement.releasedNodeIds;
  const withheld = placement.withheldNodeIds ?? [];
  if (skipped.length === 0 && withheld.length === 0) return;
  if (placement.source !== "after-released-gate" && placement.source !== "ledger-progress") return;
  if (!sinks?.logEntry) return;
  const key = `${taskId}#released-gate-skip`;
  /*
  FNXC:GateReleaseAuthority 2026-11-24-19:54 (RUFU-604):
  The withheld set joins the episode signature. Without it a card that skipped `code-review` on stale
  evidence and later ALSO had it withheld would be swallowed by the dedupe of the earlier sentence, which
  is how a deferral becomes invisible: the measured RUFU-558 sequence printed the skip line and never
  printed the refusal, so the card's History showed a green gate and no reason.
  */
  const signature = [
    skipped.join(","),
    withheld.join(","),
    placement.nodeId ?? "none",
    placement.source,
  ].join("|");
  if (announcedEpisodes.get(key) === signature) return;
  announcedEpisodes.set(key, signature);
  try {
    await sinks.logEntry(
      taskId,
      `[workflow-graph] ${taskId}: resume skipped released gate(s): ${skipped.join(", ") || "none"}`
      + ` (placed at '${placement.nodeId ?? "unknown"}', source: ${placement.source})`
      + " - their gate evidence is accepted by the merge door as well as by the graph; a re-entry never re-runs a gate whose approval is still valid for this content"
      + (withheld.length > 0
        ? `. Withheld, NOT skipped, and due to be re-run: ${withheld.join(", ")} — the approval standing there was refused for the content now in front of the door`
        : ""),
    );
  } catch {
    /* a dead log sink must not change the placement */
  }
}

/*
FNXC:ResumePlacement 2026-11-01-22:40 (RUFU-300):
A pin is a CLAIM that a run legitimately reached `pinnedNodeId` while its gates were authorised. This
predicate tests that claim against the card's own durable gate evidence, so an authority that reads the
pin (self-healing's advanced-triage re-home above all) asks the same question the graph asks.

ABSENCE IS NOT CONTRADICTION, deliberately. A gate row can be archived, cleared by another gate's
remediation, or simply predate the pin, and a card legitimately sitting behind a gate can lose the row
without losing its right to be there — refusing on absence would strand exactly the cards the recovery
sweep exists to rescue, which is a worse failure than the one it prevents. So only POSITIVE evidence
against the pin refuses it: the gate precedes the pinned node in forward order, its latest row exists,
and that row does not authorise (failed / REVISE / superseded / still pending). A pin ahead of the
first gate, or a pin whose preceding gates all authorise, is unchallenged and returns undefined.

An unjudgable pair also returns undefined: a v1 IR, a pinned node the current IR no longer declares, or
a node unreachable in forward order (a rework target, a lane the main path never enters) carries no
readable position, and inventing a contradiction from an unreadable pair is how a false alarm is born.

/*
FNXC:GateEvidenceWitness 2026-12-11-06:20 (RUFU-908):
One narrow exception to ABSENCE IS NOT CONTRADICTION, and only where absence is a LIE: a gate with no
row whose completion record a reopen move DESTROYED carries the move seam's own durable witness
(`gate-evidence-witness.ts`). The pin claims the card legitimately sat past that gate while its evidence
was intact - and it did - but re-homing the card forward now would advance it past a required gate it
can never satisfy again, which is exactly the RUFU-225 shape. So a witnessed absence contradicts the
pin and a plain absence still does not. The branch reads key presence and the fixed enum ONLY, never
verdict text, and it cannot fire on an FN-295 archived row, a remediation-archived row, or a gate that
legitimately re-ran after the wipe: every one of those shapes has a LATEST ROW, so the row branch above
answers first and the witness is never consulted for them.
*/
export function pinContradictedByGateEvidence(input: {
  ir: WorkflowIr;
  task: Task;
  pinnedNodeId: string;
  /** Live content facts from a caller that could measure them; the resolver stays pure (RUFU-604). */
  content?: GateReleaseContentInput;
}): string | undefined {
  const { ir, task, pinnedNodeId, content } = input;
  if (ir.version !== "v2") return undefined;
  const order = forwardOrder(ir);
  const pinnedIndex = order.index.get(pinnedNodeId);
  if (pinnedIndex === undefined) return undefined;
  for (const node of order.nodes) {
    if (node.id === pinnedNodeId) break;
    if (!isGateNode(node)) continue;
    const row = latestRowFor(task.workflowStepResults, node.id);
    // The same refusal the placement reads, so the pin claim and the graph can never disagree about
    // whether a gate ahead of the pin was ever released (RUFU-604: two answers to one question is the bug).
    if (row && !isGateReleased(row, mergeContentRefusalFor(task, node.id, row, content))) return node.id;
    /*
    FNXC:GateEvidenceWitness 2026-12-11-06:20 (RUFU-908):
    No row, but the move seam witnessed this gate complete before a reopen destroyed its record. The pin
    cannot be honored: following it would carry the card past a required gate whose row can only be
    recreated by a re-run the forward placement never reaches. A MALFORMED witness degrades to no
    witness (the reader returns undefined), so a hand-edited payload can never manufacture a
    contradiction.
    */
    if (!row && hasWitnessedPriorSatisfaction(task, node.id)) return node.id;
  }
  return undefined;
}

/*
FNXC:GateReleaseAuthority 2026-11-24-19:55 (RUFU-604):
The disposition guard, and why it needs the row's IDENTITY rather than a session counter. When a run is
placed AT a content-binding review gate because the door refused that gate's evidence, the only honest ways
to finish that run are: a reviewer session ran (which necessarily records a `pending` row and then a
terminal row for that step), or the gate's evidence changed. If the gate's latest row is byte-identical
before and after the run, NOTHING was re-earned, and a `succeeded` work item would be a green the card
never performed. That is precisely the shape measured on RUFU-558 and RUFU-760: six review WORK ITEMS
closed `succeeded` across the two cards with zero reviewer sessions dispatched and `workflow_step_results`
unchanged, each one followed by a merge item that ended `failed`.

Row identity (startedAt + completedAt + status) is the observable that answers "did anything get authored",
because an optional-group dispatch writes a lease row BEFORE any model call. A run that dispatches nothing
therefore cannot move it, and a run that dispatches cannot fail to.
*/
export function gateEvidenceIdentity(
  results: WorkflowStepResult[] | undefined,
  stepId: string,
): string | undefined {
  const row = latestRowFor(results, stepId);
  if (!row) return undefined;
  return `${row.startedAt ?? ""}|${row.completedAt ?? ""}|${row.status}`;
}

/*
FNXC:GateReleaseAgreement 2026-11-24-19:56 (RUFU-604 review F-1/F-2):
The withheld-gate computation and the re-entry guard are ONE production decision, not two inline snippets
the executor happens to repeat. They live here because they must agree by construction: the ids that pin
placement are the same ids the completed disposition asks about, and if the executor computed them twice the
two could drift - which is the same defect RUFU-604 is about, one level down. Both are called by the graph
executor on its real entry path, so a test that drives a withheld gate drives production, not a re-derived
copy of the rule.
*/
/** Gates whose status evidence would release while the merge door refuses the content: see `isGateReleased`. */
export function withheldContentGates(input: {
  ir?: WorkflowIr | undefined;
  startNodeId: string;
  task: Task | undefined;
  content?: GateReleaseContentInput | undefined;
}): string[] {
  const { ir, startNodeId, task } = input;
  if (!ir || !task || ir.version !== "v2") return [];
  const order = forwardOrder(ir);
  const start = order.index.get(startNodeId);
  if (start === undefined) return [];
  const withheld: string[] = [];
  // The placed gate itself counts: the shape RUFU-604 measured places the card AT the gate whose approval the
  // door refused, so a helper that only looked ahead would report nothing withheld on exactly that card.
  for (const node of order.nodes) {
    if (!isGateNode(node)) continue;
    const row = latestRowFor(task.workflowStepResults, node.id);
    if (!row) continue;
    // Status evidence alone must release for this to be a disagreement; a gate the graph already refuses
    // needs no withholding - it is already not being skipped.
    if (!isGateReleased(row)) continue;
    if (mergeContentRefusalFor(task, node.id, row, input.content)) withheld.push(node.id);
  }
  return withheld;
}

/**
 * True when a re-entry placed at a withheld gate authored no evidence: the placement decision, the same
 * withheld computation, and the before/after row identity are taken together so the caller cannot pass a
 * withheld set from a different measurement than the identities it compares.
 */
export function reentryWithoutNewEvidence(input: {
  ir?: WorkflowIr | undefined;
  task: Task | undefined;
  content?: GateReleaseContentInput | undefined;
  /** The placement the run was actually given: its node and the ids withheld when it was resolved. */
  placement: { placedNodeId?: string; withheldNodeIds?: string[] };
  gateIdentityBeforeRun?: string;
  gateIdentityAfterRun?: string;
}): boolean {
  const withheld = withheldContentGates({
    ir: input.ir,
    startNodeId: input.placement.placedNodeId ?? "",
    task: input.task,
    content: input.content,
  });
  return reviewRerunLacksNewEvidence({
    placedNodeId: input.placement.placedNodeId,
    withheldNodeIds: withheld.length > 0 ? withheld : input.placement.withheldNodeIds,
    gateIdentityBeforeRun: input.gateIdentityBeforeRun,
    gateIdentityAfterRun: input.gateIdentityAfterRun,
  });
}

export function reviewRerunLacksNewEvidence(input: {
  /** The node the run was placed at. */
  placedNodeId?: string;
  /** Gate ids withheld by the door's recorded content refusal (`ResumePlacement.withheldNodeIds`). */
  withheldNodeIds?: string[];
  /** `gateEvidenceIdentity` of that gate's latest row, taken before the run and after it. */
  gateIdentityBeforeRun?: string;
  gateIdentityAfterRun?: string;
}): boolean {
  const { placedNodeId, withheldNodeIds } = input;
  if (!placedNodeId || !withheldNodeIds?.includes(placedNodeId)) return false;
  return input.gateIdentityBeforeRun === input.gateIdentityAfterRun;
}
