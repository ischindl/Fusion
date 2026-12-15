/*
FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
Call COUNTS, never elapsed time (the card's constraint and the no-slow-tests rule). Every assertion
below asks "how many times did the definition list get read?", which is the invariant the card exists
to protect: one read per epoch+TTL window instead of one per call. Timing is never asserted; the one
clock-sensitive case (TTL expiry) drives `Date.now` through fake timers rather than sleeping.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LANE_VOCABULARY_MEMO_MAX_ENTRIES,
  laneVocabularyMemoStats,
  resetLaneVocabularyMemoForTests,
  setLaneVocabularyMemoTtlMsForTests,
} from "../lane-vocabulary-memo.js";
import {
  resolveArchivedLanes,
  resolveProjectColumnsForRoles,
} from "../project-lane-vocabulary.js";

/** One custom workflow declaring an archived lane, so the answer is not only the legacy floor. */
const VAULT_IR = {
  version: "v2", id: "wf-vault", name: "vault", nodes: [], edges: [],
  columns: [{ id: "vault", name: "Vault", traits: [{ trait: "archived" }] }],
};

/** A store whose definition reads are counted; `failFirst` rejects only the first read. */
interface CountingStore {
  reads: number;
  listWorkflowDefinitions: () => Promise<Array<{ ir?: unknown }>>;
  workflowDefinitionEpoch: () => number;
}

function countingStore(failFirst = false): CountingStore {
  const counted: CountingStore = {
    reads: 0,
    listWorkflowDefinitions: async () => {
      counted.reads += 1;
      if (failFirst && counted.reads === 1) throw new Error("unreadable definitions");
      return [{ ir: VAULT_IR }];
    },
    workflowDefinitionEpoch: () => 0,
  };
  return counted;
}

/** A store whose epoch is externally mutable, so "a definition write happened" is a test action. */
function mutableEpochStore() {
  const counted = {
    reads: 0,
    epoch: 0,
    listWorkflowDefinitions: async () => {
      counted.reads += 1;
      return [{ ir: VAULT_IR }];
    },
    workflowDefinitionEpoch: () => counted.epoch,
  };
  return counted;
}

