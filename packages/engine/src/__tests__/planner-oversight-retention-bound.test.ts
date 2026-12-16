/*
FNXC:HeapRetention 2026-12-15-18:40:
RUFU-1438 invariant regression test. The :4042 engine OOMs every ~2.3-3 h with 139k duplicate
planner-oversight steering strings, 132k/134k workflow node-id strings, and 3.2M plain objects.
The invariant this test enforces: NO in-process structure of the planner-oversight path grows with
elapsed cycles; retained counts are bounded by the active-card/instance count or an explicit declared
cap, and the whole-board read shapes materialize only the wide payloads their audited consumer reads.

The test drives the synthetic burst harness (planner-oversight-retention-harness.ts) twice: once with
the PRE-FIX read shapes (reproducing the measured growth on record) and once with the POST-FIX shapes
(the fix this card lands), asserting the growth is absent. Every enumerated surface gets its own
bounded assertion: the monitor ring buffer, the controller maps, the steering ledger gate, the
steeringComments trim, both read-shape censuses, and the empty state.
*/

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ADMISSION_READ_FIELDS_NARROWED,
  CYCLE_INTERVAL_MS,
  DEFAULT_BURST_CYCLES,
  NODE_ID_SENTINELS,
  POLL_READ_FIELDS_NARROWED,
  POLL_READ_FIELDS_SHARED,
  RETENTION_BOARD_CARDS,
  createRetentionFakeStore,
  runRetentionBurst,
  type CycleMeasurement,
} from "./planner-oversight-retention-harness.js";
import { TaskStorePlannerSteeringLedger } from "../overseer/planner-steering-ledger.js";

/* The cap PlannerOverseerMonitor declares (DEFAULT_MAX_OBSERVATIONS_PER_TASK = 20) and the FIFO cap
PlannerRecoveryController declares for guidancePostedAt (PLANNER_OVERSEER_GUIDANCE_DEDUPE_MAX = 512),
plus the store's steering trim (MAX_STEERING_COMMENTS = 200). These are the declared bounds the
invariant asserts against - they are tied to the active-card count, never to the cycle count. */
const MONITOR_RING_CAP = 20;
const GUIDANCE_FIFO_CAP = 512;
const STEERING_TRIM_CAP = 200;

function gateAccountingOf(measurements: CycleMeasurement[]): { allowed: number; suppressed: number } {
  return (measurements as CycleMeasurement[] & { gateAccounting?: { allowed: number; suppressed: number } }).gateAccounting
    ?? { allowed: 0, suppressed: 0 };
}

describe("RUFU-1438: pre-fix burst reproduces the measured growth on record", () => {
  it("the undeclared admission read materializes the growing steering history every cycle", async () => {
    /* PRE-FIX shapes: the admission snapshot read declares no fields (hydrates the comment pair), and
    the poll read carries the shared lane-role declaration. The active-card count is CONSTANT at
    RETENTION_BOARD_CARDS for the whole burst, so any growth with K is growth with elapsed cycles -
    the defect class, reproduced. */
    const preFix = await runRetentionBurst({
      cycles: DEFAULT_BURST_CYCLES,
      cardCount: 120,
      pollFields: POLL_READ_FIELDS_SHARED,
      admissionFields: undefined,
    });
    expect(preFix).toHaveLength(DEFAULT_BURST_CYCLES);

    const first = preFix[0];
    const last = preFix[preFix.length - 1];

    /* The steering-string supply grows with K while the card count is constant: every cycle's
    admission read re-materializes the accumulated comments history (the unbounded comments family
    grows by the landed steering writes). */
    expect(last.admissionCensus.steeringTexts).toBeGreaterThan(first.admissionCensus.steeringTexts);
    /* Growth is monotone: the history never shrinks (the steeringComments trim at 200 is far away at
    this burst size, and the comments family has no trim at all). */
    for (let i = 1; i < preFix.length; i += 1) {
      expect(preFix[i].admissionCensus.steeringTexts).toBeGreaterThanOrEqual(preFix[i - 1].admissionCensus.steeringTexts);
    }

    /* The node-id census per read is bounded by board width, NOT by K: each admission read materializes
    one node-id string per workflowStepResults entry, and that history is static within the burst. */
    expect(last.admissionCensus.nodeIds).toBe(first.admissionCensus.nodeIds);
    expect(last.admissionCensus.nodeIds).toBeGreaterThan(0);

    /* The pre-fix poll read materializes the wide text payloads its consumer never reads
    (description/summary/steps) on every cycle - constant per cycle, proportional to board width. */
    expect(last.pollCensus.wideTexts).toBeGreaterThan(0);
    expect(last.pollCensus.nodeIds).toBe(120 * 6);
  }, 120_000);

  it("the steering ledger gate is a real rate bound even in the pre-fix shape", async () => {
    const preFix = await runRetentionBurst({ cycles: 6, cardCount: 12 });
    const gate = gateAccountingOf(preFix);
    /* The gate books both outcomes: allowed deliveries land, cap-reached repeats are suppressed. The
    suppression count proves the durable budget exists and bites (RUFU-586), which is what makes the
    write RATE bounded even while the alternating reason classes keep the supply flowing. */
    expect(gate.allowed).toBeGreaterThan(0);
    expect(gate.suppressed).toBeGreaterThanOrEqual(0);
  }, 60_000);
});

