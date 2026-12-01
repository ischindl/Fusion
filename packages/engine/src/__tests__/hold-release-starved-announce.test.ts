/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Steps 3, 5):
The announcement for a card the release sweep has never EXAMINED since the engine process started.

The starvation notice that already exists says a NAMED GATE refused a card between two named columns and
names that gate's occupants. A card sitting behind the sweep's per-pass time budget was refused by nothing,
and giving it that sentence would send an operator to the wrong lever — capacity or a lane limit — when the
fact is that the sweep's own pass cost never reached it. So this class gets its own wording, its own
dedupe key, and its own retraction.

The queue is process-local (RUFU-704's rule for this kind of instrument), so the sentence counts PASSES and
says "since this engine process started" rather than implying a durable history a restart erases. The
fixture mirrors `hold-release-sweep-fair-window.test.ts`: the clock advances inside `reserveSlot`, every
candidate is refused so the board does not drain, and `listTasks` returns the array the sweep iterates.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import {
  announceNeverEvaluatedCards,
  announceBucket,
  announceNeverEvaluatedResolved,
  neverEvaluatedResolvedSentence,
  neverEvaluatedWaitSentence,
} from "../execution/hold-release-starved-announce.js";
import {
  MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS,
  NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES,
  NEVER_EVALUATED_ATTEMPT_MULTIPLIER,
  ReleaseQueue,
  releaseQueueFor,
} from "../execution/release-queue.js";
import { WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS } from "../execution/wip-admission-park.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:starved-announce-wf";
const PROJECT_ID = "proj-starved-announce-test";

function holdCard(id: string): Task {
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
  } as Task;
}

function capacityIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limit: 10 } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

/*
FNXC:HoldReleaseFairWindow 2026-11-24-13:05 (RUFU-1064 Code Review, held-card exclusion):
A `release: "dependency"` hold column. It exists because that arm is the only one that reports a card in
`result.held` WITHOUT recording it as evaluated — it runs out of budget mid-evaluation — and that is the one
shape where a refusal could be narrated as "no gate refused it".
*/
function dependencyIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "waiting", label: "Waiting", traits: [{ trait: "hold", config: { release: "dependency" } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

/**
 * The sweep's own read set, plus the History seam. `logEntryOnce` records the KEY and the ACTION it was
 * handed and answers `false` for a key it has already seen in the window — the real seam's contract — so
 * the assertions below are about what the module asked the store to remember, not about a mock's tally.
 */
function storeWith(
  tasks: Task[],
  history: { keys: string[]; plain: string[]; throwOnOnce?: boolean; withoutOnceSeam?: boolean; refuseEveryOnce?: boolean },
  options?: { ir?: WorkflowIr; onHandoffMarkerRead?: () => void },
) {
  const selection = { workflowId: WF, stepIds: [] };
  const seenKeys = new Set<string>();
  return {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: vi.fn(async () => ({ maxConcurrent: 4 })),
    listTasks: vi.fn(async () => tasks),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const current = tasks.find((candidate) => candidate.id === id)!;
      current.column = column;
      return { task: current, moved: true };
    }),
    logEntry: vi.fn(async (_id: string, message: string) => {
      history.plain.push(message);
    }),
    ...(history.withoutOnceSeam
      ? {}
      : {
          logEntryOnce: vi.fn(async (id: string, input: { action: string; dedupeKey: string; windowMs: number }) => {
            if (history.throwOnOnce) throw new Error("log sink exploded");
            /*
            The real seam probes the DEDUPE KEY within the window, not the rendered sentence: a wait line that
            aged from 3 to 4 passes is the same key, so the store's answer must be "already written". A fake
            that keyed on the text would let every aged refresh through and hide the bound being tested.
            */
            const dedupedOn = `${id}|${input.dedupeKey}`;
            /*
            `refuseEveryOnce` is the hostile sink: a store whose dedupe disagrees with this queue's own marker
            answers "already written" to a card the queue has never announced. Nothing may be recorded in that
            mode - the point is that the pass wrote no row while being told not to write one.
            */
            if (history.refuseEveryOnce) return false;
            if (seenKeys.has(dedupedOn)) return false;
            seenKeys.add(dedupedOn);
            history.keys.push(`${id}|${input.dedupeKey}|${input.action}`);
            return true;
          }),
        }),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const current = tasks.find((candidate) => candidate.id === id);
      if (!current) return null;
      if (patch.sourceMetadataPatch) {
        current.sourceMetadata = {
          ...(current.sourceMetadata ?? {}),
          ...(patch.sourceMetadataPatch as Record<string, unknown>),
        };
      }
      return current;
    }),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir: options?.ir ?? capacityIr() })),
    /*
    An absent handoff marker is the store's normal answer, so the default is `null`. The hook exists for the
    dependency-truncation case below: the sweep's per-pass deadline is blown BY this read, which is exactly how
    the `sweep-budget-exhausted` arm is reached in production.
    */
    getCompletionHandoffAcceptedMarker: vi.fn(async () => {
      options?.onHandoffMarkerRead?.();
      return null;
    }),
  } as unknown as TaskStore;
}

