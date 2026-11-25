import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { overlapPredecessorRelease, type OverlapReleaseLanes } from "../tasks/overlap-wait-release.js";
import type { Task, TaskOverlapWait } from "../types.js";

/*
FNXC:OverlapWaitRelease 2026-11-25-15:03 (RUFU-882 — an unresolved lane bag must never read as "no WIP lane"):

`overlapPredecessorRelease` takes its lane vocabulary as a bag that may be ABSENT. The two lane conjuncts look
alike (`!lanes.wipColumns.has(column)`, `lanes.completeColumns.has(column)`) but fail in opposite directions, and
that asymmetry is the whole defect: an empty `completeColumns` withholds a release, while an empty `wipColumns`
DELETES the guard that holds one. `reconcileTaskOverlapWaits` builds its holder set before the transaction and
keys its lookups on ids read inside it, so an id published into that window by `transitionQueuedEpisode` (same
per-task advisory lock, and the compare-and-set fences on the in-transaction row) received `?? emptyLanes` and
released its waiter — admitting a card whose predecessor is still working, which inverts RUFU-469's own rule
that admission treats a WIP lane as active by column role regardless of checkout.

This is the decision table, not the reproduction: every enumerated holder shape is named with its input state,
the action, and the observable answer. The reproduction with the real stale pre-read — the advisory-lock hold,
the write inside the window, and the anti-freeze companion — is a PostgreSQL-only shape and lives in
`postgres/overlap-wait-release-delivered-faces.pg.test.ts`, because the PG lane can skip silently and this file
is the half that always runs.

The invariant the table exists to hold: an unresolved bag produces NO release on any face, while a resolved bag —
including one that is honestly empty because the board declares its lifecycle traits and names no such lane —
behaves exactly as it did before this change. The cost of the new refusal is one reconciliation pass, never a
freeze, which is why the `missing`, `deleted`, and `reset` faces (which read no lanes at all) keep answering
ahead of the guard.
*/

const episode = { observedAt: "2026-11-25T00:00:00.000Z" } as Pick<TaskOverlapWait, "observedAt" | "observation">;
const RESET_EPISODE = {
  observedAt: "2026-11-25T00:00:00.000Z",
  observation: { blockerResetAt: "2026-11-24T00:00:00.000Z" },
} as unknown as Pick<TaskOverlapWait, "observedAt" | "observation">;

/** A holder whose work landed concretely and whose checkout is gone — the shape the lane conjunct alone decides. */
function holder(over: Partial<Task> = {}): Task {
  return {
    id: "RUFU-882-HOLDER",
    column: "in-review",
    status: null,
    branch: null,
    worktree: null,
    workspaceWorktrees: null,
    deletedAt: null,
    log: [],
    mergeDetails: {
      mergeConfirmed: true,
      commitSha: "a1b2c3d4e5f60718",
      landedFiles: ["packages/core/src/tasks/overlap-wait-release.ts"],
      mergeTargetBranch: "main",
    },
    ...over,
  } as Task;
}

/** Everything the reconciliation seam can prove about a holder that delivered nothing and rests in a planning lane. */
const VACANT_LIVENESS = { hasLiveWorkItem: false, holderLaneCannotDeliver: true };

/* The lane facts a caller can arrive with. Each is what a resolver actually answers, not an invention. */
const DECLARED_BOARD: OverlapReleaseLanes = {
  completeColumns: new Set(["done"]),
  wipColumns: new Set(["in-progress"]),
};
/** The board declares lifecycle traits and names no WIP lane. An honest answer, and RUFU-469's releasing shape. */
const DECLARED_NO_WIP_LANE: OverlapReleaseLanes = {
  completeColumns: new Set(["done"]),
  wipColumns: new Set<string>(),
};
/** A renamed board (no legacy id survives) and a board declaring two WIP lanes — membership, never first match. */
const RENAMED_BOARD: OverlapReleaseLanes = {
  completeColumns: new Set(["shipped"]),
  wipColumns: new Set(["implementation"]),
};
const TWO_WIP_LANES: OverlapReleaseLanes = {
  completeColumns: new Set(["done"]),
  wipColumns: new Set(["in-progress", "building"]),
};

type Row = {
  name: string;
  lanes: OverlapReleaseLanes | undefined;
  holder: Task | undefined;
  episode?: Pick<TaskOverlapWait, "observedAt" | "observation">;
  /** Fed as the answer a real resolver gives for the holder's own column, so a refusal cannot come from the fixture. */
  liveness?: { hasLiveWorkItem?: boolean; holderLaneCannotDeliver?: boolean };
  /** The observable answer: a release face name, or `undefined` for "this pass releases nothing". */
  expect: "reset" | "deleted" | "complete" | "missing" | "delivered" | "vacant" | undefined;
};

const RESET_LOG_HOLDER = holder({
  log: [{
    timestamp: "2026-11-25T12:00:00.000Z",
    action: "Reset replaced the original description",
    outcome: "replanned",
  }],
} as never);