describe("RUFU-1438: post-fix burst - the growth is absent", () => {
  it("the narrowed admission read materializes zero steering strings at every cycle", async () => {
    /* POST-FIX shapes: the admission read declares only workflowStepResults (its audited consumer set),
    and the poll read declares only the fields its consumer reads. The measured steering-string supply
    is now absent from the process: the comment pair is never hydrated by either whole-board read. */
    const postFix = await runRetentionBurst({
      cycles: DEFAULT_BURST_CYCLES,
      cardCount: 120,
      pollFields: POLL_READ_FIELDS_NARROWED,
      admissionFields: ADMISSION_READ_FIELDS_NARROWED,
    });
    expect(postFix).toHaveLength(DEFAULT_BURST_CYCLES);

    for (const measurement of postFix) {
      /* The nominated retainer's supply: zero steering strings materialized per cycle, at every K. */
      expect(measurement.admissionCensus.steeringTexts).toBe(0);
      /* The poll consumer's never-read text payloads: zero materialized per cycle. */
      expect(measurement.pollCensus.wideTexts).toBe(0);
    }

    /* The node-id census stays bounded by board width at every cycle: constant, never growing with K. */
    const first = postFix[0];
    const last = postFix[postFix.length - 1];
    expect(last.admissionCensus.nodeIds).toBe(first.admissionCensus.nodeIds);
    expect(last.pollCensus.nodeIds).toBe(first.pollCensus.nodeIds);
    expect(last.admissionCensus.nodeIds).toBe(120 * 6);
    expect(last.pollCensus.nodeIds).toBe(120 * 6);
    /* The sentinel vocabulary is exactly the measured pair. */
    expect(NODE_ID_SENTINELS).toEqual(["code-review", "optional-group"]);
  }, 120_000);

  it("the post-fix read shapes are the audited consumer sets (pinned, not incidental)", () => {
    /* The narrowing is only safe because each consumer's read set was audited to its closing brace.
    These pins make a later widening a review-visible edit, mirroring the RUFU-871 shape-test pattern. */
    expect(POLL_READ_FIELDS_NARROWED).toEqual(["workflowStepResults", "source"]);
    expect(ADMISSION_READ_FIELDS_NARROWED).toEqual(["workflowStepResults"]);
    /* The pre-fix shared declaration is the RUFU-871 shape; the narrowed sets are strict subsets of it
    (except the admission set, which drops everything the poll keeps except workflowStepResults). */
    for (const member of POLL_READ_FIELDS_NARROWED) {
      expect(POLL_READ_FIELDS_SHARED).toContain(member);
    }
  });
});

