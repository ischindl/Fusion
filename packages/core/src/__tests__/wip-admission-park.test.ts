import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Task } from "../types.js";
import {
  WIP_ADMISSION_POOL_EXHAUSTION_CODES,
  WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS,
  WIP_ADMISSION_STALL_REFRESH_FLOOR_MS,
  clearWipAdmissionStallPatch,
  formatWipAdmissionStallWait,
  wipAdmissionCountsAreOwn,
  readWipAdmissionStallEpisode,
  wipAdmissionParkSignature,
  wipAdmissionPoolClaimProven,
  wipAdmissionCountsDisproveFullness,
  wipAdmissionStallAgeMs,
  wipAdmissionStallWrite,
  type WipAdmissionStallObservation,
} from "../tasks/wip-admission-park.js";
import {
  WIP_ADMISSION_READINESS_UNRECORDED_STALL_REASON,
  WIP_ADMISSION_STALL_SENTENCES,
  deriveTaskStallReason,
  type TaskStallReasonContext,
} from "../tasks/task-stall-reason.js";
import { WIP_ADMISSION_STALL_METADATA_KEY, type TaskWipAdmissionStallCode } from "../types.js";

/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
The row-flood contract for the execution lane's twin of RUFU-273. The measured storm was 16 536 audit rows
for ONE card refused at the same boundary for 2 d 19 h, so these tests pin the two properties that make the
episode a bound rather than a second counter: an unchanged wait inside the refresh floor writes NOTHING, and
an unchanged wait across the floor refreshes in place without moving `firstAt`. The rest pin what the
identity deliberately excludes — the refusing gate and the raw occupant count — because those are precisely
the fields that fluctuate while the same wait continues.
*/

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-11-01T12:00:00.000Z");

function observation(overrides: Partial<WipAdmissionStallObservation> = {}): WipAdmissionStallObservation {
  return {
    code: "scheduler-seam",
    signature: wipAdmissionParkSignature({ reason: "capacity", fromColumn: "todo", toColumn: "in-progress" }),
    nodeId: "parse",
    fromColumn: "todo",
    toColumn: "in-progress",
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-393",
    projectId: "p1",
    title: "wip admission fixture",
    description: "",
    status: null,
    column: "todo",
    paused: false,
    priority: "normal",
    createdAt: new Date(NOW - HOUR).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    steps: [],
    currentStep: 0,
    log: [],
    ...overrides,
  } as unknown as Task;
}

function ctx(overrides: Partial<TaskStallReasonContext> = {}): TaskStallReasonContext {
  return { now: NOW, ...overrides };
}

function episodeAgedAgo(ms: number, code = "scheduler-seam") {
  const at = new Date(NOW - ms).toISOString();
  return { code, signature: "sig", nodeId: "parse", fromColumn: "todo", toColumn: "in-progress", lastAt: at, firstAt: at, stallCount: 3 };
}

describe("wipAdmissionStallWrite", () => {
  it("records a genuinely different wait immediately, restarting the clock", () => {
    const t0 = Date.parse("2026-11-01T00:00:00.000Z");
    const first = wipAdmissionStallWrite(undefined, observation(), t0)!;
    expect(first.stallCount).toBe(1);
    expect(first.firstAt).toBe(new Date(t0).toISOString());

    // A different boundary is a different wait, so it may not be swallowed by the same-signature floor.
    const other = wipAdmissionStallWrite(first, observation({
      signature: wipAdmissionParkSignature({ reason: "capacity", fromColumn: "todo", toColumn: "review" }),
    }), t0 + 1_000)!;
    expect(other.signature).not.toBe(first.signature);
    expect(other.stallCount).toBe(1);
    expect(other.firstAt).toBe(new Date(t0 + 1_000).toISOString());
  });

  it("writes nothing for an unchanged wait inside the refresh floor", () => {
    const t0 = Date.parse("2026-11-01T00:00:00.000Z");
    const first = wipAdmissionStallWrite(undefined, observation(), t0)!;
    expect(wipAdmissionStallWrite(first, observation(), t0 + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS - 1_000)).toBeUndefined();
  });

  it("refreshes in place past the floor, preserving firstAt and counting the repeat", () => {
    const t0 = Date.parse("2026-11-01T00:00:00.000Z");
    const first = wipAdmissionStallWrite(undefined, observation(), t0)!;
    const later = t0 + 40 * WIP_ADMISSION_STALL_REFRESH_FLOOR_MS;
    const refreshed = wipAdmissionStallWrite(first, observation(), later)!;
    expect(refreshed.firstAt).toBe(first.firstAt);
    expect(refreshed.lastAt).toBe(new Date(later).toISOString());
    expect(refreshed.stallCount).toBe(2);
  });

  it("keeps one identity across a whole measured wait so age survives the refresh cycle", () => {
    const t0 = Date.parse("2026-10-18T00:00:00.000Z");
    let episode = wipAdmissionStallWrite(undefined, observation(), t0)!;
    // 2 d 19 h of polls at the refresh cadence: one episode, one clock, ~183 records — not 16 536 rows.
    let writes = 1;
    const end = t0 + 2 * 24 * HOUR + 19 * HOUR;
    for (let at = t0 + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS; at < end; at += 60_000) {
      const next = wipAdmissionStallWrite(episode, observation(), at);
      if (next) {
        writes += 1;
        episode = next;
      }
    }
    // One record per refresh floor, not one per poll: 67 h at a 15-minute bound is a few hundred rows,
    // where the pre-fix engine wrote one audit row per dispatch for the same wait (16 536 rows observed).
    expect(writes).toBeLessThanOrEqual(300);
    expect(16_536 / writes).toBeGreaterThan(50);
    expect(episode.firstAt).toBe(new Date(t0).toISOString());
    expect(wipAdmissionStallAgeMs(episode, end)).toBe(end - t0);
  });

  it("sharpens the gate on a same-identity refresh but never dulls it", () => {
    const t0 = Date.parse("2026-11-01T00:00:00.000Z");
    const seam = wipAdmissionStallWrite(undefined, observation(), t0)!;
    const later = t0 + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS;

    // The sweep measured the pool: the lazy `scheduler-seam` label must give way to the named arm.
    const sharpened = wipAdmissionStallWrite(seam, observation({ code: "column-capacity", occupants: 4, limit: 4 }), later)!;
    expect(sharpened.code).toBe("column-capacity");
    expect(sharpened.occupants).toBe(4);
    expect(sharpened.firstAt).toBe(seam.firstAt);

    // A later lazy reading may not erase the measurement it came on top of.
    const dulled = wipAdmissionStallWrite(sharpened, observation(), later + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS)!;
    expect(dulled.code).toBe("column-capacity");
  });

  it("keeps the identity the crossing alone, so refining the observation cannot restart the age", () => {
    const crossing = wipAdmissionParkSignature({ reason: "capacity", fromColumn: "todo", toColumn: "in-progress" });
    // A different boundary is a different wait and must not collapse into this one.
    expect(wipAdmissionParkSignature({ reason: "capacity", fromColumn: "todo", toColumn: "review" })).not.toBe(crossing);
    // Two parts is the whole claim: nothing an observer can disagree about is in here.
    expect(crossing.split("|")).toHaveLength(2);
  });

  it("preserves the age when the measured sweep verdict arrives on the graph's parked episode", () => {
    const t0 = Date.parse("2026-11-01T00:00:00.000Z");
    const graphSignature = wipAdmissionParkSignature({ reason: "capacity", fromColumn: "todo", toColumn: "in-progress" });
    const parked = wipAdmissionStallWrite(undefined, observation({ signature: graphSignature }), t0)!;
    const later = t0 + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS;
    // This is the regression RUFU-393's own engine test caught: pool facts entering the identity made the
    // sweep's first measurement split one two-day wait into a fresh episode.
    const sharpened = wipAdmissionStallWrite(parked, observation({
      signature: graphSignature,
      code: "column-capacity",
      poolId: "column:in-progress",
      occupants: 4,
      limit: 4,
    }), later)!;
    expect(sharpened.firstAt).toBe(parked.firstAt);
    expect(sharpened.stallCount).toBe(2);
    expect(sharpened.code).toBe("column-capacity");
    expect(sharpened.occupants).toBe(4);
  });
});