beforeEach(() => {
  resetLaneVocabularyMemoForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("lane vocabulary memo: call counts", () => {
  it("serves 20 calls inside one epoch from ONE definition read", async () => {
    const store = countingStore();
    for (let i = 0; i < 20; i += 1) {
      const lanes = await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
      expect(lanes.has("vault")).toBe(true);
    }
    expect(store.reads).toBe(1);
  });

  it("reads exactly once more when the definition epoch advances (an in-process definition write)", async () => {
    const mutable = mutableEpochStore();
    await resolveProjectColumnsForRoles(mutable, ["archived"], { memo: "epoch-bound" });
    expect(mutable.reads).toBe(1);
    mutable.epoch += 1;
    await resolveProjectColumnsForRoles(mutable, ["archived"], { memo: "epoch-bound" });
    expect(mutable.reads).toBe(2);
    // A second store whose epoch never moved still answers from its own single read.
    const untouched = countingStore();
    await resolveProjectColumnsForRoles(untouched, ["archived"], { memo: "epoch-bound" });
    await resolveProjectColumnsForRoles(untouched, ["archived"], { memo: "epoch-bound" });
    expect(untouched.reads).toBe(1);
  });

  it("collapses concurrent cold misses onto ONE definition read", async () => {
    const store = countingStore();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" })),
    );
    expect(store.reads).toBe(1);
    expect(laneVocabularyMemoStats().inFlightCoalesced).toBe(4);
    for (const lanes of results) expect(lanes.has("vault")).toBe(true);
  });

  it("expires on TTL through the clock seam, not a sleep, and reads once more", async () => {
    vi.useFakeTimers();
    const store = countingStore();
    await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    expect(store.reads).toBe(1);
    vi.advanceTimersByTime(6_000); // past the 5 s default TTL
    await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    expect(store.reads).toBe(2);
    // Still one read for the pair after the refresh, inside the new window.
    await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    expect(store.reads).toBe(2);
  });

  it("bounds a store WITHOUT an epoch seam by TTL alone - never a permanent hit", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const store = { listWorkflowDefinitions: async () => { reads += 1; return [{ ir: VAULT_IR }]; } };
    await resolveProjectColumnsForRoles(store as never, ["archived"], { memo: "epoch-bound" });
    await resolveProjectColumnsForRoles(store as never, ["archived"], { memo: "epoch-bound" });
    expect(reads).toBe(1);
    vi.advanceTimersByTime(6_000);
    await resolveProjectColumnsForRoles(store as never, ["archived"], { memo: "epoch-bound" });
    expect(reads).toBe(2);
  });

  it("stores NOTHING for a rejected read: the next call retries and the memo is not poisoned", async () => {
    const store = countingStore(true);
    // The degraded answer is the legacy floor, exactly as the live path answers it.
    const degraded = await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    expect([...degraded]).toEqual(["archived"]);
    expect(store.reads).toBe(1);
    // The store healed; a poisoned memo would keep serving the legacy floor without reading.
    const healed = await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    expect(store.reads).toBe(2);
    expect(healed.has("vault")).toBe(true);
  });

  it("canonicalizes role order: one answer, one key, one read", async () => {
    const store = countingStore();
    await resolveProjectColumnsForRoles(store, ["hold", "intake"], { memo: "epoch-bound" });
    await resolveProjectColumnsForRoles(store, ["intake", "hold"], { memo: "epoch-bound" });
    expect(store.reads).toBe(1);
  });

  it("keeps the widening variant a separate key: it changes the answer", async () => {
    const store = countingStore();
    await resolveProjectColumnsForRoles(store, ["intake", "hold"], { memo: "epoch-bound" });
    await resolveProjectColumnsForRoles(store, ["intake", "hold"], {
      memo: "epoch-bound",
      untraitedProject: "declared-columns",
    });
    expect(store.reads).toBe(2);
  });

  it("evicts the oldest entry past the named ceiling instead of growing unbounded", async () => {
    const store = countingStore();
    // Distinct role sets are distinct keys, so this drives the ceiling directly.
    for (let i = 0; i < LANE_VOCABULARY_MEMO_MAX_ENTRIES + 6; i += 1) {
      await resolveProjectColumnsForRoles(store, [`role-${i}`], { memo: "epoch-bound" });
    }
    expect(laneVocabularyMemoStats().evictions).toBeGreaterThan(0);
    const readsBefore = store.reads;
    // The oldest keys were evicted by the ceiling: their key re-reads.
    await resolveProjectColumnsForRoles(store, ["role-0"], { memo: "epoch-bound" });
    expect(store.reads).toBe(readsBefore + 1);
    // The newest key survived: it is still a hit, no new read.
    await resolveProjectColumnsForRoles(store, [`role-${LANE_VOCABULARY_MEMO_MAX_ENTRIES + 5}`], { memo: "epoch-bound" });
    expect(store.reads).toBe(readsBefore + 1);
  });

  it("reports live/hit counters so a re-read is only evidence of a miss when the epoch says so", async () => {
    const store = countingStore();
    await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    const stats = laneVocabularyMemoStats();
    expect(stats.live).toBe(1);
    expect(stats.memoHit).toBe(1);
    expect(stats.epochMiss).toBe(0);
    expect(stats.ttlMiss).toBe(0);
  });
});

describe("lane vocabulary memo: kill-switch and resolveArchivedLanes", () => {
  it("FUSION_LANE_VOCABULARY_MEMO_MS=0 restores a live read per call", async () => {
    vi.stubEnv("FUSION_LANE_VOCABULARY_MEMO_MS", "0");
    vi.resetModules();
    const memoModule = await import("../lane-vocabulary-memo.js");
    const resolverModule = await import("../project-lane-vocabulary.js");
    expect(memoModule.laneVocabularyMemoTtlMs()).toBe(0);
    const store = countingStore();
    for (let i = 0; i < 3; i += 1) {
      await resolverModule.resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    }
    expect(store.reads).toBe(3);
  });

  it("the test-seam TTL of 0 behaves identically to the env kill-switch", async () => {
    setLaneVocabularyMemoTtlMsForTests(0);
    const store = countingStore();
    await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    await resolveProjectColumnsForRoles(store, ["archived"], { memo: "epoch-bound" });
    expect(store.reads).toBe(2);
  });

  it("resolveArchivedLanes memoizes under the option and keeps its degraded-answer contract", async () => {
    const store = countingStore();
    const first = await resolveArchivedLanes(store, { memo: "epoch-bound" });
    const second = await resolveArchivedLanes(store, { memo: "epoch-bound" });
    expect(store.reads).toBe(1);
    expect(first?.has("vault")).toBe(true);
    expect(first?.has("archived")).toBe(true);
    expect(second?.has("vault")).toBe(true);

    const failing = countingStore(true);
    // First call: the read rejects; the degraded answer is the legacy floor (never undefined), and
    // nothing is stored.
    const degraded = await resolveArchivedLanes(failing, { memo: "epoch-bound" });
    expect([...degraded ?? []]).toEqual(["archived"]);
    expect(failing.reads).toBe(1);
    const healed = await resolveArchivedLanes(failing, { memo: "epoch-bound" });
    expect(failing.reads).toBe(2);
    expect(healed?.has("vault")).toBe(true);
  });
});