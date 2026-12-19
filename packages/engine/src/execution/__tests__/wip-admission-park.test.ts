import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr, RunAuditEvent, RunAuditEventInput } from "@fusion/core";
import { WIP_ADMISSION_STALL_METADATA_KEY, WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS, WIP_ADMISSION_STALL_REFRESH_FLOOR_MS } from "@fusion/core";
/* FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110): the loop below walks the closed vocabulary
 * itself, so an arm added to core's union is covered the moment it exists rather than when someone remembers
 * to extend a literal list. */
import { TASK_WIP_ADMISSION_READINESS_REASONS, type TaskWipAdmissionStallEpisode } from "@fusion/core";
import {
  WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS,
  WIP_ADMISSION_SWEEP_NODE,
  HOLD_RELEASE_ARM_TRACING,
  announceHoldNotReleased,
  clearWipAdmissionPark,
  holdReleaseArmNeedsNarration,
  holdReleaseKind,
  isHumanOrEventRelease,
  publishWipAdmissionHold,
  recordWipAdmissionPark,
  wipAdmissionGateHasInLaneRemedy,
  wipAdmissionParkCodeForHeldReason,
  wipAdmissionHoldHasNoCheapRecheck,
  wipAdmissionReleaseAttemptIsCooling,
  wipAdmissionGateIsReadinessClass,
  wipAdmissionReadinessReasonFromHeldReason,
  wipAdmissionSignatureFrom,
} from "../wip-admission-park.js";

/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
The recorder is the single place a withheld hold->WIP crossing becomes durable, so these tests pin the
three things that make it a bound instead of a second counter: one accepted write per changed condition
(everything else writes nothing), a marker write that is a KEY-PRESERVING patch (a whole-field
`sourceMetadata` wipe would orphan `duplicateOf`, `handoffFrom` and the RUFU-273 planning episode), and a
store failure that degrades to "no audit row" rather than throwing into the graph. The History-mirror
tests exist because the first draft called `logEntry` with an object where the store takes a positional
string — a shape bug that crashed an unrelated sweep test with `entry.message.includes is not a function`.
*/

const T0 = Date.parse("2026-11-01T00:00:00.000Z");

function card(sourceMetadata: Record<string, unknown> = {}): Pick<Task, "id" | "sourceMetadata"> {
  return { id: "RUFU-393", sourceMetadata };
}

function makeStore(overrides: Partial<TaskStore> = {}) {
  const updateTask = vi.fn(async (_id: string, patch: Record<string, unknown>) => ({ id: "RUFU-393", patch }));
  const logEntryOnce = vi.fn(async () => true);
  const logEntry = vi.fn(async () => undefined);
  const store = { updateTask, logEntryOnce, logEntry, ...overrides } as unknown as TaskStore;
  return { store, updateTask, logEntryOnce, logEntry };
}

/*
FNXC:WipAdmissionSweepAudit 2026-12-19-05:20 (RUFU-1055):
The audit-sink mock declares the FULL TaskStore.recordRunAuditEvent signature and returns a real
RunAuditEvent. A bare `vi.fn(async () => undefined)` is not assignable to
`(input: RunAuditEventInput) => Promise<RunAuditEvent>` under typecheck, and a parameterless mock
also erases `mock.calls` to empty tuples so `calls[0][0]` cannot be indexed. Declaring the parameter
keeps both the assignment and the call-tuple typing honest.
*/
function makeRecordRunAuditEventMock() {
  return vi.fn(async (input: RunAuditEventInput): Promise<RunAuditEvent> => ({
    id: "audit-test-1",
    timestamp: new Date().toISOString(),
    agentId: input.agentId,
    runId: input.runId,
    domain: input.domain,
    mutationType: input.mutationType,
    target: input.target,
    metadata: input.metadata,
  }));
}

const seamContext = {
  code: "scheduler-seam" as const,
  nodeId: "parse",
  fromColumn: "todo",
  toColumn: "in-progress",
};

describe("recordWipAdmissionPark", () => {
  it("records a changed condition once and warrants exactly one audit row", async () => {
    const { store, updateTask } = makeStore();
    const first = await recordWipAdmissionPark(store, card(), seamContext, T0);
    expect(first.accepted).toBe(true);
    expect(first.auditRowWarranted).toBe(true);
    expect(updateTask).toHaveBeenCalledTimes(1);

    // The same refusal 15 seconds later must write nothing: the storm was one row per dispatch.
    const again = await recordWipAdmissionPark(store, card(first.episode ? { [WIP_ADMISSION_STALL_METADATA_KEY]: first.episode } : {}), seamContext, T0 + 15_000);
    expect(again.accepted).toBe(false);
    expect(again.auditRowWarranted).toBe(false);
    expect(updateTask).toHaveBeenCalledTimes(1);
  });

  it("writes through a key-preserving patch, never a whole sourceMetadata replacement", async () => {
    const { store, updateTask } = makeStore();
    await recordWipAdmissionPark(store, card({ duplicateOf: "RUFU-000" }), seamContext, T0);
    const patch = updateTask.mock.calls[0][1] as Record<string, unknown>;
    expect(Object.keys(patch)).toEqual(["sourceMetadataPatch"]);
    expect(Object.keys(patch.sourceMetadataPatch as Record<string, unknown>)).toEqual([WIP_ADMISSION_STALL_METADATA_KEY]);
    expect(patch).not.toHaveProperty("sourceMetadata");
  });

  it("refreshes past the floor with the age preserved and one further audit row", async () => {
    const { store } = makeStore();
    const first = await recordWipAdmissionPark(store, card(), seamContext, T0);
    const refreshed = await recordWipAdmissionPark(
      store,
      card({ [WIP_ADMISSION_STALL_METADATA_KEY]: first.episode }),
      seamContext,
      T0 + 20 * 60_000,
    );
    expect(refreshed.accepted).toBe(true);
    expect(refreshed.episode?.firstAt).toBe(first.episode?.firstAt);
    expect(refreshed.episode?.stallCount).toBe(2);
  });

  it("degrades a store failure to no-marker and no-audit-row instead of throwing", async () => {
    const { store } = makeStore({ updateTask: vi.fn(async () => { throw new Error("store down"); }) } as unknown as Partial<TaskStore>);
    const result = await recordWipAdmissionPark(store, card(), seamContext, T0);
    expect(result).toEqual({ accepted: false, auditRowWarranted: false });
  });
});

