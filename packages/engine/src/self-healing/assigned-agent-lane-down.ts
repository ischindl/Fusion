/*
FNXC:AssignedAgentLaneDown 2026-11-28-10:15 (RUFU-1224):
THE ONLY AUTHOR OF THE CARD-SIDE LANE-DOWN ANNOUNCEMENT.

Why this is a self-healing sweep and not a write on the claim path. A card is assigned once, often long
before its owner's lane dies; the operator-visible fact published here is about the OWNER's state TODAY, not
about the moment of assignment. A claim-time write would be a claim about the past, which RUFU-537 names as
never an address. This pass re-reads the live roster every sweep, so an episode on a card face can only
describe the lane as it is now — and the withdrawal below is what stops a record outliving the condition
that authored it. That pairing (one lane publishes and withdraws its own record) is the only thing that
makes an authored episode honest enough to render as truth on a card.

Why an episode at all when the verdict is derivable from an agent row: `deriveTaskStallReason` runs over
every row of a board hydration, so an agent lookup there prices a board refresh at one read per assigned
card to answer a question this pass already answered once per sweep. The episode is the recorded answer, and
the positional guard (`episode.agentId === task.assignedAgentId`) retires it on reassignment with no lane
having to remember a delete.

THE HARD CONTRACT, enforced by tests rather than by prose: this pass writes NO agent state. It never calls
`updateAgentState`, `updateAgent`, any pause clear, or any unpause; it never moves a column; it never clears
`assignedAgentId`. Repairing a lane whose retries are exhausted is operator Retry on the Agents panel, and
the reason that is a human privilege is RUFU-7884's own lesson — an automatic path that clears an
operator-actionable park burns the budget the park exists to protect and hides the failure the operator was
about to read. Naming the owner loudly is the entire deliverable.

Three operator-visible outputs, each bounded:
  - the episode, at key level on `sourceMetadata`, re-published at most once per imported refresh floor;
  - one `task:assigned-agent-lane-down` run-audit row per accepted episode write, ids and enums only —
    never the agent's `lastError`, never a provider's 400 body, never a path;
  - one Mailbox notice per (owner, recorded reason) per window bucket, through `sendMessageOnce` and NOT
    through the `NotificationService` wedge path: that path clears a wedge for a card resting in a hold lane
    (`hasProgressed`), so the `todo` card this feature exists for could never alert through it.
*/
import {
  ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS,
  assignedAgentLaneDownEpisodePatch,
  assignedAgentLaneDownNoticeBucket,
  assignedAgentLaneDownNoticeId,
  assignedAgentLaneDownSignature,
  clearAssignedAgentLaneDownPatch,
  formatAssignedAgentLaneDownHistoryLine,
  formatAssignedAgentLaneDownNotice,
  laneOwnerReasonCode,
  readAssignedAgentLaneDownEpisode,
  resolveTaskLifecycleColumns,
  type AssignedAgentLaneDownEpisode,
  type LifecycleColumns,
  type Task,
  type TaskStore,
  type WorkflowIr,
} from "@fusion/core";
/*
FNXC:AssignedAgentLaneDown 2026-11-28-10:15 (RUFU-1224):
The lane verdict and the roster types come from the same authority every other surface asks, so the sweep
that writes an episode and the CLI line that renders a verdict cannot disagree about who is down.
*/
import {
  classifyAgentLaneState,
  type Agent,
  type AgentStore,
  type MessageStore,
} from "@fusion/core";
import { createLogger } from "../logger.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";

const log = createLogger("self-healing");

/** Rows one pass examines. Bounded so a pathological board cannot make the sweep the slowest lane. */
const LANE_DOWN_SCAN_LIMIT = 500;

/** The `source` stamped on every episode this pass authors, so a reader can tell whose record it is. */
export const ASSIGNED_AGENT_LANE_DOWN_SWEEP_SOURCE = "self-healing:reconcile-assigned-agent-lane-down" as const;

/** The run-audit event name. Declared once here and in `DatabaseMutationType`; the docs name the same set. */
export const ASSIGNED_AGENT_LANE_DOWN_EVENT = "task:assigned-agent-lane-down" as const;

/** The closed `outcome` enum the audit row may carry. Nothing else is representable. */
export type AssignedAgentLaneDownOutcome = "published" | "refreshed" | "withdrawn";

export interface AssignedAgentLaneDownSweepResult {
  /** Live cards with an assigned owner that this pass looked at. */
  scanned: number;
  published: number;
  refreshed: number;
  withdrawn: number;
  noticesSent: number;
  /** Cards deliberately left byte-identical. */
  skipped: number;
  /** Why the whole pass declined. A withheld pass writes nothing anywhere, rather than guessing. */
  withheld: string | null;
}

