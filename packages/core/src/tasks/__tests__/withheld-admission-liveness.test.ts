import { describe, expect, it } from "vitest";
import {
  HOLD_RELEASE_STARVATION_METADATA_KEY,
  PLAN_ADMISSION_STALL_METADATA_KEY,
  WIP_ADMISSION_STALL_METADATA_KEY,
  type Task,
} from "../../types.js";
import {
  HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS,
  PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS,
} from "../task-stall-reason.js";
import { WIP_ADMISSION_STALL_REFRESH_FLOOR_MS } from "../wip-admission-park.js";
import {
  WITHHELD_ADMISSION_LIVENESS_FLOOR_MS,
  liveWithheldAdmissionEpisode,
} from "../task-stall-reason.js";

/*
FNXC:WithheldAdmissionLiveness 2026-12-03-10:32 (RUFU-1203 Step 1); incident named 2026-12-03-12:10:
The incident card (RUFU-408: `todo`, `status: "queued"`, a live `wipAdmissionStall` episode that the admission
lane kept re-stamping) was still cancelled as "progressed", because each consumer kept its own idea of what a
persisted episode means. (An earlier revision of this comment named RUFU-1187 and a 68-second stamp; that card is
the deploy-window engine freeze block and no landed sweep produces a 68-second age for this family — its re-announce
floor is 15 minutes.) This predicate is the single authority for BOTH RUFU-1203 halves (the wedge veto and the
aggregate
stagnation premise), so these tests pin the four properties both halves depend on:

1. all THREE episodes are enumerated by one call - the one-predicate rule is about liveness, and the
   per-consumer subset (the premise's exclusion of `plan-admission`) is asserted in Step 4, not here;
2. liveness is measured on `lastAt` and the ELAPSED claim on `firstAt`. RUFU-393 preserves `firstAt`
   across refreshes precisely so the elapsed claim stays true, and RUFU-350's own measured failure was a
   consumer that re-read an age from a clock the write itself had bumped;
3. the floor is a SAFETY VALVE, not a wait: an abandoned episode must die, or a wedged writer lane holds a
   per-card wedge open forever. A live `firstAt` therefore cannot keep a dead `lastAt` alive;
4. malformed payloads degrade to `undefined`. Each reader validates its own shape structurally (an unknown
   code, a missing `code`, a non-ISO stamp), and this predicate adds no permissiveness on top. A half-read
   episode that reported "live" would silence the alert for a card nobody is releasing.
*/

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");

function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

/** A structurally-valid RUFU-393 episode; every field the reader requires is present by default. */
function wipEpisode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: "scheduler-seam",
    signature: "sweep:hold-wip:todo->in-progress",
    nodeId: "parse",
    fromColumn: "todo",
    toColumn: "in-progress",
    lastAt: iso(-30_000),
    firstAt: iso(-2 * HOUR),
    stallCount: 4,
    ...overrides,
  };
}

/** A structurally-valid RUFU-273 planning episode. */
function planEpisode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: "plan-admission-throttled",
    lastAt: iso(-30_000),
    firstAt: iso(-90 * MINUTE),
    stallCount: 2,
    ...overrides,
  };
}

/** A structurally-valid RUFU-807 hold-release starvation episode. */
function starvedEpisode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: "release-sweep-budget-starved",
    lastAt: iso(-30_000),
    firstAt: iso(-3 * HOUR),
    stallCount: 17,
    nameAfterRefusals: 5,
    ...overrides,
  };
}

function bag(keys: Partial<Record<string, unknown>>): Record<string, unknown> {
  return keys as Record<string, unknown>;
}