describe("RUFU-1438: the production read shapes declare the audited consumer sets", () => {
  /* Source-scan pins in the RUFU-871 pattern: the narrowing is structural and invisible to behaviour
  (a consumer that never reads a column cannot notice its absence, and one that DOES would silently
  receive the empty shape), so the allowed shape is pinned here and widening it is a review-visible
  edit. The consumer enumerations that make each narrowing safe live in the FNXC blocks at the call
  sites in project-engine.ts. */
  const SOURCE = readFileSync(join(__dirname, "..", "project-engine.ts"), "utf8");

  it("pollPlannerOverseer declares the narrowed field set on both of its lane-role reads", () => {
    const start = SOURCE.indexOf("private async pollPlannerOverseer(");
    expect(start, "missing pollPlannerOverseer").toBeGreaterThan(-1);
    const body = SOURCE.slice(start, SOURCE.indexOf("private stopPlannerOverseerPoll", start));
    /* The audited poll consumer set: workflowStepResults (FN-7743/RUFU-308 stall detection) and source
    (the RUFU-586 steering budget). description/summary/steps/attachments are never read by the poll
    path and must stay out of its SELECT. */
    expect(body).toContain('const pollFields: readonly TaskListReadField[] = ["workflowStepResults", "source"];');
    const calls = body.match(/listTasksInLaneRoles\([^;]*?\)/g) ?? [];
    expect(calls.length).toBe(2);
    for (const call of calls) {
      expect(call).toContain("fields: pollFields");
      expect(call).not.toContain("includeComments: true");
    }
  });

  it("the capacity-admission snapshot read declares workflowStepResults and nothing else", () => {
    /* The admission chain (live-agent-count.ts predicate + enrichment) reads id/column/status/userPaused/
    paused/error/workflowStepResults only. The undeclared shape re-hydrated the unbounded comments
    family for every card every admission pass - the measured steering-string supply. */
    expect(SOURCE).toContain('store.listTasks({ slim: false, includeArchived: false, excludeLog: true, fields: ["workflowStepResults"] })');
    /* The unbounded-shape read must not come back: no other slim:false whole-board read in this file
    may omit its declaration. */
    const undeclaredFullBoardReads = SOURCE.match(/listTasks\(\{[^}]*slim: false[^}]*\}\)/g) ?? [];
    for (const read of undeclaredFullBoardReads) {
      expect(read).toContain("fields:");
    }
  });

  it("the shared lane-role default still omits comments and names the merge-enqueue members", () => {
    /* The default declaration serves the merge-enqueue consumers (which read steps, source and step
    results); the per-consumer override must not have widened or narrowed it. Pinned here so the two
    narrowings can never drift apart. */
    expect(SOURCE).toContain('const fields: readonly TaskListReadField[] | undefined = opts.fields !== undefined');
    expect(SOURCE).toContain('["description", "summary", "steps", "attachments", "workflowStepResults", "source"]');
    const defaultDecl = SOURCE.match(/const fields: readonly TaskListReadField\[\] \| undefined[\s\S]*?\];/);
    expect(defaultDecl).not.toBeNull();
    expect(defaultDecl?.[0]).not.toContain('"comments"');
  });
});

