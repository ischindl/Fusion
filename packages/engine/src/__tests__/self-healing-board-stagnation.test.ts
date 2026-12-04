import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOLD_RELEASE_STARVATION_METADATA_KEY,
  PLAN_ADMISSION_STALL_METADATA_KEY,
  WIP_ADMISSION_STALL_METADATA_KEY,
  type Settings,
  type TaskStore,
} from "@fusion/core";

const { auditMock } = vi.hoisted(() => ({ auditMock: vi.fn(async () => undefined) }));
vi.mock("../util/emit-bounded-run-audit.js", () => ({
  emitBoundedRunAudit: auditMock,
  emitBoundedRunAuditWithOutcome: vi.fn(async () => ({ recorded: true })),
}));

import { SelfHealingManager } from "../self-healing.js";
import {
  evaluateBoardStagnationPremise,
  resolveBoardStagnationPolicy,
  type BoardStagnationCandidate,
  type BoardStagnationMoveRow,
} from "../self-healing/board-stagnation.js";

/*
FNXC:BoardStagnationAlert 2026-12-03-12:05 (RUFU-1203 Steps 4+5):
The aggregate premise's truth table plus the sweep's notice cadence. Two layers on purpose: the pure evaluator
proves each conjunct decides ALONE (a notice that fires for the wrong reason is as useless as one that never
fires, and only a per-conjunct case can tell them apart), and the sweep-level cases prove the shipped wiring -
one notice per project per UTC day, the named refusals, and the read-shape that a slim list row cannot supply.

The incident fixture is RUFU-408's own shape: `todo`, `status: "queued"`, a live `wipAdmissionStall`
scheduler-seam episode, and a same-day rebound `task:move` whose `to` is a hold lane. That rebound must NOT
count as progress in either window (RUFU-575's trap), which is what makes the fire at the completion window's
own age the load-bearing case.
*/

const NOW = Date.parse("2026-01-15T09:00:00.000Z");
const HOUR = 3_600_000;
const policy = { completionMs: 24 * HOUR, advanceMs: 72 * HOUR, completionHours: 24, advanceHours: 72 };
const LANES = {
  complete: new Set(["done"]),
  wipOrReview: new Set(["in-progress", "in-review"]),
};

function iso(ageMs: number): string {
  return new Date(NOW - ageMs).toISOString();
}

function wipEpisode(ageMs: number, columns: { fromColumn?: string; toColumn?: string } = {}) {
  return {
    code: "scheduler-seam",
    signature: "sweep:hold-wip:hold->in-progress",
    nodeId: "parse",
    fromColumn: columns.fromColumn ?? "todo",
    toColumn: columns.toColumn ?? "in-progress",
    lastAt: iso(ageMs),
    firstAt: iso(ageMs + 2 * HOUR),
    stallCount: 15,
  };
}

function withheldCard(id: string, overrides: Partial<BoardStagnationCandidate> = {}): BoardStagnationCandidate {
  return {
    id,
    column: "todo",
    sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode(30 * 60_000) },
    ...overrides,
  };
}

function moveRow(overrides: Partial<BoardStagnationMoveRow>): BoardStagnationMoveRow {
  return { taskId: "RUFU-OTHER", from: "todo", to: "in-progress", timestamp: iso(200 * HOUR), ...overrides };
}

function premise(extra: Partial<Parameters<typeof evaluateBoardStagnationPremise>[0]> = {}) {
  return evaluateBoardStagnationPremise({
    policy,
    nowMs: NOW,
    lanes: LANES,
    moves: [],
    candidates: [withheldCard("RUFU-408")],
    ...extra,
  });
}

