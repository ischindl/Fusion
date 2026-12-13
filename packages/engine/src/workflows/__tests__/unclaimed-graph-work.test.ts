/*
FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
The acceptance suite for the pure decision seam. Every code in the closed set gets its own case,
plus the data states the card set was clustered on: `attempt > 0`, `waitReason` NULL vs `"capacity"`,
a `failed` item, and `status` NULL / `"failed"` / `"stuck-killed"` / `"queued"`. A new code with no
case here is a hole the next sweep will fall into, so this file is the ledger of what the seam
promises.

FNXC:UnclaimedWorkOwnerReachability 2026-11-24-11:21 (RUFU-1177):
Two of the states this ledger originally recorded encoded an UNREACHABLE owner and were rewritten to the
new truth rather than left green: `status === "queued"` naming `hold-release-sweep` from any lane, and a
terminal row with `attempt > 0` or a `waitReason` stamp naming `stranded-continuation-reclaim`. What this
file now additionally promises is stated as one invariant and tested as one: an `owned-elsewhere` whose
deciding row is already terminal must name an owner that can act on that row. `queued` is no longer a
single-row table entry — its answer depends on lane and on the blocker columns, so it has its own
describe block covering the combination.
*/
import { describe, expect, it } from "vitest";
import type { WorkflowWorkItem } from "@fusion/core";
import {
  UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS,
  UNCLAIMED_GRAPH_WORK_DRAIN_PROGRESS_GRACE_MS,
  UNCLAIMED_GRAPH_WORK_LEASE_UNTOUCHED_MS,
  UNCLAIMED_GRAPH_WORK_MAX_REDRIVES,
  UNCLAIMED_GRAPH_WORK_STALENESS_MS,
  evaluateUnclaimedGraphWork,
  unclaimedGraphWorkSignature,
  unclaimedWorkMeansStarved,
  type UnclaimedGraphWorkCode,
  type UnclaimedGraphWorkInput,
} from "../unclaimed-graph-work.js";

const NOW = Date.parse("2026-11-17T00:00:00.000Z");
const STALE = new Date(NOW - UNCLAIMED_GRAPH_WORK_STALENESS_MS - 60_000).toISOString();
/** A POSITIVE measurement that the pump is behind. A NULL age means "unobserved", which is not starvation. */
const PUMP_BEHIND_MS = UNCLAIMED_GRAPH_WORK_DRAIN_PROGRESS_GRACE_MS * 3;

const PLANNING_LANES = new Set(["todo", "hold", "triage"]);
const WIP_LANES = new Set(["in-progress"]);
/*
FNXC:UnclaimedWorkOwnerReachability 2026-11-24-11:21 (RUFU-1177):
Deliberately NARROWER than PLANNING_LANES: `todo` and `triage` carry the intake trait, which makes them
planning lanes but NOT lanes the hold/release sweep reads. A fixture that set holdColumns = planningColumns
could not express the false-owner bug at all, which is why the two are separate inputs.
*/
const HOLD_LANES = new Set(["hold"]);

function row(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: "WI-1",
    runId: "RUN-1",
    taskId: "RUFU-TEST",
    nodeId: "plan-review",
    kind: "task",
    state: "runnable",
    attempt: 0,
    retryAfter: null,
    deferredSince: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastError: null,
    blockedReason: null,
    stableWorkflowRunId: "RUN-1",
    continuationSequence: 1,
    waitReason: "planning",
    sourceColumn: "todo",
    targetColumn: "in-progress",
    irHash: null,
    principalAgentId: null,
    workflowRole: "triage",
    authorityKind: "role-pool",
    nodeInstanceId: null,
    createdAt: STALE,
    updatedAt: STALE,
    ...overrides,
  };
}

function card(overrides: Partial<UnclaimedGraphWorkInput["task"]> = {}): UnclaimedGraphWorkInput["task"] {
  return {
    id: "RUFU-TEST",
    column: "todo",
    status: null,
    error: null,
    paused: false,
    userPaused: false,
    updatedAt: STALE,
    sourceMetadata: null,
    autoMerge: true,
    hasDurableSpec: true,
    // Both blocker columns default to "nothing explains a queue state", so a test that wants a live wait
    // states it and the fall-through case stays honest by default.
    blockedBy: null,
    overlapBlockedBy: null,
    ...overrides,
  } as UnclaimedGraphWorkInput["task"];
}