describe("recordWipAdmissionPark History mirror", () => {
  it("announces through the durable once-seam keyed by the episode signature", async () => {
    const { store, logEntryOnce } = makeStore();
    await recordWipAdmissionPark(store, card(), seamContext, T0);
    expect(logEntryOnce).toHaveBeenCalledTimes(1);
    const [taskId, input] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string; dedupeKey: string; windowMs: number }];
    expect(taskId).toBe("RUFU-393");
    expect(input.dedupeKey).toBe(`wip-admission-park:${wipAdmissionSignatureFrom(seamContext)}`);
    expect(input.windowMs).toBe(WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS);
    expect(input.action).toContain("scheduler-seam");
  });

  it("falls back to logEntry with a positional string, matching the store signature", async () => {
    const { store, logEntry } = makeStore({ logEntryOnce: undefined } as unknown as Partial<TaskStore>);
    await recordWipAdmissionPark(store, card(), seamContext, T0);
    expect(logEntry).toHaveBeenCalledTimes(1);
    const [taskId, action] = logEntry.mock.calls[0] as unknown as [string, unknown];
    expect(taskId).toBe("RUFU-393");
    // The pre-fix draft passed an object here, which stored a non-string `message` and blew up a sweep test.
    expect(typeof action).toBe("string");
  });

  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  This case used to assert the opposite: that a readiness refusal writes the marker and stays OUT of History,
  on the stated premise that the planning-lane family and the approval path announce those cards. RUFU-954
  disproved the premise by measurement — five published refusals over 1 h 8 m, `planAdmissionStall` absent for
  the whole window, and the card's only claim being a pool at 1 of 21 that was never binding. The case now
  pins the replacement contract: the refusal is announced, in the language of its own class, with its arm
  named.
  */
  it("announces a readiness gate in its own class language, not the capacity language", async () => {
    const { store, updateTask, logEntryOnce } = makeStore();
    await recordWipAdmissionPark(store, card(), { ...seamContext, code: "awaiting-planning", readinessReason: "plan-review-pending" }, T0);
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(logEntryOnce).toHaveBeenCalledTimes(1);
    const [, input] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string; dedupeKey: string }];
    expect(input.action).toContain("Plan Review");
    // The false claim this task removes: a readiness refusal must not borrow the capacity sentence's numbers.
    expect(input.action).not.toMatch(/slots|holders|occupants/);
    expect(input.dedupeKey).toContain("readiness:awaiting-planning:plan-review-pending");
  });

  it("names an unrecorded arm as unrecorded rather than guessing one", async () => {
    const { store, logEntryOnce } = makeStore();
    await recordWipAdmissionPark(store, card(), { ...seamContext, code: "awaiting-planning" }, T0);
    const [, input] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string; dedupeKey: string }];
    expect(input.action).toContain("no readiness arm");
    // The gate-level sentence claims the card is not planned, which is false for six of the eight arms.
    expect(input.action).not.toContain("not planned");
    expect(input.dedupeKey).toContain("arm-unrecorded");
  });

  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  A dedupe key that ignores the attribution lets the first arm to announce hold the key for the whole wait, so
  every later and genuinely different condition is silenced. The episode signature must NOT change for this —
  that identity protects `firstAt`, the age of a wait that has not changed (RUFU-442) — so the test asserts
  both halves at once: the keys differ, the signature does not.

  The arm change is applied at the next ACCEPTED episode write, which the refresh floor bounds to one per
  floor, and that bound is deliberate rather than an oversight: announcing on every arm change would put this
  episode back on the per-pass cadence RUFU-393 was written to end (measured there: ~3 writes per minute on
  one card for 2 d 19 h). One arm may therefore hold the card's announced sentence for at most one floor.
  */
  it("re-announces a changed readiness arm at the next accepted write without restarting the wait's age", async () => {
    const { store, logEntryOnce } = makeStore();
    const first = await recordWipAdmissionPark(store, card(), { ...seamContext, code: "awaiting-planning", readinessReason: "seed-prompt" }, T0);
    // Inside the floor the arm change is not yet durable, and the card keeps its one announcement.
    await recordWipAdmissionPark(
      store,
      card({ [WIP_ADMISSION_STALL_METADATA_KEY]: first.episode }),
      { ...seamContext, code: "awaiting-planning", readinessReason: "plan-review-pending" },
      T0 + 60_000,
    );
    expect(logEntryOnce).toHaveBeenCalledTimes(1);
    const refreshed = await recordWipAdmissionPark(
      store,
      card({ [WIP_ADMISSION_STALL_METADATA_KEY]: first.episode }),
      { ...seamContext, code: "awaiting-planning", readinessReason: "plan-review-pending" },
      T0 + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS + 1,
    );
    expect(refreshed.episode?.firstAt).toBe(first.episode?.firstAt);
    expect(logEntryOnce).toHaveBeenCalledTimes(2);
    const keys = (logEntryOnce.mock.calls as unknown as Array<[string, { dedupeKey: string }]>)
      .map(([, input]) => input.dedupeKey);
    expect(new Set(keys).size).toBe(2);
    const signatures = keys.map((key) => key.split(":readiness:")[0]);
    expect(new Set(signatures).size).toBe(1);
  });

  it("keeps the capacity-class dedupe key unchanged so this change does not re-announce every waiting card", async () => {
    const { store, logEntryOnce } = makeStore();
    await recordWipAdmissionPark(store, card(), seamContext, T0);
    const [, input] = logEntryOnce.mock.calls[0] as unknown as [string, { dedupeKey: string }];
    expect(input.dedupeKey).toBe(`wip-admission-park:${wipAdmissionSignatureFrom(seamContext)}`);
    expect(input.dedupeKey).not.toContain("readiness");
  });

  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  The claimant half. A readiness refusal is an ownership question, and the two honest answers are the
  unclaimed-graph-work pass's own verdict or the statement that none was recorded — never "nobody will come",
  which is a claim no measurement here supports.
  */
  it("quotes the claimant pass's own verdict when the card carries one", async () => {
    const { store, logEntryOnce } = makeStore();
    const claimantEpisode = {
      code: "due-unclaimed",
      firstAt: new Date(T0 - 3 * 60 * 60_000).toISOString(),
      signature: "due-unclaimed|todo|parse",
      redriveCount: 2,
      lastAction: "rearm",
    };
    await recordWipAdmissionPark(
      store,
      card({ unclaimedGraphWork: claimantEpisode }),
      { ...seamContext, code: "awaiting-planning", readinessReason: "plan-review-pending" },
      T0,
    );
    const [, input] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string }];
    expect(input.action).toContain("due-unclaimed");
    expect(input.action).toContain("2 redrive(s)");
    expect(input.action).toContain("last action rearm");
  });

  it("says no claimant verdict was recorded, and does not claim nobody will come", async () => {
    const { store, logEntryOnce } = makeStore();
    await recordWipAdmissionPark(store, card(), { ...seamContext, code: "awaiting-planning", readinessReason: "needs-replan" }, T0);
    const [, input] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string }];
    expect(input.action).toContain("no claimant verdict about this card has been recorded");
    expect(input.action.toLowerCase()).not.toMatch(/nobody|no one will|never be claimed/);
  });

  it("reports the approval gate as an approval hold, not as a plan that is missing", async () => {
    const { store, logEntryOnce } = makeStore();
    await recordWipAdmissionPark(store, card(), { ...seamContext, code: "awaiting-approval", readinessReason: "approval-gate" }, T0);
    const [, input] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string; dedupeKey: string }];
    expect(input.action).toContain("approval gate");
    expect(input.action).not.toContain("not planned");
    expect(input.dedupeKey).toContain("readiness:awaiting-approval:approval-gate");
  });


  it("swallows a History failure so telemetry cannot fail the marker", async () => {
    const { store } = makeStore({ logEntryOnce: vi.fn(async () => { throw new Error("log sink down"); }) } as unknown as Partial<TaskStore>);
    const result = await recordWipAdmissionPark(store, card(), seamContext, T0);
    expect(result.accepted).toBe(true);
  });

  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-05:40 (RUFU-1110):
  Symptom Verification, in the shape RUFU-954 was measured in rather than as one refusal: the sweep publishes a
  readiness refusal, that refusal refreshes at the floor, and the planning-lane family never nominates the card
  (`planAdmissionStall` absent for the whole window). Pre-fix that combination produced five episode writes and
  ZERO operator-readable lines, because the readiness branch returned before the History mirror while its comment
  claimed the other family covered it. So the assertion is about the EXISTENCE of a readable trace across a
  multi-pass wait, not about the refusal being counted — the episode already counted it, and a count nobody can
  read is the defect itself.
  */
  it("leaves a readable line across a multi-pass readiness refusal that no planning sweep named", async () => {
    const { store, logEntryOnce } = makeStore();
    const unplannedCard = card();
    const first = await recordWipAdmissionPark(
      store, unplannedCard, { ...seamContext, code: "awaiting-planning", readinessReason: "plan-review-pending" }, T0,
    );
    expect(first.accepted).toBe(true);
    // The card carries no planning-lane episode: this is the half that made the wait invisible.
    expect(unplannedCard.sourceMetadata?.planAdmissionStall).toBeUndefined();

    // A second pass inside the floor repeats the refusal without repeating the record.
    await recordWipAdmissionPark(
      store, unplannedCard, { ...seamContext, code: "awaiting-planning", readinessReason: "plan-review-pending" }, T0 + 60_000,
    );
    const refreshed = await recordWipAdmissionPark(
      store,
      card({ [WIP_ADMISSION_STALL_METADATA_KEY]: first.episode }),
      { ...seamContext, code: "awaiting-planning", readinessReason: "plan-review-pending" },
      T0 + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS + 1,
    );

    expect(Number(refreshed.episode?.stallCount)).toBeGreaterThan(1);
    const lines = (logEntryOnce.mock.calls as unknown as Array<[string, { action: string }]>)
      .map(([, input]) => input.action);
    expect(lines.length).toBeGreaterThan(0);
    // Every announcement speaks about the plan, and at least one names the gate that actually refused.
    expect(lines.every((line) => /plan/i.test(line))).toBe(true);
    expect(lines.some((line) => line.includes("Plan Review"))).toBe(true);
  });

  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-05:40 (RUFU-1110):
  The second half of the invariant: where a gate's remedy is graph work in the card's own column, a dispatch left
  unclaimed longer than the wait's own escalation floor has to be READABLE, not merely logged. The claimant pass's
  episode carries that age, so the test asserts the code, the age, and the redrive count all reach the History
  line together — a line saying only "waiting on planning" would satisfy the first half of the invariant and
  still leave the ownership question the card actually has unanswered.
  */
  it("makes an in-lane remedy left unclaimed past the escalation floor readable with its own age", async () => {
    const { store, logEntryOnce } = makeStore();
    await recordWipAdmissionPark(
      store,
      card({
        unclaimedGraphWork: {
          code: "due-unclaimed",
          firstAt: new Date(T0 - (WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS + 60_000)).toISOString(),
          signature: "due-unclaimed|todo|plan-review",
          redriveCount: 1,
          lastAction: "rearm",
        },
      }),
      { ...seamContext, code: "awaiting-planning", readinessReason: "plan-review-pending" },
      T0,
    );
    const [, input] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string }];
    expect(input.action).toContain("due-unclaimed");
    expect(input.action).toContain("seen for");
    expect(input.action).toContain("1 redrive(s)");
  });
});

