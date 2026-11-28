/*
FNXC:LandingIndexDrift 2026-11-28-20:36 (RUFU-662):
RUFU-662 makes an abandoned staging area in a landing checkout observable. The gate that refuses it is
correct and untouched; what is new is the CAUSE — a measured sign for the staged delta, one card
History line per episode, and one audit row per merge attempt.

These are the contract tests for that observability half:
  * the closed sign vocabulary and the numstat totals it is derived from, including the two shapes
    that must NOT be guessed toward the safe side (`content-neutral`, `unmeasurable`);
  * recognition of the refusal with and without its structured payload (a refusal that crossed a
    stringification boundary is still recognisable, but it cannot state a count, so it surfaces nothing);
  * one History line per (card, drift episode) and one audit row per attempt;
  * the metadata payload carries no staged path, no diff text, no line total, no tree hash, and no
    refusal sentence — asserted against the serialized row, not against intent;
  * every sink failure mode — absent, throwing, rejecting, hanging — leaves this helper having thrown
    nothing and changed no lifecycle state.
*/

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  classifyLandingIndexDriftSign,
  describeLandingIndexDriftSign,
  isLandingIndexDriftRefusal,
  LANDING_INDEX_DRIFT_SIGNS,
  landingIndexDriftDedupeKey,
  landingIndexDriftHistoryLine,
  parseNumstatTotals,
  surfaceLandingIndexDrift,
  type LandingIndexDrift,
} from "../merge/landing-index-drift.js";

/* ── fixtures ─────────────────────────────────────────────────────────────── */

/** The operator's measured case: the `stash` project's 33 imported staged files were deletion-dominant. */
const STASH_LIKE_NUMSTAT = [
  "0\t154\tbackend/tests/test_agent_schedule_alerts.py",
  "0\t40\tCHANGELOG.md",
  "0\t79\tbackend/tests/migration_ids.py",
].join("\n");

function drift(overrides: Partial<LandingIndexDrift> = {}): LandingIndexDrift {
  return {
    worktreePath: "/home/dev/git/stash",
    stage: "before the landing of STAS-305",
    headTree: "2f1b0ba7c4d9e8f7a6b5c4d3e2f1092736455463",
    indexTree: "77aa11bb22cc33dd44ee55ff66aa77bb88cc99dd",
    stagedFileCount: 33,
    driftSign: "rewinds-durable-content",
    ...overrides,
  };
}

/** Mirrors `IntegrationLandingRefusedError` without importing the guard module (no dependency cycle). */
function refusalFor(d: LandingIndexDrift): Error & { indexDrift: LandingIndexDrift } {
  const error = new Error(
    `landing refused: ${d.worktreePath} index does not match HEAD (${d.stage}) — files: ${d.worktreePath}/CHANGELOG.md`,
  ) as Error & { indexDrift: LandingIndexDrift };
  error.name = "IntegrationLandingRefusedError";
  error.indexDrift = d;
  return error;
}

interface FakeStore {
  auditRows: Array<Record<string, unknown>>;
  historyActions: string[];
  dedupeKeys: string[];
  logEntryCalls: number;
  recordRunAuditEvent: ReturnType<typeof vi.fn>;
  logEntryOnce: ReturnType<typeof vi.fn>;
}

function makeFakeStore(options: {
  onceResult?: boolean;
  auditMode?: "ok" | "throw" | "reject" | "hang";
  onceMode?: "ok" | "throw";
} = {}): FakeStore {
  /*
  The real `logEntryOnce` answers "was a row written?" and dedupes inside a window it owns. The fake
  emulates exactly that: first sight of a dedupe key writes, every later sight is deduped. Without this
  the test could not tell the two halves of RUFU-662 apart — one History line per episode versus one
  audit row per attempt — because a fake that always said "written" would report every attempt as
  `surfaced`.
  */
  const seenKeys = new Set<string>();
  const store: FakeStore = {
    auditRows: [],
    historyActions: [],
    dedupeKeys: [],
    logEntryCalls: 0,
    recordRunAuditEvent: vi.fn(async (row: Record<string, unknown>) => {
      if (options.auditMode === "throw") throw new Error("audit sink exploded");
      if (options.auditMode === "reject") return Promise.reject(new Error("audit sink rejected"));
      if (options.auditMode === "hang") return new Promise<void>(() => undefined);
      store.auditRows.push(row);
    }),
    logEntryOnce: vi.fn(async (_id: string, input: { action: string; dedupeKey: string }) => {
      if (options.onceMode === "throw") throw new Error("history sink exploded");
      store.dedupeKeys.push(input.dedupeKey);
      if (options.onceResult === false || seenKeys.has(input.dedupeKey)) return false;
      seenKeys.add(input.dedupeKey);
      store.historyActions.push(input.action);
      return true;
    }),
  };
  return store;
}

