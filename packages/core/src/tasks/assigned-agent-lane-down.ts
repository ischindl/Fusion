import type { AgentPauseReasonRecord } from "../agents/agent-pause-reasons.js";
import { formatAgentLaneStateLine, isAgentLaneDown } from "../agents/agent-lane-state.js";
import { AGENT_STALL_REASON_UNKNOWN, agentPauseReasonLabel, classifyAgentStall } from "../agents/agent-pause-reasons.js";
/*
FNXC:AssignedAgentLaneDown 2026-11-28-08:20 (RUFU-1224):
The refresh floor and the notice window are IMPORTED from the existing announcement families, never restated
as a local 15-minute or 6-hour literal. RUFU-393's rule for the admission episode is that the cadence is a
property of the announcement class, not of the lane that noticed it; a copied constant is how two lanes
start telling the operator about one wait at two different rates.
*/
import { WIP_ADMISSION_STALL_REFRESH_FLOOR_MS } from "./wip-admission-park.js";
import { WEDGE_RENOTIFY_COOLDOWN_MS } from "../types/task/task-core.js";
import type { TaskStallReason } from "./task-stall-reason.js";

/*
FNXC:AssignedAgentLaneDown 2026-11-28-06:55 (RUFU-1224):
A card owned by a durable agent whose lane was stopped reported, on its own face, that it was "waiting for
a slot" — while its column had room. The lane had been stopped for days with its retries exhausted and its
reason recorded, and the card never once said who owned it or that this owner was not running.

The stall family already answers three questions about a stalled card: whether it is held at all, why a
PLANNING lane has not released it, and why a WIP admission was refused (`wip-admission-park.ts`). None of
them asks whether the card's OWNED EXECUTION LANE is capable of running it. That absence is not a gap in
one code: the whole vocabulary of that family is about *admission* — which column may take the card, how
many slots are free, who is standing in them. Every one of those questions presupposes a live owner on the
far side of the crossing, and a stopped lane makes the answer meaningless rather than merely wrong. An
empty pool and a dead owner produce the same withheld crossing, and nothing in the record distinguished
them, which is how a capacity refusal became the default answer for a lane nobody was polling.

The card face reads `Task["stallReason"]`, which `deriveTaskStallReason` assembles by ASKING authorities,
never by reading one field the engine wrote, because an engine-written "why am I waiting" field is a lie
waiting to happen: any lane can set it, nothing requires clearing it, and it survives the very condition
that authored it. Every read path that hydrates a task list, a board view, or the agent roster resolves it
fresh, so the answer cannot go stale. A card whose owning lane is stopped is exactly such a condition, and
so is its recovery — the instant the lane is started again the answer must disappear without any lane
remembering to remove a field. That rules out the engine-write shape before the first line is written.

So the CARD-side half of this feature is a rung in that same derivation:
- the verdict is derived from the card's `assignedAgentId` plus its owner's lane state, so a card whose
  owner comes back up stops reporting it on the very next read, with no clear-on-recovery path to write
  and to forget;
- the episode the sweep persists is an ANNOUNCEMENT record, not the truth of the condition, and it is
  re-proved before every pass — which is the difference from the parked-episode family, where the episode
  records a refusal the engine itself authored and therefore may bound. A lane-down episode that refused
  to re-announce after six hours would be a parked card that stopped talking about why it was parked,
  which is this card's defect one level up;
- the reason text never enters the record or the audit row, only the code and the owner's recorded reason.
*/

/** The stall code a card carries while its assigned durable owner's lane is stopped. */
export const ASSIGNED_AGENT_LANE_DOWN_STALL_CODE = "assigned-agent-lane-down" as const;

/** `sourceMetadata` key holding the announcement episode for this card's downed owner. */
export const ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY = "assignedAgentLaneDown" as const;

/** Mailbox notice id prefix; the full id also carries the owner and the reason it recorded. */
export const ASSIGNED_AGENT_LANE_DOWN_NOTICE_PREFIX = "system:assigned-agent-lane-down" as const;

/** History-line prefix. The sweep writes it once per published episode, and a refresh re-announces. */
export const ASSIGNED_AGENT_LANE_DOWN_HISTORY_PREFIX = "[assigned-agent-lane-down]" as const;

