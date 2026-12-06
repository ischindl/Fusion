import { describe, expect, it } from "vitest";
import {
  GATE_RESEED_REGISTER_METADATA_KEY,
  GATE_RESEED_REARM_METADATA_KEY,
  MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS,
  PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED_PREFIX,
  countGateReseedStrikesInLog,
  gateReseedRegisterFloorPatch,
  gateReseedRegisterIncrementPatch,
  gateReseedRegisteredGateIds,
  gateReseedReArmPatch,
  isGateReseedBudgetExhausted,
  isPreMergeGateReseedBudgetExhaustedPark,
  preMergeGateReseedBudgetParkError,
  readGateReseedAttempts,
  readGateReseedReArmFloorMs,
  readGateReseedRegister,
  readGateReseedRegisterAttempts,
} from "../tasks/pre-merge-gate-reseed-budget.js";
import { buildManualRetryResetPatch } from "../tasks/manual-retry-reset.js";

/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
The register is the one number a restart cannot erase, so these cases pin its arithmetic rather than any
sentence around it. Three invariants carry the design:
 - GREATEST, never sum (a verdict-less seed writes two markers; a sum would refuse at half the budget);
 - a floor patch is idempotent (the announce stamp repairs a lost charge and never adds an unearned one);
 - a re-arm needs BOTH halves (clear the register, write the boundary) or the park has no door.
*/

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

/** A `task.log` entry shape; only `action` and `timestamp` matter to the tally. */
function logLine(action: string, timestamp?: string): { action: string; timestamp: string } {
  return { action, timestamp: timestamp ?? iso(0) };
}

function taskWith(patch: Record<string, unknown>) {
  return { sourceMetadata: patch };
}

function registerOf(patch: Record<string, unknown>) {
  return readGateReseedRegister(taskWith(patch));
}

describe("gate re-seed register read", () => {
  it("reads a fresh register as zero attempts", () => {
    expect(readGateReseedRegister({ sourceMetadata: undefined }).gates).toEqual({});
    expect(readGateReseedRegisterAttempts({ sourceMetadata: {} }, "code-review")).toBe(0);
  });

  it("reads one increment as one attempt", () => {
    const patch = gateReseedRegisterIncrementPatch({ gateId: "code-review", lane: "graph-failure", now: T0 });
    expect(patch.attempts).toBe(1);
    expect(readGateReseedRegisterAttempts(taskWith(patch.sourceMetadataPatch), "code-review")).toBe(1);
  });

  it("threads a prior register so the second increment reads two, and names the gate it charged", () => {
    const first = gateReseedRegisterIncrementPatch({ gateId: "code-review", lane: "merge-door", now: T0 });
    const prior = readGateReseedRegister(taskWith(first.sourceMetadataPatch));
    const second = gateReseedRegisterIncrementPatch({ gateId: "code-review", lane: "graph-failure", now: T0 + 1000, prior });
    const row = taskWith(second.sourceMetadataPatch);
    expect(readGateReseedRegisterAttempts(row, "code-review")).toBe(2);
    expect(gateReseedRegisteredGateIds(row)).toEqual(["code-review"]);
    expect(readGateReseedRegisterAttempts(row, "browser-review")).toBe(0);
  });

  it("keeps firstAt across increments and records the lane of the newest one", () => {
    const first = gateReseedRegisterIncrementPatch({ gateId: "code-review", lane: "merge-door", now: T0 });
    const prior = readGateReseedRegister(taskWith(first.sourceMetadataPatch));
    const second = gateReseedRegisterIncrementPatch({ gateId: "code-review", lane: "graph-failure", now: T0 + 5000, prior });
    const record = readGateReseedRegister(taskWith(second.sourceMetadataPatch)).gates["code-review"]!;
    expect(record.firstAt).toBe(iso(0));
    expect(record.lastAt).toBe(iso(5000));
    expect(record.lastLane).toBe("graph-failure");
  });

  it("treats a malformed or null register as empty rather than throwing", () => {
    expect(readGateReseedRegister(taskWith({ [GATE_RESEED_REGISTER_METADATA_KEY]: "nonsense" })).gates).toEqual({});
    expect(readGateReseedRegister(taskWith({ [GATE_RESEED_REGISTER_METADATA_KEY]: null })).gates).toEqual({});
    expect(readGateReseedRegister({ sourceMetadata: { [GATE_RESEED_REGISTER_METADATA_KEY]: { gates: { g: { nope: 1 } } } } }).gates).toEqual({});
  });

  it("is a key-level patch that leaves unrelated provenance keys standing", () => {
    const card = taskWith({ duplicateOf: ["RUFU-1"], wipAdmissionStall: { stallCount: 2 } });
    const patch = gateReseedRegisterIncrementPatch({
      gateId: "code-review",
      lane: "graph-failure",
      now: T0,
      prior: readGateReseedRegister(card),
    });
    expect(Object.keys(patch.sourceMetadataPatch)).toEqual([GATE_RESEED_REGISTER_METADATA_KEY]);
    // The store merges at key level; nothing here names another key, so nothing else can be cleared.
    const merged = { ...(card.sourceMetadata ?? {}), ...patch.sourceMetadataPatch };
    expect(merged.duplicateOf).toEqual(["RUFU-1"]);
    expect(merged.wipAdmissionStall).toEqual({ stallCount: 2 });
  });
});