describe("publishWipAdmissionHold", () => {
  it("publishes a measured sweep verdict under the graph's node when one already parked the card", async () => {
    const { store, updateTask } = makeStore();
    const parkedByGraph = {
      code: "scheduler-seam",
      signature: wipAdmissionSignatureFrom(seamContext),
      nodeId: "parse",
      fromColumn: "todo",
      toColumn: "in-progress",
      lastAt: new Date(T0 - 20 * 60_000).toISOString(),
      firstAt: new Date(T0 - 20 * 60_000).toISOString(),
      stallCount: 1,
    };
    const decision = await publishWipAdmissionHold(
      store,
      card({ [WIP_ADMISSION_STALL_METADATA_KEY]: parkedByGraph }),
      { fromColumn: "todo", toColumn: "in-progress", heldReason: "downstream-full", poolId: "column:in-progress", occupants: 4, limit: 4 },
      T0,
    );
    const patch = (updateTask.mock.calls[0][1] as { sourceMetadataPatch: Record<string, never> }).sourceMetadataPatch;
    const episode = patch[WIP_ADMISSION_STALL_METADATA_KEY] as { nodeId: string; code: string; firstAt: string; occupants?: number };
    // One episode, one counter: the sweep sharpens the gate but inherits the graph's node and clock.
    expect(episode.nodeId).toBe("parse");
    expect(episode.code).toBe("downstream-full");
    expect(episode.occupants).toBe(4);
    expect(episode.firstAt).toBe(parkedByGraph.firstAt);
    // The publisher returns the recorder's decision.
    expect(decision.accepted).toBe(true);
    expect(decision.auditRowWarranted).toBe(true);
    expect(decision.episode?.nodeId).toBe("parse");
  });

  it("names itself as the author when no graph episode exists to inherit", async () => {
    const { store, updateTask } = makeStore();
    const decision = await publishWipAdmissionHold(
      store,
      card(),
      { fromColumn: "todo", toColumn: "in-progress", heldReason: "downstream-full", poolId: "column:in-progress", occupants: 2, limit: 2 },
      T0,
    );
    const patch = (updateTask.mock.calls[0][1] as { sourceMetadataPatch: Record<string, never> }).sourceMetadataPatch;
    expect((patch[WIP_ADMISSION_STALL_METADATA_KEY] as { nodeId: string }).nodeId).toBe(WIP_ADMISSION_SWEEP_NODE);
    expect(decision.accepted).toBe(true);
    expect(decision.auditRowWarranted).toBe(true);
    expect(decision.episode?.nodeId).toBe(WIP_ADMISSION_SWEEP_NODE);
  });

  it("publishes nothing for an arm outside the closed gate vocabulary", async () => {
    const { store, updateTask } = makeStore();
    const decision = await publishWipAdmissionHold(store, card(), { fromColumn: "todo", toColumn: "in-progress", heldReason: "timer-not-elapsed" }, T0);
    expect(updateTask).not.toHaveBeenCalled();
    expect(decision.accepted).toBe(false);
    expect(decision.auditRowWarranted).toBe(false);
    expect(decision.episode).toBeUndefined();
  });

  it("returns auditRowWarranted: false inside the refresh floor for an unchanged condition", async () => {
    const { store, updateTask } = makeStore();
    // First call: accepted write.
    const first = await publishWipAdmissionHold(
      store,
      card(),
      { fromColumn: "todo", toColumn: "in-progress", heldReason: "downstream-full", poolId: "column:in-progress", occupants: 2, limit: 2 },
      T0,
    );
    expect(first.accepted).toBe(true);
    expect(first.auditRowWarranted).toBe(true);
    // Second call inside the floor: the same condition, no accepted write, no row warranted.
    const second = await publishWipAdmissionHold(
      store,
      card({ [WIP_ADMISSION_STALL_METADATA_KEY]: first.episode }),
      { fromColumn: "todo", toColumn: "in-progress", heldReason: "downstream-full", poolId: "column:in-progress", occupants: 2, limit: 2 },
      T0 + 5 * 60_000, // 5 minutes later — inside the 15-minute floor
    );
    expect(second.accepted).toBe(false);
    expect(second.auditRowWarranted).toBe(false);
    expect(second.episode).toBeUndefined();
  });

  it("emits no audit row for an unmapped heldReason (outside the closed vocabulary)", async () => {
    const recordRunAuditEvent = makeRecordRunAuditEventMock();
    const { store } = makeStore({ recordRunAuditEvent });
    const decision = await publishWipAdmissionHold(
      store,
      card(),
      { fromColumn: "todo", toColumn: "in-progress", heldReason: "reason-someone-adds-tomorrow" },
      T0,
    );
    expect(decision.accepted).toBe(false);
    expect(decision.auditRowWarranted).toBe(false);
    // The publisher returned before recording or emitting.
    expect(recordRunAuditEvent).not.toHaveBeenCalled();
  });

  it("emits exactly one audit row when the episode write is accepted", async () => {
    const recordRunAuditEvent = makeRecordRunAuditEventMock();
    const { store } = makeStore({ recordRunAuditEvent });
    const decision = await publishWipAdmissionHold(
      store,
      card(),
      { fromColumn: "todo", toColumn: "in-progress", heldReason: "downstream-full", poolId: "column:in-progress", occupants: 2, limit: 2 },
      T0,
    );
    expect(decision.auditRowWarranted).toBe(true);
    // emitBoundedRunAudit is fire-and-forget (void), so we need to flush microtasks.
    await vi.waitFor(() => {
      expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
    });
    const event = recordRunAuditEvent.mock.calls[0][0];
    expect(event.mutationType).toBe("task:workflow-run-suspended");
    expect(event.agentId).toBe("scheduler");
    const metadata = event.metadata ?? {};
    expect(metadata.nodeId).toBe(WIP_ADMISSION_SWEEP_NODE);
    expect(metadata.reason).toBe("capacity");
    expect(metadata.stallCode).toBe("downstream-full");
  });

  it("fills capacityHeldBy from the episode when the host-free classifier leaves holders absent", async () => {
    const recordRunAuditEvent = makeRecordRunAuditEventMock();
    const { store } = makeStore({ recordRunAuditEvent });
    const decision = await publishWipAdmissionHold(
      store,
      card(),
      {
        fromColumn: "todo",
        toColumn: "in-progress",
        heldReason: "downstream-full",
        poolId: "column:in-progress",
        occupants: 2,
        limit: 2,
        // The refusal seam named the holders standing in the way; the host-free classifier cannot
        // enumerate them, so the row must quote the ACCEPTED EPISODE's heldBy (precedence rule).
        heldBy: ["agent-lease-1", "agent-lease-2"],
      },
      T0,
    );
    expect(decision.auditRowWarranted).toBe(true);
    expect(decision.episode?.heldBy).toEqual(["agent-lease-1", "agent-lease-2"]);
    await vi.waitFor(() => {
      expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
    });
    const event = recordRunAuditEvent.mock.calls[0][0];
    const metadata = event.metadata ?? {};
    expect(metadata.capacityHeldBy).toEqual(["agent-lease-1", "agent-lease-2"]);
  });

  it("leaves capacityHeldBy ABSENT when neither the classifier nor the episode carries holders", async () => {
    const recordRunAuditEvent = makeRecordRunAuditEventMock();
    const { store } = makeStore({ recordRunAuditEvent });
    const decision = await publishWipAdmissionHold(
      store,
      card(),
      { fromColumn: "todo", toColumn: "in-progress", heldReason: "downstream-full", poolId: "column:in-progress", occupants: 2, limit: 2 },
      T0,
    );
    expect(decision.auditRowWarranted).toBe(true);
    await vi.waitFor(() => {
      expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
    });
    const event = recordRunAuditEvent.mock.calls[0][0];
    const metadata = event.metadata ?? {};
    // "holders not recorded" is stated by ABSENCE, never an empty array.
    expect("capacityHeldBy" in metadata).toBe(false);
  });
});