function input(overrides: Partial<UnclaimedGraphWorkInput> = {}): UnclaimedGraphWorkInput {
  return {
    task: card(),
    items: [row()],
    planningColumns: PLANNING_LANES,
    wipColumns: WIP_LANES,
    holdColumns: HOLD_LANES,
    lanesReadable: true,
    liveness: "idle",
    drain: { windowLimit: 20, reachedByDueWindow: true, drainProgressAgeMs: PUMP_BEHIND_MS },
    nodeSeam: "plan-review",
    now: NOW,
    episode: null,
    ...overrides,
  };
}

/** The episode this seam would have written for a decision, so budget tests state their own history. */
function episodeFor(code: UnclaimedGraphWorkCode, redriveCount: number, nodeSeam = "plan-review") {
  return {
    code,
    firstAt: STALE,
    signature: unclaimedGraphWorkSignature(code, row(), nodeSeam),
    redriveCount,
  };
}

describe("evaluateUnclaimedGraphWork — refusals that name an owner", () => {
  it("refuses when the card's IR cannot say which lanes plan", () => {
    const decision = evaluateUnclaimedGraphWork(input({ lanesReadable: false }));
    expect(decision).toMatchObject({ code: "lane-vocabulary-unreadable", action: "none", owner: "workflow-ir" });
    expect(decision.retryAfterMs).toBeGreaterThan(0);
  });

  it("refuses a human pause with no timer retry, because only a human can un-pause it", () => {
    expect(evaluateUnclaimedGraphWork(input({ task: card({ userPaused: true }) })))
      .toMatchObject({ code: "operator-held", action: "none", owner: "operator", retryAfterMs: 0 });
    expect(evaluateUnclaimedGraphWork(input({ task: card({ paused: true }) })))
      .toMatchObject({ code: "operator-held", owner: "operator" });
  });

  it("refuses a card whose planning/execution session is live", () => {
    expect(evaluateUnclaimedGraphWork(input({ liveness: "live" })))
      .toMatchObject({ code: "live-session", action: "none", owner: "live-session" });
  });

  it.each([
    ["failed", "operator"],
    ["stuck-killed", "operator"],
    ["needs-replan", "triage"],
    ["planning", "live-session"],
    ["awaiting-approval", "wake-seams"],
  ] as const)("answers owned-elsewhere naming the owner for status %s", (status, owner) => {
    const decision = evaluateUnclaimedGraphWork(input({ task: card({ status }) }));
    expect(decision.code).toBe("owned-elsewhere");
    expect(decision.owner).toBe(owner);
  });
  // `queued` is absent from this table on purpose: it was the one entry whose named owner is lane-bounded,
  // so its answer is no longer a function of the status alone. See "who may be named for a queued card".

  /*
  FNXC:UnclaimedWorkOwnerReachability 2026-11-24-11:21 (RUFU-1177):
  THE invariant, tested as a combination and not as one card. A card in WIP whose latest `step-execute`
  row is `failed`, whose `task.error` is empty (RUFU-896's overlap park deliberately writes no error), and
  whose card status is the `queued` the overlap gate published, was answered `owned-elsewhere` /
  `hold-release-sweep` — a sweep that skips every non-hold lane — on RUFU-408 / RUFU-604 / RUFU-638 /
  RUFU-707. Each row below is one axis of the shape (lane × blocker × row state × attempt × waitReason),
  and every expected owner is one that can act on the deciding row.
  */
  describe("who may be named for a queued card", () => {
    const deadStepExecute = { state: "failed" as const, nodeId: "execute", nodeInstanceId: "step-execute:1", attempt: 0, waitReason: null, lastError: "workflow-continuation-failed" };
    const wipQueued = (overrides: Partial<UnclaimedGraphWorkInput> = {}, taskPatch: Partial<UnclaimedGraphWorkInput["task"]> = {}) => input({
      task: card({ column: "in-progress", status: "queued", ...taskPatch }),
      items: [row({ ...deadStepExecute, sourceColumn: "in-progress" })],
      nodeSeam: "step-execute",
      ...overrides,
    });

    /*
    FNXC:PlanningWaitOwnerReachability 2026-12-13-09:30 (RUFU-1075):
    REWRITTEN from the contract this card removes. The pinned expectation here (hold lane + `queued` +
    runnable planning wait -> `owned-elsewhere` / `hold-release-sweep`) asserted the reported RUFU-1044
    pairing: the release sweep's only row read is the capacity gate, which reads `waitReason ===
    "capacity"` and refuses release otherwise, so it can never serve this row. The wait REASON now
    decides: with no row- or card-side queue-wait evidence the card falls through to the row ladder,
    and under the harness's default drain (due page reached, pump measured behind) the honest verdict
    is `due-unclaimed` / redrive - the exact shape the ceiling machinery was built for.
    */
    it("falls through to the row ladder for a hold-trait queued card whose wait is a live planning wait with no evidence", () => {
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "hold", status: "queued" }),
        items: [row({ state: "runnable", waitReason: "planning", sourceColumn: "hold" })],
      }));
      expect(decision.owner).not.toBe("hold-release-sweep");
      expect(decision).toMatchObject({ code: "due-unclaimed", action: "redrive", owner: "this-pass" });
      expect(unclaimedWorkMeansStarved(decision)).toBe(true);
    });

    it("still names the hold/release sweep for a queued card whose deciding row is a capacity wait", () => {
      // The one wait the release sweep's `readyAtCapacityBoundary` gate actually reads.
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "hold", status: "queued" }),
        items: [row({ state: "runnable", waitReason: "capacity", sourceColumn: "hold" })],
      }));
      expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "hold-release-sweep" });
    });

    it("names the queue-release pass for a queued planning wait explained by a live card column", () => {
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "hold", status: "queued", overlapBlockedBy: "RUFU-524" }),
        items: [row({ state: "runnable", waitReason: "planning", sourceColumn: "hold" })],
      }));
      expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "queue-release-sweep" });
      expect(decision.owner).not.toBe("hold-release-sweep");
    });

    it("names the wake seams when the row's file-scope mirror matches the card's current blocker", () => {
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "hold", status: "queued", overlapBlockedBy: "RUFU-524" }),
        items: [row({
          state: "held",
          waitReason: "planning",
          sourceColumn: "hold",
          blockedReason: `file-scope:RUFU-524`,
        })],
      }));
      expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "wake-seams" });
    });

    it("names the reclaim sweep for a file-scope mirror the card no longer carries", () => {
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "hold", status: "queued", overlapBlockedBy: undefined }),
        items: [row({
          state: "held",
          waitReason: "planning",
          sourceColumn: "hold",
          blockedReason: `file-scope:RUFU-524`,
        })],
      }));
      expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "stranded-continuation-reclaim" });
    });

    it("names the reclaim sweep for a dependency mirror, which has no dedicated releaser", () => {
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "hold", status: "queued", blockedBy: "RUFU-524" }),
        items: [row({
          state: "held",
          waitReason: "planning",
          sourceColumn: "hold",
          blockedReason: `dependency:RUFU-524`,
        })],
      }));
      expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "stranded-continuation-reclaim" });
    });

    it("names the queue-release pass, not the hold/release sweep, for a WIP card waiting on file scope", () => {
      // The measured shape of all four triggering cards: overlap_blocked_by names a live predecessor.
      const decision = evaluateUnclaimedGraphWork(wipQueued({}, { overlapBlockedBy: "RUFU-524" }));
      expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "queue-release-sweep" });
      expect(decision.owner).not.toBe("hold-release-sweep");
      expect(unclaimedWorkMeansStarved(decision)).toBe(false);
    });

    it("names the queue-release pass for a dependency wait too, since that pass owns both columns", () => {
      const decision = evaluateUnclaimedGraphWork(wipQueued({}, { blockedBy: "RUFU-524" }));
      expect(decision).toMatchObject({ owner: "queue-release-sweep" });
    });

    it("hands the dead execution row to the re-arm authority once no blocker explains the queue state", () => {
      // The second symptom subshape, and the state the card reaches the moment its predecessor releases:
      // the queue state has no explanation, so the seam classifies the ROW and names an owner that serves
      // `step-execute` in a WIP lane instead of waving the card off.
      const decision = evaluateUnclaimedGraphWork(wipQueued());
      expect(decision).toMatchObject({ code: "terminal-node-orphan", action: "rearm", owner: "execution-rearm" });
      expect(unclaimedWorkMeansStarved(decision)).toBe(true);
    });

    it("does not name the hold/release sweep from an intake-trait lane either", () => {
      // Same false owner in a different coat: `todo` is a planning lane but no hold-trait lane, so a
      // `queued` card there falls through to the row, which a planning lane answers with a replan.
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "todo", status: "queued" }),
        items: [row({ state: "failed", nodeId: "execute", nodeInstanceId: null, waitReason: null })],
        nodeSeam: "execute",
      }));
      expect(decision.owner).not.toBe("hold-release-sweep");
      expect(decision).toMatchObject({ code: "terminal-node-orphan", action: "replan", owner: "triage" });
    });

    it("still prefers a real hold-trait lane over the row, because that sweep owns the card's release", () => {
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "hold", status: "queued", overlapBlockedBy: "RUFU-524" }),
        items: [row({ ...deadStepExecute, sourceColumn: "hold" })],
        nodeSeam: "step-execute",
      }));
      expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "hold-release-sweep" });
    });

    it.each(["planning", "capacity"] as const)("reads a `%s` waitReason stamped on a terminal row as vestigial, not as a wait", (waitReason) => {
      // Measured on the live item table: 2,530 failed/planning and 110 failed/capacity rows exist, and
      // nothing polls a terminal row for either. `holdColumns` is empty here, so no lane-bounded owner is
      // even available to name — the row must still reach the re-arm authority.
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "in-progress" }),
        items: [row({ ...deadStepExecute, sourceColumn: "in-progress", waitReason })],
        nodeSeam: "step-execute",
        holdColumns: new Set<string>(),
      }));
      expect(decision).toMatchObject({ code: "terminal-node-orphan", action: "rearm", owner: "execution-rearm" });
    });

    it("defers a terminal row that a live lease still covers, because stealing a claim is worse than waiting", () => {
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "in-progress" }),
        items: [row({ ...deadStepExecute, sourceColumn: "in-progress", leaseOwner: "agent-1", leaseExpiresAt: new Date(NOW + 60_000).toISOString() })],
        nodeSeam: "step-execute",
      }));
      expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "lease-holder" });
      expect(decision.retryAfterMs).toBeGreaterThan(0);
    });

    it("keeps `terminal-recorded` binding ahead of the re-arm route", () => {
      const decision = evaluateUnclaimedGraphWork(input({
        task: card({ column: "in-progress", error: "EXECUTION_REARM_EXHAUSTED: budget spent" }),
        items: [row({ ...deadStepExecute, sourceColumn: "in-progress" })],
        nodeSeam: "step-execute",
      }));
      expect(decision).toMatchObject({ code: "terminal-recorded", owner: "operator" });
    });
  });

  /*
  FNXC:PlanningWaitOwnerReachability 2026-12-13-09:30 (RUFU-1075):
  The default fixture row IS a runnable planning wait, so this case now answers `operator`: the
  hold/release sweep crosses hold -> WIP only and the drain refuses terminal lanes, so nothing
  automatic dispatches a planning row from a lane that neither plans nor executes. The capacity and
  no-row variants keep the previous `hold-release-sweep` answer.
  */
  it("refuses a lane that neither plans nor executes, naming the operator for a live planning wait", () => {
    const decision = evaluateUnclaimedGraphWork(input({ task: card({ column: "in-review" }) }));
    expect(decision).toMatchObject({ code: "not-planning-lane", action: "none", owner: "operator" });
  });

  it.each(["capacity", undefined] as const)("keeps the hold/release sweep for not-planning-lane when the row is a %s wait", (waitReason) => {
    const decision = evaluateUnclaimedGraphWork(input({
      task: card({ column: "in-review" }),
      items: waitReason === undefined ? [] : [row({ state: "runnable", waitReason, sourceColumn: "in-review" })],
    }));
    expect(decision).toMatchObject({ code: "not-planning-lane", owner: "hold-release-sweep" });
  });

  it("refuses a card younger than the staleness floor and says when to look again", () => {
    const fresh = new Date(NOW - 30_000).toISOString();
    const decision = evaluateUnclaimedGraphWork(input({ task: card({ updatedAt: fresh }), items: [row({ updatedAt: fresh })] }));
    expect(decision.code).toBe("not-aged");
    expect(decision.retryAfterMs).toBeGreaterThan(0);
    expect(decision.retryAfterMs).toBeLessThanOrEqual(UNCLAIMED_GRAPH_WORK_STALENESS_MS);
  });

  it("defers every automatic repair while project auto-merge is off", () => {
    expect(evaluateUnclaimedGraphWork(input({ task: card({ autoMerge: false }) })))
      .toMatchObject({ code: "auto-merge-off", action: "none", owner: "operator" });
  });

  it("treats a card with no work item at all as owned elsewhere", () => {
    // An operator Boost creates no row; a pass inventing one here would be writing board state.
    expect(evaluateUnclaimedGraphWork(input({ items: [] })))
      .toMatchObject({ code: "owned-elsewhere", action: "none", owner: "planning-continuation-drain", itemId: undefined });
  });
});