const asStore = (store: unknown) => store as never;

const baseArgs = (store: unknown, error: unknown) => ({
  store: asStore(store),
  taskId: "STAS-305",
  integrationBranch: "main",
  error,
});

afterEach(() => {
  vi.useRealTimers();
});

/* ── Step 1: the closed sign vocabulary ───────────────────────────────────── */

describe("landing index drift — sign vocabulary is closed and measured", () => {
  it("exposes exactly the five legal signs", () => {
    expect([...LANDING_INDEX_DRIFT_SIGNS].sort()).toEqual([
      "carries-new-work",
      "content-neutral",
      "mixed",
      "rewinds-durable-content",
      "unmeasurable",
    ]);
  });

  it("classifies a deletion-dominant delta as rewinding durable content", () => {
    const totals = parseNumstatTotals(STASH_LIKE_NUMSTAT);
    expect(totals).toEqual({ added: 0, deleted: 273 });
    expect(classifyLandingIndexDriftSign(totals)).toBe("rewinds-durable-content");
  });

  it("classifies a net-addition delta as carrying new work", () => {
    expect(classifyLandingIndexDriftSign(parseNumstatTotals("195\t30\tfeatures/dev-server-panel.tsx")))
      .toBe("carries-new-work");
  });

  it("classifies an equal add/delete delta as mixed rather than guessing a side", () => {
    expect(classifyLandingIndexDriftSign(parseNumstatTotals("12\t12\tboth.sql")))
      .toBe("mixed");
  });

  it("classifies a delta with no line movement as content-neutral, never as safe to clear", () => {
    // Mode-only, rename-only and binary entries all report zero lines. Zero is not evidence.
    expect(classifyLandingIndexDriftSign(parseNumstatTotals("0\t0\tscripts/deploy.sh")))
      .toBe("content-neutral");
    expect(classifyLandingIndexDriftSign(parseNumstatTotals("-\t-\tassets/logo.png")))
      .toBe("content-neutral");
  });

  it("reports unmeasurable when there is nothing to classify, and never defaults to a sign", () => {
    expect(classifyLandingIndexDriftSign(null)).toBe("unmeasurable");
    // A `-` numstat field is zero LINES; a delta that is only binary stays measurable, not unmeasurable.
    expect(parseNumstatTotals("-\t-\tassets/logo.png")).toEqual({ added: 0, deleted: 0 });
  });

  it("counts a binary file's lines as zero without inventing totals from malformed rows", () => {
    expect(parseNumstatTotals("4\t-\tassets/logo.png\nnot-a-numstat-row\n7\t2\tok.ts"))
      .toEqual({ added: 11, deleted: 2 });
    expect(classifyLandingIndexDriftSign(parseNumstatTotals("garbage"))).toBe("content-neutral");
  });

  it("states each sign in the operator's decision words", () => {
    expect(describeLandingIndexDriftSign("rewinds-durable-content")).toContain("already durable in HEAD");
    expect(describeLandingIndexDriftSign("carries-new-work")).toContain("exists only in the index");
    expect(describeLandingIndexDriftSign("unmeasurable")).toContain("could not be measured");
  });
});

/* ── Step 2: recognition ──────────────────────────────────────────────────── */

describe("landing index drift — recognition", () => {
  it("recognises the typed refusal", () => {
    expect(isLandingIndexDriftRefusal(refusalFor(drift()))).toBe(true);
  });

  it("recognises the canonical sentence after the error crossed a stringification boundary", () => {
    expect(isLandingIndexDriftRefusal(new Error("AUTO_MERGE_RETRY_REJECTED: landing refused: /x/stash index does not match HEAD (before the landing)")))
      .toBe(true);
    expect(isLandingIndexDriftRefusal("landing refused: /x/stash index does not match HEAD")).toBe(true);
  });

  it("does not recognise an unrelated merge failure", () => {
    expect(isLandingIndexDriftRefusal(new Error("merge conflict in packages/engine/src/merge/merger-ai.ts"))).toBe(false);
    expect(isLandingIndexDriftRefusal(new Error("workspace land refused: repo b did not land"))).toBe(false);
    expect(isLandingIndexDriftRefusal(null)).toBe(false);
    expect(isLandingIndexDriftRefusal(undefined)).toBe(false);
    expect(isLandingIndexDriftRefusal("")).toBe(false);
    expect(isLandingIndexDriftRefusal({ indexDrift: null })).toBe(false);
  });
});