describe("sweep-arm and release-kind eligibility", () => {
  /*
  FNXC:WipAdmissionPark 2026-11-20-23:38 (RUFU-758):
  The sweep now publishes the refusal its release primitive returned, so the release-refusal codes are held
  reasons too and belong in the same arm-to-gate table as the measured capacity arms. `move-rejected-or-no-slot`
  is asserted as the identity for a CODELESS refusal only -- a premise refusal must never land on it, because
  that gate means a slot was found and the move was refused, which the premise door contradicts (it refuses
  before any slot is requested). The premise family collapses to ONE gate on purpose: the distinguishing detail
  lives in the card's History line and the sweep's held reason, not in nine badge sentences.
  */
  it("maps each measured sweep arm onto a gate and refuses to invent one", () => {
    expect(wipAdmissionParkCodeForHeldReason("downstream-full")).toBe("downstream-full");
    expect(wipAdmissionParkCodeForHeldReason("no-downstream-capacity-column")).toBe("no-downstream-capacity-column");
    expect(wipAdmissionParkCodeForHeldReason("move-rejected-or-no-slot")).toBe("move-rejected-or-no-slot");
    expect(wipAdmissionParkCodeForHeldReason("awaiting-approval")).toBe("awaiting-approval");
    // The readiness probe is parameterized; the gate is one thing.
    expect(wipAdmissionParkCodeForHeldReason("awaiting-planning:seed-prompt")).toBe("awaiting-planning");
    // Released refusals that carry a code reach the same table (RUFU-758), each under its own gate.
    expect(wipAdmissionParkCodeForHeldReason("plan-premise-unavailable")).toBe("plan-premise-unmet");
    expect(wipAdmissionParkCodeForHeldReason("plan-premise-invalid")).toBe("plan-premise-unmet");
    expect(wipAdmissionParkCodeForHeldReason("unplanned-for-execution")).toBe("awaiting-planning");
    expect(wipAdmissionParkCodeForHeldReason("capacity-exhausted-or-no-slot")).toBe("move-rejected-or-no-slot");
    expect(wipAdmissionParkCodeForHeldReason("timer-not-elapsed")).toBeUndefined();
    expect(wipAdmissionParkCodeForHeldReason("manual-only")).toBeUndefined();
    expect(wipAdmissionParkCodeForHeldReason("reason-someone-adds-tomorrow")).toBeUndefined();
  });

  it("reads the hold release kind from the IR and treats only manual/event releases as human-owned", () => {
    const ir = (release: string) => ({
      version: "v2",
      columns: [{ id: "todo", traits: [{ trait: "hold", config: { release } }] }],
    }) as unknown as WorkflowIr;
    expect(holdReleaseKind(ir("capacity"), "todo")).toBe("capacity");
    expect(holdReleaseKind(ir("manual"), "todo")).toBe("manual");
    expect(holdReleaseKind(undefined, "todo")).toBeUndefined();
    expect(holdReleaseKind(ir("manual"), "review")).toBeUndefined();

    expect(isHumanOrEventRelease("manual")).toBe(true);
    expect(isHumanOrEventRelease("external-event")).toBe(true);
    expect(isHumanOrEventRelease("capacity")).toBe(false);
    expect(isHumanOrEventRelease("timer")).toBe(false);
    expect(isHumanOrEventRelease(undefined)).toBe(false);
  });

  it("derives one signature for one crossing no matter which writer measured what", () => {
    // The graph never sees a pool; the sweep always does. Both must name the same wait.
    const fromGraph = wipAdmissionSignatureFrom({ code: "scheduler-seam", nodeId: "parse", fromColumn: "todo", toColumn: "in-progress" });
    const fromSweep = wipAdmissionSignatureFrom({
      code: "downstream-full", nodeId: WIP_ADMISSION_SWEEP_NODE, fromColumn: "todo", toColumn: "in-progress",
      poolId: "column:in-progress", occupants: 4, limit: 4,
    });
    expect(fromSweep).toBe(fromGraph);
    // A different destination is a different wait.
    expect(wipAdmissionSignatureFrom({ code: "scheduler-seam", nodeId: "parse", fromColumn: "todo", toColumn: "review" })).not.toBe(fromGraph);
  });
});