describe("evaluateUnclaimedGraphWork — shape A (an armed planning wait)", () => {
  it("answers due-unclaimed with a redrive when the drain has demonstrably not consumed the row", () => {
    const decision = evaluateUnclaimedGraphWork(input({ drain: { windowLimit: 20, reachedByDueWindow: true, drainProgressAgeMs: PUMP_BEHIND_MS } }));
    expect(decision).toMatchObject({ code: "due-unclaimed", action: "redrive", owner: "this-pass" });
    expect(unclaimedWorkMeansStarved(decision)).toBe(true);
  });

  it("does not read an unobservable drain as starvation — no measurement is not evidence", () => {
    // A CLI one-shot and a narrow harness never run the pump. Reading that silence as starvation would
    // rewrite the release sentence in every process that has never had a pump.
    const decision = evaluateUnclaimedGraphWork(input({ drain: { windowLimit: 20, reachedByDueWindow: true, drainProgressAgeMs: null } }));
    expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "planning-continuation-drain" });
    expect(unclaimedWorkMeansStarved(decision)).toBe(false);
  });

  it("reports owned-elsewhere for the same row when the drain ran moments ago", () => {
    // RUFU-1050 invariant: the release seam's run promise must survive exactly this shape.
    const decision = evaluateUnclaimedGraphWork(input({ drain: { windowLimit: 20, reachedByDueWindow: true, drainProgressAgeMs: 1_000 } }));
    expect(decision).toMatchObject({ code: "owned-elsewhere", action: "none", owner: "planning-continuation-drain" });
    expect(unclaimedWorkMeansStarved(decision)).toBe(false);
  });

  it("reports behind-drain-window when the row never appeared in the due page", () => {
    const decision = evaluateUnclaimedGraphWork(input({ drain: { windowLimit: 20, reachedByDueWindow: false, drainProgressAgeMs: 1_000 } }));
    expect(decision).toMatchObject({ code: "behind-drain-window", action: "none", owner: "drain-window" });
    expect(unclaimedWorkMeansStarved(decision)).toBe(true);
  });

  it("redrives a deferral that has repeated past its own horizon", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      items: [row({
        state: "retrying",
        retryAfter: new Date(NOW + 45_000).toISOString(),
        deferredSince: new Date(NOW - UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS - 1_000).toISOString(),
      })],
    }));
    expect(decision).toMatchObject({ code: "deferred-repeating", action: "redrive", owner: "this-pass" });
  });

  it("leaves a young deferral to the wake seams that stamped it", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      items: [row({ state: "retrying", retryAfter: new Date(NOW + 15_000).toISOString(), deferredSince: new Date(NOW - 2_000).toISOString() })],
    }));
    expect(decision).toMatchObject({ code: "owned-elsewhere", action: "none", owner: "wake-seams" });
  });

  it("leaves an unanchored deferral to its stamper — a repeated episode must prove its age", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      items: [row({ state: "retrying", retryAfter: new Date(NOW + 45_000).toISOString(), deferredSince: null })],
    }));
    expect(decision).toMatchObject({ code: "owned-elsewhere", owner: "wake-seams" });
  });

  it("redrives a lease that keeps extending over a row nobody has finished with", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      items: [row({
        leaseOwner: "node-1",
        leaseExpiresAt: new Date(NOW + 60_000).toISOString(),
        updatedAt: new Date(NOW - UNCLAIMED_GRAPH_WORK_LEASE_UNTOUCHED_MS - 1_000).toISOString(),
      })],
    }));
    expect(decision).toMatchObject({ code: "lease-held", action: "redrive", owner: "this-pass" });
  });

  it("never steals a live lease on a row its holder is still touching", () => {
    const touched = new Date(NOW - 10_000).toISOString();
    const decision = evaluateUnclaimedGraphWork(input({
      items: [row({ leaseOwner: "node-1", leaseExpiresAt: new Date(NOW + 60_000).toISOString(), updatedAt: touched })],
      task: card({ updatedAt: touched }),
    }));
    // The touch makes it young AND names the holder as owner; a stolen lease is worse than a wait.
    expect(decision).toMatchObject({ code: "not-aged", owner: "planning-continuation-drain" });
    const aged = evaluateUnclaimedGraphWork(input({
      items: [row({ leaseOwner: "node-1", leaseExpiresAt: new Date(NOW + 60_000).toISOString(), updatedAt: STALE })],
    }));
    expect(aged).toMatchObject({ code: "lease-held", action: "none", owner: "lease-holder" });
  });

  it("answers slot-held when another active row already owns the card's one continuation slot", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      items: [row(), row({ id: "WI-2", state: "running", nodeInstanceId: "inst-2" })],
    }));
    expect(decision).toMatchObject({ code: "slot-held", action: "none", owner: "planning-continuation-drain" });
  });

  it("keeps a capacity wait with the hold/release sweep — that row is the legitimate camera", () => {
    const decision = evaluateUnclaimedGraphWork(input({ items: [row({ waitReason: "capacity" })] }));
    expect(decision).toMatchObject({ code: "owned-elsewhere", action: "none", owner: "hold-release-sweep" });
    expect(unclaimedWorkMeansStarved(decision)).toBe(false);
  });

  it("routes an active row with waitReason NULL to the stranded reclaim sweep, never to this pass", () => {
    const decision = evaluateUnclaimedGraphWork(input({ items: [row({ state: "held", waitReason: null })] }));
    expect(decision).toMatchObject({ code: "owned-elsewhere", action: "none", owner: "stranded-continuation-reclaim" });
  });

  it("spends the redrive budget on the unchanged signature and then names the outcome", () => {
    const spent = input({ episode: episodeFor("due-unclaimed", UNCLAIMED_GRAPH_WORK_MAX_REDRIVES) });
    expect(evaluateUnclaimedGraphWork(spent)).toMatchObject({ code: "due-unclaimed", action: "name-terminal", owner: "operator" });
    // A changed row id is a different episode: a repaired card must not inherit the old budget.
    const movedOn = input({ items: [row({ id: "WI-9" })], episode: episodeFor("due-unclaimed", UNCLAIMED_GRAPH_WORK_MAX_REDRIVES) });
    expect(evaluateUnclaimedGraphWork(movedOn)).toMatchObject({ action: "redrive" });
  });
});