/** A store for the pure-module block: no board, only the History seam. */
function historyOnlyStore(history: {
  keys: string[];
  plain: string[];
  throwOnOnce?: boolean;
  withoutOnceSeam?: boolean;
  refuseEveryOnce?: boolean;
}) {
  return storeWith([], history);
}

const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
const notices = (taskId: string, passes: number, queuePosition = 1) => [{ taskId, passesWithoutEvaluation: passes, queuePosition }];

describe("never-evaluated announcement (RUFU-1064 Step 3)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetHoldReleaseInstrumentation();
  });

  it("states the wait and the queue position, and never claims a refusal", () => {
    const sentence = neverEvaluatedWaitSentence(11, 41);
    expect(sentence).toContain("11 consecutive passes");
    expect(sentence).toContain("queue position 41");
    /*
    The refusal class is a DIFFERENT fact: it names a gate and its occupants. A card that was simply never
    reached must not read as though a gate refused it — an operator who acted on that sentence would go and
    raise the wrong limit.
    */
    expect(sentence).not.toContain("declined");
    expect(sentence).not.toContain("wip-admission-refused");
    expect(sentence).toContain("no gate refused it");
    // Passes, not a duration: the queue is process-local and a restart resets it.
    expect(sentence).toContain("since this engine process started");
  });

  it("announces through the durable once seam, bounded to one line per window", async () => {
    const history = { keys: [] as string[], plain: [] as string[] };
    const store = historyOnlyStore(history);
    const warn = vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});

    const first = await announceNeverEvaluatedCards(
      store,
      notices("A", NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES),
      MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS,
      NOW,
    );
    expect(first.announcedCount).toBe(1);
    expect(first.failedCount).toBe(0);
    expect(history.keys).toHaveLength(1);
    /*
    The window bucket is IN the key. `windowMs` bounds the repeat on a store that reads it, but the
    fallback path dedupes on nothing and a key-only store would treat the first line as the only line ever
    written — including after the wait had grown tenfold.
    */
    expect(history.keys[0]).toContain(
      `A|release-sweep-never-evaluated:A:${Math.floor(NOW / WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS)}`,
    );

    const later = await announceNeverEvaluatedCards(store, notices("A", NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES + 1), 20, NOW + 60_000);
    /*
    Same bucket ⇒ same key ⇒ the store answers "already written", and that answer LANDED NOTHING. The first
    revision of this file counted it as delivered, which is what let one pass print
    `never-evaluated-announced=20` for hours while writing zero rows and while the cards below the head of
    the queue received no line at all: a suppression may not spend a write slot, so it is counted in its own
    field and reported as `suppressed=` on the degraded line.
    */
    expect(history.keys).toHaveLength(1);
    expect(later.announcedCount).toBe(0);
    expect(later.suppressedCount).toBe(1);
    expect(later.acceptedTaskIds).toEqual([]);

    const nextWindow = await announceNeverEvaluatedCards(
      store,
      notices("A", NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES + 2),
      20,
      NOW + WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS,
    );
    expect(nextWindow.announcedCount).toBe(1);
    expect(history.keys).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("writes the retraction only where a claim was ever made", async () => {
    const history = { keys: [] as string[], plain: [] as string[] };
    const store = historyOnlyStore(history);
    await announceNeverEvaluatedCards(store, notices("B", 4), 20, NOW);

    const resolved = await announceNeverEvaluatedResolved(
      store,
      [{ taskId: "B", passesWithoutEvaluation: 4 }, { taskId: "C", passesWithoutEvaluation: 1 }],
      20,
      NOW,
    );
    expect(resolved.announcedCount).toBe(1);
    expect(history.keys.filter((key) => key.startsWith("B|"))).toHaveLength(2);
    expect(history.keys.find((key) => key.startsWith("B|release-sweep-never-evaluated:"))).toContain(
      neverEvaluatedWaitSentence(4, 1).slice(0, 40),
    );
    expect(history.keys.find((key) => key.startsWith("B|release-sweep-never-evaluated-resolved:"))).toContain(
      neverEvaluatedResolvedSentence(4),
    );
    // A one-pass wait never earned a claim, so it must not earn a retraction either.
    expect(history.keys.some((key) => key.startsWith("C|"))).toBe(false);
  });

  it("bounds the lines a single pass may write and reports the excess", async () => {
    const history = { keys: [] as string[], plain: [] as string[] };
    const store = historyOnlyStore(history);
    const cohort = Array.from({ length: 30 }, (_unused, index) => ({
      taskId: `CARD-${index}`,
      passesWithoutEvaluation: 5,
      queuePosition: index + 1,
    }));

    const result = await announceNeverEvaluatedCards(store, cohort, 3, NOW);
    expect(result.announcedCount).toBe(3);
    expect(result.cappedCount).toBe(27);
    expect(history.keys).toHaveLength(3);
  });

  it("walks a queue deeper than the cap so every waiting card is heard from exactly once", async () => {
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
    The cap's own comment promised a population "is walked over several passes"; charged to store CALLS that
    promise was false. Eight cards against a cap of 3, aged past the horizon, driven through the queue the
    sweep actually uses: if a dedupe answer still consumed a slot, the walk would stall on Q-0..Q-2 forever,
    five cards would never receive a line, and no count of `announcedCount` would show it.

    The store-call total is asserted too, from the other side: selection excludes cards already ACCEPTED into
    this window, so a pass asks the store about its writes and about nothing else - bounded work per pass is
    RUFU-871's rule for a diagnostic that runs while the phase it describes is out of budget.
    */
    const history = { keys: [] as string[], plain: [] as string[] };
    const store = historyOnlyStore(history);
    const queue = new ReleaseQueue("proj-starved-announce-test-deep");
    const ids = Array.from({ length: 8 }, (_unused, index) => `Q-${index}`);
    queue.enqueue(ids);
    // Age the whole cohort onto the horizon: enqueue stamps 1, two deferrals bring it to the threshold.
    queue.deferRemaining();
    queue.deferRemaining();

    const accepted: string[] = [];
    let passesToEmptiness = 0;
    for (let pass = 0; pass < 8; pass += 1) {
      const noticesForPass = queue.waitingToAnnounce(
        NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES,
        announceBucket(NOW),
        MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS * NEVER_EVALUATED_ATTEMPT_MULTIPLIER,
      );
      if (noticesForPass.length === 0) {
        passesToEmptiness = pass;
        break;
      }
      const result = await announceNeverEvaluatedCards(store, noticesForPass, 3, NOW);
      queue.markAnnounced(result.acceptedTaskIds, announceBucket(NOW));
      expect(result.announcedCount).toBeLessThanOrEqual(3);
      expect(result.suppressedCount).toBe(0);
      accepted.push(...result.acceptedTaskIds);
    }

    // Every card spoke, none twice, and the walk finished in ceil(8 / 3) passes.
    expect(new Set(accepted).size).toBe(8);
    expect(accepted).toHaveLength(8);
    expect(passesToEmptiness).toBe(3);
    expect(history.keys).toHaveLength(8);
    // The queue's positions came from its own walk, in queue order, 1-based.
    expect(queue.ids.slice(0, 3)).toEqual([accepted[0], accepted[1], accepted[2]]);
  });

  it("treats a blanket store refusal as suppression and stops asking before it walks the queue", async () => {
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
    The second bound, for the case the first one cannot bound. A store that answers "already written" to
    cards this queue never announced makes the write cap unreachable, so a call ceiling is all that stands
    between one truncating pass and `queue.size` awaited round-trips at 5000-deep. Both bounds REPORT: the
    pass says it was refused twelve times and stopped with 38 cards still unasked, which is a different and
    much more legible fact than a silent loop that wrote nothing.
    */
    const refused = { keys: [] as string[], plain: [] as string[], refuseEveryOnce: true };
    const store = historyOnlyStore(refused);
    const warn = vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    const cohort = Array.from({ length: 50 }, (_unused, index) => ({
      taskId: `H-${index}`,
      passesWithoutEvaluation: 5,
      queuePosition: index + 1,
    }));

    const result = await announceNeverEvaluatedCards(store, cohort, 3, NOW);
    const attemptCeiling = 3 * NEVER_EVALUATED_ATTEMPT_MULTIPLIER;
    expect(result.announcedCount).toBe(0);
    expect(result.suppressedCount).toBe(attemptCeiling);
    expect(result.cappedCount).toBe(50 - attemptCeiling);
    expect(result.acceptedTaskIds).toEqual([]);
    expect(refused.keys).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it("marks only accepted writes, so a card whose line never landed stays eligible", async () => {
    /*
    The failure mode the marker itself could create: stamping a window for a write the store refused would
    mute that card for a whole window on the strength of a row that does not exist. The sweep's own caller
    marks `acceptedTaskIds`, which is empty for a refusal or a throw.
    */
    const queue = new ReleaseQueue("proj-starved-announce-test-marker");
    queue.enqueue(["M-1", "M-2"]);
    queue.deferRemaining();
    queue.deferRemaining();
    const bucket = announceBucket(NOW);

    expect(queue.markAnnounced(["M-1"], bucket)).toBe(1);
    const remaining = queue.waitingToAnnounce(NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES, bucket, 10);
    expect(remaining.map((entry) => entry.taskId)).toEqual(["M-2"]);
    // The position is the card's real standing in the queue, not its index among the cards still to announce.
    expect(remaining[0]!.queuePosition).toBe(2);
    // An unknown id marks nothing rather than inventing an entry.
    expect(queue.markAnnounced(["NOT-QUEUED"], bucket)).toBe(0);
  });

  it("falls back to a plain History line when the store has no once seam, and survives a throwing one", async () => {
    const withoutSeam = { keys: [] as string[], plain: [] as string[], withoutOnceSeam: true };
    const delivered = await announceNeverEvaluatedCards(historyOnlyStore(withoutSeam), notices("D", 3), 20, NOW);
    expect(delivered.announcedCount).toBe(1);
    expect(withoutSeam.plain).toHaveLength(1);

    const exploding = { keys: [] as string[], plain: [] as string[], throwOnOnce: true };
    const warn = vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    const result = await announceNeverEvaluatedCards(historyOnlyStore(exploding), notices("E", 3), 20, NOW);
    // A dead History sink is a degraded announcement, never a failed release pass.
    expect(result.announcedCount).toBe(0);
    expect(result.failedCount).toBe(1);
    expect(warn).toHaveBeenCalled();
  });

  it("never narrates a card this same pass reported as held, while its behind-horizon siblings still speak", async () => {
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-13:20 (RUFU-1064 Code Review, the announcement's qualification):
    Queue membership alone satisfied only half of "absent from `evaluatedTaskIds` AND absent from
    `result.held`". The card this fixture truncates inside every pass (RUFU-1207 AC3 moved that role from
    `A-TRUNC` to `B-STUCK`, the queue's true head) blows the per-pass budget on its dependency fan-out, so
    every pass pushes `{ reason: "sweep-budget-exhausted" }` onto `result.held` and breaks BEFORE recording
    it as evaluated. Aged by the queue, it reaches the announcement threshold and would carry "the sweep has
    not examined this card ... no gate refused it" while the same pass printed it in `held=N` - a real
    refusal manufacturing the one sentence whose job is to tell a refusal and a non-examination apart. Two
    further claims this board pins:
    - the siblings are the control. The fix silences the liar, not the witnesses;
    - `DEP-1`/`DEP-2` sit in a `complete` column. The tail the queue carries is a slice of the ordered BOARD
      list, so the unfiltered carry aged them and wrote them the same sentence about a release they do not
      await; only a card this pass could have evaluated is carried now.
    */
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    const history = { keys: [] as string[], plain: [] as string[] };
    const inWaiting = (id: string, dependencies: string[] = []) => {
      const card = holdCard(id);
      card.column = "waiting";
      card.dependencies = dependencies;
      return card;
    };
    // Every card shares a createdAt, so these names fix the queue order the rotation splits on.
    const firstTruncator = inWaiting("A-TRUNC", ["DEP-1", "DEP-2"]);
    const secondHead = inWaiting("B-STUCK", ["DEP-1", "DEP-2"]);
    const siblings = ["S-0", "S-1", "S-2", "S-3"].map((id) => inWaiting(id));
    const dependencies = [holdCard("DEP-1"), holdCard("DEP-2")].map((dep) => {
      dep.column = "done";
      return dep;
    });
    const clock = { t: NOW };
    const store = storeWith([firstTruncator, secondHead, ...siblings, ...dependencies], history, {
      ir: dependencyIr(),
      // The dependency readiness read is what costs a pass its deadline: one read per card per pass.
      onHandoffMarkerRead: () => { clock.t += 11; },
    });

    const refused: string[] = [];
    for (let pass = 0; pass < 6; pass += 1) {
      clock.t = NOW;
      const result = await runHoldReleaseSweep(store, { now: () => clock.t, budgetMs: 10 });
      expect(result.fairnessAdvancedCount).toBe(0);
      refused.push(result.held.map((held) => held.taskId).join(","));
    }
    /*
    Pass 0 truncates inside the first card it reaches, which defers the rest of the board and fills the
    queue; pass 1 truncates inside the new head; from pass 2 on the queue's own head is truncated every
    single pass.

    FNXC:HoldReleaseFairnessOrder 2026-11-30-19:55 (RUFU-1207 AC3): WHICH card that head is changed here, and
    the change is the fix, not a regression. Pass 0 truncates inside `A-TRUNC`, and RUFU-1064's own re-queue
    rule puts a truncated card back at the TAIL, behind the cards that never had a turn - so the queue's
    order after pass 0 is `[B-STUCK, S-0..S-3, A-TRUNC]`. Until `takeDeferredFront` honoured that order, the
    pass re-sorted its front by board order and `A-TRUNC` led every later pass anyway, contradicting the
    queue it had just been given. With the queue's order respected, the longest-waiting card - `B-STUCK`, the
    one pass 0 never reached - is the card refused pass after pass, and `A-TRUNC` drops into the population
    that is genuinely never examined. Every assertion below is the SAME invariant on the swapped roles.
    */
    expect(refused).toEqual(["A-TRUNC", "B-STUCK", "B-STUCK", "B-STUCK", "B-STUCK", "B-STUCK"]);

    const spoke = () => history.keys
      .filter((key) => key.includes("has not examined this card"))
      .map((key) => key.split("|")[0]!);
    // The card refused pass after pass never claimed a non-examination, in any pass.
    expect(spoke()).not.toContain("B-STUCK");
    // Every card the passes genuinely never reached did speak - once each, and nothing else spoke.
    expect(new Set(spoke())).toEqual(new Set(["A-TRUNC", "S-0", "S-1", "S-2", "S-3"]));
    expect(spoke()).toHaveLength(5);
    // The queue's own population is the hold-lane waiters, and only them.
    expect([...releaseQueueFor(PROJECT_ID).ids].sort()).toEqual(["A-TRUNC", "B-STUCK", "S-0", "S-1", "S-2", "S-3"]);
  });

  it("reaches a card the sweep had never examined and says so on the card, then retracts it", async () => {
    /*
    The end-to-end half of AC3/AC4 at the surface an operator reads. One evaluation per pass puts the
    deepest card past the threshold, and the pass that finally examines it retires the claim so it cannot
    outlive the condition.
    */
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    const history = { keys: [] as string[], plain: [] as string[] };
    const board = Array.from({ length: 8 }, (_unused, index) => holdCard(`H-${index}`));
    const store = storeWith(board, history);
    const clock = { t: 1_000 };
    const deps = {
      now: () => clock.t,
      budgetMs: 5,
      reserveSlot: async () => {
        clock.t += 5;
        return null;
      },
    };

    for (let pass = 0; pass < 5; pass += 1) {
      await runHoldReleaseSweep(store, deps);
    }

    const waitedFor = history.keys
      .filter((key) => key.includes("has not examined this card"))
      .map((key) => key.split("|")[0]!);
    expect(waitedFor.length).toBeGreaterThan(0);
    // The queue is ordered, so the cards that ran out of budget are the deep ones, never the head.
    expect(waitedFor).toContain("H-7");
    // One line per card per window, not one per pass: the queue ages, the announcement does not spam.
    expect(new Set(waitedFor).size).toBe(waitedFor.length);

    // A pass with room evaluates the whole board, which resolves every wait the sweep had announced.
    await runHoldReleaseSweep(store, { now: () => clock.t, budgetMs: 1_000, reserveSlot: async () => null });
    const resolvedFor = history.keys
      .filter((key) => key.includes("examined this card after"))
      .map((key) => key.split("|")[0]!);
    // A claim never outlives its condition: every card that was announced as waiting is announced as examined.
    expect(new Set(waitedFor.map((taskId) => resolvedFor.includes(taskId)))).toEqual(new Set([true]));
    expect(releaseQueueFor(PROJECT_ID).size).toBe(0);
  });
});