/*
FNXC:CapacityGateFacts 2026-11-02-23:20 (RUFU-372 second revision):
The holder forensics ride the SAME accepted episode write as the counts, so three surfaces (audit row,
History line, card-face notice) quote one measurement instead of the three reads that disagreed during
the incident. Two properties are worth pinning because they are the easy ones to lose in a later refactor:
an UNRECORDED holder set stays absent (never an empty list, which claims an empty pool), and a malformed
holder field degrades only itself — dropping the whole episode would erase the wait the card sits in.
*/
describe("wipAdmissionStallWrite — holder forensics", () => {
  it("carries holder ids and the oldest hold onto the episode", () => {
    const written = wipAdmissionStallWrite(
      undefined,
      observation({ poolId: "in-progress", occupants: 2, limit: 2, heldBy: ["RUFU-H1", "RUFU-H2"], oldestHolderAgeMs: 2 * HOUR }),
      NOW,
    )!;
    expect(written.heldBy).toEqual(["RUFU-H1", "RUFU-H2"]);
    expect(written.oldestHolderAgeMs).toBe(2 * HOUR);
  });

  it("keeps an unrecorded holder set absent rather than writing an empty list", () => {
    const written = wipAdmissionStallWrite(undefined, observation({ poolId: "in-progress", occupants: 2, limit: 2 }), NOW)!;
    // An empty list would claim "we looked and the pool was empty"; absence claims "nobody recorded it".
    // The card face renders those as two different sentences, so the stored shape must keep them apart.
    expect("heldBy" in written).toBe(false);
    expect("oldestHolderAgeMs" in written).toBe(false);
  });

  it("preserves a genuinely empty holder list as empty", () => {
    const written = wipAdmissionStallWrite(undefined, observation({ heldBy: [] }), NOW)!;
    expect(written.heldBy).toEqual([]);
  });

  it("caps the stored holder ids so one wide pool cannot bloat every board payload", () => {
    const many = Array.from({ length: 60 }, (_unused, index) => `TASK-${index}`);
    const written = wipAdmissionStallWrite(undefined, observation({ heldBy: many }), NOW)!;
    expect(written.heldBy!.length).toBeLessThanOrEqual(20);
    expect(written.heldBy![0]).toBe("TASK-0");
  });

  it("degrades a malformed holder field without losing the episode it belongs to", () => {
    const dirty = ["OK-1", 42, "  "] as unknown as string[];
    const written = wipAdmissionStallWrite(undefined, observation({ heldBy: dirty, oldestHolderAgeMs: -5 }), NOW)!;
    const read = readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: written })!;
    expect(read).toBeDefined();
    expect(read.heldBy).toEqual(["OK-1"]);
    expect("oldestHolderAgeMs" in read).toBe(false);
  });
});

describe("readWipAdmissionStallEpisode", () => {
  it("degrades a malformed or hand-edited value to silence rather than throwing", () => {
    const valid = wipAdmissionStallWrite(undefined, observation(), Date.parse("2026-11-01T00:00:00.000Z"))!;
    expect(readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: valid })).toBeDefined();
    expect(readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: { ...valid, code: "made-up" } })).toBeUndefined();
    expect(readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: { ...valid, firstAt: "not-a-date" } })).toBeUndefined();
    expect(readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: "yes" })).toBeUndefined();
    expect(readWipAdmissionStallEpisode(undefined)).toBeUndefined();
  });

  it("clears through a single-key patch so a whole-field wipe cannot happen by accident", () => {
    const patch = clearWipAdmissionStallPatch();
    expect(patch).toEqual({ [WIP_ADMISSION_STALL_METADATA_KEY]: null });
    expect(Object.keys(patch)).toHaveLength(1);
  });

  /*
  FNXC:WipAdmissionHeldReason 2026-11-20-23:05 (RUFU-758):
  `WIP_ADMISSION_STALL_CODES` is the one gate table the compiler does NOT check: the specificity and sentence
  tables are `Record<TaskWipAdmissionStallCode, …>` and so fail a typecheck when the union grows, while this
  one is a plain array. Deleting an entry from it leaves every build green and silently degrades each stored
  episode carrying that code to NO EPISODE — the card loses its badge, its History line and its bounded record
  at once. So membership is asserted here for every gate the union admits, which is the only seam that turns
  "someone edited a literal array" into a red test.
  */
  it("reads an episode for every gate the union admits, so no stored code degrades to silence", () => {
    const gates: TaskWipAdmissionStallCode[] = [
      "scheduler-seam",
      "column-capacity",
      "capacity-rejection-without-facts",
      "downstream-full",
      "move-rejected-or-no-slot",
      "no-downstream-capacity-column",
      "awaiting-planning",
      "awaiting-approval",
      "plan-premise-unmet",
    ];
    const valid = wipAdmissionStallWrite(undefined, observation(), Date.parse("2026-11-01T00:00:00.000Z"))!;
    for (const code of gates) {
      expect(readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: { ...valid, code } })?.code).toBe(code);
    }
    // Every gate also carries a sentence: the table is keyed by the union, so this cannot drift silently.
    for (const code of gates) {
      expect(WIP_ADMISSION_STALL_SENTENCES[code]).toBeTruthy();
    }
  });
});