describe("evaluateUnclaimedGraphWork — shape B/C (a terminalized row nobody can dispatch)", () => {
  const failedStepExecute = { state: "failed" as const, nodeId: "execute", nodeInstanceId: "step-execute:1", waitReason: null };

  it("classifies a WIP-lane step-execute orphan for the re-arm authority", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      task: card({ column: "in-progress" }),
      items: [row({ ...failedStepExecute, sourceColumn: "in-progress" })],
      nodeSeam: "step-execute",
    }));
    expect(decision).toMatchObject({ code: "terminal-node-orphan", action: "rearm", owner: "execution-rearm" });
    expect(unclaimedWorkMeansStarved(decision)).toBe(true);
  });

  it("routes a planning-lane execute-seam orphan to a replan rather than leaving it merely nameable", () => {
    // RUFU-1044's exact shape: `execute`, attempt 0, waitReason NULL, empty error, no audit row.
    const decision = evaluateUnclaimedGraphWork(input({
      items: [row({ ...failedStepExecute, nodeInstanceId: null })],
      nodeSeam: "execute",
    }));
    expect(decision).toMatchObject({ code: "terminal-node-orphan", action: "replan", owner: "triage" });
  });

  it("names a terminal outcome when neither an execution lane nor a durable spec exists", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      task: card({ column: "in-progress" }),
      items: [row({ ...failedStepExecute, sourceColumn: "in-progress" })],
      nodeSeam: "execute",
    }));
    expect(decision).toMatchObject({ code: "terminal-node-orphan", action: "name-terminal", owner: "operator" });
  });

  it.each(["failed", "cancelled"] as const)("treats a terminal %s row with no recovery record as a finding", (state) => {
    const decision = evaluateUnclaimedGraphWork(input({ items: [row({ ...failedStepExecute, state, nodeInstanceId: null })], nodeSeam: "execute" }));
    expect(decision).toMatchObject({ code: "terminal-node-orphan", itemState: state });
  });

  it("does NOT invent a finding when a durable recovery record already announces the failure", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      items: [row({ ...failedStepExecute, nodeInstanceId: null })],
      nodeSeam: "execute",
      terminalRecordExists: true,
    }));
    expect(decision).toMatchObject({ code: "terminal-recorded", action: "none", owner: "operator" });
  });

  it.each([
    ["an exhausted re-arm episode", { sourceMetadata: { executionRearmEpisode: { nodeId: "execute" } } }],
    ["a re-arm exhaustion sentence", { error: "EXECUTION_REARM_EXHAUSTED: budget spent" }],
    ["a planning exhaustion sentence", { error: "PLANNING_RESEED_CYCLE_EXHAUSTED: ceiling" }],
    ["a merge-boundary park sentence", { error: "MERGE_BOUNDARY_UNPROVEN: no proof" }],
  ])("recognizes %s as a durable recovery record", (_label, patch) => {
    const decision = evaluateUnclaimedGraphWork(input({
      task: card(patch as Partial<UnclaimedGraphWorkInput["task"]>),
      items: [row({ ...failedStepExecute, nodeInstanceId: null })],
      nodeSeam: "execute",
    }));
    expect(decision.code).toBe("terminal-recorded");
  });

  /*
  FNXC:UnclaimedGraphWork 2026-11-17-02:47 (RUFU-1050 code-review remediation, P1-1):
  The mirror table, and the half that was shipping. An admission-stall episode is another sweep's DIAGNOSTIC
  badge (RUFU-273 planning admission, RUFU-393 WIP admission - RUFU-393 says of its own episode that it "is a
  state record that refuses nothing"), and an error sentence from an unrelated lane says nothing about THIS
  dead row. Counted as records, they let a card blocked from planning never get its dead execution row
  repaired: two sweeps each reading the other's badge as "somebody owns this". That is the deadlock, so the
  set of qualifying episodes is closed to the two parks that carry a budget and a named exit.
  */
  it.each([
    ["a planning-admission stall badge", { sourceMetadata: { planAdmissionStall: { code: "plan-admission-throttled", ageMs: 3 * 60 * 60_000 } } }],
    ["a WIP-admission stall badge", { sourceMetadata: { wipAdmissionStall: { stallCode: "wip-admission-throttled", stallCount: 40 } } }],
    ["an unrelated failure sentence", { error: "MERGE_CONFLICT: the branch has conflicts with main" }],
  ])("does NOT read %s as a record of this dead row", (_label, patch) => {
    const decision = evaluateUnclaimedGraphWork(input({
      task: card(patch as Partial<UnclaimedGraphWorkInput["task"]>),
      items: [row({ ...failedStepExecute, nodeInstanceId: null })],
      nodeSeam: "execute",
    }));
    expect(decision.code).toBe("terminal-node-orphan");
  });

  /*
  FNXC:UnclaimedWorkOwnerReachability 2026-11-24-11:21 (RUFU-1177):
  This case asserted the OLD invariant — that `attempt > 0` on a terminal row means the graph's retry
  ladder still owns it, and may be handed to `stranded-continuation-reclaim`. Both halves are refuted: the
  ladder re-drives as `retrying` and never terminalizes with an attempt count (ZERO of 25,248 `failed`
  items carry `attempt > 0`), and that reclaim sweep refuses non-active states by design, so it could never
  have taken the row. It is rewritten to the truth it should have stated: a terminal row is a terminal row
  whatever its counter says, and the bounds that apply are `terminal-recorded`, this seam's redrive budget,
  and the re-arm authority's own budget.
  */
  it("classifies a terminal row carrying a stale ladder counter as the orphan it is", () => {
    const decision = evaluateUnclaimedGraphWork(input({ items: [row({ ...failedStepExecute, attempt: 2, nodeInstanceId: null })], nodeSeam: "execute" }));
    expect(decision).toMatchObject({ code: "terminal-node-orphan", action: "replan", owner: "triage" });
  });

  it("prefers a live row over a terminal one — a card is not idle while a row is active", () => {
    const decision = evaluateUnclaimedGraphWork(input({
      items: [
        row({ ...failedStepExecute, nodeInstanceId: null }),
        row({ id: "WI-live", state: "runnable", waitReason: "planning" }),
      ],
      nodeSeam: "execute",
      drain: { windowLimit: 20, reachedByDueWindow: true, drainProgressAgeMs: 1_000 },
    }));
    expect(decision.itemId).toBe("WI-live");
    expect(decision.code).toBe("owned-elsewhere");
  });

  it("picks the newest terminal row when a card carries several", () => {
    const older = new Date(NOW - 3 * 60 * 60_000).toISOString();
    const decision = evaluateUnclaimedGraphWork(input({
      items: [
        row({ id: "WI-old", state: "failed", nodeId: "execute", waitReason: null, updatedAt: older }),
        row({ id: "WI-new", state: "failed", nodeId: "execute", waitReason: null, updatedAt: STALE }),
      ],
      nodeSeam: "execute",
    }));
    expect(decision.itemId).toBe("WI-new");
  });

  it("replans a cancelled planning-lane orphan only when a durable specification exists", () => {
    const base = input({ items: [row({ state: "cancelled", nodeId: "plan-review", waitReason: null, nodeInstanceId: null })], nodeSeam: "plan-review" });
    expect(evaluateUnclaimedGraphWork(base)).toMatchObject({ action: "replan" });
    const noSpec = input({
      task: card({ hasDurableSpec: false }),
      items: [row({ state: "cancelled", nodeId: "plan-review", waitReason: null, nodeInstanceId: null })],
      nodeSeam: "plan-review",
    });
    expect(evaluateUnclaimedGraphWork(noSpec)).toMatchObject({ action: "name-terminal", owner: "operator" });
  });
});

