/*
FNXC:AssignedAgentLaneDown 2026-11-28-11:45 (RUFU-1224):
Every assertion here is the contract of invariant #1 and #3: the card-side cause is an AUTHORITY in the
derivation, its precedence over the admission arms is a rule rather than an accident of `if` ordering, and the
chip a surface renders names the OWNER rather than a capacity state the engine never measured.

The precedence cases are the whole point. A lane-down card sitting in `todo` with a full column and an armed
release sweep is described by three authorities at once, and each of the two wrong winners sends the operator
to a different dead knob: `wip-admission-throttled` sends them to a column limit that is not the binding
constraint, `release-sweep-budget-starved` sends them to a scheduler pass that is running fine. Only
`assigned-agent-lane-down` names something the operator can actually act on, which is Retry on the Agents panel.
*/
import { describe, expect, it } from "vitest";
import {
  ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY,
  ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS,
  ASSIGNED_AGENT_LANE_DOWN_STALL_CODE,
  assignedAgentLaneDownEpisodePatch,
  assignedAgentLaneDownNoticeBucket,
  assignedAgentLaneDownNoticeId,
  deriveAssignedAgentLaneDownStall,
  formatAssignedAgentLaneDownHistoryLine,
  formatAssignedAgentLaneDownNotice,
  laneOwnerReasonCode,
  readAssignedAgentLaneDownEpisode,
} from "../tasks/assigned-agent-lane-down.js";
import { deriveTaskStallReason } from "../tasks/task-stall-reason.js";
import type { Task } from "../types.js";

const NOW = Date.parse("2026-11-28T10:00:00.000Z");
const nowIso = new Date(NOW).toISOString();
const FLOOR = ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS;

/** Monotonic fixture identity, so no two cards in this file ever share an id. */
let cardSeq = 0;

/*
FNXC:AssignedAgentLaneDown 2026-11-28-12:10 (RUFU-1224):
Every fixture gets its OWN id deliberately. A read path that memoizes a derived diagnostic per task lets
whichever test ran first dictate the verdict a later test measures, and that failure reads exactly like a
precedence bug in the derivation when it is only an id collision in the fixture.
*/
function card(overrides: Partial<Task> = {}): Task {
  cardSeq += 1;
  return {
    id: `RUFU-1224-${cardSeq}`,
    column: "todo",
    status: null,
    paused: false,
    userPaused: false,
    assignedAgentId: "agent-exec-1",
    ...overrides,
  } as unknown as Task;
}

/** An episode exactly as the self-healing sweep authors it. */
function episodeInput(overrides: Record<string, unknown> = {}) {
  return {
    agentId: "agent-exec-1",
    downCode: "error-retry-exhausted",
    firstAt: nowIso,
    lastAt: nowIso,
    count: 1,
    source: "self-healing:reconcile-assigned-agent-lane-down",
    ...overrides,
  };
}

