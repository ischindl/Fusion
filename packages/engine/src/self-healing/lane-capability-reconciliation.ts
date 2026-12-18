import {
  isTaskNotFoundError,
  evaluateImplementationTaskBind,
  isReviewOwnedTask,
  hasWorkflowRoleCapability,
  resolveTaskLifecycleColumns,
  resolveTaskImplementationColumns,
  formatLaneCapabilityDeclineReason,
  buildLaneCapabilityFreezePatch,
  hasLaneCapabilityFreeze,
  LANE_CAPABILITY_DECLINE_CODE,
  PLANNER_AGENT_ROLE,
  type Agent,
  type AgentStore,
  type Task,
  type TaskStore,
  type WorkflowIr,
  type WorkflowSelectionCache,
} from "@fusion/core";
import { createLogger } from "../logger.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { isTaskPlanningOrExecutionLive } from "../agents/planning-execution-liveness.js";

const log = createLogger("self-healing");

/*
FNXC:LaneCapabilityReconciliation 2026-09-26-19:40 (RUFU-272 Step 4):
An implementation-class card whose durable owner lane cannot execute it (audit-only role tags,
`assignmentPolicy: "none"`, or a renamed board where the legacy column vocabulary no longer matched)
wedged forever: the wake path declined it (Step 2) but never released the binding, and the drift
sweeps only clear the `agents.taskId` MIRROR — nobody moves the OWNER. This sweep is the single
mutation owner for that repair. Design locks that shape it:

- ONE primitive moves ownership: `store.updateTask(id, { assignedAgentId })`, whose
  `assignmentChanged` branch owns BOTH durable halves (tasks.assignedAgentId + the agents.taskId
  mirror) under the previous-holder guard. `AgentStore.assignTask`/`syncExecutionTaskLink` write
  only the mirror — using them here would leave the owner on the audit lane and hand
  `recoverDriftedAgentTaskLinks` a fresh drift to clear: a ping-pong with no visible owner change.
- The candidate test is the SAME explicit-bar bind verdict as the wake path, witnessed by the
  durable owner (`task.assignedAgentId`), so a card correctly assigned to an `explicit-only`
  executor/engineer lane is never a candidate.
- Mirror-only drift (`agents.taskId` with no `assignedAgentId`, or a dangling `assignedAgentId` with
  no agent row) belongs to `recoverDriftedAgentTaskLinks` / `reattachOrphanedAssignedExecutions`,
  never here — and per the Step-0 audit neither re-linker can (re)bind an implementation card to an
  ineligible lane: `recoverDriftedAgentTaskLinks` only CLEARS mirrors (including any mirror whose
  card's owner moved away, which is exactly the post-rebind state this sweep produces), so sweep and
  drift recovery converge instead of oscillating.
- Absolute suppressions (RUFU-260, proven twice): a live session/execution, `paused`, `userPaused`,
  or `pausedByAgentId` — the reassignment branch auto-unpauses cards whose `pausedByAgentId` names
  the outgoing owner, so the pause guard is re-evaluated on the immediate pre-write re-read, not
  only at candidacy (Design Lock 8).
- No eligible lane exists → the card freezes ONCE via the named-decline patch (existing
  project-configuration origin, code `lane-capability-mismatch`), keeping its owner: the freeze is
  the operator decision point and unowning the card would hide who the decline named.
- No lifecycle column move anywhere: this repair changes the owner (and, in the freeze case, the
  pause state) at the SAME lane. A sweep never gets column authority.
*/

/*
FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
RUFU-879 sat 22+ hours in `todo` with a `triage`-role owner while this sweep ran at every startup and
maintenance pass and wrote NOTHING readable: every `continue` outside the absolute guards bumped no
counter, the per-card `catch` wrote only a `log.warn`, and the `-no-action` row was gated on
`suppressedCandidateCount > 0 && repairedCount === 0`, so one success in a pass erased the evidence
about every other candidate. "The sweep never ran" and "the sweep dropped this card" were therefore
indistinguishable on the board.

The accounting contract now: EVERY scanned card leaves through exactly one closed-set reason
(`LaneCapabilityDeferReason`) or through a repair/freeze; `scannedCount` grows for every scanned row;
the aggregate `-no-action` row is written whenever the pass examined cards and changed none, and it
names concrete cards (cap 20) with per-reason counts that sum to `scannedCount`. The two defect
classes (`candidate-threw`, `rebind-not-stuck`) additionally narrate on the card through the
duck-typed `logEntryOnce` seam (6 h dedupe window, the RUFU-682/RUFU-382 precedent from
review-dispatch-sweep.ts); a store without that seam falls back to `logEntry` behind a process-local
episode set instead of failing the sweep. The returned `Promise<number>` keeps its meaning — every
card this pass changed (rebind + freeze) — so existing callers and assertions are unchanged.
*/