/**
 * The announcement episode, persisted at `sourceMetadata.assignedAgentLaneDown`.
 *
 * `firstAt`/`lastAt` bound the episode; `count` counts published announcements inside it; `agentId` and
 * `downCode` record WHO the card was waiting on and WHICH reason that owner had itself recorded — both
 * re-read from the live owner row on every pass, never trusted from here. `source` names the writer, so a
 * reader can tell this sweep's episode from anything another lane might one day file under the same key.
 * There is deliberately no "resolved"/"cleared" state: the episode is inert the moment the derivation stops
 * firing, and a terminal flag here would be a second opinion about the lane that could contradict the one
 * authority that answers it.
 */
export interface AssignedAgentLaneDownEpisode {
  agentId: string;
  downCode: string;
  firstAt: string;
  lastAt: string;
  count: number;
  source: string;
  /** Last `TaskStallReason.observedAt` published on the card face. */
  stallObservedAt?: string;
}

/** The narrow owner shape the derivation needs — a full `Agent` row satisfies it, an unreadable row is null. */
export type LaneOwnerSnapshot = AgentPauseReasonRecord & Partial<Pick<import("../types.js").Agent, "id" | "name">>;

/** The narrow card shape the derivation needs. */
export type LaneDownCard = Pick<import("../types.js").Task, "id" | "assignedAgentId"> &
  Partial<Pick<import("../types.js").Task, "column" | "sourceMetadata">>;

/*
FNXC:AssignedAgentLaneDown 2026-11-28-09:05 (RUFU-1224):
One signature author. An earlier draft declared this twice (once worded for `ownerId/ownerReason`, once for
`agentId/downCode`), which is a compile error, not a style slip — but the duplication is also the exact drift
this card forbids: two functions claiming to name the same identity, free to disagree. The episode fields are
the canonical names; the wording below is the single record of why the identity excludes a timestamp.
*/
/**
 * The wait's identity: the owner and the reason that owner recorded. Deliberately NOT a timestamp — a
 * refresh keeps the same identity, and RUFU-442's measured failure was a bound whose key changed every
 * cycle, which turns a bounded notice into one record per poll. It is a pure function of the two episode
 * fields, so the episode itself never stores a redundant copy of it.
 */
export function assignedAgentLaneDownSignature(agentId: string, downCode: string): string {
  return `${agentId}|${downCode}`;
}

/** The identity an already-persisted episode carries. */
export function assignedAgentLaneDownEpisodeSignature(episode: AssignedAgentLaneDownEpisode): string {
  return assignedAgentLaneDownSignature(episode.agentId, episode.downCode);
}

/**
 * Read the persisted announcement episode. A malformed or foreign-shaped value yields `undefined` so a
 * damaged record degrades to silence rather than to a claim; it is never repaired by guessing.
 */
export function readAssignedAgentLaneDownEpisode(
  sourceMetadata: Record<string, unknown> | null | undefined,
): AssignedAgentLaneDownEpisode | undefined {
  const raw = sourceMetadata?.[ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.firstAt !== "string" || typeof rec.lastAt !== "string") return undefined;
  if (typeof rec.agentId !== "string" || typeof rec.downCode !== "string" || typeof rec.source !== "string") {
    return undefined;
  }
  if (typeof rec.count !== "number" || !Number.isFinite(rec.count) || rec.count < 0) return undefined;
  return {
    agentId: rec.agentId,
    downCode: rec.downCode,
    firstAt: rec.firstAt,
    lastAt: rec.lastAt,
    count: Math.floor(rec.count),
    source: rec.source,
    ...(typeof rec.stallObservedAt === "string" ? { stallObservedAt: rec.stallObservedAt } : {}),
  };
}

/**
 * Whether this card's announcement episode names the SAME wait the derivation just produced. A different
 * owner or a different recorded reason is a new episode, which is what re-arms the notice: an operator who
 * was told "waiting on Executor, retries exhausted" and now has "waiting on Executor, credentials
 * unavailable" needs to be told again, because the remedy changed.
 */