describe("gate re-seed floor patch (the announce stamp)", () => {
  it("writes nothing when the register already sits at the asserted floor", () => {
    const burned = gateReseedRegisterIncrementPatch({ gateId: "code-review", lane: "merge-door", now: T0 });
    const prior = readGateReseedRegister(taskWith(burned.sourceMetadataPatch));
    expect(gateReseedRegisterFloorPatch({ gateId: "code-review", lane: "graph-failure", attempt: 1, prior })).toBeNull();
  });

  it("repairs the register when the seam's charge was lost, without exceeding the floor", () => {
    const patched = gateReseedRegisterFloorPatch({
      gateId: "code-review",
      lane: "graph-failure",
      attempt: 2,
      prior: readGateReseedRegister({ sourceMetadata: undefined }),
    })!;
    expect(readGateReseedRegisterAttempts(taskWith(patched.sourceMetadataPatch), "code-review")).toBe(2);
  });

  it("never lowers a count that already outran the asserted floor", () => {
    const prior = { gates: { "code-review": { attempts: 3, firstAt: iso(0), lastAt: iso(0), lastLane: "merge-door" } } };
    expect(gateReseedRegisterFloorPatch({ gateId: "code-review", lane: "graph-failure", attempt: 1, prior })).toBeNull();
  });
});

describe("gate re-seed log-strike tally", () => {
  const legacyMarker = "[verdictless-gate-rerun] gate 'code-review'";
  const sharedMarker = "[other-lane-rerun] gate 'code-review'";

  it("counts every strike line inside the retained window with no boundary", () => {
    const log = [logLine("unrelated"), logLine(legacyMarker, iso(1)), logLine(legacyMarker, iso(2))];
    expect(countGateReseedStrikesInLog({ log, strikeMarkers: [legacyMarker] })).toBe(2);
  });

  it("counts lines from any marker the caller names, which is how two lanes can share one tally", () => {
    const other = "[other-lane-rerun] gate 'code-review'";
    const log = [logLine(legacyMarker, iso(1)), logLine(other, iso(2))];
    expect(countGateReseedStrikesInLog({ log, strikeMarkers: [legacyMarker, other] })).toBe(2);
    expect(countGateReseedStrikesInLog({ log, strikeMarkers: [legacyMarker] })).toBe(1);
  });

  it("cuts the tally at the newest episode marker, which is never itself counted", () => {
    const episode = "[verdictless-gate-episode] gate 'code-review'";
    const log = [
      logLine(legacyMarker, iso(1)),
      logLine(legacyMarker, iso(2)),
      logLine(episode, iso(3)),
      logLine(legacyMarker, iso(4)),
    ];
    expect(countGateReseedStrikesInLog({ log, strikeMarkers: [legacyMarker], episodeMarkers: [episode] })).toBe(1);
  });

  it("counts post-boundary markers only", () => {
    const log = [logLine(sharedMarker, iso(1)), logLine(sharedMarker, iso(5_000))];
    expect(countGateReseedStrikesInLog({ log, strikeMarkers: [sharedMarker], reArmFloorMs: T0 + 1_500 })).toBe(1);
  });

  it("refuses to count a marker whose timestamp is absent or unparseable once a boundary exists", () => {
    const log = [
      { action: sharedMarker } as unknown as { action: string; timestamp: string },
      { action: sharedMarker, timestamp: "not-a-date" } as unknown as { action: string; timestamp: string },
    ];
    expect(countGateReseedStrikesInLog({ log, strikeMarkers: [sharedMarker], reArmFloorMs: T0 })).toBe(0);
    // With no boundary the shipped rule still counts them: an upgrade must not erase a mid-loop card's ledger.
    expect(countGateReseedStrikesInLog({ log, strikeMarkers: [sharedMarker] })).toBe(2);
  });

  it("never counts the episode boundary line as a strike", () => {
    const episode = "[verdictless-gate-episode] gate 'code-review'";
    expect(countGateReseedStrikesInLog({ log: [logLine(episode, iso(1))], strikeMarkers: [legacyMarker], episodeMarkers: [episode] })).toBe(0);
  });
});