describe("liveWithheldAdmissionEpisode - one predicate enumerates all three episodes", () => {
  it("answers live for a fresh wipAdmissionStall episode and reports its wait from firstAt", () => {
    const live = liveWithheldAdmissionEpisode(bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode() }), NOW);
    expect(live).toBeDefined();
    expect(live!.kind).toBe("wip-admission");
    expect(live!.code).toBe("scheduler-seam");
    expect(live!.fromColumn).toBe("todo");
    expect(live!.toColumn).toBe("in-progress");
    expect(live!.waitedMs).toBe(2 * HOUR);
  });

  it("answers live for a fresh planAdmissionStall episode", () => {
    const live = liveWithheldAdmissionEpisode(bag({ [PLAN_ADMISSION_STALL_METADATA_KEY]: planEpisode() }), NOW);
    expect(live!.kind).toBe("plan-admission");
    expect(live!.code).toBe("plan-admission-throttled");
    expect(live!.waitedMs).toBe(90 * MINUTE);
  });

  it("answers live for a fresh holdReleaseStarvation episode", () => {
    const live = liveWithheldAdmissionEpisode(bag({ [HOLD_RELEASE_STARVATION_METADATA_KEY]: starvedEpisode() }), NOW);
    expect(live!.kind).toBe("hold-release-starved");
    expect(live!.code).toBe("release-sweep-budget-starved");
    expect(live!.stallCount).toBe(17);
    // A hold-release episode names a gate, never a column boundary, so it carries no crossing.
    expect(live!.fromColumn).toBeUndefined();
  });

  it("returns the OLDEST-firstAt wait when several episodes coexist", () => {
    const live = liveWithheldAdmissionEpisode(bag({
      [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ firstAt: iso(-30 * MINUTE), lastAt: iso(-10_000) }),
      [HOLD_RELEASE_STARVATION_METADATA_KEY]: starvedEpisode({ firstAt: iso(-5 * HOUR), lastAt: iso(-60_000) }),
      [PLAN_ADMISSION_STALL_METADATA_KEY]: planEpisode({ firstAt: iso(-2 * HOUR), lastAt: iso(-20_000) }),
    }), NOW);
    expect(live!.kind).toBe("hold-release-starved");
    expect(live!.waitedMs).toBe(5 * HOUR);
  });

  it("ignores an episode already past the safety valve and answers from one still alive", () => {
    const live = liveWithheldAdmissionEpisode(bag({
      [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ lastAt: iso(-(WITHHELD_ADMISSION_LIVENESS_FLOOR_MS + MINUTE)) }),
      [PLAN_ADMISSION_STALL_METADATA_KEY]: planEpisode({ lastAt: iso(-MINUTE) }),
    }), NOW);
    expect(live!.kind).toBe("plan-admission");
  });
});

describe("liveWithheldAdmissionEpisode - the clock axes are never collapsed", () => {
  it("measures liveness from lastAt, so an episode refreshed this instant is live whatever its firstAt", () => {
    const live = liveWithheldAdmissionEpisode(bag({
      [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ firstAt: iso(-40 * DAY), lastAt: iso(-1_000) }),
    }), NOW);
    expect(live).toBeDefined();
    expect(live!.waitedMs).toBe(40 * DAY);
  });

  it("goes DEAD on lastAt alone even with a live firstAt, because an abandoned episode must not hold a wedge open", () => {
    // RUFU-393's rule applied to the alert: `firstAt` answers how long, `lastAt` answers who is reporting.
    // A writer lane that died keeps a preserved-firstAt episode looking young forever if liveness reads it.
    const live = liveWithheldAdmissionEpisode(bag({
      [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({
        firstAt: iso(-10 * MINUTE),
        lastAt: iso(-(WITHHELD_ADMISSION_LIVENESS_FLOOR_MS + 1)),
      }),
    }), NOW);
    expect(live).toBeUndefined();
  });

  it("is live at exactly the floor and dead one millisecond past it (the bound is closed, and pinned)", () => {
    const atFloor = liveWithheldAdmissionEpisode(bag({
      [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ lastAt: iso(-WITHHELD_ADMISSION_LIVENESS_FLOOR_MS) }),
    }), NOW);
    expect(atFloor).toBeDefined();
    const past = liveWithheldAdmissionEpisode(bag({
      [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ lastAt: iso(-(WITHHELD_ADMISSION_LIVENESS_FLOOR_MS + 1)) }),
    }), NOW);
    expect(past).toBeUndefined();
  });

  it("treats a future lastAt as live rather than refusing a real wait over clock skew", () => {
    const live = liveWithheldAdmissionEpisode(bag({
      [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ lastAt: iso(+5 * MINUTE) }),
    }), NOW);
    expect(live).toBeDefined();
  });
});

describe("liveWithheldAdmissionEpisode - the safety valve is strictly larger than every refresh floor", () => {
  it("exceeds all THREE 15-minute refresh floors so one skipped refresh cannot flicker the alert", () => {
    // The premise cites both admission floors; the planning episode's twin is named too because this
    // predicate enumerates all three and one floor shared by none of them would be a lie about two.
    expect(WIP_ADMISSION_STALL_REFRESH_FLOOR_MS).toBe(15 * MINUTE);
    expect(HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS).toBe(15 * MINUTE);
    expect(PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS).toBe(15 * MINUTE);
    expect(WITHHELD_ADMISSION_LIVENESS_FLOOR_MS).toBeGreaterThan(WIP_ADMISSION_STALL_REFRESH_FLOOR_MS);
    expect(WITHHELD_ADMISSION_LIVENESS_FLOOR_MS).toBeGreaterThan(HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS);
    expect(WITHHELD_ADMISSION_LIVENESS_FLOOR_MS).toBeGreaterThan(PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS);
    // 4 h is ~16 refresh windows: a writer alive on its own floor can never be mistaken for dead.
    expect(WITHHELD_ADMISSION_LIVENESS_FLOOR_MS / WIP_ADMISSION_STALL_REFRESH_FLOOR_MS).toBeGreaterThanOrEqual(8);
  });
});