const ROWS: Row[] = [
  // ── A resolved bag that names a WIP lane: the guard holds on every WIP shape. ─────────────────────────
  {
    name: "resolved WIP lane, delivered holder, no checkout and no live work — the wait is still owed",
    lanes: DECLARED_BOARD, holder: holder({ column: "in-progress" }), expect: undefined,
  },
  {
    name: "resolved SECOND declared WIP lane also refuses — membership, never a first match",
    lanes: TWO_WIP_LANES, holder: holder({ column: "building" }), expect: undefined,
  },
  {
    name: "resolved renamed WIP lane refuses — the legacy in-progress literal is not the test",
    lanes: RENAMED_BOARD, holder: holder({ column: "implementation" }), expect: undefined,
  },
  {
    name: "resolved legacy floor (trait-less / unreadable board answers in-progress) refuses",
    // `resolveTaskWipColumns` answers {in-progress} for a column-less, trait-less, or unreadable board, which is
    // the same membership this row feeds; the degraded BOARD itself is pinned end-to-end by the PG suites
    // (`overlap-wait-release-delivered-faces.pg.test.ts`, traits: [] case).
    lanes: DECLARED_BOARD, holder: holder({ column: "in-progress" }), expect: undefined,
  },

  // ── A resolved bag that is honestly EMPTY: RUFU-469's release must survive untouched. ────────────────
  {
    name: "resolved honestly-empty WIP set, delivered holder, no checkout — RUFU-469 still releases",
    lanes: DECLARED_NO_WIP_LANE, holder: holder(), expect: "delivered",
  },
  {
    name: "resolved honestly-empty WIP set still refuses a retained singular checkout",
    lanes: DECLARED_NO_WIP_LANE, holder: holder({ worktree: "/checkouts/rufu-882" }), expect: undefined,
  },
  {
    name: "resolved honestly-empty WIP set still refuses a retained workspace checkout (singular cleared by design)",
    lanes: DECLARED_NO_WIP_LANE,
    holder: holder({ workspaceWorktrees: { "packages/engine": { worktreePath: "/checkouts/rufu-882/packages/engine" } } }),
    expect: undefined,
  },
  {
    name: "resolved honestly-empty WIP set with no concrete delivery releases nothing — the lane is not a release",
    lanes: DECLARED_NO_WIP_LANE, holder: holder({ column: "in-review", mergeDetails: null }), expect: undefined,
  },
  {
    name: "resolved honestly-empty WIP set releases the vacant holder the `vacant` face exists to speak about",
    lanes: DECLARED_NO_WIP_LANE, holder: holder({ column: "todo", mergeDetails: null }),
    liveness: VACANT_LIVENESS, expect: "vacant",
  },

  // ── The unresolved bag: the reported window. NO lane-reasoning face may answer. ──────────────────────
  {
    name: "UNRESOLVED bag, WIP-lane holder with delivery and no checkout — keeps the wait (reported shape)",
    lanes: undefined, holder: holder({ column: "in-progress" }), expect: undefined,
  },
  {
    name: "UNRESOLVED bag, review-lane holder with delivery — refuses the `delivered` face an empty bag invented",
    lanes: undefined, holder: holder(), expect: undefined,
  },
  {
    name: "UNRESOLVED bag, vacant-shaped holder — refuses the `vacant` face an empty bag invented",
    lanes: undefined, holder: holder({ column: "todo", mergeDetails: null }),
    liveness: VACANT_LIVENESS, expect: undefined,
  },
  {
    name: "UNRESOLVED bag, holder resting in a complete lane — refuses `complete` too, costing one pass not a freeze",
    lanes: undefined, holder: holder({ column: "done" }), expect: undefined,
  },
  {
    name: "UNRESOLVED bag, holder with live graph work — refuses rather than guessing either direction",
    lanes: undefined, holder: holder({ column: "in-progress" }),
    liveness: { hasLiveWorkItem: true, holderLaneCannotDeliver: false }, expect: undefined,
  },

  // ── The faces that read no lanes keep answering ahead of the guard, in their existing order. ──────────
  {
    name: "UNRESOLVED bag cannot preempt `missing` — an absent holder row needs no vocabulary",
    lanes: undefined, holder: undefined, expect: "missing",
  },
  {
    name: "UNRESOLVED bag cannot preempt `deleted`",
    lanes: undefined, holder: holder({ deletedAt: "2026-11-24T00:00:00.000Z" }), expect: "deleted",
  },
  {
    name: "UNRESOLVED bag cannot preempt `reset` from the episode stamp",
    lanes: undefined, holder: holder({ column: "in-progress" }), episode: RESET_EPISODE, expect: "reset",
  },
  {
    name: "UNRESOLVED bag cannot preempt `reset` from the retained lifecycle log",
    lanes: undefined, holder: RESET_LOG_HOLDER, expect: "reset",
  },
  {
    name: "resolved bag keeps face order: reset beats every lane answer",
    lanes: DECLARED_BOARD, holder: holder({ column: "done" }), episode: RESET_EPISODE, expect: "reset",
  },
  {
    name: "resolved bag keeps face order: deleted beats complete and delivered",
    lanes: DECLARED_BOARD, holder: holder({ column: "done", deletedAt: "2026-11-24T00:00:00.000Z" }), expect: "deleted",
  },
  {
    name: "resolved bag keeps face order: complete beats delivered for a delivered holder in a complete lane",
    lanes: DECLARED_BOARD, holder: holder({ column: "done" }), expect: "complete",
  },
];