/*
FNXC:WipAdmissionHeldReason 2026-11-20-23:05 (RUFU-758):
The rank the new gate was given is a decision with two failure modes, and both are one-sided, so both need a
check. `wipAdmissionSignatureFrom` passes the constant reason "capacity", so a plan-premise refusal and a
capacity refusal at one boundary share ONE signature, and a same-signature refresh keeps whichever code ranks
higher. Ranked above the capacity gates, a plan problem would keep advertising itself after the plan had been
fixed and the column had genuinely filled; ranked below, one earlier `downstream-full` would mask a real
premise refusal forever. Parity makes the most recent refusal win, which is honest in both directions.
*/
describe("plan-premise gate rank — parity keeps the most recent refusal winning", () => {
  const t0 = Date.parse("2026-11-01T00:00:00.000Z");
  const next = t0 + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS;

  it("lets a plan refusal replace a capacity gate the pool no longer explains", () => {
    const full = wipAdmissionStallWrite(undefined, observation({ code: "downstream-full", occupants: 4, limit: 4 }), t0)!;
    const premise = wipAdmissionStallWrite(full, observation({ code: "plan-premise-unmet" }), next)!;
    expect(premise.code).toBe("plan-premise-unmet");
    expect(premise.firstAt).toBe(full.firstAt);
  });

  it("lets a capacity measurement replace a plan refusal once the plan is fixed", () => {
    const premise = wipAdmissionStallWrite(undefined, observation({ code: "plan-premise-unmet" }), t0)!;
    const full = wipAdmissionStallWrite(premise, observation({ code: "column-capacity", occupants: 3, limit: 3 }), next)!;
    expect(full.code).toBe("column-capacity");
    expect(full.firstAt).toBe(premise.firstAt);
  });

  it("still sharpens a lazy seam reading under a plan refusal, so the premise gate outranks no measurement", () => {
    const premise = wipAdmissionStallWrite(undefined, observation({ code: "plan-premise-unmet" }), t0)!;
    const dulled = wipAdmissionStallWrite(premise, observation(), next)!;
    expect(dulled.code).toBe("plan-premise-unmet");
  });
});

describe("deriveTaskStallReason — wip-admission-throttled", () => {
  it("stays silent below the escalation floor so an ordinary wait reports nothing", async () => {
    const task = makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episodeAgedAgo(WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS - 60_000) } });
    const stall = await deriveTaskStallReason(task, ctx());
    expect(stall?.code).not.toBe("wip-admission-throttled");
  });

  it("names the wait once it outlives the floor, carrying the elapsed age", async () => {
    const task = makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episodeAgedAgo(24 * HOUR + 12 * 60_000) } });
    const stall = await deriveTaskStallReason(task, ctx());
    expect(stall?.code).toBe("wip-admission-throttled");
    expect(stall?.waitedMs).toBe(24 * HOUR + 12 * 60_000);
    expect(stall?.reason).toContain("work-in-progress");
  });

  /*
  FNXC:CapacityGateFacts 2026-11-02-23:25 (RUFU-372 second revision):
  The stall row is the ONLY route by which the gate facts reach the dashboard — no board surface can read
  run-audit — so what the episode stores has to survive the derivation unchanged, including the two
  absences that carry meaning (`capacityPoolId: null` = no pool consulted, missing `capacityHeldBy` =
  holders never recorded).
  */
  it("surfaces the gate facts the episode recorded, so the card face can answer without a database query", async () => {
    const episode = {
      ...episodeAgedAgo(24 * HOUR),
      poolId: "in-progress",
      occupants: 2,
      limit: 2,
      heldBy: ["RUFU-H1", "RUFU-H2"],
      oldestHolderAgeMs: 3 * HOUR,
    };
    const stall = await deriveTaskStallReason(makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }), ctx());
    expect(stall?.capacityPoolId).toBe("in-progress");
    expect(stall?.capacityOccupants).toBe(2);
    expect(stall?.capacityLimit).toBe(2);
    expect(stall?.capacityHeldBy).toEqual(["RUFU-H1", "RUFU-H2"]);
    expect(stall?.capacityOldestHolderAgeMs).toBe(3 * HOUR);
  });

  it("leaves the holder set absent when the writer never recorded one", async () => {
    const episode = { ...episodeAgedAgo(24 * HOUR), poolId: "in-progress", occupants: 2, limit: 2 };
    const stall = await deriveTaskStallReason(makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }), ctx());
    expect(stall?.capacityLimit).toBe(2);
    expect("capacityHeldBy" in (stall ?? {})).toBe(false);
  });

  it("reports no pool for a scheduler-seam episode rather than an empty one", async () => {
    const stall = await deriveTaskStallReason(makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episodeAgedAgo(24 * HOUR) } }), ctx());
    // Absence here is the honest-absence rule: a seam hand-off never consulted a capacity pool, and a
    // zero would read as "an empty pool" — the misread this whole task exists to retire.
    expect(stall?.capacityPoolId).toBeNull();
  });

  it("defers to an operator pause and to any status another authority already owns", async () => {
    const episode = episodeAgedAgo(30 * HOUR);
    const paused = makeTask({ userPaused: true, sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } });
    const failed = makeTask({ status: "failed", sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } });
    expect((await deriveTaskStallReason(paused, ctx()))?.code).not.toBe("wip-admission-throttled");
    expect((await deriveTaskStallReason(failed, ctx()))?.code).not.toBe("wip-admission-throttled");
  });

  it("falls silent once the card is no longer on the column the refusal was about", async () => {
    /*
    FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
    The marker is cleared at the move seam, but that clear is fire-and-forget inside a non-reentrant lock, so
    it can be dropped. A released card wearing "waiting for a free work-in-progress slot" is worse than no
    badge at all — it names a slot the card demonstrably does not need — so the derivation refuses to read an
    episode whose `fromColumn` is not where the card now sits. Asserted in BOTH directions: the same aged
    episode badges the card while it waits, and says nothing once it has crossed.
    */
    const episode = episodeAgedAgo(30 * HOUR);
    const waiting = makeTask({ column: "todo", sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } });
    const crossed = makeTask({ column: "in-progress", sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } });

    expect((await deriveTaskStallReason(waiting, ctx()))?.code).toBe("wip-admission-throttled");
    expect((await deriveTaskStallReason(crossed, ctx()))?.code).not.toBe("wip-admission-throttled");
  });

  it("outranks a stale planning stall so an execution refusal is never read as a planner problem", async () => {
    const agedAt = new Date(NOW - 30 * HOUR).toISOString();
    const planEpisode = {
      code: "plan-admission-throttled",
      signature: "sweep:gate",
      nodeId: "plan",
      fromColumn: "hold",
      toColumn: "todo",
      lastAt: agedAt,
      firstAt: agedAt,
      stallCount: 2,
    };
    /*
    FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
    The precedence claim is only meaningful if the planning episode still derives on its own, and the planning
    arm is gated on the caller supplying `planningColumns` — an empty context makes the comparison pass with no
    competition at all. The control is therefore asserted first: with the SAME context, the planning episode
    alone really does produce `plan-admission-throttled`.
    */
    const planningCtx = ctx({ planningColumns: new Set<string>(["hold", "todo"]) });
    const planningOnly = makeTask({ sourceMetadata: { planAdmissionStall: planEpisode } });
    expect((await deriveTaskStallReason(planningOnly, planningCtx))?.code).toBe("plan-admission-throttled");

    const both = makeTask({
      sourceMetadata: {
        [WIP_ADMISSION_STALL_METADATA_KEY]: episodeAgedAgo(30 * HOUR),
        planAdmissionStall: planEpisode,
      },
    });
    const stall = await deriveTaskStallReason(both, planningCtx);
    expect(stall?.code).toBe("wip-admission-throttled");
  });
});

