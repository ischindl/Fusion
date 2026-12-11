/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
The cadence suite for the split checkout-emptiness freshness bound. One global 10 s TTL made every
retained card's proof re-run on every pass forever (the measured symptom: linear proof growth with
board age); the fix splits the bound BY PURPOSE - dormant/resting-card asks get a doubling backoff
capped at CHECKOUT_EMPTINESS_DORMANT_MAX_AGE_MS, dispatch/admission/capacity asks keep the short
bound, and destructive (reclaim) / granting (re-arm, merge re-entry) asks never read the cache at all.

Every proof-count assertion here is a subprocess COUNT from the injected exec, never a duration.
The fake clock advances a counter, so the 10 s / 300 s bounds are reached by arithmetic instead of
waiting. Real git stays owned by `checkout-emptiness.real-git.test.ts` and
`worktree/__tests__/git-proof-fork-count.test.ts`; what is pinned HERE is the cadence contract:
plateau vs held dispatch cost, the dispatch safety boundary, the never-reads-cache classes, the
key-miss reason taxonomy, invalidation resetting the backoff, and the FN-9175 sink health of the
two emitting lanes (`scheduler.ts`, `self-healing.ts`).
*/
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Scheduler } from "../scheduler.js";
import { getPromptPath } from "../execution/spec-staleness.js";
import { hasStepWorkEvidence } from "../executor/execution-rearm.js";
import { dormantCheckoutEmptinessForBlocker } from "../self-healing.js";
import { RUN_AUDIT_EMIT_TIMEOUT_MS } from "../util/emit-bounded-run-audit.js";
import {
  CHECKOUT_EMPTINESS_DORMANT_MAX_AGE_MS,
  CHECKOUT_EMPTINESS_PROOF_TTL_MS,
  checkoutEmptinessProverFor,
  invalidateEmptinessProofsForPath,
  proveDormantCheckoutEmptiness,
  readCheckoutEmptinessCadenceCounters,
  resetCheckoutEmptinessProversForTesting,
  resetEmptinessCadenceWindowsForTesting,
  type CheckoutEmptinessExec,
} from "../worktree/checkout-emptiness.js";
import type { Settings, Task, TaskStore } from "@fusion/core";

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
The sink-health matrix helpers follow `non-executor-run-audit-sink-health.test.ts`'s proven shape
(`sinkFor` + `settleBounded`) rather than importing from it: that file mocks `node:fs` globally
(existsSync -> true), which would corrupt this suite's fork-free lane-leg probe (`inspectLaneLegLocal`
reads the real filesystem to classify a retained checkout). The two suites stay independent.
*/
type SinkMode = "absent" | "throw" | "reject" | "pending";

function sinkFor(mode: SinkMode) {
  const recordRunAuditEvent = mode === "absent" ? undefined : vi.fn(() => {
    if (mode === "throw") throw new Error("sync audit failure");
    if (mode === "reject") return Promise.reject(new Error("rejected audit failure"));
    // "pending" never settles: the seam's own bounded timer is what must absorb it.
    return new Promise<void>(() => undefined);
  });
  return { mode, host: recordRunAuditEvent ? { recordRunAuditEvent } : {}, recordRunAuditEvent };
}

async function settleBounded<T>(sink: ReturnType<typeof sinkFor>, run: () => Promise<T> | T): Promise<T> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  vi.useFakeTimers();
  try {
    const pending = Promise.resolve().then(run);
    // The emitting lanes cross several resolved store awaits before the seam registers its bound.
    for (let turn = 0; turn < 4; turn += 1) {
      await vi.advanceTimersByTimeAsync(RUN_AUDIT_EMIT_TIMEOUT_MS + 1);
    }
    const result = await pending;
    await Promise.resolve();
    await Promise.resolve();
    expect(unhandled).toEqual([]);
    return result;
  } finally {
    process.off("unhandledRejection", onUnhandled);
    vi.useRealTimers();
  }
}

const ROOT_BASE = "/test/cadence";

interface Harness {
  rootDir: string;
  prover: ReturnType<typeof checkoutEmptinessProverFor>;
  calls: string[];
  advance: (ms: number) => void;
  setDirty: (dirty: boolean) => void;
}

/*
The counting exec answers the two proof commands and nothing else: a clean tree is `git status`
empty plus a zero-ahead `rev-list`; a dirty tree is a non-empty status, which returns `occupied`
before the identity loop is ever entered. Every git command the product runs is recorded, so a
"re-proved" assertion is a count, never a heuristic.
*/
function makeHarness(rootDir: string, options: { ttlMs?: number; maxEntries?: number } = {}): Harness {
  let clock = 1_000_000;
  let dirty = false;
  const calls: string[] = [];
  const exec: CheckoutEmptinessExec = async (command, execOptions) => {
    calls.push(`${command} @ ${execOptions.cwd}`);
    if (command.includes("status --porcelain")) {
      return { stdout: dirty ? " M work.txt\n" : "" };
    }
    if (command.includes("rev-list --count")) {
      return { stdout: dirty ? "3\n" : "0\n" };
    }
    return { stdout: "" };
  };
  const prover = checkoutEmptinessProverFor(rootDir, {
    execImpl: exec,
    integrationBranch: "main",
    now: () => clock,
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
  });
  return {
    rootDir,
    prover,
    calls,
    advance: (ms) => { clock += ms; },
    setDirty: (next) => { dirty = next; },
  };
}