/** Every way a scanned card can leave the sweep without being repaired or frozen. Closed set: a new
 *  silent exit must extend this enum, never slip through uncounted. `unclassified` is a defensive
 *  remainder that the exit-matrix test proves stays 0. */
export type LaneCapabilityDeferReason =
  | "row-vanished"
  | "owner-unbound"
  | "absolute-suppression"
  | "already-frozen"
  | "live-session"
  | "review-lane-owned"
  | "dangling-owner"
  | "owner-eligible"
  | "planning-lane-owned"
  | "rebind-not-stuck"
  | "candidate-threw"
  | "agent-store-unavailable"
  | "unclassified";

/** The dedupe window for the narrated History lines — the `REFUSAL_HISTORY_WINDOW_MS` shape from
 *  review-dispatch-sweep.ts (RUFU-682/RUFU-382): one line per (card, reason) per window. */
const LANE_CAPABILITY_DEFER_HISTORY_WINDOW_MS = 6 * 60 * 60_000;

/** `candidateIds` cap on the aggregate row: counts beyond the cap stay in `deferredBy`, never lost. */
const LANE_CAPABILITY_DEFERRED_CANDIDATE_ID_CAP = 20;

/** Reasons that narrate on the card itself (deduped History line), not only in the aggregate row. */
const NARRATED_DEFER_REASONS: ReadonlySet<LaneCapabilityDeferReason> = new Set(["candidate-threw", "rebind-not-stuck"]);

/*
FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
The fallback bound for a store WITHOUT the `logEntryOnce` seam (the RUFU-382 duck-typed pattern):
process-volatile on purpose — the durable bound is `logEntryOnce`'s window, and this set only stops a
seam-less store from taking the card's log lock on every pass.
*/
const narratedDeferralEpisodes = new Set<string>();

/*
FNXC:LaneCapabilityPlanningExemption 2026-12-16-09:26 (RUFU-989):
The planning-lane exemption is the RUFU-766 review-skip analogue for the PLANNING side of the board.
Rebinding a card that legitimately belongs to the planner — it sits in its own workflow's planning
lane (intake or hold) and its owner carries the planner capability — steals the card from the planner
mid-wait, and that wait is ALREADY narrated by a different sweep family (`plan-admission-stall`,
`reconcile-planning-fence-park`, `reconcile-abandoned-planning`). This exemption therefore carries NO
History line and NO wedge descriptor of its own: it exits through the counted `planning-lane-owned`
reason so the aggregate `-no-action` row names the card without duplicating another sweep's chip.

The lane set is resolved from the card's OWN workflow via the same `resolveTaskLifecycleColumns` await
the RUFU-766 review skip reads (never a sync IR reader — those always answer the default IR), and an
unresolvable vocabulary yields nothing to exempt against (fail-open, the same contract as the review
skip): the legacy verdict runs unchanged. A reviewer-only or audit-only (`assignmentPolicy: "none"`)
owner in a planning lane is NOT planning-capable and stays a candidate — nobody can plan that card.
*/
function isPlanningLaneOwned(
  task: Pick<Task, "column">,
  owner: Agent,
  planningColumns: ReadonlySet<string> | undefined,
): boolean {
  if (!planningColumns || !planningColumns.has(task.column)) return false;
  return hasWorkflowRoleCapability(owner, PLANNER_AGENT_ROLE)
    || owner.role === PLANNER_AGENT_ROLE
    || owner.roles?.includes(PLANNER_AGENT_ROLE) === true;
}

/**
 * Best-effort History narration for a defect-class deferral. Swallowed on failure: the refusal
 * stands in the audit row, and a broken History seam must never fail the sweep.
 */
async function narrateDeferral(store: TaskStore, taskId: string, reason: LaneCapabilityDeferReason): Promise<void> {
  if (!NARRATED_DEFER_REASONS.has(reason)) return;
  const action = `Lane-capability reconciliation deferred ${taskId} (${reason})`;
  const dedupeKey = `lane-capability-reconcile-deferred:${taskId}:${reason}`;
  try {
    const once = (store as { logEntryOnce?: TaskStore["logEntryOnce"] }).logEntryOnce;
    if (typeof once === "function") {
      await once.call(store, taskId, { action, outcome: "refused", dedupeKey, windowMs: LANE_CAPABILITY_DEFER_HISTORY_WINDOW_MS });
      return;
    }
    if (narratedDeferralEpisodes.has(dedupeKey)) return;
    narratedDeferralEpisodes.add(dedupeKey);
    await store.logEntry(taskId, action, "refused");
  } catch {
    /* The refusal stands in the audit row; never fail the sweep over the narration. */
  }
}