/*
FNXC:WipAdmissionSampleConsistency 2026-11-23-06:30 (RUFU-942):
The pair (gate label, occupancy counts) is rendered on three operator surfaces from ONE stored episode, so
the two halves must come from ONE measurement. RUFU-393 froze the episode's IDENTITY (RUFU-442's flood bound)
and let the gate label be SHARPENED in place so a lazy witness could not erase a measured one. What neither
rule authorized was a sharpened label surviving into a sample that disproves it: on a refresh `code` was
inherited while `poolId`/`occupants`/`limit` were replaced, so an "exhaustion" claim and the numbers that
refute it landed in one record. Measured on RUFU-524 (project Fusion, 2026-11-10 ~20:01Z): `code:
"downstream-full"` beside `occupants: 1, limit: 4`, which rendered on the card face as "The WF-001 limit of 4
is full (1 in use)". These tests are the carriers for that symptom and are RED on the pre-change tree.
*/
describe("wipAdmissionStallWrite - an inherited claim is re-proved by the publishing sample", () => {
  const t0 = Date.parse("2026-11-01T00:00:00.000Z");
  const refresh = t0 + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS;

  /** Pass 1: the pool genuinely measured full, so the exhaustion label is that pass's own honest claim. */
  function fullPoolEpisode() {
    return wipAdmissionStallWrite(undefined, observation({
      code: "downstream-full",
      poolId: "WF-001",
      occupants: 4,
      limit: 4,
    }), t0)!;
  }

  for (const arm of ["move-rejected-or-no-slot", "awaiting-planning", "awaiting-approval"] as const) {
    it(`a ${arm} pass below the limit never inherits the exhaustion claim (RUFU-524 shape)`, () => {
      const published = wipAdmissionStallWrite(fullPoolEpisode(), observation({
        code: arm,
        poolId: "WF-001",
        occupants: 1,
        limit: 4,
      }), refresh)!;
      expect(published.code).toBe(arm);
      /*
      FNXC:WipAdmissionSampleConsistency 2026-11-25-13:46 (RUFU-942 ∩ RUFU-1059):
      What the record does with the sample is a SECOND rule with its own owner: RUFU-1059's
      `wipAdmissionCountsAreOwn` publishes an occupancy only for the arm that measured the pool, so the two
      readiness gates store the corrected label with NO numbers at all — a reading that is honest precisely
      because the pair is absent (RUFU-372). The expectation is asked of that table instead of typed per arm,
      so this stays a test of the relabel rule and never becomes a second copy of the ownership table.
      Either way the card's own claim holds: the label is the arm the publishing pass measured.
      */
      if (wipAdmissionCountsAreOwn(arm, undefined)) {
        expect(published.occupants).toBe(1);
        expect(published.limit).toBe(4);
      } else {
        expect(published).not.toHaveProperty("occupants");
        expect(published).not.toHaveProperty("limit");
      }
      // The label changed; the AGE did not. Relabelling must never restart the clock.
      expect(published.firstAt).not.toBe(published.lastAt);
    });
  }

  it("holds column-capacity to the same rule as downstream-full", () => {
    const claimed = wipAdmissionStallWrite(undefined, observation({
      code: "column-capacity",
      poolId: "WF-001",
      occupants: 4,
      limit: 4,
    }), t0)!;
    const published = wipAdmissionStallWrite(claimed, observation({
      code: "move-rejected-or-no-slot",
      poolId: "WF-001",
      occupants: 1,
      limit: 4,
    }), refresh)!;
    expect(published.code).toBe("move-rejected-or-no-slot");
    expect(published.occupants).toBe(1);
  });

  it("keeps the storm bound intact while relabelling: stallCount grows and firstAt is preserved", () => {
    const first = fullPoolEpisode();
    const published = wipAdmissionStallWrite(first, observation({
      code: "move-rejected-or-no-slot",
      poolId: "WF-001",
      occupants: 1,
      limit: 4,
    }), refresh)!;
    expect(published.stallCount).toBe(first.stallCount + 1);
    expect(published.firstAt).toBe(first.firstAt);
    expect(published.signature).toBe(first.signature);
  });

  it("a producer owns its own claim: a first write is published exactly as measured", () => {
    const published = wipAdmissionStallWrite(undefined, observation({
      code: "downstream-full",
      poolId: "WF-001",
      occupants: 1,
      limit: 4,
    }), t0)!;
    expect(published.code).toBe("downstream-full");
  });
});