function holderTask(id: string, worktree: string) {
  return {
    id,
    worktree,
    branch: `fusion/${id.toLowerCase()}`,
    baseCommitSha: "abc1234",
  } as never;
}

function countersFor(rootDir: string) {
  return readCheckoutEmptinessCadenceCounters(rootDir);
}

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
The scheduler stamps real-clock timestamps (`lastDispatchAt`) into its dispatch payloads, so a
hostile-sink run can never byte-match a healthy run on wall time. This normalizer blanks every
`*At` ISO timestamp on both sides before comparison; everything else (verdicts, classifications,
column moves, git call counts) is compared verbatim.
*/
function stripVolatileTimestamps(payloads: unknown[]): unknown[] {
  return JSON.parse(JSON.stringify(payloads, (key, value) =>
    (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && /At$/.test(key)
      ? "<ts>"
      : value),
  ));
}

beforeEach(() => {
  resetCheckoutEmptinessProversForTesting();
  resetEmptinessCadenceWindowsForTesting();
});

afterEach(() => {
  resetCheckoutEmptinessProversForTesting();
  resetEmptinessCadenceWindowsForTesting();
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
The symptom and the fix, in one run. Three cards asked on a 5 s cadence for twelve passes:
- the DORMANT lane plateaus after the first pass: 3 proofs total, then 33 stable reuses, because
  the doubling backoff (10 s -> 20 s -> ... -> capped at 300 s) outruns the pass cadence;
- the DISPATCH lane keeps today's cost exactly: a re-proof every third pass (12 s of age exceeds
  the 10 s bound), which is the pre-change linear growth the split exists to confine to the
  lanes that may not stretch.
The dispatch lane's numbers are the file's BEFORE measurement; the dormant lane's plateau is the
AFTER. Both are asserted in the same run so the comparison cannot drift between files.
*/
describe("cadence plateau (the measured symptom)", () => {
  const PASS_COUNT = 12;
  const PASS_MS = 5_000;

  async function runCadenceLane(rootDir: string, freshnessClass: "dispatch" | "dormant") {
    const harness = makeHarness(rootDir);
    const tasks = [0, 1, 2].map((index) => holderTask(`RUFU-CAD${index}`, `/wt/cadence-${index}`));
    const proofsPerPass: number[] = [];
    for (let pass = 0; pass < PASS_COUNT; pass += 1) {
      if (pass > 0) harness.advance(PASS_MS);
      const before = countersFor(rootDir).provenCount;
      const proofs = await harness.prover.proveTasks(tasks, { freshnessClass });
      for (const task of tasks) {
        expect(proofs.get(task.id)?.get("")).toBe("empty");
      }
      proofsPerPass.push(countersFor(rootDir).provenCount - before);
    }
    return { harness, proofsPerPass, counters: countersFor(rootDir) };
  }

  it("dormant asks plateau after the first pass while dispatch asks keep today's cost", async () => {
    const dormant = await runCadenceLane(`${ROOT_BASE}-plateau-dormant`, "dormant");
    expect(dormant.proofsPerPass).toEqual([3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(dormant.counters.provenCount).toBe(3);
    expect(dormant.counters.reusedCount).toBe(33);
    expect(dormant.counters.maxBackoffStage).toBe(11);

    const dispatch = await runCadenceLane(`${ROOT_BASE}-plateau-dispatch`, "dispatch");
    expect(dispatch.proofsPerPass).toEqual([3, 0, 0, 3, 0, 0, 3, 0, 0, 3, 0, 0]);
    expect(dispatch.counters.provenCount).toBe(12);
    expect(dispatch.counters.reusedCount).toBe(24);
    // The pre-change linear growth is the dispatch lane: it re-proves every third pass, forever.
    expect(dispatch.counters.provenCount).toBeGreaterThan(dormant.counters.provenCount);
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
The safety half of the split. The long window may serve a dormant ask an entry aged past the short
bound, but the dispatch ask - which decides admission and capacity - must re-prove the moment the
entry crosses 10 s, exactly as before. Both halves are the same trace: the entry is lifted past the
dispatch bound by dormant reuses, then the two classes are asked at the same age.
*/
describe("dispatch safety (the short bound never widens)", () => {
  it("never serves an entry aged past the short bound to a dispatch ask, and the dormant ask at the same age IS served", async () => {
    const harness = makeHarness(`${ROOT_BASE}-dispatch-safety`);
    const task = holderTask("RUFU-DS", "/wt/cadence-ds");
    // Warm the entry through the dormant lane so the backoff lifts it past the dispatch bound.
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    harness.advance(5_000);
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    // Now 12 s old: inside the dormant bound (stage 1 -> 20 s), past the dispatch bound (10 s).
    harness.advance(7_000);

    const before = harness.calls.length;
    const dispatchVerdict = await harness.prover.proveTask(task); // undeclared ask = dispatch
    expect(dispatchVerdict.get("")).toBe("empty");
    expect(harness.calls.length).toBeGreaterThan(before);
    expect(countersFor(harness.rootDir).reprovenReasons.aged).toBe(1);

    // The dispatch re-prove refreshed the entry, so the very next dormant ask reuses it.
    const afterReprove = harness.calls.length;
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    expect(harness.calls.length).toBe(afterReprove);
  });

  it("serves a dormant ask an entry aged past the short bound while the backoff still holds", async () => {
    const harness = makeHarness(`${ROOT_BASE}-dormant-serve`);
    const task = holderTask("RUFU-DR", "/wt/cadence-dr");
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    harness.advance(5_000);
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    harness.advance(7_000); // 12 s old

    const before = harness.calls.length;
    const verdict = await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    expect(verdict.get("")).toBe("empty");
    // The whole point of the long window: zero git calls for an aged-but-within-backoff entry.
    expect(harness.calls.length).toBe(before);
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
Granting polarity: `occupied` is what GRANTS a re-arm, so an aged cached `occupied` may never
license one - and symmetrically, an aged cached `empty` is never consumed as "no evidence" when the
tree has since become dirty. `hasStepWorkEvidence` is the single shared enforcement point: the
execution re-arm ladder and the merge re-entry ladder (merge-rearm.ts) both reach the prover through
it, so pinning it here pins both ladders.
*/
describe("granting safety (hasStepWorkEvidence is the shared enforcement point)", () => {
  function rarmDeps(harness: Harness) {
    return {
      store: {
        getRootDir: () => harness.rootDir,
        // Rejecting settings keeps the granting ask off the integration-branch resolver: this suite
        // measures the prover's cache behavior, not branch resolution.
        getSettings: async () => { throw new Error("no settings fixture"); },
      } as unknown as TaskStore,
      emptinessProver: harness.prover,
    };
  }

  it("never grants a re-arm from an aged cached `occupied`", async () => {
    const harness = makeHarness(`${ROOT_BASE}-grant-occupied`);
    const task = holderTask("RUFU-G1", "/wt/cadence-g1") as never;
    harness.setDirty(true);
    const first = await hasStepWorkEvidence(rarmDeps(harness), task);
    expect(first.hasEvidence).toBe(true);
    expect(first.verdicts).toContain("occupied");
    const afterFirst = harness.calls.length;

    // The tree is clean now and the entry is aged past every bound: the cached `occupied` must NOT grant.
    harness.setDirty(false);
    harness.advance(CHECKOUT_EMPTINESS_PROOF_TTL_MS + 5_000);
    const second = await hasStepWorkEvidence(rarmDeps(harness), task);
    expect(second.hasEvidence).toBe(false);
    expect(harness.calls.length).toBeGreaterThan(afterFirst);
    // A never-reads-cache class classifies its re-prove as `forced`.
    expect(countersFor(harness.rootDir).reprovenReasons.forced).toBeGreaterThanOrEqual(1);
  });

  it("never consumes an aged cached `empty` as evidence", async () => {
    const harness = makeHarness(`${ROOT_BASE}-grant-empty`);
    const task = holderTask("RUFU-G2", "/wt/cadence-g2") as never;
    const first = await hasStepWorkEvidence(rarmDeps(harness), task);
    expect(first.hasEvidence).toBe(false);
    const afterFirst = harness.calls.length;

    // The tree becomes dirty and the entry ages past the dormant cap: the granting ask must re-prove.
    harness.setDirty(true);
    harness.advance(CHECKOUT_EMPTINESS_DORMANT_MAX_AGE_MS + 1_000);
    const second = await hasStepWorkEvidence(rarmDeps(harness), task);
    expect(second.hasEvidence).toBe(true);
    expect(harness.calls.length).toBeGreaterThan(afterFirst);
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
Destructive polarity: the reclaim widening declares `freshnessClass: "destructive"` (with `force:
true` at the call site). The class ALONE must never read the cache - force is the belt, the class is
the braces - so a warm cache never answers a force-remove ask. The forwarding through
`proveDormantCheckoutEmptiness` is the enforcement point: without it the class would be declared at
the call site and silently dropped.
*/
describe("destructive safety (reclaim widening never reads the cache)", () => {
  it("forces a real proof with the force flag, with the class alone, and never blocks a later dormant reuse", async () => {
    const rootDir = `${ROOT_BASE}-destructive`;
    const harness = makeHarness(rootDir);
    const task = holderTask("RUFU-X1", "/wt/cadence-x1");
    await harness.prover.proveTask(task); // warm via the dispatch class
    const warm = harness.calls.length;
    await harness.prover.proveTask(task); // cache hit: no new git
    expect(harness.calls.length).toBe(warm);

    // The reclaim widening's exact shape: destructive class + force.
    const forced = await proveDormantCheckoutEmptiness({
      rootDir,
      settings: {} as Settings,
      candidates: [task],
      freshnessClass: "destructive",
      force: true,
    });
    expect(forced.get("RUFU-X1")?.get("")).toBe("empty");
    expect(harness.calls.length).toBeGreaterThan(warm);

    // The class ALONE never reads the cache, force or not.
    const warm2 = harness.calls.length;
    await proveDormantCheckoutEmptiness({
      rootDir,
      settings: {} as Settings,
      candidates: [task],
      freshnessClass: "destructive",
    });
    expect(harness.calls.length).toBeGreaterThan(warm2);

    // Contrast: a dormant ask right after IS served from the refreshed entry.
    const warm3 = harness.calls.length;
    await proveDormantCheckoutEmptiness({
      rootDir,
      settings: {} as Settings,
      candidates: [task],
      freshnessClass: "dormant",
    });
    expect(harness.calls.length).toBe(warm3);
    expect(countersFor(rootDir).reprovenReasons.forced).toBeGreaterThanOrEqual(2);
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
The reason taxonomy is observable at the seam that knows why the cache did not answer. A re-based
checkout changes the entry KEY (the base chain is embedded in it), so the miss must report
`base-changed` - never `aged`, which would claim a staleness that did not happen.
*/
describe("base-chain reuse (a key miss, not an expiry)", () => {
  it("reports `base-changed` and never `aged` when the recorded base is re-pointed", async () => {
    const rootDir = `${ROOT_BASE}-base-chain`;
    const harness = makeHarness(rootDir);
    const task = holderTask("RUFU-BC", "/wt/cadence-bc");
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    const warm = harness.calls.length;
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    expect(harness.calls.length).toBe(warm); // served from cache

    // The operator re-points the recorded base: the entry KEY changes, so this is a miss.
    const rebased = { ...task, baseCommitSha: "def5678" } as never;
    await harness.prover.proveTask(rebased, { freshnessClass: "dormant" });
    expect(harness.calls.length).toBeGreaterThan(warm);
    const counters = countersFor(rootDir);
    expect(counters.reprovenReasons["base-changed"]).toBe(1);
    expect(counters.reprovenReasons.aged ?? 0).toBe(0);
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
Invalidation is the other backoff reset. A dropped verdict must make the next ask re-prove with
reason `absent` (no entry for the path remains), and the re-prove re-enters the schedule at stage 0
instead of inheriting the lifted backoff.
*/
describe("invalidation resets the backoff", () => {
  it("drops the verdict, re-proves on the next ask, and reports `absent`", async () => {
    const rootDir = `${ROOT_BASE}-invalidation`;
    const harness = makeHarness(rootDir);
    const task = holderTask("RUFU-I", "/wt/cadence-i");
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    harness.advance(5_000);
    await harness.prover.proveTask(task, { freshnessClass: "dormant" }); // reuse, stage 1
    expect(countersFor(rootDir).invalidatedCount).toBe(0);

    invalidateEmptinessProofsForPath(rootDir, "/wt/cadence-i");
    expect(countersFor(rootDir).invalidatedCount).toBe(1);

    const before = harness.calls.length;
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    expect(harness.calls.length).toBeGreaterThan(before);
    expect(countersFor(rootDir).reprovenReasons.absent).toBeGreaterThanOrEqual(1);
    // The re-prove reset the backoff: two real proofs now, and the entry is young again.
    expect(countersFor(rootDir).provenCount).toBe(2);
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
The bounds themselves: the dormant entry is never served past the hard cap (still reusable exactly
at it), a project `ttlMs` floors every class, and an evicted entry costs one proof but never a stale
read. These are the arithmetic edges the plateau trace relies on.
*/
describe("backoff bounds", () => {
  it("is never served past the dormant hard cap, and is still reusable exactly at it", async () => {
    const rootDir = `${ROOT_BASE}-cap`;
    const harness = makeHarness(rootDir);
    const task = holderTask("RUFU-CAP", "/wt/cadence-cap");
    await harness.prover.proveTask(task, { freshnessClass: "dormant" }); // t=0
    // Lift the backoff with dense dormant reuses until the age bound reaches the cap.
    for (let step = 0; step < 6; step += 1) {
      harness.advance(5_000);
      await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    }
    // At t=30 s the age bound is min(10 s * 2^6, 300 s) = 300 s and nextEligibleAt = 330 s.
    harness.advance(270_000); // t=300 s: exactly the cap.
    const before = harness.calls.length;
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    expect(harness.calls.length).toBe(before); // served at exactly the cap

    harness.advance(1); // one millisecond past the cap.
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    expect(harness.calls.length).toBeGreaterThan(before);
    expect(countersFor(rootDir).reprovenReasons.aged).toBe(1);
  });

  it("floors every class at a project ttlMs larger than the short bound", async () => {
    const harness = makeHarness(`${ROOT_BASE}-floor`, { ttlMs: 30_000 });
    const task = holderTask("RUFU-FLOOR", "/wt/cadence-floor");
    await harness.prover.proveTask(task, { freshnessClass: "dormant" });
    harness.advance(15_000);
    const before = harness.calls.length;
    // An undeclared (dispatch) ask at 15 s is still inside the 30 s project floor: served.
    await harness.prover.proveTask(task);
    expect(harness.calls.length).toBe(before);
  });

  it("an evicted entry costs one proof and never a stale read", async () => {
    const harness = makeHarness(`${ROOT_BASE}-evict`, { maxEntries: 1 });
    const first = holderTask("RUFU-E1", "/wt/cadence-e1");
    const second = holderTask("RUFU-E2", "/wt/cadence-e2");
    await harness.prover.proveTask(first, { freshnessClass: "dormant" });
    await harness.prover.proveTask(second, { freshnessClass: "dormant" }); // evicts the first entry
    harness.advance(1_000);
    const before = harness.calls.length;
    const verdict = await harness.prover.proveTask(first, { freshnessClass: "dormant" });
    expect(verdict.get("")).toBe("empty");
    // A miss re-proves; it never answers from an entry that is no longer held.
    expect(harness.calls.length).toBeGreaterThan(before);
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
Both polarities at once: an aged verdict must flip in EITHER direction - a clean entry that became
dirty re-proves to `occupied`, and a dirty entry that became clean re-proves to `empty`. An aged
verdict that merely expired would leave the stale answer in place one more pass.
*/
describe("both polarities at once", () => {
  it("flips an aged verdict in either direction and never leaves it stale", async () => {
    const emptyToOccupied = makeHarness(`${ROOT_BASE}-polarity-1`);
    const taskOne = holderTask("RUFU-P1", "/wt/cadence-p1");
    await emptyToOccupied.prover.proveTask(taskOne, { freshnessClass: "dormant" });
    emptyToOccupied.setDirty(true);
    emptyToOccupied.advance(CHECKOUT_EMPTINESS_DORMANT_MAX_AGE_MS + 1_000);
    const first = await emptyToOccupied.prover.proveTask(taskOne, { freshnessClass: "dormant" });
    expect(first.get("")).toBe("occupied");

    const occupiedToEmpty = makeHarness(`${ROOT_BASE}-polarity-2`);
    const taskTwo = holderTask("RUFU-P2", "/wt/cadence-p2");
    occupiedToEmpty.setDirty(true);
    await occupiedToEmpty.prover.proveTask(taskTwo, { freshnessClass: "dormant" });
    occupiedToEmpty.setDirty(false);
    occupiedToEmpty.advance(CHECKOUT_EMPTINESS_DORMANT_MAX_AGE_MS + 1_000);
    const second = await occupiedToEmpty.prover.proveTask(taskTwo, { freshnessClass: "dormant" });
    expect(second.get("")).toBe("empty");
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
Class-locked agreement and one proof per card. Two asks of the SAME class within the bound answer
from the same proof with no second git cost (the scheduler and the gridlock detector cannot
disagree on one holder), and one fan-out proves each card exactly once - the two capacity call
sites share one fan-out structurally, so per-card cost is measured at the fan-out itself.
*/
describe("class-locked agreement", () => {
  it("two asks of the same class within the bound answer from the same proof with no second git cost", async () => {
    const harness = makeHarness(`${ROOT_BASE}-agreement`);
    const task = holderTask("RUFU-AG", "/wt/cadence-ag");
    const first = await harness.prover.proveTask(task, { freshnessClass: "dispatch" });
    const afterFirst = harness.calls.length;
    harness.advance(CHECKOUT_EMPTINESS_PROOF_TTL_MS - 1_000);
    const second = await harness.prover.proveTask(task, { freshnessClass: "dispatch" });
    expect(harness.calls.length).toBe(afterFirst);
    expect(second.get("")).toBe(first.get(""));
  });

  it("one fan-out proves each card exactly once and the second fan-out reuses", async () => {
    const harness = makeHarness(`${ROOT_BASE}-one-proof`);
    const tasks = [holderTask("RUFU-O1", "/wt/cadence-o1"), holderTask("RUFU-O2", "/wt/cadence-o2")];
    const first = await harness.prover.proveTasks(tasks, { freshnessClass: "dispatch" });
    expect(first.get("RUFU-O1")?.get("")).toBe("empty");
    expect(first.get("RUFU-O2")?.get("")).toBe("empty");
    // Clean tree: one `git status` + one `rev-list` per card, nothing more.
    expect(harness.calls.length).toBe(4);
    const afterFirst = harness.calls.length;
    const second = await harness.prover.proveTasks(tasks, { freshnessClass: "dispatch" });
    expect(harness.calls.length).toBe(afterFirst);
    expect(second.get("RUFU-O1")?.get("")).toBe("empty");
    expect(second.get("RUFU-O2")?.get("")).toBe("empty");
    expect(countersFor(harness.rootDir).provenCount).toBe(2);
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
Counter honesty: the cadence counters describe proofs that actually ran. A candidate with no
checkout changes nothing, and the counter read itself is a pure registry lookup - it performs no git
for any root, known or unknown, so an operator diagnostic can never become a proof fan-out.
*/
describe("counter honesty", () => {
  it("a candidate with no checkout changes no counter and runs no git", async () => {
    const harness = makeHarness(`${ROOT_BASE}-honest`);
    const before = countersFor(harness.rootDir);
    const noCheckout = { id: "RUFU-NC", branch: "fusion/nc", baseCommitSha: "abc" } as never;
    const result = await harness.prover.proveTask(noCheckout, { freshnessClass: "dispatch" });
    expect(result.size).toBe(0);
    const after = countersFor(harness.rootDir);
    expect(after.provenCount).toBe(before.provenCount);
    expect(after.reusedCount).toBe(before.reusedCount);
    expect(after.invalidatedCount).toBe(before.invalidatedCount);
    expect(harness.calls.length).toBe(0);
  });

  it("the counter read performs no git for any root, known or unknown", async () => {
    const harness = makeHarness(`${ROOT_BASE}-honest-read`);
    const zeros = { reusedCount: 0, provenCount: 0, invalidatedCount: 0, reprovenReasons: {}, maxBackoffStage: 0 };
    const before = harness.calls.length;
    // An unregistered root answers the empty shape; it never triggers a proof.
    expect(countersFor("/test/no-such-root")).toEqual(zeros);
    // With only this (idle) prover registered, the aggregate is the same empty shape.
    expect(readCheckoutEmptinessCadenceCounters()).toEqual(zeros);
    expect(harness.calls.length).toBe(before);
  });
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
The scheduler lane end to end: a real `Scheduler.schedule()` pass over a todo holder with a retained
checkout, a real prover registered at the store's rootDir with the counting exec, and the cadence
emit observed through the store's `recordRunAuditEvent`. The pass-level facts pinned here:
- one bounded row per candidate-bearing pass (mutationType, domain, target, metadata shape);
- no candidates, no row;
- the shared-core cooldown window bounds a sustained candidate set to one row per window;
- FN-9175 sink health: an absent, throwing, rejecting, or hanging sink leaves proof, reuse, and
  every classification decision identical.
The store surface mirrors `scheduler-overlap-starvation.test.ts`'s proven fake (plan documents,
PASSED_PLAN_REVIEW, moveTaskIf delegation); the proof is a REAL prover here, not the mock that file
uses, because the cadence counters are the subject.
*/
describe("scheduler cadence emit (the dispatch lane)", () => {
  const tasksRoot = mkdtempSync(join(tmpdir(), "fusion-rufu487-cadence-"));
  afterAll(() => rmSync(tasksRoot, { recursive: true, force: true }));

  const PASSED_PLAN_REVIEW = {
    workflowStepId: "plan-review",
    workflowStepName: "Plan Review",
    status: "passed" as const,
    source: "node" as const,
    phase: "pre-merge" as const,
  };

  function makeTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "FN-001",
      title: "task",
      description: "",
      column: "todo",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      workflowStepResults: [PASSED_PLAN_REVIEW],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ...overrides,
    } as Task;
  }

  function createCadenceStore(
    tasks: Task[],
    scopes: Record<string, string[]>,
    recordRunAuditEvent?: (input: unknown) => unknown,
  ): TaskStore {
    for (const task of tasks) {
      mkdirSync(join(tasksRoot, task.id), { recursive: true });
      writeFileSync(getPromptPath(tasksRoot, task.id), `# ${task.title}\n\nPlanned fixture plan for ${task.id}.\n`, "utf8");
    }
    const updateTask = vi.fn(async (id: string, patch: Partial<Task>) => {
      const task = tasks.find((candidate) => candidate.id === id);
      if (task) Object.assign(task, patch);
      return task as Task;
    });
    const updateTaskAtomic = vi.fn(async (
      id: string,
      updater: (live: Task) => Partial<Task> | null | undefined | Promise<Partial<Task> | null | undefined>,
    ) => {
      const task = tasks.find((candidate) => candidate.id === id);
      if (!task) throw new Error(`Task ${id} missing`);
      const patch = await updater(task);
      if (!patch || Object.values(patch).every((value) => value === undefined)) return task;
      Object.assign(task, patch);
      return task;
    });
    const moveTask = vi.fn(async (id: string, column: Task["column"]) => {
      const task = tasks.find((candidate) => candidate.id === id);
      if (task) task.column = column;
      return task as Task;
    });
    const moveTaskIf = vi.fn(async (id: string, column: Task["column"], predicate: (live: Task) => boolean | Promise<boolean>) => {
      const task = tasks.find((candidate) => candidate.id === id);
      if (!task) return { task: task as unknown as Task, moved: false };
      if (!(await predicate(task)) || task.column === column) return { task, moved: false };
      const movedTask = await moveTask(id, column);
      return { task: movedTask ?? task, moved: true };
    });
    return {
      listTasks: vi.fn(async () => tasks),
      getSettings: vi.fn(async () => ({ maxConcurrent: 1, maxWorktrees: 10, groupOverlappingFiles: true })),
      updateSettings: vi.fn(async () => ({ maxConcurrent: 1, maxWorktrees: 10, groupOverlappingFiles: true })),
      parseFileScopeFromPrompt: vi.fn(async (id: string) => scopes[id] ?? []),
      updateTask,
      updateTaskAtomic,
      moveTask,
      moveTaskIf,
      getTask: vi.fn(async (id: string) => tasks.find((task) => task.id === id) ?? null),
      logEntry: vi.fn(async () => undefined),
      transitionQueuedEpisode: vi.fn(async (id: string, transition: { signature: string; blockedBy: string | null; overlapBlockedBy: string | null; action: string }) => {
        const task = tasks.find((candidate) => candidate.id === id)!;
        await updateTask(id, {
          status: "queued",
          blockedBy: transition.blockedBy,
          overlapBlockedBy: transition.overlapBlockedBy,
        });
        task.queuedLogEpisodeSignature = transition.signature;
        return { appended: true, task };
      }),
      getRootDir: vi.fn(() => CADENCE_SCHEDULER_ROOT),
      getTasksDir: vi.fn(() => tasksRoot),
      on: vi.fn(),
      off: vi.fn(),
      ...(recordRunAuditEvent ? { recordRunAuditEvent } : {}),
    } as unknown as TaskStore;
  }

  const CADENCE_SCHEDULER_ROOT = "/test/cadence-scheduler";

  interface PassResult {
    gitCalls: number;
    onScheduleCalls: unknown[];
    taskStates: Array<{ id: string; column: string; status: string | null; blockedBy: string | null; overlapBlockedBy: string | null }>;
    cadenceRows: unknown[];
  }

  async function runSchedulerPass(options: {
    mode?: SinkMode;
    tasks?: Task[];
    scopes?: Record<string, string[]>;
    recordRunAuditEvent?: (input: unknown) => unknown;
    healthy?: boolean;
  } = {}): Promise<PassResult> {
    resetCheckoutEmptinessProversForTesting();
    resetEmptinessCadenceWindowsForTesting();
    const harness = makeHarness(CADENCE_SCHEDULER_ROOT);
    const tasks = options.tasks ?? [
      makeTask({
        id: "FN-HOLDER",
        worktree: "/wt/cadence-scheduler-holder",
        branch: "fusion/fn-holder",
        baseCommitSha: "abc1234",
      }),
      makeTask({ id: "FN-CAND", branch: "fusion/fn-cand" }),
    ];
    const scopes = options.scopes ?? {
      "FN-HOLDER": ["packages/engine/src/cadence.ts"],
      "FN-CAND": ["packages/engine/src/cadence.ts"],
    };
    const healthyRecord = vi.fn(async () => undefined);
    const record = options.healthy
      ? healthyRecord
      : options.mode === "absent"
        ? undefined
        : options.mode
          ? sinkFor(options.mode).recordRunAuditEvent as unknown as (input: unknown) => unknown
          : options.recordRunAuditEvent;
    const store = createCadenceStore(tasks, scopes, record);
    const onSchedule = vi.fn();
    const scheduler = new Scheduler(store, { onSchedule });
    (scheduler as any).running = true;

    const sink = options.mode && !options.healthy ? sinkFor(options.mode) : undefined;
    const run = async () => {
      await scheduler.schedule();
      return {
        gitCalls: harness.calls.length,
        onScheduleCalls: onSchedule.mock.calls,
        taskStates: tasks.map((task) => ({
          id: task.id,
          column: task.column,
          status: task.status ?? null,
          blockedBy: task.blockedBy ?? null,
          overlapBlockedBy: task.overlapBlockedBy ?? null,
        })),
        cadenceRows: (record as ReturnType<typeof vi.fn> | undefined)?.mock.calls
          .filter(([input]) => (input as { mutationType?: string }).mutationType === "worktree:emptiness-proof-cadence")
          .map(([input]) => input) ?? [],
      };
    };
    const result = sink ? await settleBounded(sink, run) : await run();
    return result;
  }

  it("emits one bounded cadence row per candidate-bearing pass with the exact metadata shape", async () => {
    const result = await runSchedulerPass({ healthy: true });
    expect(result.cadenceRows).toHaveLength(1);
    const row = result.cadenceRows[0] as {
      agentId: string;
      runId: string;
      domain: string;
      mutationType: string;
      target: string;
      metadata: Record<string, unknown>;
    };
    expect(row.agentId).toBe("scheduler");
    expect(row.runId).toMatch(/^checkout-emptiness-cadence:scheduler:dispatch:/);
    expect(row.domain).toBe("git");
    expect(row.mutationType).toBe("worktree:emptiness-proof-cadence");
    expect(row.target).toBe("checkout-emptiness");
    expect(row.metadata).toEqual({
      /*
      The cadence fan-out REUSED, it did not prove: the capacity admission pass earlier in the same
      schedule() call (scheduler.ts's `persistedWorktreeHolderTaskIdsFromStore`) already proved
      FN-HOLDER under the same `dispatch` class-locked bound, so the admission fan-out spent zero
      git. That intra-pass sharing IS the invariant this test pins: one proof per holder per bound,
      whatever number of lanes ask for it.
      */
      candidates: 1,
      reusedCount: 1,
      provenCount: 0,
      backoffStage: 1,
      reprovenReason: "none",
      freshnessClass: "dispatch",
    });
    // The holder was proven exactly once (clean tree: one `git status` + one `rev-list`).
    expect(result.gitCalls).toBe(2);
    expect(countersFor(CADENCE_SCHEDULER_ROOT).provenCount).toBe(1);
  });

  it("emits no row when the pass has no candidates", async () => {
    const result = await runSchedulerPass({
      healthy: true,
      // An in-progress holder is a WIP-lane card: the candidate gate excludes it, so the pass proves nothing.
      tasks: [makeTask({ id: "FN-WIP", column: "in-progress", worktree: "/wt/cadence-scheduler-wip", branch: "fusion/fn-wip", baseCommitSha: "abc1234" })],
    });
    expect(result.cadenceRows).toHaveLength(0);
    /*
    The residual git is NOT the cadence fan-out: a zero-candidate fan-out returns before touching
    git, and the absence of a row proves it had no candidates. The two calls are the capacity
    admission pass proving the in-progress holder's checkout - a different fan-out with its own
    job, class-locked to the same short bound.
    */
    expect(result.gitCalls).toBe(2);
  });

  it("bounds a sustained candidate set to one row per cooldown window", async () => {
    resetCheckoutEmptinessProversForTesting();
    resetEmptinessCadenceWindowsForTesting();
    const harness = makeHarness(CADENCE_SCHEDULER_ROOT);
    const tasks = [
      makeTask({ id: "FN-HOLDER", worktree: "/wt/cadence-scheduler-holder", branch: "fusion/fn-holder", baseCommitSha: "abc1234" }),
      makeTask({ id: "FN-CAND", branch: "fusion/fn-cand" }),
    ];
    const record = vi.fn(async () => undefined);
    const store = createCadenceStore(tasks, {
      "FN-HOLDER": ["packages/engine/src/cadence.ts"],
      "FN-CAND": ["packages/engine/src/cadence.ts"],
    }, record);
    const scheduler = new Scheduler(store);
    (scheduler as any).running = true;

    await scheduler.schedule();
    const firstPassRows = record.mock.calls.filter(([input]) => (input as { mutationType?: string }).mutationType === "worktree:emptiness-proof-cadence");
    expect(firstPassRows).toHaveLength(1);

    // A second pass inside the same window: the holder is now a cache reuse, and the window is
    // already claimed, so NO second row lands.
    await scheduler.schedule();
    const secondPassRows = record.mock.calls.filter(([input]) => (input as { mutationType?: string }).mutationType === "worktree:emptiness-proof-cadence");
    expect(secondPassRows).toHaveLength(1);
    // The reuse is visible in the counters: the second pass proved nothing new.
    expect(countersFor(CADENCE_SCHEDULER_ROOT).provenCount).toBe(1);
    // Several class-locked lanes (capacity, admission, dispatch gate) reuse the one proof per pass;
    // the exact reuse count is order-coupled, the single proof is the invariant.
    expect(countersFor(CADENCE_SCHEDULER_ROOT).reusedCount).toBeGreaterThanOrEqual(2);
    expect(harness.calls.length).toBe(2);
  });

  /*
  FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
  FN-9175 sink health for the scheduler lane. The cadence row is the LAST statement before the
  classification loop, emitted through the bounded seam and voided: an absent, throwing, rejecting,
  or hanging sink must leave proof, reuse, and every classification decision byte-identical to the
  healthy run. The comparison baseline is the healthy mode's own result, captured in the same run.
  */
  it.each<SinkMode>(["absent", "throw", "reject", "pending"])(
    "leaves proof, reuse, and every decision identical with a %s audit sink",
    async (mode) => {
      const baseline = await runSchedulerPass({ healthy: true });
      const hostile = await runSchedulerPass({ mode });
      expect(hostile.gitCalls).toBe(baseline.gitCalls);
      expect(stripVolatileTimestamps(hostile.onScheduleCalls)).toEqual(stripVolatileTimestamps(baseline.onScheduleCalls));
      expect(hostile.taskStates).toEqual(baseline.taskStates);
    },
  );
});

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
The self-healing lane end to end: `dormantCheckoutEmptinessForBlocker` is the dormancy-blocker ask
(the only class the long window reaches). The FN-9175 matrix drives it with hostile stores and
compares the returned proof and the git calls against the healthy run: telemetry must never alter,
delay, or swallow the verdict that decides whether a blocker's lease may be released.
*/
describe("self-healing cadence emit (the dormant lane)", () => {
  function blockerTask(): Task {
    return {
      id: "RUFU-B",
      worktree: "/wt/cadence-sink-blocker",
      branch: "fusion/rufu-487",
      baseCommitSha: "abc1234",
      column: "todo",
      deletedAt: null,
    } as unknown as Task;
  }

  async function runDormantBlocker(mode: SinkMode | "healthy") {
    resetCheckoutEmptinessProversForTesting();
    resetEmptinessCadenceWindowsForTesting();
    const rootDir = `/test/cadence-sh-${mode}`;
    const harness = makeHarness(rootDir);
    const sink = mode === "healthy" ? undefined : sinkFor(mode);
    const record = mode === "healthy" ? vi.fn(async () => undefined) : sink?.recordRunAuditEvent;
    const store = {
      ...(record ? { recordRunAuditEvent: record } : {}),
      getRootDir: () => rootDir,
    } as unknown as TaskStore;

    const run = async () => {
      const proof = await dormantCheckoutEmptinessForBlocker(
        store,
        {} as Settings,
        blockerTask(),
        { isWipColumn: false, isReviewColumn: false, isTerminalColumn: false },
        new Map(),
      );
      return {
        verdict: proof?.get("") ?? null,
        gitCalls: harness.calls.length,
        cadenceRows: (record as ReturnType<typeof vi.fn> | undefined)?.mock.calls
          .filter(([input]) => (input as { mutationType?: string }).mutationType === "worktree:emptiness-proof-cadence")
          .map(([input]) => input) ?? [],
      };
    };
    return sink ? await settleBounded(sink, run) : await run();
  }

  it("proves the blocker, reuses nothing stale, and emits the dormant-class row on a healthy sink", async () => {
    const result = await runDormantBlocker("healthy");
    expect(result.verdict).toBe("empty");
    // Clean fixture: one `git status` + one `rev-list`.
    expect(result.gitCalls).toBe(2);
    expect(result.cadenceRows).toHaveLength(1);
    const row = result.cadenceRows[0] as { agentId: string; domain: string; target: string; metadata: Record<string, unknown> };
    expect(row.agentId).toBe("self-healing");
    expect(row.domain).toBe("git");
    expect(row.target).toBe("checkout-emptiness");
    expect(row.metadata.freshnessClass).toBe("dormant");
    expect(row.metadata.candidates).toBe(1);
  });

  it.each<SinkMode>(["absent", "throw", "reject", "pending"])(
    "leaves the blocker proof and every git call identical with a %s audit sink",
    async (mode) => {
      const baseline = await runDormantBlocker("healthy");
      const hostile = await runDormantBlocker(mode);
      expect(hostile.verdict).toBe(baseline.verdict);
      expect(hostile.gitCalls).toBe(baseline.gitCalls);
    },
  );
});