/**
 * What the sweep may ask — and nothing else. The agent surface is narrowed to `listAgents` at the TYPE
 * level, so "this lane never repairs an agent" is a compile-time fact about the parameter, not a promise
 * in a comment that a future edit can ignore.
 */
export interface AssignedAgentLaneDownSweepDeps {
  store: TaskStore;
  agentStore?: Pick<AgentStore, "listAgents"> | null;
  messageStore?: Pick<MessageStore, "sendMessageOnce"> | null;
  /** Live-execution proof from the host process (the same triple the FN-8492 liveness check consults). */
  isTaskLive?: (taskId: string) => boolean;
  /** Injectable clock for the refresh floor and the notice bucket. */
  now?: () => number;
}

/** Whether a card sits in a lane that still has work the owner could fail to do. */
function laneIsWorkable(task: Task, lifecycle: LifecycleColumns | undefined): boolean {
  if (!lifecycle) {
    /*
    An unresolvable IR keeps the legacy literals rather than stamping a claim on a card whose lane
    vocabulary cannot be read — the same fail-open the derivation holds to everywhere else.
    */
    return task.column !== "done" && task.column !== "archived";
  }
  return !(lifecycle.complete && task.column === lifecycle.complete);
}

/**
 * One pass: publish, refresh, or withdraw the lane-down announcement for every live card whose assigned
 * durable owner is a stopped lane.
 *
 * Grouping by owner BEFORE any notice is considered is not cosmetic: one dead lane holding five cards must
 * produce one notice naming five cards, not five notices saying the same sentence — which is what an
 * operator would then learn to ignore, and is the failure mode this whole card exists to stop.
 */