/** Deterministic rebind-target order: idle lanes first, then agent id (stable for tests). */
function compareRebindTargets(a: Agent, b: Agent): number {
  const aIdle = a.state === "idle" ? 0 : 1;
  const bIdle = b.state === "idle" ? 0 : 1;
  return aIdle - bIdle || a.id.localeCompare(b.id);
}

export async function reconcileLaneCapabilityMisbinds(
  store: TaskStore,
  agentStore: AgentStore,
  isTaskLive: (task: Task) => boolean,
  onReconciled?: (repairs: readonly { taskId: string; fromAgentId: string | null; toAgentId: string | null }[]) => void | Promise<void>,
): Promise<number> {
  const settings = await store.getSettings();
  if (settings.globalPause || settings.enginePaused) return 0;

  const durableAgents = await agentStore.listAgents({ includeEphemeral: false });
  const agentById = new Map(durableAgents.map((agent) => [agent.id, agent]));
  // Shared across the whole pass: lane resolution dedupes per workflow definition.
  const irCache = new Map<string, WorkflowIr>();
  const selectionCache: WorkflowSelectionCache = new Map();

  let repairedCount = 0;
  let frozenCount = 0;
  let scannedCount = 0;
  const deferredCounts = new Map<LaneCapabilityDeferReason, number>();
  const deferredCandidateIds: string[] = [];
  const repairs: { taskId: string; fromAgentId: string | null; toAgentId: string | null }[] = [];

  /*
  FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
  One deferred exit = one closed-set reason + one counted card. The id list is capped; anything beyond
  the cap stays visible in `deferredBy`, so the row never loses a count.
  */
  const defer = (taskId: string, reason: LaneCapabilityDeferReason): void => {
    deferredCounts.set(reason, (deferredCounts.get(reason) ?? 0) + 1);
    if (deferredCandidateIds.length < LANE_CAPABILITY_DEFERRED_CANDIDATE_ID_CAP) deferredCandidateIds.push(taskId);
  };

  // FNXC:ListTasksExcludeLog 2026-10-12-16:20 (RUFU-615 tranche 4): this scan never reads task log or markers (no non-logger `.log` token in the file), so `slim` must not pay for hydrating the whole board's log. See list-tasks-slim-excludes-log.test.ts.
  for (const slim of await store.listTasks({ includeArchived: false, slim: true, excludeLog: true })) {
    scannedCount++;
    // Prescreen on the slim row; every guard is re-evaluated on the authoritative re-read. Every exit
    // names its reason (RUFU-989): a card may never leave this loop uncounted.
    if (slim.deletedAt) { defer(slim.id, "row-vanished"); continue; }
    if (!slim.assignedAgentId) { defer(slim.id, "owner-unbound"); continue; }
    if (slim.paused || slim.userPaused || slim.pausedByAgentId) { defer(slim.id, "absolute-suppression"); continue; }
    // A card already carrying this decline is frozen pending operator action — re-writing the
    // freeze would only churn updatedAt; re-running candidacy is pointless until the owner moves.
    if (hasLaneCapabilityFreeze(slim)) { defer(slim.id, "already-frozen"); continue; }
    if (isTaskLive(slim) || isTaskPlanningOrExecutionLive(slim.id)) { defer(slim.id, "live-session"); continue; }

    try {
      const implementationColumns = await resolveTaskImplementationColumns(store, slim.id, irCache, selectionCache);

      /*
      FNXC:LaneCapabilityReconciliation 2026-10-22-15:49 (RUFU-766):
      A card sitting in its own review lane is a ROUTING fact, not a capability mismatch, and this sweep must
      keep its hands off it. The owner verdict here is the implementation verdict, and `in-review` is
      implementation-class by lane vocabulary on purpose — so before RUFU-766 this pass looked at a review-lane
      card, found its owner without an executor tag, and either rebound it to an executor (moving the review
      away from the pool that owns it) or froze it with `buildLaneCapabilityFreezePatch` whose remedy sentence
      tells the operator to grant the reviewer the executor role. Both are worse than the wedge they repair.

      The skip is the narrow review lane resolved from the card's own workflow, NOT the broad
      implementation-column set: merge-orchestration and merge-blocker lanes keep every existing behavior.
      An unresolvable vocabulary yields `undefined`, which skips nothing and keeps the legacy verdict.
      */
      const lifecycleColumns = await resolveTaskLifecycleColumns(store, slim.id, irCache, selectionCache).catch(() => undefined);
      const reviewColumn = lifecycleColumns?.review;
      if (isReviewOwnedTask(slim, reviewColumn)) { defer(slim.id, "review-lane-owned"); continue; }

      /*
      FNXC:LaneCapabilityPlanningExemption 2026-12-16-09:26 (RUFU-989):
      The planning lane set comes from the SAME single await the review skip above reads: intake and
      hold are the planning lanes on every board shape. The exemption itself is placed after the owner
      re-read because it needs the owner agent — unlike the review skip, which is a pure column fact
      and can sit before it.
      */
      const planningColumns = lifecycleColumns
        ? new Set([lifecycleColumns.intake, lifecycleColumns.hold].filter((column): column is string => typeof column === "string"))
        : undefined;

      // Authoritative re-read (slim rows do not carry sourceMetadata / external-block payloads).
      const card = await store.getTask(slim.id);
      if (!card || card.deletedAt) { defer(slim.id, "row-vanished"); continue; }
      if (!card.assignedAgentId) { defer(slim.id, "owner-unbound"); continue; }
      const previousAgentId = card.assignedAgentId;
      const previousAgent = agentById.get(previousAgentId) ?? await agentStore.getAgent(previousAgentId).catch(() => null);
      // Dangling owner (no agent row) is not a capability verdict we can NAME; mirror/ownership
      // drift without an owner row belongs to the mirror sweeps, not here.
      if (!previousAgent) { defer(slim.id, "dangling-owner"); continue; }

      if (isPlanningLaneOwned(card, previousAgent, planningColumns)) { defer(slim.id, "planning-lane-owned"); continue; }

      const ownerVerdict = evaluateImplementationTaskBind(previousAgent, card, {
        explicitRouting: true,
        executorRoleOverride: card.sourceMetadata?.executorRoleOverride === true,
        implementationColumns,
      });
      if (ownerVerdict.allowed) { defer(slim.id, "owner-eligible"); continue; }

      // Candidate confirmed. Re-assert the absolute guards on the full row before any repair.
      if (card.paused || card.userPaused || card.pausedByAgentId) { defer(slim.id, "absolute-suppression"); continue; }
      if (isTaskLive(card) || isTaskPlanningOrExecutionLive(card.id)) { defer(slim.id, "live-session"); continue; }

      const declineReason = formatLaneCapabilityDeclineReason(previousAgent, card);

      // Eligible targets: auto-assignable AND the executor/engineer role bar AND enabled runtime,
      // each additionally re-evaluated at the AUTO bind bar against this card (never guess).
      const eligibleTargets: Agent[] = [];
      for (const candidate of durableAgents) {
        if (candidate.id === previousAgentId) continue;
        if (candidate.runtimeConfig?.enabled === false) continue;
        const targetVerdict = evaluateImplementationTaskBind(candidate, card, {
          explicitRouting: false,
          allowEngineer: true,
          executorRoleOverride: card.sourceMetadata?.executorRoleOverride === true,
          implementationColumns,
        });
        if (targetVerdict.allowed) eligibleTargets.push(candidate);
      }
      eligibleTargets.sort(compareRebindTargets);

      if (eligibleTargets.length === 0) {
        // No lane may implement this card — freeze it ONCE, keeping the owner so the decline names
        // whom the operator must fix. Idempotence is guaranteed by the candidacy skip above plus the
        // re-read check here (a freeze from a different pass cannot double-stamp).
        if (hasLaneCapabilityFreeze(card)) { defer(slim.id, "already-frozen"); continue; }
        const freezePatch = buildLaneCapabilityFreezePatch(card, previousAgent);
        await store.updateTask(card.id, freezePatch);
        frozenCount++;
        repairs.push({ taskId: card.id, fromAgentId: previousAgentId, toAgentId: null });
        log.warn(`Lane-capability decline frozen for ${card.id}: ${declineReason}`);
        await emitBoundedRunAudit(store, {
          taskId: card.id,
          agentId: previousAgentId,
          runId: "lane-capability-reconcile",
          domain: "database",
          mutationType: "task:reconcile-lane-capability-decline-frozen",
          target: card.id,
          metadata: { outcome: "frozen", taskId: card.id, priorAgentId: previousAgentId, column: card.column, code: LANE_CAPABILITY_DECLINE_CODE, candidateCount: 0 },
        });
        continue;
      }

      /*
      FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
      Design Lock 8: the pre-write re-read is the last race window. Anything else claiming the
      card, pausing it, or starting a session in the meantime aborts this repair untouched.
      The combined guard is split per condition so the abort names WHICH race won; the abort
      semantics are byte-identical.
      */
      const preWrite = await store.getTask(card.id);
      if (!preWrite || preWrite.deletedAt) { defer(slim.id, "row-vanished"); continue; }
      if (preWrite.paused || preWrite.userPaused || preWrite.pausedByAgentId) { defer(slim.id, "absolute-suppression"); continue; }
      if (isTaskLive(preWrite) || isTaskPlanningOrExecutionLive(preWrite.id)) { defer(slim.id, "live-session"); continue; }
      if (preWrite.assignedAgentId !== previousAgentId) { defer(slim.id, "owner-unbound"); continue; }

      const target = eligibleTargets[0]!;
      const preserved = { branch: preWrite.branch, worktree: preWrite.worktree, sessionFile: preWrite.sessionFile, currentStep: preWrite.currentStep, column: preWrite.column };
      await store.updateTask(card.id, { assignedAgentId: target.id });

      const post = await store.getTask(card.id);
      if (!post || post.assignedAgentId !== target.id) {
        log.warn(`Lane-capability rebind did not stick for ${card.id} (owner: ${post?.assignedAgentId ?? "unreadable"})`);
        defer(slim.id, "rebind-not-stuck");
        await narrateDeferral(store, slim.id, "rebind-not-stuck");
        continue;
      }
      if (post.branch !== preserved.branch || post.worktree !== preserved.worktree
        || post.sessionFile !== preserved.sessionFile || post.currentStep !== preserved.currentStep
        || post.column !== preserved.column) {
        // The assignment seam must never move lanes or drop execution context; if it did, this is
        // the assertion that catches it. Ownership already moved, so log loudly and keep the audit
        // trail rather than pretending the repair did not happen.
        log.warn(`Lane-capability rebind of ${card.id} unexpectedly altered execution context (column ${preserved.column}->${post.column})`);
      }
      repairedCount++;
      repairs.push({ taskId: card.id, fromAgentId: previousAgentId, toAgentId: target.id });
      log.log(`Rebound lane-capability misbind ${card.id}: ${previousAgentId} -> ${target.id}`);
      await emitBoundedRunAudit(store, {
        taskId: card.id,
        agentId: previousAgentId,
        runId: "lane-capability-reconcile",
        domain: "database",
        mutationType: "task:reconcile-lane-capability-misbind-rebound",
        target: card.id,
        metadata: { outcome: "rebound", taskId: card.id, priorAgentId: previousAgentId, nextAgentId: target.id, column: post.column, candidateCount: eligibleTargets.length },
      });
    } catch (error) {
      if (isTaskNotFoundError(error)) { defer(slim.id, "row-vanished"); continue; }
      log.warn(`Lane-capability reconciliation deferred for ${slim.id}: ${error instanceof Error ? error.message : String(error)}`);
      defer(slim.id, "candidate-threw");
      await narrateDeferral(store, slim.id, "candidate-threw");
    }
  }

  /*
  FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
  The aggregate row is no longer gated on the absolute-guard counter: one success in a pass used to
  erase the evidence about every other candidate. It is now written whenever the pass examined cards
  and changed NONE, and it names concrete cards (cap 20) with per-reason counts summing to
  `scannedCount`. `suppressedCount` survives as the absolute-suppression family total (the legacy
  metadata key existing readers use). Counts/ids/fixed enums only — never the decline prose.
  */
  const deferredCount = [...deferredCounts.values()].reduce((acc, value) => acc + value, 0);
  const suppressedCount = (deferredCounts.get("absolute-suppression") ?? 0)
    + (deferredCounts.get("live-session") ?? 0)
    + (deferredCounts.get("already-frozen") ?? 0);

  if (scannedCount > 0 && repairedCount === 0 && frozenCount === 0) {
    await emitBoundedRunAudit(store, {
      agentId: "self-healing",
      runId: "lane-capability-reconcile",
      domain: "database",
      mutationType: "task:reconcile-lane-capability-misbind-no-action",
      target: "sweep",
      metadata: {
        outcome: "suppressed",
        scannedCount,
        repairedCount,
        frozenCount,
        deferredCount,
        suppressedCount,
        deferredBy: Object.fromEntries(deferredCounts),
        candidateIds: deferredCandidateIds,
      },
    });
  }

  if (repairs.length) await onReconciled?.(repairs);
  return repairedCount + frozenCount;
}
