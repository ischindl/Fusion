import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LIVE_OVERLAP_WAIT_PHASES,
  OVERLAP_WAIT_CYCLE_LOG_MARKER,
  OVERLAP_WAIT_CYCLE_MAX_HOPS,
  findOverlapWaitCyclePartners,
  isLiveOverlapWaitPhase,
  liveOverlapWaitBlockers,
  overlapWaitCycleNotice,
} from "../task-store/overlap-wait-cycle.js";

/*
FNXC:OverlapWaitCycle 2026-11-28-11:58 (RUFU-610 class, production-measured):
These are the invariants the reconciliation seam reads: the phase vocabulary that decides "still holding a
waiter", the bounded hop horizon that keeps a wide fan-in from being accused of a ring it cannot prove, and the
notice's dedupe signature. The seam's own wiring is proven against a real index in
`__tests__/postgres/overlap-wait-cycle.pg.test.ts`; a pure function that is never called is the failure mode
RUFU-466 names, so neither file is sufficient alone.
*/
const edge = (blockerTaskId: string, phase: string | null = "observed") => ({ blockerTaskId, phase });

describe("liveOverlapWaitBlockers", () => {
  it("keeps every phase that still withholds execution and drops the spent ones", () => {
    const blockers = liveOverlapWaitBlockers([
      ...LIVE_OVERLAP_WAIT_PHASES.map((phase) => edge(`wait-${phase}`, phase)),
      edge("spent-ready", "ready"),
      edge("spent-delivered", "delivered"),
      edge("spent-cancelled", "cancelled"),
    ]);
    expect(blockers).toEqual(LIVE_OVERLAP_WAIT_PHASES.map((phase) => `wait-${phase}`).sort());
  });

  it("treats an unknown phase as a live wait rather than as silence", () => {
    expect(isLiveOverlapWaitPhase("something-new")).toBe(true);
    expect(isLiveOverlapWaitPhase(null)).toBe(true);
    expect(liveOverlapWaitBlockers([edge("x", "something-new")])).toEqual(["x"]);
  });

  it("collapses duplicates and returns a stable order", () => {
    expect(liveOverlapWaitBlockers([edge("RUFU-9"), edge("RUFU-627"), edge("RUFU-9", "freshness-pending")]))
      .toEqual(["RUFU-627", "RUFU-9"]);
  });
});

describe("findOverlapWaitCyclePartners", () => {
  it("names the partner of a mutual wait", () => {
    const partners = new Map<string, readonly string[]>([["RUFU-610", ["RUFU-563"]]]);
    expect(findOverlapWaitCyclePartners("RUFU-563", ["RUFU-610"], partners)).toEqual(["RUFU-610"]);
  });

  it("names the direct partner across a ring instead of the far card", () => {
    const partners = new Map<string, readonly string[]>([
      ["RUFU-687", ["RUFU-825"]],
      ["RUFU-825", ["RUFU-687"]],
    ]);
    expect(findOverlapWaitCyclePartners("RUFU-687", ["RUFU-825"], partners)).toEqual(["RUFU-825"]);
    // The three-card ring names the card this one waits on, which is the card the operator can act on.
    const ring = new Map<string, readonly string[]>([
      ["B", ["C"]],
      ["C", ["A"]],
    ]);
    expect(findOverlapWaitCyclePartners("A", ["B"], ring)).toEqual(["B"]);
  });

  it("accuses nobody when no edge comes back", () => {
    const partners = new Map<string, readonly string[]>([["B", ["C"]], ["C", ["D"]]]);
    expect(findOverlapWaitCyclePartners("A", ["B", "C"], partners)).toEqual([]);
    expect(findOverlapWaitCyclePartners("A", [], new Map())).toEqual([]);
  });

  it("stops at the hop bound rather than walking an unbounded chain", () => {
    const chain = new Map<string, readonly string[]>();
    for (let hop = 0; hop < OVERLAP_WAIT_CYCLE_MAX_HOPS + 3; hop += 1) chain.set(`n${hop}`, [`n${hop + 1}`]);
    expect(findOverlapWaitCyclePartners("A", ["n0"], chain)).toEqual([]);
    // The same chain closed exactly at the bound IS a cycle, and the bound is what makes it provable.
    const closed = new Map<string, readonly string[]>(chain);
    closed.set(`n${OVERLAP_WAIT_CYCLE_MAX_HOPS - 1}`, ["A"]);
    expect(findOverlapWaitCyclePartners("A", ["n0"], closed)).toEqual(["n0"]);
  });

  it("reports a self-wait as the one-card cycle it is", () => {
    expect(findOverlapWaitCyclePartners("RUFU-572", ["RUFU-572"], new Map())).toEqual(["RUFU-572"]);
  });

  it("treats an unread partner as no cycle proven, never as no cycle", () => {
    // A partner missing from the map is a card whose own waits could not be read. Silence is the honest answer.
    expect(findOverlapWaitCyclePartners("A", ["B"], new Map())).toEqual([]);
  });

  it("names every partner when one card withholds several waiters", () => {
    const partners = new Map<string, readonly string[]>([["B", ["A"]], ["C", ["A"]], ["D", ["E"]]]);
    expect(findOverlapWaitCyclePartners("A", ["B", "C", "D"], partners)).toEqual(["B", "C"]);
  });
});