describe("readGateReseedAttempts", () => {
  it("takes the GREATEST of the authorities, never the sum", () => {
    // The register counts every class; the legacy marker only the verdict-less lane. Their populations
    // overlap, so the truth of "4 real attempts" is the max of (4, 2), not the 6 a sum would report.
    expect(readGateReseedAttempts({ registerAttempts: 4, legacyStrikeCount: 2 })).toBe(4);
    expect(readGateReseedAttempts({ registerAttempts: 0, legacyStrikeCount: 3 })).toBe(3);
    expect(readGateReseedAttempts({ registerAttempts: 2 })).toBe(2);
  });

  it("clamps a negative authority to zero rather than letting it lower the answer", () => {
    expect(readGateReseedAttempts({ registerAttempts: -5, legacyStrikeCount: 1 })).toBe(1);
  });

  it("reports exhaustion at the ceiling and not before it", () => {
    expect(isGateReseedBudgetExhausted(MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS - 1)).toBe(false);
    expect(isGateReseedBudgetExhausted(MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS)).toBe(true);
    expect(isGateReseedBudgetExhausted(MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS + 1)).toBe(true);
  });
});

describe("gate re-seed re-arm boundary", () => {
  it("has no floor at all before anyone re-arms, so a mid-loop card gets no fresh budget at upgrade", () => {
    expect(readGateReseedReArmFloorMs({ sourceMetadata: undefined })).toBeUndefined();
  });

  it("reads an unparseable boundary as no boundary rather than as epoch zero", () => {
    // A floor of 0 would excuse every retained strike and hand the loop a fresh budget forever.
    expect(readGateReseedReArmFloorMs(taskWith({ [GATE_RESEED_REARM_METADATA_KEY]: { resetAt: "garbage" } }))).toBeUndefined();
  });

  it("clears the register AND writes the boundary in one key-level patch", () => {
    const patch = gateReseedReArmPatch(T0).sourceMetadataPatch;
    expect(patch[GATE_RESEED_REGISTER_METADATA_KEY]).toBeNull();
    expect(patch[GATE_RESEED_REARM_METADATA_KEY]).toEqual({ resetAt: iso(0) });
    expect(Object.keys(patch)).toEqual([GATE_RESEED_REGISTER_METADATA_KEY, GATE_RESEED_REARM_METADATA_KEY]);
  });

  it("is opt-in on the shared retry patch: the default patch names neither key", () => {
    // The exact default shape is pinned by manual-retry-reset.test.ts; this is the OTHER half — a surface
    // that does not ask must not clear a spend ledger an automatic lane might be about to read.
    const defaulted = buildManualRetryResetPatch({ resetMergeRetries: true }).sourceMetadataPatch!;
    expect(GATE_RESEED_REGISTER_METADATA_KEY in defaulted).toBe(false);
    expect(GATE_RESEED_REARM_METADATA_KEY in defaulted).toBe(false);
  });

  it("adds both keys to the same patch when the operator surface asks for the re-arm", () => {
    const patch = buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }).sourceMetadataPatch!;
    expect(patch[GATE_RESEED_REGISTER_METADATA_KEY]).toBeNull();
    expect(typeof patch[GATE_RESEED_REARM_METADATA_KEY]).toBe("object");
  });

  it("keeps every episode the default patch already cleared while re-arming", () => {
    const patch = buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }).sourceMetadataPatch!;
    expect(patch.planPremiseRejection).toBeNull();
    expect(patch.branchConflictRecoveryEpisode).toBeNull();
    expect(patch.mergeGateRerouteEpisode).toBeNull();
    expect(patch.wipAdmissionStall).toBeUndefined();
  });

  it("re-arms a spent card: boundary plus cleared register reads zero, while the same markers without a boundary still refuse", () => {
    const burned = [
      logLine("[x-rerun] gate 'code-review'", iso(10)),
      logLine("[x-rerun] gate 'code-review'", iso(20)),
      logLine("[x-rerun] gate 'code-review'", iso(30)),
    ];
    const patch = gateReseedReArmPatch(T0 + 40);
    const reArmedRow = taskWith(patch.sourceMetadataPatch);
    const marker = "[verdictless-gate-rerun] gate 'code-review'";
    const burnedLegacy = burned.map((entry) => ({ ...entry, action: marker }));
    const strikes = countGateReseedStrikesInLog({
      log: burnedLegacy,
      strikeMarkers: [marker],
      reArmFloorMs: readGateReseedReArmFloorMs(reArmedRow),
    });
    expect(readGateReseedAttempts({
      registerAttempts: readGateReseedRegisterAttempts(reArmedRow, "code-review"),
      legacyStrikeCount: strikes,
    })).toBe(0);

    const notReArmed = taskWith({ [GATE_RESEED_REGISTER_METADATA_KEY]: { gates: { "code-review": { attempts: 3, firstAt: iso(1), lastAt: iso(3), lastLane: "graph-failure" } } } });
    expect(readGateReseedAttempts({
      registerAttempts: readGateReseedRegisterAttempts(notReArmed, "code-review"),
      legacyStrikeCount: countGateReseedStrikesInLog({ log: burnedLegacy, strikeMarkers: [marker] }),
    })).toBe(MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS);
  });
});

