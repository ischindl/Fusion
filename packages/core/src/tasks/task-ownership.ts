/**
 * FNXC:TaskOwnershipRead 2026-12-18-19:46 (RUFU-1096):
 * One authoritative answer to "who owns this card right now", derived from the row's OWNERSHIP SOURCES
 * only, for every agent-facing read (list rows, show output, the CLI show renderer, and the task.json
 * mirror) so no surface can disagree with another.
 *
 * Why the derivation exists at all: `assignedAgentId` is deliberately cleared the moment a durable agent
 * hands a card to the workflow executor lane (releaseTaskFromAgent), the row-to-Task mapper turns a NULL
 * into an absent JSON key, and the ephemeral executor lane never takes a checkout lease — so a card under
 * ACTIVE execution carried no agent identity anywhere a coordinator could read, and `agentId` has never
 * been a mirror key at all. The five-state answer below separates agent-held / lease-held / lane-held /
 * nobody / could-not-tell, and `unknown` is never collapsed into `unassigned`: a read that could not
 * answer must not read as an invitation to re-bind live work.
 *
 * HARD RULE — branch and worktree presence is NEVER holder evidence. The task worktree and its
 * `fusion/<id>` branch are acquired at PLANNING time and survive as planner scratch:
 *   - `packages/engine/src/planning-handoff-recovery.ts` records that "a planning worktree belongs to
 *     the planner and may legitimately survive a" crashed session — only the execution stamps exclude
 *     a card;
 *   - `packages/engine/src/executor/release-pre-execution-worktree.ts` releases exactly that
 *     "pre-execution worktree acquired at planning time" and refuses only once `firstExecutionAt` /
 *     `executionStartedAt` exist;
 *   - the self-healing pre-execution sweep treats a card with a `worktree` and neither stamp as a
 *     REMOVAL candidate, i.e. nobody holds it.
 * Most of a live board's `todo` backlog carries `branch` + `worktree` with no execution stamp (Plan
 * Review measured at least 22 such cards), so presence-as-holder would name a holder that does not
 * exist and would make the re-bind guard refuse the coordinator's own bind on every one of them.
 *
 * The sticky-stamp precedent is reused, not reinvented: `stampPredatesArrival` / `inPlannerLane` in
 * `packages/engine/src/execution/replan-target.ts` are the landed discriminator for execution stamps
 * left behind on a card rebounded to a planner lane (the FN-8596 class). The same reasoning is
 * encoded here as the planner-lane and status exclusions at rung 4 — a `planning` / `needs-replan`
 * status excludes `lane-held` under ANY column name, so a renamed lane vocabulary cannot reopen the
 * false holder.
 */

/*
FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 code-review remediation):
Two further honesty rules land here. (1) TERMINAL LANES: a card in a finished (complete/archived)
lane never answers "who owns it right now" — not `lane-held` (a finished card has no live owner;
rungs 3 and 4 exclude terminal columns) and never `unassigned` either, because an archived card
must not read as a routing invitation (Surface Enumeration state j). It answers `unknown` with
`unknownReason: "terminal-lane"`. Callers that resolved the workflow vocabulary pass
`terminalColumnIds`; the default mirrors the legacy fallback pair of `resolveTerminalColumns`.
(2) THE GAP RULE: a surface that CANNOT consult the live lane (list/search rows, the task.json
mirror, the CLI show renderer — all row-fields reads) cannot positively rule a live hold out in an
execution/review lane, so it answers `unknown` (`lane-read-unavailable`) instead of `unassigned`.
Planner lanes and `planning`/`needs-replan` statuses positively rule a live hold out and still
answer `unassigned`; an enrichment read that found no live work item positively rules it out too.
Net effect: the pair "owner:none on one surface, owner:lane(...) on another" for the same card can
no longer occur — a surface only says `unassigned` where a live hold is positively ruled out.
*/

/** The closed ownership vocabulary. Exactly five states; no sixth value may be invented. */
export type TaskOwnershipState =
  | "agent-assigned"
  | "checkout-lease"
  | "lane-held"
  | "unassigned"
  | "unknown";

/**
 * Why an `unknown` answer is the honest one — the surface could not tell, and that is never the
 * same fact as "nobody owns it". The show line renders a matching sentence per reason.
 */