describe("wipAdmissionPoolClaimProven", () => {
  it("names exactly the two exhaustion gates as pool-exhaustion claims", () => {
    expect([...WIP_ADMISSION_POOL_EXHAUSTION_CODES].sort()).toEqual(["column-capacity", "downstream-full"]);
  });

  it("is disproven only by finite numbers that fail occupants >= limit", () => {
    expect(wipAdmissionPoolClaimProven("downstream-full", 4, 4)).toBe(true);
    expect(wipAdmissionPoolClaimProven("column-capacity", 5, 4)).toBe(true);
    expect(wipAdmissionPoolClaimProven("downstream-full", 1, 4)).toBe(false);
    expect(wipAdmissionPoolClaimProven("column-capacity", 0, 0)).toBe(true);
  });

  it("treats absent or non-finite numbers as NOT disproven (RUFU-372 honest absence)", () => {
    expect(wipAdmissionPoolClaimProven("downstream-full", undefined, undefined)).toBe(true);
    expect(wipAdmissionPoolClaimProven("downstream-full", 1, undefined)).toBe(true);
    expect(wipAdmissionPoolClaimProven("downstream-full", undefined, 4)).toBe(true);
    expect(wipAdmissionPoolClaimProven("downstream-full", Number.NaN, 4)).toBe(true);
    expect(wipAdmissionPoolClaimProven("downstream-full", Number.POSITIVE_INFINITY, 4)).toBe(true);
  });

  it("never questions a code that makes no exhaustion claim", () => {
    for (const code of ["scheduler-seam", "awaiting-planning", "awaiting-approval", "move-rejected-or-no-slot",
      "no-downstream-capacity-column", "capacity-rejection-without-facts", "plan-premise-unmet"] as const) {
      expect(wipAdmissionPoolClaimProven(code, 0, 4)).toBe(true);
    }
  });

  /*
  FNXC:WipAdmissionSampleConsistency 2026-11-23-10:05 (RUFU-942):
  The arithmetic is exported on its own because the card face is handed `capacityOccupants`/`capacityLimit`
  without the gate that produced them and must ask the identical question. These two lines are the reason the
  predicate is shared rather than restated: if either side ever grows its own branch, this fails here instead
  of shipping a chip that contradicts the record it renders.
  */
  it("exposes the same arithmetic the renderer needs, and agrees with the gated claim every time", () => {
    expect(wipAdmissionCountsDisproveFullness(1, 4)).toBe(true);
    expect(wipAdmissionCountsDisproveFullness(4, 4)).toBe(false);
    expect(wipAdmissionCountsDisproveFullness(5, 4)).toBe(false);
    expect(wipAdmissionCountsDisproveFullness(undefined, 4)).toBe(false);
    expect(wipAdmissionCountsDisproveFullness(1, undefined)).toBe(false);
    expect(wipAdmissionCountsDisproveFullness(Number.NaN, 4)).toBe(false);

    for (const [occupants, limit] of [[1, 4], [4, 4], [5, 4], [0, 0], [undefined, 4], [1, undefined], [Number.NaN, 4]] as const) {
      expect(wipAdmissionPoolClaimProven("downstream-full", occupants, limit)).toBe(!wipAdmissionCountsDisproveFullness(occupants, limit));
    }
  });
});

describe("formatWipAdmissionStallWait", () => {
  it("renders the elapsed wait compactly for every magnitude", () => {
    expect(formatWipAdmissionStallWait(53 * 60_000)).toBe("53 m");
    expect(formatWipAdmissionStallWait(2 * HOUR + 4 * 60_000)).toBe("2 h 4 m");
    expect(formatWipAdmissionStallWait(2 * 24 * HOUR + 19 * HOUR)).toBe("2 d 19 h");
  });

  it("never reports a negative wait for a clock that ran backwards", () => {
    const at = new Date(Date.parse("2026-11-02T00:00:00.000Z")).toISOString();
    const episode = readWipAdmissionStallEpisode({
      [WIP_ADMISSION_STALL_METADATA_KEY]: {
        code: "scheduler-seam", signature: "s", nodeId: "parse", fromColumn: "todo", toColumn: "in-progress",
        firstAt: at, lastAt: at, stallCount: 1,
      },
    })!;
    expect(wipAdmissionStallAgeMs(episode, Date.parse("2026-11-01T00:00:00.000Z"))).toBe(0);
  });
});

/*
FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
Which gate refused, and only that gate's numbers. Measured on one real card: it sat `todo/queued` for 2 d 20 h
through 159 refusals, and every episode recorded `occupants: 3, limit: 10` beside a code claiming the move was
refused AFTER a slot was found, while the card's own history line said it was waiting for a file-scope lease.
The refusal was real; the attribution was invented downstream. These tests pin the repaired rule: a refusal
names the gate that authored it, and occupancy may sit beside a refusal only when that gate measured it.
*/
describe("reservation-gate-refused — a named gate's verdict reaches the episode", () => {
  it("is a registered code, ranked where its sibling arm sits so the label cannot flicker", async () => {
    const mod = await import("../tasks/wip-admission-park.js");
    expect(mod.WIP_ADMISSION_STALL_CODES).toContain("reservation-gate-refused");
    expect(mod.WIP_ADMISSION_GATE_SPECIFICITY["reservation-gate-refused"])
      .toBe(mod.WIP_ADMISSION_GATE_SPECIFICITY["move-rejected-or-no-slot"]);
    // A measured full column still outranks an unmeasured reservation refusal.
    expect(mod.WIP_ADMISSION_GATE_SPECIFICITY["reservation-gate-refused"])
      .toBeLessThan(mod.WIP_ADMISSION_GATE_SPECIFICITY["downstream-full"]);
  });

  it("keeps a two-day wait's age when the gate it names gets corrected", () => {
    // The relabelling this card exists to enable must not restart the clock, which is why the gate is not in
    // the signature: RUFU-442's regression was a bound whose identity changed on every cycle.
    const first = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused",
      gate: "file-scope-lease",
      heldBy: ["RUFU-372"],
    }), NOW - 48 * HOUR)!;
    const corrected = wipAdmissionStallWrite(first, observation({
      code: "reservation-gate-refused",
      gate: "dispatch-oscillation",
    }), NOW)!;
    expect(corrected.firstAt).toBe(first.firstAt);
    expect(corrected.stallCount).toBe(2);
    expect(corrected.gate).toBe("dispatch-oscillation");
  });

  it("records the gate the refusing branch named", () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused",
      gate: "file-scope-lease",
      heldBy: ["RUFU-372"],
    }), NOW)!;
    expect(episode.gate).toBe("file-scope-lease");
    expect(readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: episode })?.gate)
      .toBe("file-scope-lease");
  });
});