export function assignedAgentLaneDownEpisodeMatches(
  episode: AssignedAgentLaneDownEpisode | undefined,
  agentId: string,
  downCode: string,
): boolean {
  if (!episode) return false;
  return episode.agentId === agentId && episode.downCode === downCode;
}

/**
 * How long to space two records of one UNCHANGED downed-lane wait. Imported, never re-spelled: the
 * refresh-floor family shares one number across the announcement lanes so the operator-visible row budget
 * does not depend on which lane happened to notice (RUFU-393's rule for the admission family).
 */
export const ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS = WIP_ADMISSION_STALL_REFRESH_FLOOR_MS;

/**
 * Whether an already-published episode may be re-announced now. A changed identity always re-announces
 * immediately (the wait is new, so the notice is news); only repetition is bounded.
 */
export function assignedAgentLaneDownRefreshDue(
  episode: AssignedAgentLaneDownEpisode,
  nowMs: number,
  floorMs: number = ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS,
): boolean {
  const lastMs = Date.parse(episode.lastAt);
  if (!Number.isFinite(lastMs) || !Number.isFinite(nowMs)) return true;
  return nowMs - lastMs >= floorMs;
}

/**
 * The one sentence this card's History line carries. The owner is always named with its id — a card that
 * says only "the agent is down" cannot be acted on when two agents share a name, and the operator's next
 * action is a click on THAT agent.
 */
export function formatAssignedAgentLaneDownHistoryLine(input: {
  ownerId: string;
  ownerName?: string;
  ownerReason: string;
  ownerState: string;
}): string {
  const who = input.ownerName ? `${input.ownerName} (${input.ownerId})` : input.ownerId;
  return (
    `${ASSIGNED_AGENT_LANE_DOWN_HISTORY_PREFIX} Waiting on its assigned owner, whose ` +
    `assigned agent lane is down: ${who} — ` +
    `${formatAgentLaneStateLine({ state: input.ownerState, pauseReason: input.ownerReason })}. ` +
    `This is not a capacity or slot wait. Nothing here repairs the owner: starting it or retrying the card ` +
    `are operator actions.`
  );
}

/*
FNXC:AssignedAgentLaneDown 2026-11-28-08:20 (RUFU-1224):
The fixed-sentence family. The stall sentence an operator reads on the card face is built here and exported
so a test asserts the LITERAL — the acceptance criterion is "a sentence containing `assigned agent lane is
down` and the label `Automatic retries exhausted`", and a sentence assembled inline in the rung cannot be
asserted without duplicating it. The phrase also appears lowercase in the History line and the notice body
above, which is what `pnpm verify:build-output --marker "assigned agent lane is down"` greps for: a marker
that existed only in sentence-initial (capitalised) form would not match a case-sensitive artifact scan.
*/
/** Sentence-initial form, for the card face and any surface that renders a standalone reason. */
export const ASSIGNED_AGENT_LANE_DOWN_STALL_SENTENCE = "Assigned agent lane is down" as const;

/** The one stall sentence: the fixed prefix, the owner's OWN recorded label, and the anti-capacity clause. */
export function assignedAgentLaneDownStallSentence(ownerId: string, pauseReasonLabel: string): string {
  return (
    `${ASSIGNED_AGENT_LANE_DOWN_STALL_SENTENCE}: ${pauseReasonLabel} ` +
    `(assigned owner ${ownerId}). This is not a capacity or slot wait.`
  );
}

/** The stable mailbox notice id — one per (owner, recorded reason) per window bucket. */
export function assignedAgentLaneDownNoticeId(ownerId: string, downCode: string, bucket: number | string): string {
  return `${ASSIGNED_AGENT_LANE_DOWN_NOTICE_PREFIX}:${ownerId}:${downCode}:${bucket}`;
}

/**
 * The window bucket for a notice id — the SAME bucket width the wedge-notice family uses, imported rather
 * than copied, so a sustained down lane re-notices on the shared cadence and one build cannot drift two
 * notification rates apart. Floor-division of the epoch gives a bucket that is stable for every reader in
 * the window (unlike a per-episode relative offset, which differs per card and would let one lane storm).
 */