describe("liveWithheldAdmissionEpisode - a malformed episode degrades to undefined, never to live", () => {
  const malformed = [
    ["absent bag", undefined],
    ["null bag", null],
    ["non-object bag", "wipAdmissionStall"],
    ["empty bag", {}],
    ["episode not an object", bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: "yes" })],
    ["episode null (RUFU-273's clear-patch shape)", bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: null })],
    ["missing code (each reader requires it)", bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ code: undefined }) })],
    ["unknown code for the kind", bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ code: "not-a-gate" }) })],
    ["unknown hold-release code", bag({ [HOLD_RELEASE_STARVATION_METADATA_KEY]: starvedEpisode({ code: "plan-admission-throttled" }) })],
    ["unknown plan code", bag({ [PLAN_ADMISSION_STALL_METADATA_KEY]: planEpisode({ code: "scheduler-seam" }) })],
    ["non-numeric stallCount", bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ stallCount: "many" }) })],
    ["non-string lastAt", bag({ [PLAN_ADMISSION_STALL_METADATA_KEY]: planEpisode({ lastAt: 12345 }) })],
    ["non-string firstAt", bag({ [HOLD_RELEASE_STARVATION_METADATA_KEY]: starvedEpisode({ firstAt: 12345 }) })],
    ["array payload", bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: [] })],
    ["unparseable lastAt proves no writer liveness", bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ lastAt: "yesterday" }) })],
    ["wip episode missing its crossing (reader requires from/to column)", bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ fromColumn: undefined }) })],
    ["wip episode missing signature", bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ signature: undefined }) })],
    ["all three keys present but each malformed", bag({
      [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ code: "not-a-gate" }),
      [PLAN_ADMISSION_STALL_METADATA_KEY]: { code: "plan-admission-throttled" },
      [HOLD_RELEASE_STARVATION_METADATA_KEY]: { code: "release-sweep-budget-starved", lastAt: "nope", firstAt: "nope", stallCount: 1, nameAfterRefusals: 1 },
    })],
  ] as const;

  for (const [label, value] of malformed) {
    it(`degrades to undefined for: ${label}`, () => {
      expect(liveWithheldAdmissionEpisode(value as Record<string, unknown> | undefined, NOW)).toBeUndefined();
    });
  }

  it("carries no code-name leak: the returned code is the episode's own value verbatim", () => {
    const live = liveWithheldAdmissionEpisode(bag({
      [HOLD_RELEASE_STARVATION_METADATA_KEY]: starvedEpisode({ code: "release-sweep-budget-starved" }),
    }), NOW);
    expect(live!.code).toBe("release-sweep-budget-starved");
  });

  it("still reports liveness when firstAt is an unparseable STRING (the readers bound the type, not the format)", () => {
    // Honest boundary: each episode reader requires `typeof firstAt === "string"` and nothing more, so a
    // hand-edited stamp survives validation. Liveness therefore rests on `lastAt` alone, and the elapsed
    // claim degrades to 0 rather than to a fabricated wait or a false "there is no episode".
    const live = liveWithheldAdmissionEpisode(bag({
      [HOLD_RELEASE_STARVATION_METADATA_KEY]: starvedEpisode({ firstAt: "12/12" }),
    }), NOW);
    expect(live).toBeDefined();
    expect(live!.waitedMs).toBe(0);
  });

  it("reports a zero wait rather than a negative one when firstAt is ahead of the clock", () => {
    const live = liveWithheldAdmissionEpisode(bag({
      [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode({ firstAt: iso(+3 * HOUR), lastAt: iso(0) }),
    }), NOW);
    expect(live!.waitedMs).toBe(0);
  });

  it("does not mutate the source metadata it reads", () => {
    const source = wipEpisode();
    const snapshot = JSON.stringify(source);
    liveWithheldAdmissionEpisode(bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: source }), NOW);
    expect(JSON.stringify(source)).toBe(snapshot);
  });

  it("accepts a real Task row's sourceMetadata without a cast at the call site", () => {
    // The premise's consumer is a Task row, so the predicate must take Task["sourceMetadata"] as typed.
    const task = { sourceMetadata: bag({ [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode() }) } as Task;
    expect(liveWithheldAdmissionEpisode(task.sourceMetadata, NOW)?.kind).toBe("wip-admission");
  });
});