describe("occupancy belongs only to the gate that measured it", () => {
  /*
  The guard is parameterized over the CLOSED gate vocabulary rather than written for the file-scope lease,
  because the defect was never "the lease gate happened to get numbers": it was that any gate's silence was
  answered with the pool's arithmetic. A test naming one gate would let the next gate re-inherit them.
  */
  const NON_CAPACITY_GATES = [
    "unplanned-for-execution", "unmet-dependencies", "mission-blocked", "mission-lineage",
    "filesystem-validation", "file-scope-lease", "spec-staleness", "stale-snapshot",
    "assignee-unavailable", "checkout-lease-recovery", "global-pause", "engine-pause",
    "node-routing", "node-handoff-park", "node-unavailable", "oscillation-settle",
    "dispatch-oscillation", "symbol-contention", "higher-priority-admission", "unknown",
  ] as const;

  it.each([...NON_CAPACITY_GATES])("drops every occupancy for gate=%s", (gate) => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused",
      gate,
      // What the collapsing label used to staple on: the pool's sample, from a pass that had concluded ROOM.
      poolId: "builtin:coding:in-progress",
      occupants: 3,
      limit: 10,
    }), NOW)!;
    expect(episode.gate).toBe(gate);
    expect(episode.occupants).toBeUndefined();
    expect(episode.limit).toBeUndefined();
    /*
    The pool IDENTITY goes too, not just the two counts. A `poolId` beside a refusal tells a reader where to go
    look for the blocker, and for a gate-named refusal the blocker is not in that pool — it is a lease, a symbol
    lock, a dependency, or a pause. RUFU-372's honest-absence rule exists so that "nothing was consulted" and
    "consulted and empty" stay different claims; `poolId` with no counts is a third shape that is neither, and a
    card that reads "builtin:coding … (no numbers)" still sends the operator to the wrong place.
    */
    expect(episode.poolId).toBeUndefined();
    expect(episode.code).toBe("reservation-gate-refused");
  });

  it.each(["downstream-full", "column-capacity", "move-rejected-or-no-slot"] as const)(
    "keeps the pool's own counts for the capacity-shaped verdict %s",
    (code) => {
      const episode = wipAdmissionStallWrite(undefined, observation({
        code,
        poolId: "builtin:coding:in-progress",
        occupants: 10,
        limit: 10,
      }), NOW)!;
      expect(episode.occupants).toBe(10);
      expect(episode.limit).toBe(10);
    },
  );

  it("keeps a holder set an authoring gate named beside an occupancy it dropped", () => {
    // The holder came from the refusing branch, not from the pool, so it survives while the counts do not.
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused",
      gate: "file-scope-lease",
      heldBy: ["RUFU-372"],
      occupants: 3,
      limit: 10,
    }), NOW)!;
    expect(episode.heldBy).toEqual(["RUFU-372"]);
    expect(episode.occupants).toBeUndefined();
  });

  it("does not let a gate or a count bleed into the next observation of the same wait", () => {
    const withGate = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused",
      gate: "file-scope-lease",
      heldBy: ["RUFU-372"],
    }), NOW)!;
    // An observer that measured no gate reports no gate; the reader sees absence, not the stale claim.
    // Past the refresh floor, so this is a refresh of one wait rather than a rejected duplicate write.
    const plain = wipAdmissionStallWrite(withGate, observation({ code: "downstream-full", occupants: 10, limit: 10 }), NOW + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS)!;
    expect(plain.gate).toBeUndefined();
    expect(plain.heldBy).toBeUndefined();
    expect(plain.firstAt).toBe(withGate.firstAt);
    expect(plain.occupants).toBe(10);
  });

  it("degrades an unrecognized gate to absent instead of guessing", () => {
    const stored = {
      code: "reservation-gate-refused",
      gate: "made-up-gate",
      signature: "s", nodeId: "parse", fromColumn: "todo", toColumn: "in-progress",
      firstAt: new Date(NOW).toISOString(), lastAt: new Date(NOW).toISOString(), stallCount: 1,
    };
    expect(readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: stored })?.gate).toBeUndefined();
  });

  it("`unknown` is a claim an authoring gate makes, never a value a read error invents", async () => {
    const types = await import("../types.js");
    expect(types.isWipRefusalGate("unknown")).toBe(true);
    const stored = {
      code: "reservation-gate-refused",
      signature: "s", nodeId: "parse", fromColumn: "todo", toColumn: "in-progress",
      firstAt: new Date(NOW).toISOString(), lastAt: new Date(NOW).toISOString(), stallCount: 1,
    };
    expect(readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: stored })?.gate).toBeUndefined();
  });
});