/*
FNXC:WipAdmissionParkCooldown 2026-11-19-21:15 (RUFU-558):
The release-sweep cadence rule, pinned at the predicate level so the ONE-wide allowlist cannot widen by
accident. The integration file (`hold-release-capacity-cooldown.test.ts`) proves the loop is bounded; this
matrix proves WHICH held reasons may be paced, and every row below is a card that must still be evaluated the
same pass. The rows that matter most are `downstream-full` (its lane sample is free and live, so pacing it
would delay a release that is ready now by a full refresh floor) and the readiness gates, whose freeze was the
RUFU-393 code-review P0.

FNXC:WipAdmissionParkCooldown 2026-11-22-05:18 (RUFU-558):
The predicate takes BOTH axes on purpose, and the matrix is the proof that neither can be dropped. The reason
axis decides the class; the row's own episode decides the moment. The `awaiting-planning:*` rows are written in
the FORM the sweep actually reports them (suffixed with the readiness reason), because that suffix is what an
exact-match allowlist tests against - a row spelling only the bare code would pass while the real reason
string slipped past.
*/
describe("wipAdmissionReleaseAttemptIsCooling", () => {
  /** One floor of rest, in the same units the episode's instants are stored in. */
  const FLOOR = WIP_ADMISSION_STALL_REFRESH_FLOOR_MS;
  const iso = (ms: number) => new Date(ms).toISOString();
  const episode = (over: Record<string, unknown> = {}) => ({
    code: "move-rejected-or-no-slot",
    signature: "capacity|todo->in-progress",
    nodeId: WIP_ADMISSION_SWEEP_NODE,
    fromColumn: "todo",
    toColumn: "in-progress",
    firstAt: iso(T0),
    lastAt: iso(T0),
    stallCount: 2,
    poolId: "column:in-progress",
    occupants: 0,
    limit: 4,
    ...over,
  });
  /** The row the sweep already listed: cadence must cost no extra read, so the marker rides the row. */
  const row = (over: Record<string, unknown> = {}, column = "todo") => ({
    id: "RUFU-558",
    column,
    sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode(over) },
  });
  const cooling = (
    task: { id: string; column: string; sourceMetadata: Record<string, unknown> },
    reason: string | undefined,
    now: number,
  ) => wipAdmissionReleaseAttemptIsCooling(task, reason, now);

  it("paces the refusal the sweep itself authored, for exactly one floor", () => {
    expect(cooling(row(), "move-rejected-or-no-slot", T0 + 15_000)).toBe(true);
    expect(cooling(row(), "move-rejected-or-no-slot", T0 + FLOOR - 1)).toBe(true);
    // At the floor the refusal is stale and the expensive leg runs again: a bound, never a lock.
    expect(cooling(row(), "move-rejected-or-no-slot", T0 + FLOOR)).toBe(false);
    expect(cooling(row(), "move-rejected-or-no-slot", T0 + FLOOR * 4)).toBe(false);
  });

  it("engages on a card whose episode label was sharpened upward, which a code-keyed bound never could", () => {
    // `moreSpecificWipAdmissionGate` keeps this label forever. Keying the bound on it answers "not cooling"
    // for these cards permanently - the inertness this correction removes - so both rank-4 labels must pace.
    for (const code of ["downstream-full", "column-capacity"]) {
      expect(cooling(row({ code }), "move-rejected-or-no-slot", T0 + 15_000)).toBe(true);
    }
  });

  it("never paces a refusal that has a cheap live re-check, however fresh the marker", () => {
    for (const reason of [
      "downstream-full",
      "column-capacity",
      "scheduler-seam",
      "capacity-rejection-without-facts",
      "no-downstream-capacity-column",
      "no-release-target",
      "deps-unsatisfied",
      "timer-not-elapsed",
    ]) {
      expect(cooling(row(), reason, T0 + 1_000)).toBe(false);
    }
  });

  it("never paces a readiness park, in the shape the sweep really reports it (RUFU-393 P0)", () => {
    // A card whose remaining work is in the refused column must keep being evaluated, or it is never planned.
    for (const reason of [
      "awaiting-approval",
      "awaiting-planning",
      "awaiting-planning:seed-prompt",
      "awaiting-planning:plan-review-pending",
      "awaiting-planning:needs-replan",
    ]) {
      expect(cooling(row(), reason, T0 + 1_000)).toBe(false);
      expect(cooling(row(), reason, T0 + FLOOR * 8)).toBe(false);
    }
    // Rule 2 reaches the label too: an episode naming an in-lane-remedy gate is never paced, whatever the
    // sweep's current reason says. That is the guard a future widening of the allowlist cannot step over.
    for (const code of ["awaiting-planning", "awaiting-approval"] as const) {
      expect(wipAdmissionGateHasInLaneRemedy(code)).toBe(true);
      expect(cooling(row({ code }), "move-rejected-or-no-slot", T0 + 1_000)).toBe(false);
    }
  });

  it("treats an unknown or newly added held reason as NOT paceable (positive list, not a negation)", () => {
    expect(cooling(row(), "plan-premise-unmet", T0 + 1_000)).toBe(false);
    expect(cooling(row(), "some-future-refusal", T0 + 1_000)).toBe(false);
    expect(cooling(row(), "", T0 + 1_000)).toBe(false);
  });

  it("paces nothing it cannot read: no reason, no marker, another column, or an unusable instant", () => {
    // A fresh card, or the first pass after an engine restart: the reason map is process-local.
    expect(cooling(row(), undefined, T0 + 15_000)).toBe(false);
    // No marker at all - e.g. cleared at the move seam by `clearWipAdmissionStallPatch`.
    expect(cooling({ id: "RUFU-558", column: "todo", sourceMetadata: {} }, "move-rejected-or-no-slot", T0 + 15_000)).toBe(false);
    // The marker names the column the card was refused IN; this card moved on.
    expect(cooling(row({}, "in-progress"), "move-rejected-or-no-slot", T0 + 15_000)).toBe(false);
    // A legacy or hand-edited marker with no instants is not a marker, and an unparsable stamp is not a clock.
    expect(cooling(row({ lastAt: undefined }), "move-rejected-or-no-slot", T0 + 15_000)).toBe(false);
    expect(cooling(row({ lastAt: "not-a-date" }), "move-rejected-or-no-slot", T0 + 15_000)).toBe(false);
  });

  it("classifies a held reason as paceable only when it genuinely has no cheap re-check", () => {
    expect(wipAdmissionHoldHasNoCheapRecheck("move-rejected-or-no-slot")).toBe(true);
    expect(wipAdmissionHoldHasNoCheapRecheck("downstream-full")).toBe(false);
    expect(wipAdmissionHoldHasNoCheapRecheck("awaiting-planning:seed-prompt")).toBe(false);
  });
});