export function assignedAgentLaneDownNoticeBucket(
  nowMs: number,
  windowMs: number = WEDGE_RENOTIFY_COOLDOWN_MS,
): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(windowMs) || windowMs <= 0) return 0;
  return Math.floor(nowMs / windowMs);
}

/** The operator-facing notice body. Prose stays here and never enters the audit row or the episode. */
export function formatAssignedAgentLaneDownNotice(input: {
  ownerId: string;
  ownerName?: string;
  ownerReason: string;
  ownerState: string;
  taskIds: readonly string[];
  sinceAt: string;
}): string {
  const who = input.ownerName ? `${input.ownerName} (${input.ownerId})` : input.ownerId;
  /*
  `ownerReason` arrives as the REASON CODE the owner's own lane recorded (`laneOwnerReasonCode` / the
  lane verdict's `downCode`), so the English comes from the label table directly. Routing it back through
  `classifyAgentStall` would re-derive a code that is already derived and would answer `null` — the
  "nothing to show" verdict — for a lane the sweep has already proven down.
  */
  const label = agentPauseReasonLabel(input.ownerReason);
  const laneLine = formatAgentLaneStateLine({ state: input.ownerState, pauseReason: input.ownerReason });
  const cards = input.taskIds.slice(0, 10).join(", ");
  const more = input.taskIds.length > 10 ? ` (+${input.taskIds.length - 10} more)` : "";
  return (
    `An execution lane is down and its cards are waiting on it (since ${input.sinceAt}).\n\n` +
    `Owner: ${who}\nLane verdict: ${laneLine}\n` +
    `Waiting cards: ${cards}${more}\n\n` +
    `These cards are not waiting for a slot and they are not stuck in a queue — each one's ` +
    `assigned agent lane is down (${label}). Fusion will keep reporting this while the lane stays down and ` +
    `will repair nothing: starting the agent, retrying it, or reassigning a card are operator actions. The ` +
    `notice stops the moment the lane runs again.`
  );
}

/**
 * The rung: "the owner this card is waiting on is not running", read from the card's own announcement
 * episode, or `undefined`.
 *
 * WHY AN EPISODE AND NOT AN AGENT READ. `deriveTaskStallReason` runs over every row of a board hydration,
 * so an agent lookup here would price a board refresh at one agent read per assigned card in order to
 * answer a question the sweep already asked, answered, and recorded. It is also the one place RUFU-350's
 * lesson bites: a derived field that needs a live probe to stay true is a field that goes stale the moment
 * the probe is skipped, whereas an episode owned end-to-end by one lane — which publishes it, refreshes it,
 * and WITHDRAWS it once the owner runs again — cannot outlive its own condition without that lane running.
 * The recovery path is therefore a real writer, not an assumption: see `reconcileAssignedAgentLaneDown`.
 *
 * What the rung still refuses to do is spell a state word. The `downCode` it renders is the code the owner's
 * own lane recorded, and the English comes from `agentPauseReasonLabel`, so the card face and `fn agent show`
 * cannot disagree about what stopped the lane.
 *
 * Fail-open by the derivation's contract: no episode, a malformed episode, or an episode naming an owner
 * this card no longer has answers `undefined`. The positional guard is what makes reassignment retire the
 * claim without any lane remembering to delete it.
 */
export function deriveAssignedAgentLaneDownStall(
  card: LaneDownCard,
  observedAt: string,
  nowMs?: number,
): TaskStallReason | undefined {
  const ownerId = card.assignedAgentId?.trim();
  if (!ownerId) return undefined;
  const episode = readAssignedAgentLaneDownEpisode(card.sourceMetadata);
  if (!episode || episode.agentId !== ownerId) return undefined;

  const label = agentPauseReasonLabel(episode.downCode);
  const stall: TaskStallReason = {
    code: ASSIGNED_AGENT_LANE_DOWN_STALL_CODE,
    reason: assignedAgentLaneDownStallSentence(ownerId, label),
    observedAt,
  };

  /*
  The measured wait travels as `waitedMs`, read from the episode's own `firstAt` — never from `updatedAt`,
  which naming a card bumps (RUFU-350's self-retraction). An unparseable or future-dated stamp reports no
  wait rather than a guessed one.
  */
  const sinceMs = Date.parse(episode.firstAt);
  const now = nowMs ?? Date.now();
  if (Number.isFinite(sinceMs) && sinceMs <= now) {
    return { ...stall, waitedMs: now - sinceMs };
  }
  return stall;
}