describe("the withheld reservation names its gate on the chip", () => {
  const RESERVATION_REFUSED_SENTENCE
    = "Waiting to enter work-in-progress: an admission gate refused the reservation; see the gate named on this card";

  it("derives a stall for a reservation refusal that carries no capacity measurement at all", async () => {
    // Aged past the escalation floor: the first hour of a withheld crossing stays off the chip by design.
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused",
      gate: "file-scope-lease",
      heldBy: ["RUFU-372"],
    }), NOW - 2 * HOUR)!;
    const stall = await deriveTaskStallReason(
      makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
      ctx(),
    );
    expect(stall?.code).toBe("wip-admission-throttled");
    expect(stall?.reason).toBe(RESERVATION_REFUSED_SENTENCE);
    expect(stall?.refusalGate).toBe("file-scope-lease");
    // The pool never refused this card, so no pool number may ride along to the chip.
    expect(stall?.capacityOccupants).toBeUndefined();
    expect(stall?.capacityLimit).toBeUndefined();
  });

  it("names no gate for a capacity-shaped wait, so the slot wording stays", async () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "downstream-full", poolId: "p", occupants: 10, limit: 10,
    }), NOW - 2 * HOUR)!;
    const stall = await deriveTaskStallReason(
      makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
      ctx(),
    );
    expect(stall?.refusalGate).toBeUndefined();
    expect(stall?.capacityLimit).toBe(10);
  });

  it("is silent while the wait is under the escalation floor, gate or no gate", async () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused", gate: "file-scope-lease",
    }), NOW - 60_000)!;
    const stall = await deriveTaskStallReason(
      makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
      ctx(),
    );
    expect(stall).toBeUndefined();
  });

  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  The chip was structurally unreachable for the exact card this card is about. The refusing gate authors
  `status: "queued"` on the row it refuses — that is how a queued card says it is waiting — and the guard here
  suppressed the derivation for ANY non-empty status, so RUFU-353 carried 159 refusals across 2 d 20 h and
  never once rendered a badge. The suppression was written for a live dispatch transient; it silently covered
  the one status a refusal itself writes.
  */
  it("derives for a queued card, because `queued` is the status a refusing gate itself authors", async () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused", gate: "file-scope-lease", heldBy: ["RUFU-372"],
    }), NOW - 2 * HOUR)!;
    const stall = await deriveTaskStallReason(
      makeTask({ status: "queued", sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
      ctx(),
    );
    expect(stall?.code).toBe("wip-admission-throttled");
    expect(stall?.refusalGate).toBe("file-scope-lease");
  });

  /*
  The exemption is one status wide, chosen by identity rather than by age, and this is the case that proves it
  did not become "show the chip whenever a card is idle enough": a card in a status some OTHER lane authored
  still defers to that lane. `planning` is the sharpest example — a card pinned there has a live planner turn,
  and a WIP badge on top of it would contradict the planning stall that owns the card.
  */
  it.each(["planning", "failed", "needs-replan", "finalizing"] as const)(
    "stays silent for a card whose %s status another lane authored",
    async (status) => {
      const episode = wipAdmissionStallWrite(undefined, observation({
        code: "reservation-gate-refused", gate: "file-scope-lease",
      }), NOW - 2 * HOUR)!;
      const stall = await deriveTaskStallReason(
        makeTask({ status, sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
        ctx(),
      );
      expect(stall).toBeUndefined();
    },
  );

  it("still respects the escalation floor for a queued card, so a fresh refusal stays off the chip", async () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused", gate: "file-scope-lease",
    }), NOW - 5 * 60_000)!;
    const stall = await deriveTaskStallReason(
      makeTask({ status: "queued", sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
      ctx(),
    );
    expect(stall).toBeUndefined();
  });

  /*
  FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892): the no-regression pin for the arm RUFU-1059 landed.
  RUFU-892 routed this guard through core's shared `isStallStatusOwnedByWriter`, whose DEFAULT clause says a
  `queued` marker naming a receipt is owned by the lane that wrote the receipt. This arm must not take that
  default, because the episode it reads and the `queued` marker come from the SAME refusing gate: the
  file-scope lease dispatch gate authors `overlapBlockedBy` and `status:"queued"` in one
  `transitionQueuedEpisode` write, so RUFU-353's population — 159 refusals named through its WIP episode —
  would have gone silently blind again the moment the receipt clause was applied here. The arm therefore
  passes `queuedAuthoredByEpisodeWriter`, and this case is what proves the argument is load-bearing rather
  than decorative: the sharpest receipt this file can build still renders.
  */
  it("renders for a queued card whose overlap receipt the same refusal authored (RUFU-1059 preserved)", async () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "reservation-gate-refused", gate: "file-scope-lease", heldBy: ["RUFU-405"],
    }), NOW - 2 * HOUR)!;
    const stall = await deriveTaskStallReason(
      makeTask({
        status: "queued",
        // The receipt the file-scope lease gate authors with the marker. `blockedBy` stays out on purpose:
        // a live dependency edge is named LIVE by the derivation and outranks this arm for its own reason,
        // which would test the dependency family instead of the author-exemption argument.
        overlapBlockedBy: "RUFU-405",
        sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode },
      }),
      ctx(),
    );
    expect(stall?.code).toBe("wip-admission-throttled");
    expect(stall?.refusalGate).toBe("file-scope-lease");
  });

  /*
  The other half of the same claim: the exemption is about the marker's AUTHOR, not about the row being
  receiptless. A card whose `queued` predates any live refusal keeps its existing behavior — below the
  escalation floor it stays silent — so widening the predicate cannot turn the WIP arm into an idle-card chip.
  */
  it.each(["planning", "failed", "needs-replan"] as const)(
    "still defers to a %s status through the shared predicate",
    async (status) => {
      const episode = wipAdmissionStallWrite(undefined, observation({
        code: "reservation-gate-refused", gate: "file-scope-lease",
      }), NOW - 2 * HOUR)!;
      const stall = await deriveTaskStallReason(
        makeTask({ status, blockedBy: "RUFU-405", sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
        ctx(),
      );
      expect(stall).toBeUndefined();
    },
  );

  /*
  The deliverable end state of RUFU-892 Step 2, as a code-construct guard: this arm must not keep a bare
  non-empty-status bail next to the shared predicate, or the two authorities can disagree about `queued`
  and the disagreement is invisible until a card renders no badge. Names a code construct, never a comment.
  */
  it("routes its status guard through the shared predicate rather than a bare non-empty-status bail", async () => {
    const fs = await import("node:fs/promises");
    const source = await fs.readFile(new URL("../tasks/task-stall-reason.ts", import.meta.url), "utf8");
    const body = source.slice(
      source.indexOf("function deriveWipAdmissionStall("),
      source.indexOf("function derivePlanningAdmissionStall("),
    );
    expect(body).toContain("isStallStatusOwnedByWriter");
    expect(body).not.toMatch(/task\.status\.length > 0/);
    expect(body.length).toBeGreaterThan(0);
  });
});

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
The readiness arm's own contract. It is a forensic PROPERTY, so the two halves that matter are that it
survives the write/read round trip and that it never touches the wait's identity — the same rule
`heldBy`/`oldestHolderAgeMs`/`gate` follow, and for the same measured reason: an identity containing a field
that can legitimately change mid-wait restarts `firstAt`, which is RUFU-442's bound-with-a-changing-key
defect reached from the other side. The invalid-value case is the other half of the deal: the closed union is
only worth having if a stored value outside it degrades the FIELD rather than putting a token the dashboard
has no copy for onto the card face.
*/
describe("wip admission readiness arm", () => {
  it("round-trips the arm through the one writer and the one reader", () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "awaiting-planning",
      readinessReason: "plan-review-pending",
    }), NOW)!;
    expect(episode.readinessReason).toBe("plan-review-pending");
    const read = readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: episode });
    expect(read?.readinessReason).toBe("plan-review-pending");
  });

  it("keeps the arm out of the wait's identity and off the age clock", () => {
    const seed = wipAdmissionStallWrite(undefined, observation({
      code: "awaiting-planning",
      readinessReason: "seed-prompt",
    }), NOW)!;
    const next = wipAdmissionStallWrite(seed, observation({
      code: "awaiting-planning",
      readinessReason: "plan-review-pending",
    }), NOW + 60_000);
    // Same signature, so the refresh is in place: the age of a wait that has not changed is preserved.
    expect(next).toBeUndefined();
    const refreshed = wipAdmissionStallWrite(seed, observation({
      code: "awaiting-planning",
      readinessReason: "needs-replan",
    }), NOW + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS + 1)!;
    expect(refreshed.signature).toBe(seed.signature);
    expect(refreshed.firstAt).toBe(seed.firstAt);
    expect(refreshed.readinessReason).toBe("needs-replan");
  });

  it("drops an arm the newest observation cannot support instead of inheriting one", () => {
    const withArm = wipAdmissionStallWrite(undefined, observation({
      code: "awaiting-planning",
      readinessReason: "duplicate-prompt",
    }), NOW)!;
    const later = wipAdmissionStallWrite(withArm, observation({
      code: "awaiting-planning",
    }), NOW + WIP_ADMISSION_STALL_REFRESH_FLOOR_MS + 1)!;
    // The same posture `gate` takes: a claim the current writer cannot hold must not ride in on an older one.
    expect(later.readinessReason).toBeUndefined();
  });

  it("degrades a stored arm outside the vocabulary at the field, not at the episode", () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "awaiting-planning",
      readinessReason: "plan-review-pending",
    }), NOW)!;
    const corrupted = { ...episode, readinessReason: "plan-review-pending-but-wrong" };
    const read = readWipAdmissionStallEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: corrupted });
    expect(read).not.toBeNull();
    expect(read?.code).toBe("awaiting-planning");
    expect(read?.readinessReason).toBeUndefined();
  });

  it("surfaces the arm as a named wire field with the arm's own sentence", async () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "awaiting-planning",
      readinessReason: "plan-review-pending",
    }), NOW - 2 * HOUR)!;
    const stall = await deriveTaskStallReason(
      makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
      ctx(),
    );
    expect(stall?.code).toBe("wip-admission-throttled");
    expect(stall?.readinessReason).toBe("plan-review-pending");
    // The gate-level sentence claims the card is not planned, which is false for a card whose plan exists
    // and merely has no approving verdict yet.
    expect(stall?.reason).toContain("Plan Review");
    expect(stall?.reason).not.toBe(WIP_ADMISSION_STALL_SENTENCES["awaiting-planning"]);
  });

  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-05:20 (RUFU-1110):
  The arm-less readiness row is the case the fix must reach first, because it is the shape already on the board:
  RUFU-954's episode carries `code: "awaiting-planning"` and no arm, and the only sentence the old derivation
  could produce for it claimed the card was simply not planned yet — while its plan existed and its Plan Review
  sat queued. An arm is a refinement, so its absence selects the neutral readiness sentence ("a readiness gate
  holds this card and recorded no arm"), never the gate-level claim and never the capacity wording that would
  quote a pool this card is not standing in.
  */
  it("renders an armless readiness row as a readiness refusal that names its own absence", async () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "awaiting-planning",
    }), NOW - 2 * HOUR)!;
    const stall = await deriveTaskStallReason(
      makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
      ctx(),
    );
    expect(stall?.readinessReason).toBeUndefined();
    expect(stall?.readinessClass).toBe("readiness");
    expect(stall?.reason).toBe(WIP_ADMISSION_READINESS_UNRECORDED_STALL_REASON);
    expect(stall?.reason).not.toBe(WIP_ADMISSION_STALL_SENTENCES["awaiting-planning"]);
  });

  it("adds no arm key to a capacity refusal, which is not a readiness refusal, and keeps its sentence", async () => {
    const episode = wipAdmissionStallWrite(undefined, observation({
      code: "column-capacity",
      poolId: "builtin:coding",
      occupants: 21,
      limit: 21,
    }), NOW - 2 * HOUR)!;
    const stall = await deriveTaskStallReason(
      makeTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode } }),
      ctx(),
    );
    expect(stall?.reason).toBe(WIP_ADMISSION_STALL_SENTENCES["column-capacity"]);
    expect(stall?.readinessClass).toBe("capacity");
    expect("readinessReason" in (stall ?? {})).toBe(false);
  });
});

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-16:40 (RUFU-1110 code-review P0):
Barrel parity for the WIP-admission sentence exports — the same class as `gate-barrel-run-audit-parity.test.ts`, one
module over. `index.gate.ts` is the barrel the `engine-core` merge-gate vitest project aliases `@fusion/core` to
(`scripts/build-engine-core-gate-bundle.mjs`), and the engine's `wipAdmissionReadinessHistoryLine` renders its History
line from `WIP_ADMISSION_READINESS_STALL_SENTENCES`, imported from `@fusion/core`. When RUFU-1110 added that table to
`index.ts` only, the gate-bundle lane bound it to `undefined`, so `SENTENCES[arm]` threw — and because that throw
sat OUTSIDE `announceWipAdmissionPark`'s try, it was swallowed upstream AFTER the episode had committed: a silent
readiness refusal, the exact defect this card removes. The two barrels must agree on the sentence list, so the
parity is asserted here rather than waiting for a curated gate file to happen to cross the branch.