describe("evaluateUnclaimedGraphWork — purity and lane vocabulary", () => {
  it("is a pure function of its inputs (byte-identical for two identical calls)", () => {
    const probe = input();
    expect(evaluateUnclaimedGraphWork(probe)).toEqual(evaluateUnclaimedGraphWork(probe));
  });

  it("honours a workflow whose WIP lane has its own id rather than `in-progress`", () => {
    // WF-004-style vocabulary: the seam must read the IR's roles, never a literal column name.
    const decision = evaluateUnclaimedGraphWork(input({
      task: card({ column: "building" }),
      planningColumns: new Set(["backlog"]),
      wipColumns: new Set(["building"]),
      items: [row({ state: "failed", nodeId: "execute", waitReason: null, sourceColumn: "building", nodeInstanceId: "step-execute:1" })],
      nodeSeam: "step-execute",
    }));
    expect(decision).toMatchObject({ code: "terminal-node-orphan", action: "rearm", owner: "execution-rearm" });
  });

  it("carries the FN-8592 verdict through so both owners' answers land in one record", () => {
    const decision = evaluateUnclaimedGraphWork(input({ holdRelease: { candidate: false, reason: "active-continuation" } }));
    expect(decision.holdReleaseReason).toBe("active-continuation");
  });

  it("every code in the closed set is reachable from this suite", () => {
    // Guard for the next edit: add a code, add a case above, or this fails.
    const covered: UnclaimedGraphWorkCode[] = [
      "due-unclaimed", "deferred-repeating", "lease-held", "behind-drain-window", "slot-held",
      "terminal-node-orphan", "terminal-recorded", "not-planning-lane", "lane-vocabulary-unreadable",
      "live-session", "operator-held", "auto-merge-off", "not-aged", "owned-elsewhere",
    ];
    const sources: string[] = [];
    const bodies = [
      evaluateUnclaimedGraphWork(input({ lanesReadable: false })),
      evaluateUnclaimedGraphWork(input({ task: card({ userPaused: true }) })),
      evaluateUnclaimedGraphWork(input({ liveness: "live" })),
      evaluateUnclaimedGraphWork(input({ task: card({ column: "in-review" }) })),
      evaluateUnclaimedGraphWork(input({ task: card({ updatedAt: new Date(NOW).toISOString() }) })),
      evaluateUnclaimedGraphWork(input({ task: card({ autoMerge: false }) })),
      evaluateUnclaimedGraphWork(input()),
      evaluateUnclaimedGraphWork(input({ items: [row({ state: "retrying", retryAfter: new Date(NOW + 45_000).toISOString(), deferredSince: new Date(NOW - UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS - 1).toISOString() })] })),
      evaluateUnclaimedGraphWork(input({ items: [row(), row({ id: "WI-2", state: "running" })] })),
      evaluateUnclaimedGraphWork(input({ items: [row({ leaseOwner: "node-1", leaseExpiresAt: new Date(NOW + 60_000).toISOString() })] })),
      evaluateUnclaimedGraphWork(input({ drain: { windowLimit: 20, reachedByDueWindow: false, drainProgressAgeMs: 1_000 } })),
      evaluateUnclaimedGraphWork(input({ drain: { windowLimit: 20, reachedByDueWindow: true, drainProgressAgeMs: 1_000 } })),
      evaluateUnclaimedGraphWork(input({ task: card({ column: "in-progress" }), items: [row({ ...failedStepExecuteC(), sourceColumn: "in-progress" })], nodeSeam: "step-execute" })),
      evaluateUnclaimedGraphWork(input({ items: [row({ ...failedStepExecuteC(), nodeInstanceId: null })], nodeSeam: "execute", terminalRecordExists: true })),
      evaluateUnclaimedGraphWork(input({ task: card({ status: "failed" }) })),
    ];
    for (const body of bodies) sources.push(body.code);
    for (const code of covered) {
      expect(sources, `code ${code} has no case in this suite`).toContain(code);
    }
    // `unreadable` is the seam's not-yet-reached leg: no caller can produce it until a read fails.
    expect(covered).not.toContain("unreadable");
  });
});

function failedStepExecuteC() {
  return { state: "failed" as const, nodeId: "execute", waitReason: null, nodeInstanceId: "step-execute:1" };
}

/** Kept so a future widening of the staleness floor fails loudly rather than silently re-tuning thresholds. */
describe("unclaimed-graph-work constants", () => {
  it("keeps the redrive budget small enough that a stall cannot loop forever", () => {
    expect(UNCLAIMED_GRAPH_WORK_MAX_REDRIVES).toBeLessThanOrEqual(5);
    expect(UNCLAIMED_GRAPH_WORK_STALENESS_MS).toBeGreaterThan(0);
  });
});
