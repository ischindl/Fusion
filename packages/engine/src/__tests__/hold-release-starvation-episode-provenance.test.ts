/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Steps 4, 5):
Which facts belong on a card, and which belong on a row.

RUFU-807 put `unevaluatedCount` and `oldestDeferredAgeMs` on BOTH the per-card episode and the audit row.
Those two numbers describe the PASS — how many cards it left behind, how long the oldest one had waited —
and a board of 473 held cards wrote them 473 times, each copy disagreeing with its neighbours because each
was read at a different instant of the same pass. The card's own facts are only that THIS card was left
behind, how often, and since when. The row is where the pass-scope measurement lives, once.

The provenance split has a consequence a fixture has to prove rather than assert: the writer builds a NEW
episode object instead of spreading the stored one, so the first refresh after this change ERASES the
legacy fields from rows written before it. A test that only checked "no new row carries them" would pass on
a board whose cards had never had them, and the stale copies on the existing 9 + 3 cards would be the
evidence that the claim was never tested. So one test here pre-stamps an episode in the legacy shape and
shows the fields gone afterwards, with the episode's own clock (`firstAt`, `stallCount`) preserved.

Fixture decisions are inherited unchanged from `hold-release-sweep-starvation-episode.test.ts`: a
dependency-release hold lane, each candidate on its OWN blocker so every card owns a marker read and the
budget's death point is a parameter, and a real-epoch clock because the deferred-age measurement subtracts
`createdAt` from it.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskHoldReleaseStarvationEpisode, TaskStore, WorkflowIr } from "@fusion/core";
import { HOLD_RELEASE_STARVATION_METADATA_KEY, HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS } from "@fusion/core";

import { recordHoldReleaseStarvation } from "../execution/hold-release-starvation.js";
import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:provenance-wf";
const PROJECT_ID = "proj-starvation-provenance-test";

const CANDIDATES = ["R-A", "R-B", "R-C", "R-D"] as const;
/** The armed card that sits behind the break in every case below — the card this diagnostic names. */
const NAMED = "R-D";

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    columnMovedAt: "2026-01-01T00:00:00.000Z",
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
    ...overrides,
  } as Task;
}

function dependencyHoldIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "dependency" } }] },
      { id: "waiting", label: "Waiting", traits: [] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limit: 10 } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

function fixture(opts: { blowOnRead: number; legacyEpisodes?: boolean }): {
  store: TaskStore;
  tasks: Task[];
  writes: Array<{ taskId: string; patch: Record<string, unknown> }>;
  audits: Array<Record<string, unknown>>;
  clock: { t: number };
} {
  const clock = { t: Date.now() };
  const legacyStamp = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const candidates = CANDIDATES.map((id) =>
    task(id, {
      dependencies: [`D-${id}`],
      ...(opts.legacyEpisodes
        ? {
            sourceMetadata: {
              [HOLD_RELEASE_STARVATION_METADATA_KEY]: {
                code: "release-sweep-budget-starved",
                firstAt: legacyStamp,
                lastAt: legacyStamp,
                stallCount: 1,
                // The pre-RUFU-1064 shape: two numbers about the pass, copied onto a card.
                unevaluatedCount: 2,
                oldestDeferredAgeMs: 123_456,
              },
            },
          }
        : {}),
    }),
  );
  const tasks: Task[] = [
    ...candidates,
    ...CANDIDATES.map((id) => task(`D-${id}`, { column: "waiting" })),
  ];
  const writes: Array<{ taskId: string; patch: Record<string, unknown> }> = [];
  const audits: Array<Record<string, unknown>> = [];
  const selection = { workflowId: WF, stepIds: [] };
  let reads = 0;

  const store = {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: async () => ({ maxConcurrent: 4 }),
    listTasks: async () => tasks,
    moveTaskIf: async (id: string, column: string) => {
      const current = tasks.find((candidate) => candidate.id === id)!;
      current.column = column;
      return { task: current, moved: true };
    },
    logEntry: async () => undefined,
    recordRunAuditEvent: async (input: Record<string, unknown>) => {
      audits.push(input);
    },
    getCompletionHandoffAcceptedMarker: async () => {
      reads += 1;
      if (opts.blowOnRead === reads) clock.t += 11;
      return null;
    },
    getTaskWorkflowSelection: () => selection,
    getTaskWorkflowSelectionAsync: async () => selection,
    getWorkflowDefinition: async () => ({ ir: dependencyHoldIr() }),
    updateTask: async (id: string, patch: Record<string, unknown>) => {
      writes.push({ taskId: id, patch });
      const target = tasks.find((candidate) => candidate.id === id);
      const metaPatch = patch.sourceMetadataPatch as Record<string, unknown> | undefined;
      if (target && metaPatch) {
        target.sourceMetadata = { ...(target.sourceMetadata ?? {}), ...metaPatch };
      }
    },
    listActiveTaskContinuationTaskIds: async () => new Set(["R-A", "R-B", NAMED]),
  } as unknown as TaskStore;

  return { store, tasks, writes, audits, clock };
}