export async function reconcileAssignedAgentLaneDown(
  deps: AssignedAgentLaneDownSweepDeps,
): Promise<AssignedAgentLaneDownSweepResult> {
  const result: AssignedAgentLaneDownSweepResult = {
    scanned: 0, published: 0, refreshed: 0, withdrawn: 0, noticesSent: 0, skipped: 0, withheld: null,
  };
  const agentStore = deps.agentStore;
  if (!agentStore) {
    /*
    Without the roster there is no authority to ask. Inferring downness from the card alone would report a
    lane as down from the one input that cannot prove it, which is the lie this pass exists to prevent.
    */
    result.withheld = "agent-store-unavailable";
    log.debug("[assigned-agent-lane-down] no agent store; declining to infer a lane verdict from the card alone");
    return result;
  }

  const nowMs = deps.now?.() ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let agents: Agent[];
  try {
    // One roster read for the whole board, never one per card (the RUFU-312 batching convention).
    agents = await agentStore.listAgents({ includeEphemeral: false });
  } catch (err) {
    result.withheld = "agent-roster-unreadable";
    log.warn(`[assigned-agent-lane-down] roster unread, withholding the pass (${err instanceof Error ? err.name : "error"})`);
    return result;
  }
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));

  const tasks = await deps.store.listTasks({ slim: true, excludeLog: true, limit: LANE_DOWN_SCAN_LIMIT });
  const irCache = new Map<string, WorkflowIr>();

  /** Per owner, the cards announced in this pass — the unit a Mailbox notice is written for. */
  const noticeOwners = new Map<string, { agent: Agent; downCode: string; taskIds: string[]; sinceAt: string }>();

  for (const task of tasks) {
    const ownerId = task.assignedAgentId?.trim();
    if (!ownerId) continue;
    result.scanned++;

    const owner = agentsById.get(ownerId);
    const episode = readAssignedAgentLaneDownEpisode(task.sourceMetadata);
    const lane = owner ? classifyAgentLaneState(owner) : { up: true as const };

    /*
    A soft-deleted card has no operator to tell and its row refuses writes; its episode is inert
    (no read surface lists tombstoned rows), so it is skipped before any withdrawal attempt — the
    same disposition the candidate gates gave it before this reordering.
    */
    if (task.deletedAt) { result.skipped++; continue; }

    /*
    WITHDRAWAL FIRST (RUFU-1224 code-review P2): an episode whose owner no longer sustains it is
    false on ANY card — including one this pass would skip for an operator pause, a live status,
    live execution proof, or a terminal lane. The derivation reads only the persisted episode (no
    agent lookup at hydration, by design), so a skipped card kept its stale episode and rendered a
    false lane-down chip the moment its hold lifted. Withdrawal clears only the engine's own
    announcement key and never writes agent state, so it is safe on every card.
    */
    if (episode && lane.up === true) {
      if (await withdrawEpisode(deps, task, episode, owner)) result.withdrawn++;
      else result.skipped++;
      continue;
    }

    /*
    The candidate gates, each guarding a different false claim:
    - `userPaused` / `paused` means the operator's own hold is already this card's badge, and two causes
      on one chip is a lie (RUFU-758's operator-hold-wins rule);
    - a non-empty `status` is a card mid-flight, not a card waiting;
    - a terminal lane has no remaining work for the lane to fail to do;
    - live execution proof means the lane IS running this card right now, which disproves downness on the
      spot whatever the state column said at the last heartbeat.
    */
    if (task.userPaused || task.paused) { result.skipped++; continue; }
    if (typeof task.status === "string" && task.status.length > 0) { result.skipped++; continue; }
    if (deps.isTaskLive?.(task.id)) { result.skipped++; continue; }
    if (!laneIsWorkable(task, await resolveTaskLifecycleColumns(deps.store, task.id, irCache))) {
      result.skipped++;
      continue;
    }

    if (owner && lane.up !== true) {
      const patch = assignedAgentLaneDownEpisodePatch({
        existing: episode,
        agentId: ownerId,
        downCode: lane.downCode,
        source: ASSIGNED_AGENT_LANE_DOWN_SWEEP_SOURCE,
        nowIso,
        nowMs,
      });
      // `null` is the refresh floor saying the announcement already on the card face is still true.
      if (!patch) { result.skipped++; continue; }
      const outcome: AssignedAgentLaneDownOutcome = patch.isNewEpisode ? "published" : "refreshed";
      const wrote = await publishEpisode(deps, task, patch, outcome, owner);
      if (!wrote) { result.skipped++; continue; }
      if (outcome === "published") result.published++;
      else result.refreshed++;
      /*
      NOTICE ON EVERY ACCEPTED WRITE (RUFU-1224 code-review P2): grouping published AND refreshed
      outcomes means a sendMessageOnce failure at publish time is retried on the next refresh instead
      of silencing the whole episode. The idempotency key ...:<agent>:<reason>:<bucket> dedupes within
      the window bucket, so a refresh inside the same bucket costs nothing; a refresh in a later
      bucket re-notices on the shared wedge cadence — the "Fusion will keep reporting this while the
      lane stays down" contract the notice body already states. `sinceAt` is the episode's own
      `firstAt`, so a refresh names the wait's real start, never the pass that re-told it.
      */
      const grouped = noticeOwners.get(ownerId);
      if (grouped) grouped.taskIds.push(task.id);
      else noticeOwners.set(ownerId, { agent: owner, downCode: lane.downCode, taskIds: [task.id], sinceAt: patch.episode.firstAt });
      continue;
    }
    result.skipped++;
  }

  for (const [ownerId, info] of noticeOwners) {
    const noticeId = assignedAgentLaneDownNoticeId(ownerId, info.downCode, assignedAgentLaneDownNoticeBucket(nowMs));
    if (!deps.messageStore) continue;
    try {
      await deps.messageStore.sendMessageOnce({
        // `MessageCreateInput` field names, not the shorthand the wedge notifier's wrapper hides: `fromId`/
        // `toId`/`content`/`type` are what the store actually consumes, and the sweep calls the store seam
        // directly rather than the notification service because that service's wedge dedupe would clear this
        // notice for a card resting in a hold lane.
        fromId: "system",
        fromType: "system",
        toId: "operator",
        toType: "user",
        type: "system",
        content: [
          `Execution lane down: ${info.agent.name || ownerId} — ${info.taskIds.length} card(s) waiting`,
          "",
          formatAssignedAgentLaneDownNotice({
            ownerId,
            ownerName: info.agent.name,
            ownerReason: laneOwnerReasonCode(info.agent),
            ownerState: String(info.agent.state ?? ""),
            taskIds: info.taskIds,
            sinceAt: info.sinceAt,
          }),
        ].join("\n"),
      }, noticeId);
      result.noticesSent++;
    } catch (err) {
      /* A mailbox outage cannot undo the announcement: the episode and the audit row remain the record. */
      log.warn(`[assigned-agent-lane-down] notice not delivered for ${ownerId} (${err instanceof Error ? err.name : "error"})`);
    }
  }

  return result;
}

/** Publish-or-refresh one card's episode, then write its History line and its one audit row. */
async function publishEpisode(
  deps: AssignedAgentLaneDownSweepDeps,
  task: Task,
  patch: { patch: Record<string, unknown>; episode: AssignedAgentLaneDownEpisode; isNewEpisode: boolean },
  outcome: AssignedAgentLaneDownOutcome,
  owner: Agent,
): Promise<boolean> {
  try {
    // KEY-LEVEL patch only: a whole-field `sourceMetadata` write would orphan the sibling episodes.
    await deps.store.updateTask(task.id, { sourceMetadataPatch: patch.patch });
  } catch (err) {
    log.warn(`[assigned-agent-lane-down] episode write refused for ${task.id} (${err instanceof Error ? err.name : "error"})`);
    return false;
  }

  await narrate(deps, task, owner, patch.episode.downCode, outcome);

  emitBoundedRunAudit(deps.store, {
    taskId: task.id,
    agentId: "self-healing",
    runId: generateSyntheticRunId("assigned-agent-lane-down", task.id),
    domain: "database",
    mutationType: ASSIGNED_AGENT_LANE_DOWN_EVENT,
    target: task.id,
    // Ids and fixed enums only. `lastError`, the provider body, a model name, and any path are excluded
    // by this key set, not by redaction after the fact.
    metadata: {
      taskId: task.id,
      agentId: owner.id,
      agentState: String(owner.state ?? ""),
      pauseReason: patch.episode.downCode,
      outcome,
      source: ASSIGNED_AGENT_LANE_DOWN_SWEEP_SOURCE,
    },
  });
  return true;
}