export type TaskOwnershipUnknownReason =
  | "partial-projection"
  | "enrichment-unavailable"
  | "lane-read-unavailable"
  | "terminal-lane";

/**
 * The ownership sources this derivation reads. Everything else on a Task (branch, worktree,
 * assigneeUserId, sourceAgentId, ...) is deliberately ABSENT from this type: the first two are
 * planner scratch (see the header), and the last two are a user-reviewer marker and creation
 * provenance — neither is a holder.
 */
export interface TaskOwnershipInput {
  assignedAgentId?: string | null;
  checkedOutBy?: string | null;
  column?: string;
  status?: string;
  firstExecutionAt?: string;
  executionStartedAt?: string;
}

/**
 * The minimal work-item shape the live-lane rung reads. Structural (not `WorkflowWorkItem`) so a
 * row projection or a test fixture can supply it without hydrating a whole domain object.
 */
export interface TaskOwnershipWorkItem {
  state: string;
  runId?: string;
  workflowRole?: string | null;
}

/**
 * Optional single-card enrichment. `unavailable: true` means the enrichment READ ATTEMPTED AND
 * FAILED (or the store does not expose it) — that answers `unknown`, never `unassigned`. Absent
 * enrichment (the list/search path, which is forbidden a per-row query) simply skips the live-lane
 * rung; it is NOT the same fact as an unavailable read.
 */
export interface TaskOwnershipEnrichment {
  workItems?: readonly TaskOwnershipWorkItem[];
  unavailable?: boolean;
}

export interface TaskOwnership {
  state: TaskOwnershipState;
  /** The durable agent id for `agent-assigned` and `checkout-lease`. */
  holder?: string;
  /** The lane answer: a workflow role for work-item/enriched answers, "executor" for stamp evidence. */
  lane?: string;
  /** The live continuation run id when a work item supplied one. */
  runId?: string;
  /** Ordered FIELD NAMES that qualified the answer — never values, paths, or prose. */
  evidence: readonly string[];
  /** Present only on `unknown`: why the surface could not tell (never "nobody owns it"). */
  unknownReason?: TaskOwnershipUnknownReason;
}

export interface DeriveTaskOwnershipOptions {
  /**
   * The workflow vocabulary's planner/intake column ids. The default mirrors
   * `hasAdvancedPastPlanning` in `packages/engine/src/execution/replan-target.ts`: the planner
   * column (`triage`) plus the merged planning column (`todo`). Callers that resolved the workflow
   * vocabulary pass their own; the status exclusions below protect renamed vocabularies anyway.
   */
  plannerColumnIds?: readonly string[];
  /**
   * The workflow vocabulary's terminal (complete/archived) column ids. The default mirrors the
   * legacy fallback pair of `resolveTerminalColumns` ("done", "archived"); callers that resolved
   * the workflow vocabulary pass their own so a renamed complete lane is excluded from the
   * lane-held rungs too (code-review B5).
   */
  terminalColumnIds?: readonly string[];
  /** Single-card enrichment (fn_task_show and the re-bind guard). Omitted on list/search paths. */
  enrichment?: TaskOwnershipEnrichment;
}

/** Default planner/intake column ids, mirroring `hasAdvancedPastPlanning`'s defaults. */
const DEFAULT_PLANNER_COLUMN_IDS: readonly string[] = ["triage", "todo"];

/** Default terminal column ids, mirroring `resolveTerminalColumns`'s per-role legacy fallback. */
const DEFAULT_TERMINAL_COLUMN_IDS: readonly string[] = ["done", "archived"];

/** Statuses that exclude `lane-held` under ANY column name (the renamed-vocabulary protection). */
const PLANNING_STATUSES: readonly string[] = ["planning", "needs-replan"];

/** The keys whose mere presence proves the caller supplied real ownership sources (rung 0). */
const OWNERSHIP_SOURCE_KEYS = ["assignedAgentId", "checkedOutBy", "column", "firstExecutionAt", "executionStartedAt"] as const;

/** Token budget: the compact cross-surface token must not blow a 500-row list's text clamp. */
export const MAX_TASK_OWNERSHIP_TOKEN_CHARS = 32;