describe("clearWipAdmissionPark", () => {
  it("clears the marker key only, and never names a column", async () => {
    const { store, updateTask } = makeStore();
    await clearWipAdmissionPark(store, "RUFU-393");
    const patch = updateTask.mock.calls[0][1] as { sourceMetadataPatch: Record<string, unknown> };
    expect(patch.sourceMetadataPatch).toEqual({ [WIP_ADMISSION_STALL_METADATA_KEY]: null });
  });

  it("swallows a clear failure so a marker that outlives its meaning cannot fail the move", async () => {
    const { store } = makeStore({ updateTask: vi.fn(async () => { throw new Error("store down"); }) } as unknown as Partial<TaskStore>);
    
    await expect(clearWipAdmissionPark(store, "RUFU-393")).resolves.toBeUndefined();
  });
});

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
The held reason is the one string the release sweep already builds with the readiness arm inside it
(`awaiting-planning:${readiness.reason}`), and the publish site parses it rather than carrying a second
channel that could disagree. These cases pin the parse, because both failure directions are real: a parse that
accepts any suffix puts a token no surface has copy for onto the card face, and a parse that drops the known
arms puts the card back into the silence this task removes.
*/
describe("wipAdmissionReadinessReasonFromHeldReason", () => {
  it("reads every arm the readiness probe can report", () => {
    for (const arm of TASK_WIP_ADMISSION_READINESS_REASONS) {
      if (arm === "approval-gate") continue;
      expect(wipAdmissionReadinessReasonFromHeldReason(`awaiting-planning:${arm}`)).toBe(arm);
    }
  });

  it("reads the release-readiness approval arm off the bare held reason", () => {
    expect(wipAdmissionReadinessReasonFromHeldReason("awaiting-approval")).toBe("approval-gate");
  });

  it("degrades an arm outside the closed vocabulary to no arm, never to a guess", () => {
    expect(wipAdmissionReadinessReasonFromHeldReason("awaiting-planning:definitely-not-an-arm")).toBeNull();
    expect(wipAdmissionReadinessReasonFromHeldReason("awaiting-planning")).toBeNull();
    expect(wipAdmissionReadinessReasonFromHeldReason("awaiting-planning:")).toBeNull();
  });

  it("reports no arm for a refusal that is not a readiness refusal", () => {
    expect(wipAdmissionReadinessReasonFromHeldReason("downstream-full")).toBeNull();
    expect(wipAdmissionReadinessReasonFromHeldReason("move-rejected-or-no-slot")).toBeNull();
    expect(wipAdmissionReadinessReasonFromHeldReason("plan-premise-stale")).toBeNull();
    expect(wipAdmissionReadinessReasonFromHeldReason("reservation-gate-refused:file-scope-lease")).toBeNull();
  });

  it("carries the arm from a published sweep verdict all the way onto the episode", async () => {
    const { store, updateTask } = makeStore();
    await publishWipAdmissionHold(
      store,
      card(),
      { fromColumn: "todo", toColumn: "in-progress", heldReason: "awaiting-planning:plan-review-pending" },
      T0,
    );
    const patch = updateTask.mock.calls[0][1] as { sourceMetadataPatch: Record<string, unknown> };
    const episode = patch.sourceMetadataPatch[WIP_ADMISSION_STALL_METADATA_KEY] as TaskWipAdmissionStallEpisode;
    expect(episode.code).toBe("awaiting-planning");
    expect(episode.readinessReason).toBe("plan-review-pending");
    // The sweep publishes no pool sample for a refusal it never measured against a pool.
    expect(episode.occupants).toBeUndefined();
  });

  it("classifies exactly the two readiness gates as the readiness class", () => {
    expect(wipAdmissionGateIsReadinessClass("awaiting-planning")).toBe(true);
    expect(wipAdmissionGateIsReadinessClass("awaiting-approval")).toBe(true);
    // Every other gate keeps the capacity sentence with its pool sample; readiness copy would drop numbers
    // an operator genuinely needs in order to relieve the wait.
    for (const code of ["scheduler-seam", "column-capacity", "downstream-full", "move-rejected-or-no-slot",
      "no-downstream-capacity-column", "plan-premise-unmet", "reservation-gate-refused",
      "capacity-rejection-without-facts"] as const) {
      expect(wipAdmissionGateIsReadinessClass(code)).toBe(false);
    }
  });
});