describe("the aggregate premise truth table", () => {
  it("fires on the incident shape: a same-day rebound into a hold lane is progress in NEITHER window", () => {
    const verdict = premise({
      moves: [moveRow({ taskId: "RUFU-408", to: "todo", timestamp: iso(3 * 60_000) })],
    });
    expect(verdict.outcome).toBe("stagnant");
    expect(verdict.outcome === "stagnant" && verdict.withheld.map((c) => c.id)).toEqual(["RUFU-408"]);
    expect(verdict.outcome === "stagnant" && verdict.episodeKinds).toEqual(["wip-admission"]);
  });

  it("goes quiet on a complete-lane row inside the completion window, authored by any card", () => {
    expect(premise({ moves: [moveRow({ to: "done", taskId: "RUFU-OTHER", timestamp: iso(2 * HOUR) })] }))
      .toMatchObject({ outcome: "quiet", reason: "complete-window-progress" });
  });

  it("goes quiet on a non-withheld advance inside the advance window", () => {
    expect(premise({ moves: [moveRow({ to: "in-progress", taskId: "RUFU-OTHER", timestamp: iso(6 * HOUR) })] }))
      .toMatchObject({ outcome: "quiet", reason: "advance-window-progress" });
  });

  it("excludes the withheld card's OWN advance rows from 1b while counting them for diagnosability", () => {
    const verdict = premise({ moves: [moveRow({ to: "in-progress", taskId: "RUFU-408", timestamp: iso(6 * HOUR) })] });
    expect(verdict.outcome).toBe("stagnant");
    expect(verdict.advanceWitnessExcludedCount).toBe(1);
  });

  it("counts the withheld card's complete-lane entry as real drain (1a is not population-scoped)", () => {
    expect(premise({ moves: [moveRow({ to: "done", taskId: "RUFU-408", timestamp: iso(2 * HOUR) })] }))
      .toMatchObject({ outcome: "quiet", reason: "complete-window-progress" });
  });

  it("lets each window half decide alone: a 18 h delivery with a 12 h completion window still fires", () => {
    const verdict = premise({
      policy: { ...policy, completionMs: 12 * HOUR },
      moves: [moveRow({ to: "done", timestamp: iso(18 * HOUR) })],
    });
    expect(verdict.outcome).toBe("stagnant");
  });

  it("treats a NON-withheld advance followed by a rebound as the progress it was", () => {
    expect(premise({
      moves: [
        moveRow({ taskId: "RUFU-408", to: "todo", timestamp: iso(1 * HOUR) }),
        moveRow({ taskId: "RUFU-OTHER", to: "in-review", timestamp: iso(9 * HOUR) }),
      ],
    })).toMatchObject({ outcome: "quiet", reason: "advance-window-progress" });
  });

  it("is quiet when only plan-admission episodes exist (a closed satisfying set excludes it)", () => {
    const planningOnly: BoardStagnationCandidate = {
      id: "RUFU-PLAN",
      column: "todo",
      sourceMetadata: { [PLAN_ADMISSION_STALL_METADATA_KEY]: {
        code: "plan-admission-throttled",
        signature: "triage:plan:gate",
        lastAt: iso(30 * 60_000),
        firstAt: iso(3 * HOUR),
        stallCount: 3,
      } },
    };
    expect(premise({ candidates: [planningOnly] }))
      .toMatchObject({ outcome: "quiet", reason: "no-live-withheld-episode", withheldCount: 0 });
  });

  it("is quiet when the episode is live-shaped but past the freshness valve", () => {
    const stale = withheldCard("RUFU-STALE", {
      sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode(5 * 60 * 60_000) },
    });
    expect(premise({ candidates: [stale] }))
      .toMatchObject({ outcome: "quiet", reason: "no-live-withheld-episode" });
  });

  it("nominates a card whose hold-release starvation episode is the only one, and names its kind", () => {
    const starved: BoardStagnationCandidate = {
      id: "RUFU-STARVED",
      column: "todo",
      sourceMetadata: { [HOLD_RELEASE_STARVATION_METADATA_KEY]: {
        code: "release-sweep-budget-starved",
        signature: "sweep:release:starved",
        lastAt: iso(30 * 60_000),
        firstAt: iso(9 * HOUR),
        stallCount: 12,
      } },
    };
    const verdict = premise({ candidates: [starved] });
    expect(verdict.outcome === "stagnant" && verdict.episodeKinds).toEqual(["hold-release-starved"]);
  });

  it("reports the withheld population as suppressed, not absent, when an operator holds every card", () => {
    const held = [withheldCard("RUFU-A", { paused: true }), withheldCard("RUFU-B", { autoMerge: false }), withheldCard("RUFU-C", { humanControlled: true })];
    expect(premise({ candidates: held }))
      .toMatchObject({ outcome: "quiet", reason: "withheld-population-suppressed", withheldCount: 3 });
  });

  it("REFUSES to conclude when the move read is unavailable, the vocabulary is unreadable, or retention is shorter than a window", () => {
    expect(premise({ moves: null })).toMatchObject({ outcome: "refused", reason: "progress-witness-unavailable" });
    expect(premise({ lanes: { complete: null, wipOrReview: null } })).toMatchObject({ outcome: "refused", reason: "lane-vocabulary-unreadable" });
    expect(premise({ retentionMs: 12 * HOUR })).toMatchObject({ outcome: "refused", reason: "progress-witness-unavailable" });
  });

  it("counts an undateable row as progress rather than ignoring it (the honest direction of failure)", () => {
    expect(premise({ moves: [moveRow({ timestamp: "not-a-date" })] }))
      .toMatchObject({ outcome: "quiet", reason: "complete-window-progress" });
  });
});