function withEpisode(overrides: Record<string, unknown> = {}): Partial<Task> {
  return {
    sourceMetadata: { [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: episodeInput(overrides) },
  };
}

describe("deriveTaskStallReason — the assigned-agent-lane-down authority", () => {
  it("names the owner's recorded reason in the sentence, not a generic wait", async () => {
    const stall = await deriveTaskStallReason(card(withEpisode()), { now: NOW });
    expect(stall?.code).toBe(ASSIGNED_AGENT_LANE_DOWN_STALL_CODE);
    // The operator can tell WHICH pause this is without opening the Agents panel. `error-retry-exhausted`
    // and `error-unrecoverable` have different remedies — one is Retry, one is credential repair.
    expect(stall?.reason).toMatch(/retry|retries/i);
  });

  it("reports nothing when the card has no announcement episode, without reading an agent", async () => {
    // No `agentLookup` is passed at all. A derivation that reached for one would throw rather than return
    // undefined here, and the point is structural: board hydration must not price a refresh at one agent
    // read per assigned card (RUFU-312's batching rule for this exact family).
    expect(await deriveTaskStallReason(card(), { now: NOW })).toBeUndefined();
  });

  it("goes inert the moment the card's owner is not the owner the record names", async () => {
    /*
    Reassignment is the only way an episode can outlive its meaning without a lane having to notice, and the
    guard is what makes that true: the card moved to a fresh owner, so the old owner's downed lane is no
    longer this card's cause. This must hold with NO clear-on-reassign path written anywhere.
    */
    const stalled = await deriveTaskStallReason(
      card({ ...withEpisode(), assignedAgentId: "agent-exec-2" }),
      { now: NOW },
    );
    expect(stalled).toBeUndefined();
  });

  it("yields to the operator's own hold, which is already this card's badge", async () => {
    // RUFU-758's operator-hold-wins rule: two causes on one chip is a lie about a cause the operator chose.
    expect(await deriveTaskStallReason(card({ ...withEpisode(), paused: true }), { now: NOW })).toBeUndefined();
    expect(await deriveTaskStallReason(card({ ...withEpisode(), userPaused: true }), { now: NOW })).toBeUndefined();
  });

  it("says nothing for a card that is mid-flight rather than waiting", async () => {
    // A non-empty `status` names a live lifecycle step. `waiting` and `blocked` are the statuses the
    // planning and dependency arms already own, so this arm must not shadow them.
    expect(await deriveTaskStallReason(card({ ...withEpisode(), status: "running" }), { now: NOW })).toBeUndefined();
  });

  it("refuses an episode whose shape cannot be trusted, and never guesses a cause", async () => {
    const malformed = [
      { [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: "not-an-object" },
      { [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: { agentId: "", downCode: "paused" } },
      { [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: { agentId: "a", downCode: "" } },
      { [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: null },
    ];
    for (const sourceMetadata of malformed) {
      expect(await deriveTaskStallReason(card({ sourceMetadata }), { now: NOW })).toBeUndefined();
    }
  });

  it("wins over the planning-admission arms, which describe a lane that is not the binding constraint", async () => {
    const sourceMetadata = {
      ...withEpisode().sourceMetadata,
      planAdmissionStall: {
        code: "planning-admission-stalled",
        firstAt: new Date(NOW - 40 * 60_000).toISOString(),
        ageMs: 40 * 60_000,
        signature: "sweep:triage-pool",
      },
    };
    const stall = await deriveTaskStallReason(card({ sourceMetadata }), { now: NOW });
    expect(stall?.code).toBe(ASSIGNED_AGENT_LANE_DOWN_STALL_CODE);
  });

  it("wins over the WIP-admission arm even when that arm is fully armed with holders", async () => {
    /*
    This is the reported symptom, stated as an assertion. The episode below is the shape RUFU-393 authors for
    a card refused at the hold→WIP crossing, and it is complete — it names a pool, occupants, and holders.
    It is also describing a crossing that will never happen because nobody is polling the card. A lane-down
    card must never carry a capacity label, whatever the capacity record says.
    */
    const sourceMetadata = {
      ...withEpisode().sourceMetadata,
      wipAdmissionStall: {
        code: "capacity-exhausted",
        firstAt: new Date(NOW - 6 * 60_000).toISOString(),
        lastAt: new Date(NOW - 60_000).toISOString(),
        count: 12,
        poolId: "pool-1",
        occupants: 3,
        limit: 3,
        heldBy: ["FN-1", "FN-2", "FN-3"],
      },
    };
    const stall = await deriveTaskStallReason(card({ sourceMetadata }), { now: NOW });
    expect(stall?.code).toBe(ASSIGNED_AGENT_LANE_DOWN_STALL_CODE);
    expect(stall?.code).not.toBe("wip-admission-throttled");
  });

  it("wins over the hold-release starvation arm for the same reason", async () => {
    const sourceMetadata = {
      ...withEpisode().sourceMetadata,
      holdReleaseStarvation: {
        code: "release-sweep-budget-starved",
        firstAt: new Date(NOW - 8 * 60 * 60_000).toISOString(),
        lastAt: new Date(NOW - 30 * 60_000).toISOString(),
        count: 40,
        signature: "sweep:release",
      },
    };
    // Parenthesised because `await` binds looser than `?.`: written bare, `await f()?.code` reads
    // `.code` off the Promise and awaits the resulting `undefined`, which reports as a precedence failure
    // in the derivation that is really a parse of the assertion.
    const stall = await deriveTaskStallReason(card({ sourceMetadata }), { now: NOW });
    expect(stall?.code).toBe(ASSIGNED_AGENT_LANE_DOWN_STALL_CODE);
    expect(stall?.code).not.toBe("release-sweep-budget-starved");
  });
});

describe("the lane-down episode record", () => {
  it("publishes a fresh episode when none is on the card", async () => {
    const result = assignedAgentLaneDownEpisodePatch({
      existing: undefined,
      agentId: "agent-exec-1",
      downCode: "error-retry-exhausted",
      source: "self-healing:reconcile-assigned-agent-lane-down",
      nowIso,
      nowMs: NOW,
    });
    expect(result?.isNewEpisode).toBe(true);
    const written = readAssignedAgentLaneDownEpisode(result!.patch);
    expect(written?.agentId).toBe("agent-exec-1");
    expect(written?.downCode).toBe("error-retry-exhausted");
  });

  it("withholds a refresh inside the floor, so a sustained down lane cannot announce per poll", async () => {
    // RUFU-393's measured failure was a bound whose key changed every cycle. Here the bound is the shared
    // imported floor, and the proof is that a pass 60 s later writes nothing at all.
    const existing = readAssignedAgentLaneDownEpisode(withEpisode().sourceMetadata as Record<string, unknown>)!;
    const result = assignedAgentLaneDownEpisodePatch({
      existing,
      agentId: "agent-exec-1",
      downCode: "error-retry-exhausted",
      source: "self-healing:reconcile-assigned-agent-lane-down",
      nowIso: new Date(NOW + 60_000).toISOString(),
      nowMs: NOW + 60_000,
    });
    expect(result).toBeNull();
  });

  it("re-announces once the floor has elapsed, so the wait never goes quiet", async () => {
    const existing = readAssignedAgentLaneDownEpisode(withEpisode().sourceMetadata as Record<string, unknown>)!;
    const later = NOW + FLOOR + 1;
    const result = assignedAgentLaneDownEpisodePatch({
      existing,
      agentId: "agent-exec-1",
      downCode: "error-retry-exhausted",
      source: "self-healing:reconcile-assigned-agent-lane-down",
      nowIso: new Date(later).toISOString(),
      nowMs: later,
    });
    expect(result?.isNewEpisode).toBe(false);
    // `firstAt` is the wait's identity and must survive a refresh — a chip that restarts its age every
    // floor would tell the operator the lane stopped recently when it stopped weeks ago.
    expect(readAssignedAgentLaneDownEpisode(result!.patch)?.firstAt)
      .toBe(nowIso);
  });

  it("treats a new recorded reason as a new episode rather than a refresh", async () => {
    /*
    `error-retry-exhausted` → `error-unrecoverable` is a change in what the operator must do (Retry versus
    repair credentials), so it re-announces immediately and restarts the wait's identity.
    */
    const existing = readAssignedAgentLaneDownEpisode(withEpisode().sourceMetadata as Record<string, unknown>)!;
    const result = assignedAgentLaneDownEpisodePatch({
      existing,
      agentId: "agent-exec-1",
      downCode: "error-unrecoverable",
      source: "self-healing:reconcile-assigned-agent-lane-down",
      nowIso,
      nowMs: NOW + 30_000,
    });
    expect(result?.isNewEpisode).toBe(true);
    expect(readAssignedAgentLaneDownEpisode(result!.patch)?.firstAt)
      .toBe(nowIso);
  });

  it("bounds the Mailbox notice to one per (owner, reason) per window", async () => {
    const bucket = assignedAgentLaneDownNoticeBucket(NOW);
    const first = assignedAgentLaneDownNoticeId("agent-exec-1", "error-retry-exhausted", bucket);
    const sameWindow = assignedAgentLaneDownNoticeId(
      "agent-exec-1", "error-retry-exhausted", assignedAgentLaneDownNoticeBucket(NOW + 60_000),
    );
    expect(first).toBe(sameWindow);
    expect(first).toContain("assigned-agent-lane-down");
    // A different recorded reason is a different ask, so it gets its own notice.
    expect(assignedAgentLaneDownNoticeId("agent-exec-1", "paused", bucket)).not.toBe(first);
  });

  it("names the cards and the owner in the notice, and names no automatic remedy", async () => {
    const body = formatAssignedAgentLaneDownNotice({
      ownerId: "agent-exec-1",
      ownerName: "Executor One",
      ownerReason: "error-retry-exhausted",
      ownerState: "paused",
      taskIds: ["RUFU-1224", "RUFU-1225"],
      sinceAt: nowIso,
    });
    expect(body).toContain("Executor One");
    expect(body).toContain("RUFU-1224");
    expect(body).toContain("RUFU-1225");
    /*
    The remedy half of the sentence must point at the human's door. A notice that read "will resume
    automatically" would be the false promise that kept these cards silent, and it would also be false: the
    park exists precisely because automatic retries are spent.
    */
    expect(body.toLowerCase()).toMatch(/retry|agents panel|start/);
  });

  it("writes the History line with the owner named and the recorded reason labelled", async () => {
    const line = formatAssignedAgentLaneDownHistoryLine({
      ownerId: "agent-exec-1",
      ownerName: "Executor One",
      ownerReason: "error-retry-exhausted",
      ownerState: "paused",
    });
    expect(line).toContain("Executor One");
    expect(line).toContain("agent-exec-1");
  });

  it("reports the owner's recorded reason rather than inventing one when none was recorded", async () => {
    // `state: "stopped"` with no pauseReason is a lane that ended without a recorded cause. The verdict is
    // still down, and the sentence must say so plainly instead of claiming an unknown cause was a known one.
    expect(laneOwnerReasonCode({ state: "stopped", pauseReason: null })).toBeTruthy();
    expect(laneOwnerReasonCode({ state: "paused", pauseReason: "error-retry-exhausted" }))
      .toBe("error-retry-exhausted");
  });
});

describe("deriveAssignedAgentLaneDownStall — the arm in isolation", () => {
  it("is the same verdict the parent derivation reports, one surface from the other", async () => {
    const input = card(withEpisode());
    const alone = deriveAssignedAgentLaneDownStall(input, NOW);
    const together = await deriveTaskStallReason(input, { now: NOW });
    expect(alone?.code).toBe(together?.code);
    expect(alone?.reason).toBe(together?.reason);
  });
});