/** The recorded-reason code this card's owner is waiting under, for episode identity and notice wording. */
export function laneOwnerReasonCode(owner: LaneOwnerSnapshot): string {
  return classifyAgentStall(owner) ?? AGENT_STALL_REASON_UNKNOWN;
}

/**
 * Publish-or-refresh the announcement episode, in the shape `wip-admission-park.ts` established: the caller
 * decides nothing about the record's arithmetic, and a write that would add no information returns `null`.
 *
 * A NEW identity (different owner, or the same owner recording a different reason) always publishes at once
 * and resets `firstAt` — the wait genuinely changed, so the clock restarts and the notice re-arms. The same
 * identity inside the refresh floor returns `null`: the announcement already on the card face is still true,
 * and re-writing it would churn `lastAt` without telling the operator anything new, which is the storm
 * RUFU-393's floor exists to bound. Past the floor the same identity refreshes: `firstAt` and `count`'s
 * history survive, `lastAt` advances, and `count` grows by one announcement.
 *
 * The patch is KEY-LEVEL (`{ [key]: episode }`) so a caller spreads it into `sourceMetadataPatch` and can
 * never clobber a sibling episode (`planAdmissionStall`, `wipAdmissionStall`) that lives in the same object.
 */
export function assignedAgentLaneDownEpisodePatch(input: {
  existing: AssignedAgentLaneDownEpisode | undefined;
  agentId: string;
  downCode: string;
  source: string;
  nowIso: string;
  nowMs: number;
  stallObservedAt?: string;
}): { patch: Record<string, unknown>; episode: AssignedAgentLaneDownEpisode; isNewEpisode: boolean } | null {
  const { existing, agentId, downCode, source, nowIso, nowMs } = input;
  const sameIdentity = assignedAgentLaneDownEpisodeMatches(existing, agentId, downCode);
  if (sameIdentity && existing && !assignedAgentLaneDownRefreshDue(existing, nowMs)) return null;

  const episode: AssignedAgentLaneDownEpisode = sameIdentity && existing
    ? {
        ...existing,
        // A refresh never rewrites the episode's start — the age claim on the card face reads `firstAt`.
        source,
        lastAt: nowIso,
        count: existing.count + 1,
        ...(input.stallObservedAt ? { stallObservedAt: input.stallObservedAt } : {}),
      }
    : {
        agentId,
        downCode,
        firstAt: nowIso,
        lastAt: nowIso,
        count: 1,
        source,
        ...(input.stallObservedAt ? { stallObservedAt: input.stallObservedAt } : {}),
      };

  return {
    patch: { [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: episode },
    episode,
    isNewEpisode: !sameIdentity,
  };
}

/**
 * The key-level clear patch. Used at the column-change seam (RUFU-258's single-site rule) so an episode
 * never survives the crossing it was written to explain. `null` as a value is what `sourceMetadataPatch`
 * consumers treat as delete.
 */
export function clearAssignedAgentLaneDownPatch(): Record<string, unknown> {
  return { [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: null };
}

/**
 * Whether a lane-down episode is live for a card right now: it names the card's CURRENT owner and that
 * owner classifies down. The positional guard is what makes reassignment self-healing — the instant a card
 * gets a different owner, the old episode stops being live without any lane remembering to delete it.
 */
export function assignedAgentLaneDownEpisodeIsLive(
  card: LaneDownCard,
  sourceMetadata: Record<string, unknown> | null | undefined,
  owner: LaneOwnerSnapshot | null | undefined,
): boolean {
  const episode = readAssignedAgentLaneDownEpisode(sourceMetadata);
  if (!episode) return false;
  const ownerId = card.assignedAgentId?.trim();
  if (!ownerId || episode.agentId !== ownerId) return false;
  return isAgentLaneDown(owner);
}