/*
FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130):
Unit coverage for the narration seam. The classification table must agree with the park-code authority (no
narrated reason maps, no episode reason fails to map), the predicate must delegate to that authority FIRST
so parameterized readiness/reservation reasons never double-announce, and the announce function must write
through the once-seam with the reused window, a bounded sanitized token, the logEntry fallback, and a
swallowed failure — authors NO episode and NO lifecycle write.
*/
describe("holdReleaseArmNeedsNarration (RUFU-1130)", () => {
  it("classifies mapped literals as episode arms", () => {
    for (const reason of ["downstream-full", "no-downstream-capacity-column", "move-rejected-or-no-slot",
      "awaiting-approval", "unplanned-for-execution", "plan-premise-stale", "source-changed",
      "capacity-exhausted-or-no-slot", "reservation-gate-refused"]) {
      expect(HOLD_RELEASE_ARM_TRACING[reason], `missing classification: ${reason}`).toBe("episode");
      expect(holdReleaseArmNeedsNarration(reason), `mapped arm must not narrate: ${reason}`).toBe(false);
    }
  });

  it("classifies parameterized reasons through the prefix authority, never through the literal table", () => {
    // A literal-only lookup would misread both of these as unknown-and-narrated.
    expect(holdReleaseArmNeedsNarration("awaiting-planning:probe-x")).toBe(false);
    expect(holdReleaseArmNeedsNarration("awaiting-planning:seed-prompt")).toBe(false);
    expect(holdReleaseArmNeedsNarration("reservation-gate-refused:file-scope")).toBe(false);
  });

  it("keeps the documented ordinary waits quiet", () => {
    for (const reason of ["manual-only", "external-event-only", "timer-not-elapsed", "deps-unsatisfied", "sweep-budget-exhausted"]) {
      expect(HOLD_RELEASE_ARM_TRACING[reason], `missing classification: ${reason}`).toBe("ordinary-wait");
      expect(holdReleaseArmNeedsNarration(reason), `ordinary wait must not narrate: ${reason}`).toBe(false);
    }
  });

  it("narrates the two structural arms and defaults unknown reasons to narrated", () => {
    expect(HOLD_RELEASE_ARM_TRACING["no-release-target"]).toBe("narrated");
    expect(HOLD_RELEASE_ARM_TRACING["release-config-unrecognized"]).toBe("narrated");
    expect(holdReleaseArmNeedsNarration("no-release-target")).toBe(true);
    expect(holdReleaseArmNeedsNarration("release-config-unrecognized")).toBe(true);
    // A new arm nobody classified defaults to leaving a trace, never to silence.
    expect(holdReleaseArmNeedsNarration("brand-new-arm")).toBe(true);
  });

  it("never classifies a narrated reason as a mapped gate", () => {
    for (const [reason, classification] of Object.entries(HOLD_RELEASE_ARM_TRACING)) {
      if (classification === "narrated") {
        expect(wipAdmissionParkCodeForHeldReason(reason), `narrated reason must stay unmapped: ${reason}`).toBeUndefined();
      }
    }
  });
});