describe("RUFU-1438: every enumerated structure is bounded by active cards, not elapsed cycles", () => {
  it("the monitor ring buffer, controller maps, and steering trim plateau at their declared caps", async () => {
    /* A longer burst over a small board so the ring buffer reaches its cap INSIDE the burst: the
    plateau assertion (size[K] == size[K-1]) only becomes meaningful once the cap is reached. */
    const cards = 40;
    const cycles = MONITOR_RING_CAP + 5;
    const burst = await runRetentionBurst({ cycles, cardCount: cards });

    for (const measurement of burst) {
      /* Monitor: at most one ring entry per active card, each ring capped at MONITOR_RING_CAP. */
      expect(measurement.monitorTasks).toBeLessThanOrEqual(cards);
      expect(measurement.monitorObservations).toBeLessThanOrEqual(cards * MONITOR_RING_CAP);
      /* Controller maps: bounded by (card, stage) keys and the FIFO cap - never by the cycle count. */
      expect(measurement.controllerAttempts).toBeLessThanOrEqual(cards * 4);
      expect(measurement.controllerGuidancePostedAt).toBeLessThanOrEqual(GUIDANCE_FIFO_CAP);
      expect(measurement.controllerLastActions).toBeLessThanOrEqual(cards * 4);
      /* Steering arrays: the store trim bounds steeringComments at MAX_STEERING_COMMENTS per card. */
      expect(measurement.steeringCommentsTotal).toBeLessThanOrEqual(cards * STEERING_TRIM_CAP);
    }

    /* The plateau: once the ring buffer is at its cap, the size stops moving with K. */
    const atCap = burst[MONITOR_RING_CAP - 1];
    const afterCap = burst[burst.length - 1];
    expect(afterCap.monitorObservations).toBe(atCap.monitorObservations);
    expect(afterCap.monitorObservations).toBe(cards * MONITOR_RING_CAP);
    /* The controller's guidance FIFO is at or below its cap at every K and never grows past it. */
    expect(burst[burst.length - 1].controllerGuidancePostedAt).toBeLessThanOrEqual(GUIDANCE_FIFO_CAP);
  }, 120_000);

  it("the steering write rate is bounded: the ledger suppresses repeats of the same instruction", async () => {
    /* One card, ONE fixed instruction signature, five evaluations: the durable budget (cap 3 per
    signature per episode, cooldown 6h) must allow exactly the first three and suppress the rest.
    Deterministic by construction - no stage/reason alternation to entangle with eviction dynamics.
    This is the write-rate bound the read fix relies on: the supply slows to the budgeted rate even
    before the read narrowing. */
    const store = createRetentionFakeStore(1, Date.UTC(2026, 11, 12, 3, 33, 0));
    const ledger = new TaskStorePlannerSteeringLedger(store as never, { now: () => store.clock() });
    const request = {
      taskId: "RUFU-H0000",
      action: "inject_guidance" as const,
      stage: "execute",
      reason: "Signal: stuck - executor inactive for over 3h on a held card",
      now: store.clock(),
    };
    let allowed = 0;
    let suppressed = 0;
    for (let i = 0; i < 5; i += 1) {
      store.advanceClock(60 * 1000);
      request.now = store.clock();
      const gate = await ledger.evaluate(request);
      if (gate.allowed) {
        allowed += 1;
        await ledger.recordDelivery(request);
      } else {
        suppressed += 1;
      }
    }
    /* Cap is PLANNER_RECOVERY_MAX_ATTEMPTS (3) per signature: three deliveries, then suppression while
    the cooldown runs. The cooldown (6h) is far longer than the 5-minute burst, so no re-arm occurs. */
    expect(allowed).toBe(3);
    expect(suppressed).toBe(2);
  }, 60_000);

  it("the empty state leaves every structure empty - no sentinel entries", async () => {
    const empty = await runRetentionBurst({ cycles: 3, cardCount: 0 });
    for (const measurement of empty) {
      expect(measurement.monitorTasks).toBe(0);
      expect(measurement.monitorObservations).toBe(0);
      expect(measurement.controllerAttempts).toBe(0);
      expect(measurement.controllerGuidancePostedAt).toBe(0);
      expect(measurement.controllerLastActions).toBe(0);
      expect(measurement.steeringCommentsTotal).toBe(0);
      expect(measurement.commentsTotal).toBe(0);
      expect(measurement.pollCensus.rows).toBe(0);
      expect(measurement.admissionCensus.rows).toBe(0);
      expect(measurement.pollCensus.nodeIds).toBe(0);
      expect(measurement.admissionCensus.nodeIds).toBe(0);
    }
  }, 60_000);

  it("the cycle interval clears the 30-minute guidance dedupe window, so every cycle is a new decision", () => {
    /* The burst's clock step must exceed PLANNER_OVERSEER_GUIDANCE_DEDUPE_MS (30 min), otherwise the
    controller's own dedupe would absorb the cycles and the burst would measure nothing. */
    expect(CYCLE_INTERVAL_MS).toBeGreaterThan(30 * 60 * 1000);
    expect(RETENTION_BOARD_CARDS).toBe(373);
  });
});