describe("the re-seed exhaustion park shape", () => {
  const error = preMergeGateReseedBudgetParkError({ gateId: "code-review", attempts: 3 });

  it("names the gate, the exhausted count, and both remedies", () => {
    expect(error).toContain("PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED:");
    expect(error).toContain("'code-review'");
    expect(error).toContain("3 of 3");
    expect(error).toContain("Retry the task");
    expect(error).toContain("fn_task_bypass_review");
    // Never fabricates a node name it did not observe.
    expect(error).not.toContain("unknown");
  });

  it("recognises its own park from the shape alone", () => {
    expect(isPreMergeGateReseedBudgetExhaustedPark({ status: "failed", error })).toBe(true);
  });

  it("is not the merge door's unrun-gate blocker, so the park-repair arm cannot loop the card", () => {
    // The matcher's own vocabulary: this class must never satisfy the unrun-gate park predicate's arms.
    expect(error.endsWith("PRE_MERGE_STEPS_NOT_RUN")).toBe(false);
    expect(isPreMergeGateReseedBudgetExhaustedPark({ status: "failed", error: "Some other failure" })).toBe(false);
  });

  it("is not the class while the card still carries an authored status", () => {
    expect(isPreMergeGateReseedBudgetExhaustedPark({ status: null, error })).toBe(false);
    expect(isPreMergeGateReseedBudgetExhaustedPark({ status: "failed", error: undefined })).toBe(false);
  });
});