describe("overlapWaitCycleNotice", () => {
  it("writes one line whose key is the partner set, not a pass counter", () => {
    const first = overlapWaitCycleNotice(["RUFU-610", "RUFU-563"], "2026-11-28T11:58:00.000Z")!;
    const again = overlapWaitCycleNotice(["RUFU-563", "RUFU-610"], "2026-11-28T12:30:00.000Z")!;
    expect(first.dedupeKey).toBe(again.dedupeKey);
    expect(first.dedupeKey).toBe("overlap-wait-cycle:RUFU-563+RUFU-610");
    // A changed cycle must be announced again, so the key carries membership.
    expect(overlapWaitCycleNotice(["RUFU-627"], "2026-11-28T11:58:00.000Z")!.dedupeKey)
      .not.toBe(first.dedupeKey);
  });

  it("writes the exported marker verbatim and never a repair command", () => {
    const notice = overlapWaitCycleNotice(["RUFU-563"], "2026-11-28T11:58:00.000Z")!;
    expect(notice.action.startsWith(OVERLAP_WAIT_CYCLE_LOG_MARKER)).toBe(true);
    expect(notice.action).toContain("RUFU-563");
    expect(notice.outcome).toContain("landing or resetting either side releases both");
    expect(notice.outcome).not.toMatch(/git |fn task |pnpm /);
    expect(notice.outcome.length).toBeLessThanOrEqual(240);
  });

  it("says nothing when there is no partner to name", () => {
    expect(overlapWaitCycleNotice([], "2026-11-28T11:58:00.000Z")).toBeNull();
    expect(overlapWaitCycleNotice([""], "2026-11-28T11:58:00.000Z")).toBeNull();
  });
});

/*
FNXC:OverlapWaitCycle 2026-11-28-11:58:
A code-construct guard, not a prose guard: it asserts that the reconciliation seam CALLS these functions, so
the detector cannot survive as dead code that every test above still greens. RUFU-466 is the motivating
failure - a named condition every lane was supposed to act on while no lane ever matched it. The pg wiring
test (`__tests__/postgres/overlap-wait-cycle.pg.test.ts`) proves the same thing against a real index where the
harness is provisioned; this assertion is the version that runs on a host that cannot create a database.
*/
describe("reconciliation seam wiring", () => {
  const seamSource = readFileSync(new URL("../task-store/overlap-wait-reconciliation.ts", import.meta.url), "utf8");

  it("calls the detector, the phase filter and the notice builder", () => {
    expect(seamSource).toContain("findOverlapWaitCyclePartners(");
    expect(seamSource).toContain("liveOverlapWaitBlockers(");
    expect(seamSource).toContain("overlapWaitCycleNotice(");
    expect(seamSource).toContain("cyclePartnerIds");
  });

  it("reads the reverse edges in the same transaction as the release decision", () => {
    const at = seamSource.indexOf("findOverlapWaitCyclePartners(");
    const txAt = seamSource.indexOf("transactionImmediate");
    expect(at).toBeGreaterThan(txAt);
    const reverseRead = seamSource.indexOf("taskOverlapWaits.taskId,", txAt);
    expect(reverseRead).toBeGreaterThan(-1);
    expect(reverseRead).toBeLessThan(at);
  });

  it("never lets the naming arm clear, cancel or resume anything", () => {
    const noticeAt = seamSource.indexOf("overlapWaitCycleNotice(");
    const arm = seamSource.slice(seamSource.lastIndexOf("if (cyclePartnerIds.length", noticeAt), noticeAt + 600);
    expect(arm).not.toMatch(/cancelTaskOverlapWaits|updateTask|status\s*:/);
  });
});