describe("announceHoldNotReleased (RUFU-1130)", () => {
  it("writes through the once-seam with the no-episode dedupe key and the reused window", async () => {
    const { store, logEntryOnce, updateTask } = makeStore();
    await announceHoldNotReleased(
      store,
      { id: "RUFU-393" },
      { reason: "release-config-unrecognized", fromColumn: "todo", releaseKind: "on-thursday" },
      T0,
    );
    expect(logEntryOnce).toHaveBeenCalledTimes(1);
    const [taskId, input] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string; dedupeKey: string; windowMs: number }];
    expect(taskId).toBe("RUFU-393");
    expect(input.dedupeKey).toBe("hold-release-no-episode:release-config-unrecognized:todo->none");
    expect(input.windowMs).toBe(WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS);
    expect(input.action.startsWith("[hold-release] Not released")).toBe(true);
    expect(input.action).toContain("on-thursday");
    expect(input.action).toContain("No capacity limit is involved");
    // The narration authors no episode and no lifecycle write.
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("carries the resolved target into the dedupe key when one is known", async () => {
    const { store, logEntryOnce } = makeStore();
    await announceHoldNotReleased(
      store,
      { id: "RUFU-393" },
      { reason: "no-release-target", fromColumn: "hold", toColumn: "in-progress" },
      T0,
    );
    const [, input] = logEntryOnce.mock.calls[0] as unknown as [string, { dedupeKey: string }];
    expect(input!.dedupeKey).toBe("hold-release-no-episode:no-release-target:hold->in-progress");
  });

  it("names the missing release target in its own sentence, never a capacity phrase", async () => {
    const { store, logEntryOnce } = makeStore();
    await announceHoldNotReleased(store, { id: "RUFU-393" }, { reason: "no-release-target", fromColumn: "todo" }, T0);
    const [, input] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string }];
    expect(input!.action).toContain("no release target column could be resolved");
    // The sentence never borrows a capacity label or quotes occupancy numbers (the wrong-knob rule).
    expect(input!.action).not.toContain("wip-admission-throttled");
    expect(input!.action).not.toContain("plan-admission-throttled");
    expect(input!.action).not.toMatch(/\d+\s*(of|\/)\s*\d+/);
  });

  it("bounds and sanitizes the offending release token", async () => {
    // Control characters are stripped, whitespace collapsed.
    const { store, logEntryOnce } = makeStore();
    await announceHoldNotReleased(
      store,
      { id: "RUFU-393" },
      { reason: "release-config-unrecognized", fromColumn: "todo", releaseKind: "a\u0000b\tc   d  \ne" },
      T0,
    );
    const [, first] = logEntryOnce.mock.calls[0] as unknown as [string, { action: string }];
    expect(first!.action).toContain("abc d e");
    expect(first!.action).not.toContain("\u0000");
    expect(first!.action).not.toContain("\t");
    // The token is capped at 40 characters: the quoted token in the sentence is the bounded decoration.
    const { store: longStore, logEntryOnce: longOnce } = makeStore();
    await announceHoldNotReleased(
      longStore,
      { id: "RUFU-393" },
      { reason: "release-config-unrecognized", fromColumn: "todo", releaseKind: "x".repeat(100) },
      T0,
    );
    const [, second] = longOnce.mock.calls[0] as unknown as [string, { action: string }];
    const quoted = /the hold column's release kind "([^"]*)"/.exec(second!.action);
    expect(quoted, "the sentence must quote exactly one bounded token").not.toBeNull();
    expect(quoted![1]).toHaveLength(40);
    expect(second!.action).not.toContain("x".repeat(41));
  });

  it("falls back to logEntry with a positional string when the store lacks logEntryOnce", async () => {
    const { store, logEntry } = makeStore({ logEntryOnce: undefined } as unknown as Partial<TaskStore>);
    await announceHoldNotReleased(store, { id: "RUFU-393" }, { reason: "release-config-unrecognized", fromColumn: "todo" }, T0);
    expect(logEntry).toHaveBeenCalledTimes(1);
    const [taskId, action] = logEntry.mock.calls[0] as unknown as [string, string];
    expect(taskId).toBe("RUFU-393");
    expect(action.startsWith("[hold-release] Not released")).toBe(true);
  });

  it("swallows every store failure so a refusal never becomes a lifecycle dependency", async () => {
    const { store } = makeStore({ logEntryOnce: vi.fn(async () => { throw new Error("log sink down"); }) } as unknown as Partial<TaskStore>);
    await expect(announceHoldNotReleased(store, { id: "RUFU-393" }, { reason: "no-release-target", fromColumn: "todo" }, T0))
      .resolves.toBeUndefined();
    const { store: rejecting } = makeStore({ logEntryOnce: vi.fn(async () => { throw new Error("rejected"); }) } as unknown as Partial<TaskStore>);
    await expect(announceHoldNotReleased(rejecting, { id: "RUFU-393" }, { reason: "no-release-target", fromColumn: "todo" }, T0))
      .resolves.toBeUndefined();
    // A store with no log seam at all still resolves.
    await expect(announceHoldNotReleased({} as TaskStore, { id: "RUFU-393" }, { reason: "no-release-target", fromColumn: "todo" }, T0))
      .resolves.toBeUndefined();
  });
});