const namingWrites = (writes: Array<{ taskId: string; patch: Record<string, unknown> }>) =>
  writes.filter((write) => {
    const patch = write.patch.sourceMetadataPatch as Record<string, unknown> | undefined;
    return patch && patch[HOLD_RELEASE_STARVATION_METADATA_KEY] !== undefined && patch[HOLD_RELEASE_STARVATION_METADATA_KEY] !== null;
  });

const starvationRows = (audits: Array<Record<string, unknown>>) =>
  audits.filter((row) => row.mutationType === "task:hold-release-starved");

const episodeOn = (tasks: Task[], taskId: string): Record<string, unknown> =>
  (tasks.find((candidate) => candidate.id === taskId)!.sourceMetadata as Record<string, unknown>)[
    HOLD_RELEASE_STARVATION_METADATA_KEY
  ] as Record<string, unknown>;

describe("starvation episode provenance (RUFU-1064 Step 4)", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
    vi.spyOn(schedulerLog, "debug").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
  });

  it("writes only this card's facts onto the card, and the pass's facts onto the row", async () => {
    const { store, writes, audits, clock } = fixture({ blowOnRead: 2 });

    const result = await runHoldReleaseSweep(store, { now: () => clock.t, budgetMs: 10 });
    expect(result.budgetTruncated).toBe(true);

    expect(namingWrites(writes).map((write) => write.taskId)).toEqual([NAMED]);
    const episode = namingWrites(writes)[0]!.patch.sourceMetadataPatch as Record<string, Record<string, unknown>>;
    /*
    The closed set of facts a CARD may carry about this condition. `unevaluatedCount` and
    `oldestDeferredAgeMs` are measurements OF THE PASS and appear once, on the audit row; on a 473-card
    board they used to appear 473 times, each copy a slightly different reading of one sweep.
    */
    expect(Object.keys(episode[HOLD_RELEASE_STARVATION_METADATA_KEY]!).sort()).toEqual([
      "code",
      "firstAt",
      "lastAt",
      "stallCount",
    ]);

    expect(starvationRows(audits)).toHaveLength(1);
    const row = starvationRows(audits)[0]!;
    const metadata = row.metadata as Record<string, unknown>;
    expect(typeof metadata.unevaluatedCount).toBe("number");
    expect(Number(metadata.oldestDeferredAgeMs)).toBeGreaterThan(0);
    // The row's numbers agree with the pass's own summary, so the two surfaces cannot tell different stories.
    expect(metadata.unevaluatedCount).toBe(result.unevaluatedCount);
    expect(metadata.oldestDeferredAgeMs).toBe(result.oldestDeferredAgeMs);
  });

  it("erases the pass-scope fields a legacy row carried, while keeping the episode's own clock", async () => {
    const { store, tasks, writes, clock } = fixture({ blowOnRead: 2, legacyEpisodes: true });
    const before = episodeOn(tasks, NAMED);
    expect(before.unevaluatedCount).toBe(2);
    expect(before.oldestDeferredAgeMs).toBe(123_456);

    await runHoldReleaseSweep(store, { now: () => clock.t, budgetMs: 10 });

    const named = namingWrites(writes);
    expect(named.length).toBeGreaterThan(0);
    /*
    Which card gets named is RUFU-1167's deficit ordering — a card carrying an episode sorts to the FRONT of
    the armed partition, so the break now falls behind a different candidate than in the case above. That
    is not this test's subject; the subject is that WHICHEVER card is named, the write that names it cannot
    carry the legacy fields forward.
    */
    for (const write of named) {
      const after = episodeOn(tasks, write.taskId);
      /*
      The writer builds a NEW object rather than spreading the stored one, so the refresh that would have
      carried `unevaluatedCount` forward instead drops it. This is the half of the change the existing 473
      cards depend on: the field disappears from live rows on their next naming, without a migration.
      */
      expect(after).not.toHaveProperty("unevaluatedCount");
      expect(after).not.toHaveProperty("oldestDeferredAgeMs");
      // What the card legitimately owns survives the refresh: the wait it describes, aged by one more pass.
      expect(after.code).toBe("release-sweep-budget-starved");
      expect(after.firstAt).toBe(before.firstAt);
      expect(after.stallCount).toBe(2);
    }
  });
});