A code-construct guard, not a prose assertion: it compares the export lists the two barrels actually declare for
the one module specifier the engine reads sentences from.
*/
describe("WIP-admission sentence exports are present in both core barrels", () => {
  const STALL_MODULE = "./tasks/task-stall-reason.js";

  function sentenceExports(url: URL): Set<string> {
    // Strip comments first: an `export { … }` block may carry an FNXC note between its braces, and leaving it
    // in makes the comma-split emit multi-line "names" that match no real symbol — the comparison must read
    // only the identifiers the barrel actually re-exports.
    const text = readFileSync(url, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const names = new Set<string>();
    const pattern = new RegExp(
      `export\\s*\\{([^}]*)\\}\\s*from\\s*"${STALL_MODULE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`,
      "g",
    );
    for (const match of text.matchAll(pattern)) {
      for (const entry of (match[1] ?? "").split(",")) {
        const name = entry.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim() ?? "";
        if (name.length > 0) names.add(name);
      }
    }
    return names;
  }

  const fullUrl = new URL("../index.ts", import.meta.url);
  const gateUrl = new URL("../index.gate.ts", import.meta.url);

  it("scans something real and covers the symbols this card made load-bearing for the gate lane", () => {
    const full = sentenceExports(fullUrl);
    expect(full.size).toBeGreaterThan(0);
    // The two symbols whose absence made the readiness announce path throw in the gate lane.
    expect(full.has("WIP_ADMISSION_READINESS_STALL_SENTENCES")).toBe(true);
    expect(full.has("WIP_ADMISSION_READINESS_UNRECORDED_STALL_REASON")).toBe(true);
  });

  it("mirrors every WIP_ADMISSION_ sentence the full barrel exports into the gate barrel", () => {
    // The gate barrel deliberately narrows OTHER families (some PLAN_ and review-reason constants live only in
    // the full barrel), so a blanket parity over the whole module would fail on legitimate narrowing. The
    // WIP-admission sentence family is documented as mirrored in lock-step with index.ts - every sibling sentence
    // is present in both - which is exactly the invariant RUFU-1110 broke and this guard keeps.
    const full = [...sentenceExports(fullUrl)].filter((name) => name.startsWith("WIP_ADMISSION_"));
    const gate = sentenceExports(gateUrl);
    const missing = full.filter((name) => !gate.has(name));
    expect(missing).toEqual([]);
    // The scanned family is not empty, or a parse regression would silently pass with zero names.
    expect(full.length).toBeGreaterThan(0);
  });
});