/** Remove a now-false announcement, and record the withdrawal of a claim that named this card. */
async function withdrawEpisode(
  deps: AssignedAgentLaneDownSweepDeps,
  task: Task,
  episode: AssignedAgentLaneDownEpisode,
  owner: Agent | undefined,
): Promise<boolean> {
  try {
    await deps.store.updateTask(task.id, { sourceMetadataPatch: clearAssignedAgentLaneDownPatch() });
  } catch (err) {
    log.warn(`[assigned-agent-lane-down] withdrawal refused for ${task.id} (${err instanceof Error ? err.name : "error"})`);
    return false;
  }
  emitBoundedRunAudit(deps.store, {
    taskId: task.id,
    agentId: "self-healing",
    runId: generateSyntheticRunId("assigned-agent-lane-down", task.id),
    domain: "database",
    mutationType: ASSIGNED_AGENT_LANE_DOWN_EVENT,
    target: task.id,
    metadata: {
      taskId: task.id,
      agentId: episode.agentId,
      /*
      The LIVE roster answer, never the retired episode's copy: a withdrawal row states what is true now,
      and `absent` is the honest word for an owner the roster no longer holds rather than a re-stamped
      `paused` copied out of the record being deleted.
      */
      agentState: owner ? String(owner.state ?? "") : "absent",
      pauseReason: episode.downCode,
      outcome: "withdrawn" satisfies AssignedAgentLaneDownOutcome,
      source: ASSIGNED_AGENT_LANE_DOWN_SWEEP_SOURCE,
    },
  });
  return true;
}

/*
FNXC:AssignedAgentLaneDown 2026-11-28-10:15 (RUFU-1224):
The card's History line, written through `logEntryOnce` so a sustained down lane announces itself once per
published record and not once per poll. A store without the once-seam falls back to `logEntry` plus a
bounded process-local key — the RUFU-318 precedent. The window is the SAME imported floor that bounds the
episode refresh, so the chip, the History line, and the audit row cannot drift to three different rates.
*/
async function narrate(
  deps: AssignedAgentLaneDownSweepDeps,
  task: Task,
  owner: Agent,
  downCode: string,
  outcome: AssignedAgentLaneDownOutcome,
): Promise<void> {
  const action = formatAssignedAgentLaneDownHistoryLine({
    ownerId: owner.id,
    ownerName: owner.name,
    ownerReason: downCode,
    ownerState: String(owner.state ?? ""),
  });
  /*
  The dedupe key is the wait's identity plus the outcome, so one publish and one refresh each announce
  once, and a third pass inside the floor never reaches here at all (the episode patch returned null).
  */
  const dedupeKey = `assigned-agent-lane-down:${assignedAgentLaneDownSignature(owner.id, downCode)}:${outcome}`;
  const onceCapable = deps.store as unknown as {
    logEntryOnce?: (id: string, input: { action: string; dedupeKey: string; windowMs: number }) => Promise<unknown>;
  };
  try {
    if (typeof onceCapable.logEntryOnce === "function") {
      await onceCapable.logEntryOnce(task.id, {
        action,
        dedupeKey,
        windowMs: ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS,
      });
      return;
    }
    if (fallbackNarrations.exceedsCap(dedupeKey)) return;
    await deps.store.logEntry(task.id, action);
  } catch (err) {
    /* A History line is the least load-bearing of the three outputs; the episode and the row still stand. */
    log.debug(`[assigned-agent-lane-down] history line failed for ${task.id} (${err instanceof Error ? err.name : "error"})`);
  }
}

/**
 * Process-local bound for stores without the once-seam. Bounded because an unbounded set keyed on a
 * per-episode identity would grow for the life of a long-lived engine — the same reason RUFU-318's
 * fallback carries a cap.
 */
const fallbackNarrations = new Set<string>() as Set<string> & { exceedsCap(key: string): boolean };
fallbackNarrations.exceedsCap = function (this: Set<string>, key: string): boolean {
  if (this.has(key)) return true;
  if (this.size >= 2000) this.clear();
  this.add(key);
  return false;
};