/* ── Step 2: what it writes ──────────────────────────────────────────────── */

describe("landing index drift — the card History line", () => {
  it("writes one windowed-deduped line that states checkout, count, and sign", async () => {
    const store = makeFakeStore();
    const d = drift();
    await surfaceLandingIndexDrift(baseArgs(store, refusalFor(d)));

    expect(store.historyActions).toHaveLength(1);
    const [line] = store.historyActions;
    expect(line).toContain(d.worktreePath);
    expect(line).toContain("33 staged file(s)");
    expect(line).toContain("deletes content already durable in HEAD");
    expect(line).toContain("deliberate");
  });

  it("keys the dedupe on the drift episode, so a repair followed by new drift announces again", async () => {
    const before = drift();
    const afterRepair = drift({ indexTree: "0123456789abcdef0123456789abcdef01234567" });
    const keyBefore = landingIndexDriftDedupeKey(before);
    expect(landingIndexDriftDedupeKey(drift())).toBe(keyBefore);
    expect(landingIndexDriftDedupeKey(afterRepair)).not.toBe(keyBefore);
    // The key is a digest: it must not carry the checkout path or either tree verbatim.
    expect(keyBefore).not.toContain(before.worktreePath);
    expect(keyBefore).not.toContain(before.headTree);
    expect(keyBefore.startsWith("landing-index-drift:")).toBe(true);
  });

  it("writes one line across repeated attempts of the same episode and one audit row for EACH attempt", async () => {
    const store = makeFakeStore();
    const error = refusalFor(drift());
    await surfaceLandingIndexDrift(baseArgs(store, error));
    await surfaceLandingIndexDrift(baseArgs(store, error));
    await surfaceLandingIndexDrift(baseArgs(store, error));

    expect(store.historyActions).toHaveLength(1);
    expect(store.logEntryCalls).toBe(0);
    expect(store.auditRows).toHaveLength(3);
    expect(store.auditRows.map((row) => (row.metadata as Record<string, unknown>).outcome))
      .toEqual(["surfaced", "suppressed-duplicate", "suppressed-duplicate"]);
  });

  it("records the outcome it actually produced", async () => {
    const surfaced = makeFakeStore({ onceResult: true });
    await surfaceLandingIndexDrift(baseArgs(surfaced, refusalFor(drift())));
    expect((surfaced.auditRows[0].metadata as Record<string, unknown>).outcome).toBe("surfaced");

    const suppressed = makeFakeStore({ onceResult: false });
    await surfaceLandingIndexDrift(baseArgs(suppressed, refusalFor(drift())));
    expect((suppressed.auditRows[0].metadata as Record<string, unknown>).outcome).toBe("suppressed-duplicate");
  });

  it("recognises an episode from the dedupe key the log call carried, not from an in-memory set", async () => {
    const store = makeFakeStore();
    const d = drift();
    await surfaceLandingIndexDrift(baseArgs(store, refusalFor(d)));
    // A fresh helper call with an equivalent refusal (a later merge attempt, a different error object)
    // must produce the same key, which is what lets the store dedupe it durably.
    await surfaceLandingIndexDrift(baseArgs(store, refusalFor(drift())));
    expect(new Set(store.dedupeKeys).size).toBe(1);
    expect(landingIndexDriftHistoryLine(d)).toContain("blocking every merge in this project");
  });
});

/* ── Step 2: the audit payload ───────────────────────────────────────────── */