function nonEmpty(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isLiveLaneItem(item: TaskOwnershipWorkItem): boolean {
  return item.state === "running" || item.state === "held";
}

/**
 * The precedence ladder. Rungs 3 and 4 run BEFORE rung 5, so execution evidence still answers when
 * the lane query failed; no rung anywhere reads `branch` or `worktree`. Rungs 6 and 7 are the
 * code-review remediation honesty rules (FNXC header above): terminal lanes and row-fields-only
 * reads never upgrade to `unassigned` where a live hold cannot be ruled out.
 */
export function deriveTaskOwnership(
  input: TaskOwnershipInput,
  opts: DeriveTaskOwnershipOptions = {},
): TaskOwnership {
  // Rung 0: a partial projection (none of the ownership source keys present) could not answer.
  const hasAnySource = OWNERSHIP_SOURCE_KEYS.some((key) =>
    Object.prototype.hasOwnProperty.call(input, key));
  if (!hasAnySource) {
    return { state: "unknown", evidence: [], unknownReason: "partial-projection" };
  }

  // Rung 1: a checkout lease names its holder outright.
  if (nonEmpty(input.checkedOutBy)) {
    return { state: "checkout-lease", holder: input.checkedOutBy, evidence: ["checkedOutBy"] };
  }

  // Rung 2: a durable assignee names its holder. Enrichment may add lane/run detail but never
  // downgrades the durable answer.
  if (nonEmpty(input.assignedAgentId)) {
    const ownership: TaskOwnership = {
      state: "agent-assigned",
      holder: input.assignedAgentId,
      evidence: ["assignedAgentId"],
    };
    const live = opts.enrichment?.workItems?.find(isLiveLaneItem);
    if (live) {
      if (live.workflowRole) ownership.lane = live.workflowRole;
      if (live.runId) ownership.runId = live.runId;
    }
    return ownership;
  }

  const terminal = isTerminalColumn(input.column, opts.terminalColumnIds);

  // Rung 3: a live lane hold is the one lane proof that needs no column reasoning — but never for
  // a card in a finished lane (code-review B5: a completed card has no live owner).
  const live = opts.enrichment?.workItems?.find(isLiveLaneItem);
  if (live && !terminal) {
    return {
      state: "lane-held",
      lane: live.workflowRole ?? undefined,
      runId: live.runId,
      evidence: ["workflowWorkItem"],
    };
  }

  // Rung 4: execution stamps prove an execution lane held this card — but only OUTSIDE a
  // planner/intake lane, OUTSIDE a finished (terminal) lane, and outside a planning/needs-replan
  // status (the sticky-stamp rebound class, the `stampPredatesArrival` / `inPlannerLane` precedent
  // from replan-target.ts). A missing column cannot prove non-planner placement, so it does not
  // qualify either.
  const stampFields: string[] = [];
  if (nonEmpty(input.firstExecutionAt)) stampFields.push("firstExecutionAt");
  if (nonEmpty(input.executionStartedAt)) stampFields.push("executionStartedAt");
  if (
    stampFields.length > 0
    && typeof input.column === "string"
    && !isPlannerColumn(input.column, opts.plannerColumnIds)
    && !terminal
    && !isPlanningStatus(input.status)
  ) {
    return { state: "lane-held", lane: "executor", evidence: stampFields };
  }

  // Rung 5: an enrichment read that failed and no earlier rung answered is an honest `unknown`.
  if (opts.enrichment?.unavailable === true) {
    return { state: "unknown", evidence: [], unknownReason: "enrichment-unavailable" };
  }

  // Rung 6 (code-review B5): a card in a finished lane never answers "who owns it right now" —
  // not `lane-held` (rungs 3/4 excluded it) and never `unassigned` either, because an archived or
  // completed card must not read as a routing invitation (Surface Enumeration state j).
  if (terminal) {
    return { state: "unknown", evidence: [], unknownReason: "terminal-lane" };
  }

  // Rung 7 (code-review B3 gap rule): a surface that CANNOT consult the live lane (list/search
  // rows, the task.json mirror, the CLI show renderer — row-fields reads only) cannot positively
  // rule a live hold out in an execution/review lane, so it answers `unknown`, never `unassigned`.
  // Planner lanes and `planning`/`needs-replan` statuses positively rule a live hold out, and an
  // enrichment read that found no live work item positively rules it out too — both still answer
  // `unassigned` at rung 8.
  if (
    opts.enrichment === undefined
    && !isPlannerColumn(input.column, opts.plannerColumnIds)
    && !isPlanningStatus(input.status)
  ) {
    return { state: "unknown", evidence: [], unknownReason: "lane-read-unavailable" };
  }

  // Rung 8: measured unassigned. Not "unreadable" — the sources were present and none names a
  // holder, and a live hold is positively ruled out (planner lane, planning status, or an
  // enrichment read that found no live work item).
  return { state: "unassigned", evidence: [] };
}

function isPlannerColumn(column: string | undefined, plannerColumnIds: readonly string[] | undefined): boolean {
  return typeof column === "string" && (plannerColumnIds ?? DEFAULT_PLANNER_COLUMN_IDS).includes(column);
}

function isTerminalColumn(column: string | undefined, terminalColumnIds: readonly string[] | undefined): boolean {
  return typeof column === "string" && (terminalColumnIds ?? DEFAULT_TERMINAL_COLUMN_IDS).includes(column);
}

function isPlanningStatus(status: string | undefined): boolean {
  return typeof status === "string" && PLANNING_STATUSES.includes(status);
}

/**
 * The compact cross-surface token (AC2): the SAME string on every surface, byte-identical from the
 * list row, the show line, the CLI renderer, and the mirror. Single line, no spaces beyond the
 * structural ones, inside a 32-character budget so a 500-row `fn_task_list` stays under the
 * `MAX_TASK_LIST_TEXT_CHARS` clamp.
 */
export function formatTaskOwnershipToken(ownership: TaskOwnership): string {
  let token: string;
  switch (ownership.state) {
    case "agent-assigned":
      token = `owner:agent-${ownership.holder ?? "<unknown>"}`;
      break;
    case "checkout-lease":
      token = `owner:lease(${ownership.holder ?? "<unknown>"})`;
      break;
    case "lane-held":
      token = `owner:lane(${ownership.lane ?? "executor"})`;
      break;
    case "unassigned":
      token = "owner:none";
      break;
    case "unknown":
      token = "owner:unknown";
      break;
  }
  return token.length > MAX_TASK_OWNERSHIP_TOKEN_CHARS
    ? token.slice(0, MAX_TASK_OWNERSHIP_TOKEN_CHARS)
    : token;
}

/**
 * The human-readable show line. Embeds the same token plus holder detail, and when the assignee and
 * the lease holder differ it names BOTH (the two are different facts: a durable assignment can
 * outlive or differ from a checkout lease).
 */
export function formatTaskOwnershipLine(
  ownership: TaskOwnership,
  input?: TaskOwnershipInput,
): string {
  const token = formatTaskOwnershipToken(ownership);
  let detail: string;
  switch (ownership.state) {
    case "agent-assigned": {
      detail = `durable assignee ${ownership.holder}`;
      if (ownership.lane) detail += `, lane ${ownership.lane}`;
      if (ownership.runId) detail += `, run ${ownership.runId}`;
      if (input && nonEmpty(input.checkedOutBy) && input.checkedOutBy !== ownership.holder) {
        detail += `; checkout lease also held by ${input.checkedOutBy}`;
      }
      break;
    }
    case "checkout-lease": {
      detail = `checkout lease held by ${ownership.holder}`;
      if (input && nonEmpty(input.assignedAgentId) && input.assignedAgentId !== ownership.holder) {
        detail += `; durably assigned to ${input.assignedAgentId}`;
      }
      break;
    }
    case "lane-held": {
      detail = `${ownership.lane ?? "a workflow lane"} holds the card (evidence: ${ownership.evidence.join(", ")})`;
      if (ownership.runId) detail += `, run ${ownership.runId}`;
      detail += "; no durable assignee is recorded on the card";
      break;
    }
    case "unassigned":
      detail = "nobody owns this card — no durable assignee, no checkout lease, and no execution evidence names a holder. A branch/worktree without an execution stamp is the planner's leftover checkout, not a holder.";
      break;
    case "unknown": {
      /* FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 remediation): the unknown line names WHY
       * the surface could not tell, per unknownReason — "could not answer" is never collapsed into
       * "nobody owns it", and a terminal-lane unknown is explicitly not a routing invitation. */
      switch (ownership.unknownReason) {
        case "partial-projection":
          detail = "the read carried no ownership sources — this is NOT \"nobody owns it\"; re-read the full card before re-binding.";
          break;
        case "enrichment-unavailable":
          detail = "the live-lane read could not be answered — this is NOT \"nobody owns it\"; re-read the card before re-binding.";
          break;
        case "lane-read-unavailable":
          detail = "this surface cannot consult the live lane, so a live hold cannot be ruled out — this is NOT \"nobody owns it\"; fn_task_show reads the lane before any re-bind.";
          break;
        case "terminal-lane":
          detail = "the card sits in a finished or archived lane, so no live owner is claimed — this is NOT a routing invitation.";
          break;
        default:
          detail = "the ownership sources could not be answered — this is NOT \"nobody owns it\"; re-read the card before re-binding.";
      }
      break;
    }
  }
  return `Owner: ${token} — ${detail}`;
}

/*
FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 code-review remediation B1/B2):
The re-bind decision shared by the engine `fn_task_assign` guard and the pi `fn_task_update(agentId)`
guard, so the two surfaces can never disagree about whether a re-bind overwrites a holder. B1: an
`unknown` answer is NEVER a re-bind invitation — the guard refuses it unless the caller explicitly
says `takeOwnership: true`. B2: BOTH durable ownership sources are evaluated independently — the
derivation's single `holder` field keeps lease precedence for the READ answer, but a re-bind must
refuse when EITHER the durable assignee OR the checkout-lease holder is someone other than the
requested agent (previously a request from the lease holder could overwrite a different durable
assignee without the opt-in).
*/
export interface TaskOwnershipRebindDecision {
  /** True when the re-bind must be refused unless the caller declares `takeOwnership`. */
  refused: boolean;
  /** Durable holders (assignee and/or lease holder) other than the requested agent. */
  otherHolders: readonly string[];
  ownership: TaskOwnership;
}

export function decideTaskOwnershipRebind(
  input: TaskOwnershipInput,
  ownership: TaskOwnership,
  requestedAgentId: string,
): TaskOwnershipRebindDecision {
  const otherHolders: string[] = [];
  if (nonEmpty(input.assignedAgentId) && input.assignedAgentId !== requestedAgentId) {
    otherHolders.push(input.assignedAgentId);
  }
  if (nonEmpty(input.checkedOutBy) && input.checkedOutBy !== requestedAgentId) {
    otherHolders.push(input.checkedOutBy);
  }
  const refused = otherHolders.length > 0
    || ownership.state === "lane-held"
    || ownership.state === "unknown";
  return { refused, otherHolders, ownership };
}

/**
 * The shared refusal sentence: names EVERY current holder (durable assignee and/or checkout-lease
 * holder, and the lane for a lane-held card), the qualifying evidence FIELD NAMES, and the card id.
 * An `unknown` answer refuses with a sentence that says explicitly it is NOT "nobody owns it".
 */
export function formatTaskOwnershipRebindRefusal(
  taskId: string,
  input: TaskOwnershipInput,
  decision: TaskOwnershipRebindDecision,
  requestedAgentId: string,
): string {
  const { ownership } = decision;
  if (ownership.state === "unknown") {
    return `Task ${taskId} could not be read for ownership — the answer is unknown, which is NOT "nobody owns it". Re-binding without evidence could overwrite a live holder; pass takeOwnership: true if you intend to take over.`;
  }
  const parts: string[] = [];
  const evidence: string[] = [];
  if (nonEmpty(input.assignedAgentId) && input.assignedAgentId !== requestedAgentId) {
    parts.push(`durable assignee ${input.assignedAgentId}`);
    evidence.push("assignedAgentId");
  }
  if (nonEmpty(input.checkedOutBy) && input.checkedOutBy !== requestedAgentId) {
    parts.push(`checkout lease holder ${input.checkedOutBy}`);
    evidence.push("checkedOutBy");
  }
  if (ownership.state === "lane-held") {
    parts.push(`a workflow lane (${ownership.lane ?? "executor"}${ownership.runId ? `, run ${ownership.runId}` : ""})`);
    evidence.push(...ownership.evidence);
  }
  const holderText = parts.length > 0 ? parts.join("; ") : "an unnamed holder";
  return `Task ${taskId} is already owned — ${holderText}. Evidence: ${evidence.join(", ") || "none recorded"}. Re-binding would overwrite that ownership without naming it; pass takeOwnership: true if you intend to take over.`;
}