describe("overlapPredecessorRelease — resolved versus absent lane vocabulary (RUFU-882)", () => {
  it.each(ROWS)("$name", ({ lanes, holder: card, episode: rowEpisode, liveness, expect: answer }) => {
    expect(overlapPredecessorRelease(rowEpisode ?? episode, card, lanes, liveness ?? {})).toBe(answer);
  });

  it("answers one way per holder id, so the episode loop and the declared-marker loop cannot disagree", () => {
    // The reconciler resolves each id once (both lane maps are keyed by the id in `refs`) and the declared-marker
    // loop reuses the episode loop's answer through its `released` map, so duplicate ids across episode rows and
    // declared markers receive ONE verdict. At the predicate that keying is observable as determinism: the same
    // holder shape asked twice answers twice the same way, including the refusal. The end-to-end single answer —
    // one pass in which the episode row AND the declared marker both name the same stale holder — is pinned by
    // the PG case, which asserts both markers survive together.
    const staleShape = () => overlapPredecessorRelease(episode, holder({ column: "in-progress" }), undefined);
    expect(staleShape()).toBeUndefined();
    expect(staleShape()).toBeUndefined();
    expect(overlapPredecessorRelease(episode, holder({ column: "in-progress" }), DECLARED_BOARD)).toBeUndefined();
  });

  it("refuses rather than inventing a lane answer for a holder whose delivery would otherwise release", () => {
    // The direction stated as one observable pair on one holder: the ONLY difference between these two calls is
    // whether the caller resolved the vocabulary. Resolved-and-empty releases; unresolved does not. A future
    // "just default to empty" regression fails here and only here, because every other row in this table is
    // satisfiable with an empty bag substituted for the absent one.
    const deliveredReviewHolder = holder({ column: "in-review" });
    expect(overlapPredecessorRelease(episode, deliveredReviewHolder, DECLARED_NO_WIP_LANE)).toBe("delivered");
    expect(overlapPredecessorRelease(episode, deliveredReviewHolder, undefined)).toBeUndefined();
  });
});

/*
FNXC:OverlapWaitRelease 2026-11-25-15:03 (RUFU-882 — the caller contract is structural, so it needs a scan):
The predicate above cannot catch the regression that produced this card. A bag whose `wipColumns` is empty is a
fact the predicate must honor — it is what an honestly-empty board answers — so a caller that substitutes
`emptyLanes` for an id it never resolved produces a WRONG ANSWER rather than a red row in any behavioral test.
The only always-running place that refusal can be pinned is the call site itself, so this scan reads the
reconciliation seam's source and requires every lane bag built from the empty set to sit behind the resolution
question the shipped code asks (`refs.has(...)`). Code-construct assertion, never a prose assertion; the
end-to-end wrong-answer proof is the PostgreSQL case, which can skip and therefore is not this ratchet.
*/
const RECONCILIATION_SOURCE = readFileSync(
  new URL("../task-store/overlap-wait-reconciliation.ts", import.meta.url), "utf-8",
);

/** Argument text of every `overlapPredecessorRelease(` CALL, comments stripped so narration cannot satisfy it. */
function releaseCallArguments(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const args: string[] = [];
  let from = 0;
  for (;;) {
    const at = code.indexOf("overlapPredecessorRelease(", from);
    if (at < 0) return args;
    let depth = 0;
    let i = at + "overlapPredecessorRelease".length;
    for (; i < code.length; i += 1) {
      if (code[i] === "(") depth += 1;
      else if (code[i] === ")" && (depth -= 1) === 0) break;
    }
    args.push(code.slice(at + "overlapPredecessorRelease(".length, i));
    from = i + 1;
  }
}

describe("reconcileTaskOverlapWaits — no lane bag without a resolution (RUFU-882)", () => {
  it("asks whether it resolved the holder before it hands the predicate any lane set", () => {
    const calls = releaseCallArguments(RECONCILIATION_SOURCE);
    // Two release faces, both guarded. Counting them is what stops the scan from passing on a tree that simply
    // deleted a call site — the same reason the census watches this file for the lane keys rather than the file.
    expect(calls).toHaveLength(2);
    const unguarded = calls.filter((args) => args.includes("emptyLanes") && !args.includes("refs.has("));
    expect(unguarded).toEqual([]);
  });
});