describe("the sweep's notice cadence and refusals", () => {
  let repo = "";

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (repo) rmSync(repo, { recursive: true, force: true });
    repo = "";
  });

  interface SweepHarnessOptions {
    projectId?: string;
    settings?: Partial<Settings>;
    moves?: BoardStagnationMoveRow[] | (() => never);
    tasks?: Array<Record<string, unknown>>;
    vocabularyThrows?: boolean;
    rootDir?: string;
    /** Share the durable idempotent mailbox across harnesses, the way two projects share one MessageStore. */
    sharedRows?: Set<string>;
  }

  function harness(options: SweepHarnessOptions = {}) {
    // The episode's `lastAt` is recomputed at READ time, because liveness is a function of the clock the sweep
    // runs on: an episode frozen at harness-construction time ages out across the day-boundary case, and the
    // second notice would then be refused for a reason the test never intended to probe.
    const liveTasks = () => (options.tasks ?? [
      { id: "RUFU-408", column: "todo", status: "queued", autoMerge: true },
    ]).map((task) => ({
      ...task,
      sourceMetadata: task.sourceMetadata ?? {
        [WIP_ADMISSION_STALL_METADATA_KEY]: {
          code: "scheduler-seam",
          signature: "sweep:hold-wip:hold->in-progress",
          nodeId: "parse",
          fromColumn: "todo",
          toColumn: "in-progress",
          stallCount: 15,
          lastAt: new Date(Date.now() - 30 * 60_000).toISOString(),
          firstAt: new Date(Date.now() - 3.5 * 3_600_000).toISOString(),
        },
      },
    }));
    const rows = options.sharedRows ?? new Set<string>();
    const inserts = new Map<string, number>();
    for (const key of rows) inserts.set(key, 1);
    const messageStore = {
      sendMessageOnce: vi.fn(async (_input: unknown, key: string) => {
        const seen = (inserts.get(key) ?? 0) + 1;
        inserts.set(key, seen);
        const inserted = seen === 1;
        if (inserted) rows.add(key);
        return { message: { id: `m-${seen}` } as never, inserted };
      }),
    };
    const moves = options.moves ?? [];
    const store = Object.assign(new EventEmitter(), {
      getSettings: vi.fn(async () => ({
        boardStagnationAlertingEnabled: true,
        boardStagnationCompleteWindowHours: 24,
        boardStagnationAdvanceWindowHours: 72,
        operationalLogRetentionDays: 30,
        ...options.settings,
      } as Settings)),
      getAsyncLayer: vi.fn(() => ({ projectId: options.projectId === undefined ? "proj-a" : options.projectId })),
      getRunAuditEventsAsync: typeof moves === "function" ? vi.fn(moves) : vi.fn(async () => moves.map((row) => ({
        taskId: row.taskId ?? null,
        timestamp: row.timestamp,
        metadata: { from: row.from, to: row.to },
      }))),
      listTasks: vi.fn(async () => liveTasks().map((task) => ({ id: task.id, column: task.column }))),
      getTask: vi.fn((id: string) => liveTasks().find((task) => String(task.id) === id) ?? null),
      getProjectSettings: vi.fn(async () => ({})),
      /*
      FNXC:MergeFixtureStoreSurface 2026-12-03-20:45 (RUFU-1203, RUFU-919):
      The sweep resolves its lane vocabulary through `resolveProjectColumnsForRoles`, which reads
      `store.workflowDefinitionEpoch()` unguarded via the workflow-IR batch cache. A fake that does not answer it
      makes the sweep die inside its own `catch` — the pass would then report an unreadable vocabulary rather than
      assert on one, which is the quiet-fixture class that reached main three times. `() => 0` is the honest neutral
      value: this suite never syncs a workflow definition mid-pass.
      */
      workflowDefinitionEpoch: vi.fn(() => 0),
    });
    if (options.vocabularyThrows) {
      (store as Record<string, unknown>).listWorkflowDefinitions = vi.fn(async () => { throw new Error("workflows unreadable"); });
    }
    const manager = new SelfHealingManager(store as unknown as TaskStore, {
      rootDir: options.rootDir ?? (repo || "/nonexistent-repo-root"),
      messageStore: messageStore as never,
    });
    const run = () => (manager as unknown as {
      reconcileBoardStagnation: () => Promise<{ outcome: string; reason?: string; notice?: string; withheldCount?: number } | undefined>;
    }).reconcileBoardStagnation();
    return { store, messageStore, rows, run, keys: () => messageStore.sendMessageOnce.mock.calls.map((call) => String(call[1])) };
  }

  function auditRows(mutationType: string) {
    return auditMock.mock.calls
      .filter((call) => (call[1] as { mutationType?: string }).mutationType === mutationType)
      .map((call) => (call[1] as { metadata?: Record<string, unknown> }).metadata);
  }

  it("returns before evaluating anything when the setting is off, reading no rows", async () => {
    const { run, store, messageStore } = harness({ settings: { boardStagnationAlertingEnabled: false } as Partial<Settings> });
    expect(await run()).toBeUndefined();
    expect(store.getRunAuditEventsAsync).not.toHaveBeenCalled();
    expect(store.listTasks).not.toHaveBeenCalled();
    expect(messageStore.sendMessageOnce).not.toHaveBeenCalled();
  });

  it("sends exactly ONE notice per project per UTC day, keyed by project id and the UTC day", async () => {
    const first = harness();
    expect((await first.run())?.outcome).toBe("stagnant");
    expect(first.keys()).toEqual(["board-stagnation:v1:proj-a:2026-01-15"]);

    await first.run();
    // The DAY KEY is the bound, so the second pass asks the durable seam for the SAME key and the store
    // refuses a second insert. The sweep keeps no process-local "already sent today" flag on purpose: a
    // restart must not manufacture a second notice, and an engine-lifetime memo would neither survive a
    // restart nor survive a mailbox outage. Two calls, one durable row, one distinct key.
    expect(first.messageStore.sendMessageOnce).toHaveBeenCalledTimes(2);
    expect(new Set(first.keys())).toEqual(new Set(["board-stagnation:v1:proj-a:2026-01-15"]));
    expect(first.rows.size).toBe(1);
  });

  it("sends the NEXT day's notice when the premise is still true after UTC midnight, and nothing before it", async () => {
    const h = harness();
    await h.run();
    // Same UTC day, premise unchanged: no second key.
    vi.setSystemTime(new Date(NOW + 4 * HOUR));
    await h.run();
    expect(new Set(h.keys())).toEqual(new Set(["board-stagnation:v1:proj-a:2026-01-15"]));
    expect(h.rows.size).toBe(1);

    vi.setSystemTime(new Date("2026-01-16T00:05:00.000Z"));
    await h.run();
    expect(new Set(h.keys())).toEqual(new Set([
      "board-stagnation:v1:proj-a:2026-01-15",
      "board-stagnation:v1:proj-a:2026-01-16",
    ]));
    expect(h.rows.size).toBe(2);
    expect(h.messageStore.sendMessageOnce).toHaveBeenCalledTimes(3);
  });

  it("gives each stagnant project its OWN notice on the same UTC day, through one shared mailbox", async () => {
    /*
     * FNXC:BoardStagnationAlert 2026-12-03-12:10 (RUFU-1203): the MessageStore seam is documented "globally
     * scoped" and derives its PK from the idempotency-key digest ALONE, so a key that lost its project segment
     * would let the first stagnant project of the day silence every other one. Two projects, one store, two
     * durable inserts, two different keys — the shape the key builder's blank-id refusal exists to protect.
     */
    const shared = new Set<string>();
    const a = harness({ projectId: "proj-a", sharedRows: shared });
    const b = harness({ projectId: "proj-b", sharedRows: shared });
    expect((await a.run())?.outcome).toBe("stagnant");
    expect((await b.run())?.outcome).toBe("stagnant");
    expect([...shared].sort()).toEqual([
      "board-stagnation:v1:proj-a:2026-01-15",
      "board-stagnation:v1:proj-b:2026-01-15",
    ]);
    expect(a.messageStore.sendMessageOnce).toHaveBeenCalledTimes(1);
    expect(b.messageStore.sendMessageOnce).toHaveBeenCalledTimes(1);
  });

  it("still sends the day's notice for a card whose recovery owner would drop its per-card wedge", async () => {
    /*
     * FNXC:BoardStagnationAlert 2026-12-03-12:10 (RUFU-1203): `describeTaskRecoveryOwner` answers non-null for a
     * card carrying `recoveryRetryCount` plus a parseable `nextRecoveryAt`, and that leg drops a wedge BEFORE
     * classification, so no veto in this card can reach it — which is precisely why the aggregate notice is
     * written at the notice seam instead of through the wedge authority. The card face may lose its chip; the
     * operator still gets the day's notice.
     */
    const h = harness({
      tasks: [{
        id: "RUFU-408",
        column: "todo",
        status: "queued",
        autoMerge: true,
        recoveryRetryCount: 2,
        nextRecoveryAt: new Date(NOW + HOUR).toISOString(),
      }],
    });
    expect(await h.run()).toMatchObject({ outcome: "stagnant", notice: "delivered" });
    expect(h.keys()).toEqual(["board-stagnation:v1:proj-a:2026-01-15"]);
  });

  it("sends NOTHING for a blank project id and records the refusal instead", async () => {
    const h = harness({ projectId: "   " });
    const verdict = await h.run();
    expect(verdict).toMatchObject({ outcome: "refused", reason: "project-id-unavailable" });
    expect(h.messageStore.sendMessageOnce).not.toHaveBeenCalled();
    expect(auditRows("task:board-stagnation-notice")).toEqual([
      expect.objectContaining({ outcome: "refused", refusalReason: "project-id-unavailable" }),
    ]);
  });

  it("sends NOTHING and records progress-witness-unavailable when the move read throws", async () => {
    const h = harness({ moves: () => { throw new Error("run-audit unreadable"); } });
    expect(await h.run()).toMatchObject({ reason: "progress-witness-unavailable" });
    expect(h.messageStore.sendMessageOnce).not.toHaveBeenCalled();
    expect(auditRows("task:board-stagnation-quiescent")).toEqual([
      expect.objectContaining({ reason: "progress-witness-unavailable" }),
    ]);
  });

  /*
   * FNXC:BoardStagnationAlert 2026-12-03-12:10 (RUFU-1203): this refusal is NOT reachable through a throwing
   * workflow read, because `resolveProjectColumnsForRoles` degrades to the legacy lane ids on an absent OR a
   * throwing read by its own documented contract - and those legacy ids are real vocabulary, so the sweep
   * legitimately proceeds. What is provable here is that the degraded vocabulary still DECIDES the premise; the
   * refusal itself is pinned at the premise seam, where null lanes are injectable. Asserting the refusal at this
   * seam would assert a shape the resolver never produces.
   */
  it("proceeds on the legacy lane vocabulary when workflows cannot be read, and still suppresses on a real advance", async () => {
    const suppressing = harness({
      vocabularyThrows: true,
      moves: [{ taskId: "RUFU-OTHER", from: "todo", to: "in-review", timestamp: new Date(NOW - 9 * HOUR).toISOString() }],
    });
    expect(await suppressing.run()).toMatchObject({ reason: "advance-window-progress" });
    expect(suppressing.messageStore.sendMessageOnce).not.toHaveBeenCalled();

    const nothingLanded = harness({ vocabularyThrows: true });
    expect(await nothingLanded.run()).toMatchObject({ outcome: "stagnant" });
  });

  it("sends NOTHING when a non-withheld card entered a WIP lane inside the advance window", async () => {
    const h = harness({ moves: [{ taskId: "RUFU-OTHER", from: "todo", to: "in-progress", timestamp: new Date(NOW - 6 * HOUR).toISOString() }] });
    expect(await h.run()).toMatchObject({ reason: "advance-window-progress" });
    expect(h.messageStore.sendMessageOnce).not.toHaveBeenCalled();
  });

  it("re-reads every card through getTask, because a slim list row is not trusted for sourceMetadata", async () => {
    const h = harness();
    await h.run();
    expect(h.store.getTask).toHaveBeenCalledWith("RUFU-408");
    expect(h.store.listTasks).toHaveBeenCalledWith({ slim: true, includeArchived: false, excludeLog: true });
  });

  it("names stranded delivery when a withheld card's own branch is ahead of trunk with nothing landing it", async () => {
    repo = mkdtempSync(join(tmpdir(), "fusion-stagnation-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    git("init", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    execFileSync("bash", ["-c", `cd ${repo} && echo base > a.txt && git add a.txt && git commit -m base`], { stdio: "ignore" });
    git("checkout", "-b", "fusion/rufu-408");
    execFileSync("bash", ["-c", `cd ${repo} && echo work > b.txt && git add b.txt && git commit -m work`], { stdio: "ignore" });
    git("checkout", "main");

    const h = harness({ rootDir: repo });
    const verdict = await h.run();
    expect(verdict?.outcome).toBe("stagnant");
    const notice = auditRows("task:board-stagnation-notice").at(-1);
    expect(notice).toMatchObject({ strandedCount: 1, strandedTaskIds: ["RUFU-408"] });
  });

  it("skips a branch that cannot be read instead of calling an unknown an absence", async () => {
    repo = mkdtempSync(join(tmpdir(), "fusion-stagnation-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    git("init", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    execFileSync("bash", ["-c", `cd ${repo} && echo base > a.txt && git add a.txt && git commit -m base`], { stdio: "ignore" });

    const h = harness({ rootDir: repo });
    await h.run();
    expect(auditRows("task:board-stagnation-notice").at(-1)).toMatchObject({ strandedCount: 0 });
  });

  it("records the withheld population and both windows on the notice row, capped at five ids", async () => {
    const many = Array.from({ length: 7 }, (_unused, index) => ({
      id: `RUFU-W${index}`,
      column: "todo",
      status: "queued",
      autoMerge: true,
      sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode(30 * 60_000, { fromColumn: "todo" }) },
    }));
    const h = harness({ tasks: many });
    await h.run();
    const notice = auditRows("task:board-stagnation-notice").at(-1);
    expect(notice).toMatchObject({ outcome: "delivered", withheldCount: 7, completionHours: 24, advanceHours: 72 });
    expect((notice?.withheldTaskIds as string[]).length).toBe(5);
  });
});

describe("the resolver's gate on the sweep", () => {
  it("returns null for the shipped defaults, so an upgrade notifies nothing", () => {
    expect(resolveBoardStagnationPolicy({ boardStagnationCompleteWindowHours: 24 } as Partial<Settings> as Settings)).toBeNull();
  });
});