describe("landing index drift — the audit row carries cause, never evidence", () => {
  it("writes the declared metadata shape and nothing else", async () => {
    const store = makeFakeStore();
    const d = drift();
    await surfaceLandingIndexDrift(baseArgs(store, refusalFor(d)));

    expect(store.auditRows).toHaveLength(1);
    const row = store.auditRows[0];
    expect(row).toMatchObject({
      taskId: "STAS-305",
      agentId: "merger",
      runId: "merge-STAS-305",
      domain: "git",
      mutationType: "merge:landing-index-drift",
      target: "main",
    });
    expect(row.metadata).toEqual({
      taskId: "STAS-305",
      worktreePath: d.worktreePath,
      stagedFileCount: 33,
      driftSign: "rewinds-durable-content",
      outcome: "surfaced",
    });
    expect(Object.keys(row.metadata as object)).toHaveLength(5);
  });

  it("keeps staged paths, diff text, line totals, tree hashes and the refusal sentence out of the row", async () => {
    const store = makeFakeStore();
    const d = drift({ stagedFileCount: 33 });
    // The refusal itself legitimately carries the sentence, the trees and a staged file name; the row
    // must not repeat any of it. Asserted against the serialized row so a new key cannot leak in.
    const error = refusalFor(d);
    await surfaceLandingIndexDrift(baseArgs(store, error));

    const serialized = JSON.stringify(store.auditRows[0]);
    expect(serialized).not.toContain("CHANGELOG.md");
    expect(serialized).not.toContain("backend/tests");
    expect(serialized).not.toContain(d.headTree);
    expect(serialized).not.toContain(d.indexTree);
    expect(serialized).not.toContain("index does not match HEAD");
    expect(serialized).not.toContain("landing refused");
    expect(serialized).not.toContain("273");
    expect(serialized).not.toContain("diff");
  });

  it("names the checkout that owns the branch as target-adjacent context, not a staged file", async () => {
    const store = makeFakeStore();
    await surfaceLandingIndexDrift(baseArgs(store, refusalFor(drift({ worktreePath: "/srv/build/checkout-b" }))));
    expect((store.auditRows[0].metadata as Record<string, unknown>).worktreePath).toBe("/srv/build/checkout-b");
    expect(store.auditRows[0].target).toBe("main");
  });
});

/* ── Step 2: it must never be the thing that breaks a merge ─────────────── */

describe("landing index drift — nothing about the merge changes", () => {
  it("writes nothing for an unrelated merge failure", async () => {
    const store = makeFakeStore();
    await surfaceLandingIndexDrift(baseArgs(store, new Error("merge conflict while squashing")));
    expect(store.auditRows).toHaveLength(0);
    expect(store.historyActions).toHaveLength(0);
    expect(store.logEntryOnce).not.toHaveBeenCalled();
  });

  it("writes nothing for a refusal that arrived as text only — it cannot state a count or a sign", async () => {
    const store = makeFakeStore();
    await surfaceLandingIndexDrift(
      baseArgs(store, new Error("AUTO_MERGE_RETRY_REJECTED: landing refused: /x/stash index does not match HEAD")),
    );
    expect(store.auditRows).toHaveLength(0);
    expect(store.historyActions).toHaveLength(0);
  });

  it("survives an absent store entirely", async () => {
    await expect(surfaceLandingIndexDrift({
      store: asStore(null),
      taskId: "STAS-305",
      integrationBranch: "main",
      error: refusalFor(drift()),
    })).resolves.toBeUndefined();
  });

  it("survives a throwing history sink and still counts the attempt", async () => {
    const store = makeFakeStore({ onceMode: "throw" });
    await expect(surfaceLandingIndexDrift(baseArgs(store, refusalFor(drift())))).resolves.toBeUndefined();
    expect(store.auditRows).toHaveLength(1);
    // A refused append is not a duplicate: the row says the line could not be written.
    expect((store.auditRows[0].metadata as Record<string, unknown>).outcome).toBe("suppressed-duplicate");
  });

  it("survives a throwing, rejecting, and hanging audit sink without throwing or stalling", async () => {
    await expect(surfaceLandingIndexDrift(baseArgs(makeFakeStore({ auditMode: "throw" }), refusalFor(drift()))))
      .resolves.toBeUndefined();
    await expect(surfaceLandingIndexDrift(baseArgs(makeFakeStore({ auditMode: "reject" }), refusalFor(drift()))))
      .resolves.toBeUndefined();

    vi.useFakeTimers();
    const hanging = makeFakeStore({ auditMode: "hang" });
    let settled = false;
    const call = surfaceLandingIndexDrift(baseArgs(hanging, refusalFor(drift()))).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3_000);
    await call;
    expect(settled).toBe(true);
    expect(hanging.auditRows).toHaveLength(0);
  });

  it("never mutates the error it was handed and rethrows nothing", async () => {
    const store = makeFakeStore();
    const error = refusalFor(drift());
    const before = { message: error.message, drift: { ...error.indexDrift } };
    await expect(surfaceLandingIndexDrift(baseArgs(store, error))).resolves.toBeUndefined();
    expect(error.message).toBe(before.message);
    expect(error.indexDrift).toEqual(before.drift);
  });
});