/*
FNXC:HoldReleaseFairWindow 2026-11-24-04:25 (RUFU-1064 Step 5, AC4 clauses a/b/c):
AC4's other half: WHERE `stallCount` comes from, which the key-set tests above cannot see.

Those two tests prove which KEYS a write may carry. Neither can tell a per-card counter from a number the
pass broadcast onto every card it named, and a broadcast survives a four-key episode perfectly - it just
lies about the card wearing it. AC4 therefore demands three clauses TOGETHER, each closing a different way
out of the assertion:

(a) `carriers > 0`. Without it, deleting the writer turns every "the field is gone" assertion green and a
    fix that does nothing passes. With the writer removed this test is RED, not vacuous.
(b) within-cohort DIFFERENTIAL exposure. Two cards admitted by the SAME scripted pass share a `firstAt`
    and MUST share a `stallCount` - equal exposure means an equal counter, which is exactly why AC4 bans
    asserting uniqueness. Then one is named on every later pass and the other is skipped for a known
    number of passes before being re-admitted. Their counters must end apart by EXACTLY that skipped-pass
    count. A broadcast cannot produce a delta, and a "fix" that wrote card identity into the episode to
    manufacture one would break the equality this test opens with.
(c) the carrier COUNT never falls, so a fix that simply stopped naming cards cannot present a shrinking
    denominator as fairness.

This is driven through `recordHoldReleaseStarvation`, the naming seam the sweep itself calls, and not
through a whole pass, because RUFU-1167's deficit ordering promotes every named card to the FRONT of the
armed partition on the next pass. That ordering is the fair behaviour this card exists to protect, so a
sweep driven until one card sat un-named for K consecutive passes would spend its effort fighting the
mechanism under test and measure the wrong seam. Here the exposure schedule is the only parameter and
everything else is production code - including the real refresh floor, which the clock must clear before a
write is accepted at all.
*/
describe("starvation episode counter provenance (RUFU-1064 AC4, clauses a/b/c)", () => {
  const EXPOSED = ["X-A", "X-B"] as const;
  /** Passes on which X-B is deliberately left un-named while X-A keeps being named. */
  const SKIPPED_PASSES = 4;
  /** Every pass sits past the refresh floor, so each one is an ACCEPTED write, never a silent floor skip. */
  const PAST_FLOOR = HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS + 60_000;
  /** The pass's own measurements: honest on the row, foreign on a card. */
  const PASS_SAMPLE = { unevaluatedCount: 926, oldestDeferredAgeMs: 2 * 86_400_000 };

  function namingFixture() {
    const episodes = new Map<string, TaskHoldReleaseStarvationEpisode>();
    const audits: Array<Record<string, unknown>> = [];
    /** Carrier count after each scripted pass, in pass order - the series clause (c) reads. */
    const carriersAfterPass: number[] = [];
    const store = {
      updateTask: async (taskId: string, patch: Record<string, unknown>) => {
        const metaPatch = patch.sourceMetadataPatch as Record<string, TaskHoldReleaseStarvationEpisode | null> | undefined;
        const episode = metaPatch?.[HOLD_RELEASE_STARVATION_METADATA_KEY];
        if (episode) episodes.set(taskId, episode);
      },
      recordRunAuditEvent: async (input: Record<string, unknown>) => {
        audits.push(input);
      },
    } as unknown as TaskStore;

    /** One naming pass, reading each card's persisted episode off its row exactly as the sweep does. */
    const namePass = async (observedAt: number, named: readonly string[]) => {
      const starved = named.map((taskId) => ({
        taskId,
        column: "todo",
        existing: episodes.get(taskId),
      }));
      const result = await recordHoldReleaseStarvation(store, starved, observedAt, PASS_SAMPLE);
      carriersAfterPass.push(episodes.size);
      return result;
    };

    return { episodes, audits, carriersAfterPass, namePass };
  }

  it("holds a same-pass cohort equal, then separates it by exactly the passes one card was skipped", async () => {
    const fix = namingFixture();
    const t0 = Date.now();

    // Pass 1: one pass names both cards, so both start from one observation of one pass.
    await fix.namePass(t0, EXPOSED);
    expect(fix.episodes.size).toBe(2);
    expect(fix.episodes.get("X-B")!.firstAt).toBe(fix.episodes.get("X-A")!.firstAt);
    // Equal exposure MUST mean an equal counter. A cohort that already differs here is the wrong fixture.
    expect(fix.episodes.get("X-B")!.stallCount).toBe(fix.episodes.get("X-A")!.stallCount);

    // Passes 2..N: only X-A is named. X-B is skipped for a count this test chose and nothing else decides.
    for (let pass = 1; pass <= SKIPPED_PASSES; pass += 1) {
      await fix.namePass(t0 + pass * PAST_FLOOR, ["X-A"]);
    }
    // The closing pass names both again, so X-B's counter is read live rather than as an old value.
    await fix.namePass(t0 + (SKIPPED_PASSES + 1) * PAST_FLOOR, EXPOSED);

    const a = fix.episodes.get("X-A")!;
    const b = fix.episodes.get("X-B")!;

    // (a) carriers > 0: the negative control. Remove the writer and the test dies here, not silently.
    expect(fix.episodes.size).toBeGreaterThan(0);

    // (b) the delta is the skipped-pass count exactly - not merely "different", which a broadcast fakes.
    expect(Number(a.stallCount) - Number(b.stallCount)).toBe(SKIPPED_PASSES);
    // One episode, one start: the differential is exposure, never identity stamped into `firstAt`.
    expect(b.firstAt).toBe(a.firstAt);

    // (c) the population never shrank while the differential was being produced.
    for (let i = 1; i < fix.carriersAfterPass.length; i += 1) {
      expect(fix.carriersAfterPass[i]).toBeGreaterThanOrEqual(fix.carriersAfterPass[i - 1]!);
    }

    // The provenance split still holds for every accepted write made under differential exposure.
    for (const episode of fix.episodes.values()) {
      expect(Object.keys(episode).sort()).toEqual(["code", "firstAt", "lastAt", "stallCount"]);
    }

    // And the pass's numbers still reach the row that describes the pass, untouched.
    await vi.waitFor(() => expect(starvationRows(fix.audits).length).toBeGreaterThanOrEqual(2), { timeout: 2_000 });
    for (const row of starvationRows(fix.audits)) {
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.unevaluatedCount).toBe(PASS_SAMPLE.unevaluatedCount);
      expect(metadata.oldestDeferredAgeMs).toBe(PASS_SAMPLE.oldestDeferredAgeMs);
    }
  });
});
