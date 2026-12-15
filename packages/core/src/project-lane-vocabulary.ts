/*
FNXC:WorkflowLifecycleColumns 2026-07-31-19:30:
The PROJECT's lane vocabulary — the columns to READ before there is a task to resolve from.

WHY THIS EXISTS. Every lane guard so far resolves from a task: `resolveTaskLifecycleColumns(store, id)`
answers "what does THIS card's workflow call its review lane". That is the right shape for a guard,
and the wrong shape for a QUERY, because a query runs before any task is in hand:

    await store.listTasks({ column: "in-review" })   // ← nothing to resolve from

`#2800` measured the cost: `self-healing.ts` alone issued 49 such reads, and on a board whose lanes
are renamed every one returns an EMPTY array, so the sweep it feeds never executes. The census scores
the comparison inside the loop, not the query above it, so converting those comparisons drops a count
and changes nothing an operator can observe — the loop body was already unreachable.

That 49 is a MEASUREMENT WITH A DATE, not a constant: it was 37 at the time of writing and falls as
the fleet converts them. Reproduce rather than trust it —
`node scripts/lifecycle-column-census.mjs --json` reports `queryByFile` and `queryRoles`. Quoting a
hand-counted figure with no way to regenerate it is how a note starts lying about another file, which
this program has now corrected twice in comments that were true when written.

Fixing a query needs a different answer: not "this task's lane" but "every column ANY workflow in this
project declares for this role". That is what this module returns, and it is deliberately shared
rather than re-derived per call site — I wrote this logic once inline for the legacy auto-merge stamp
backfill, and a second copy is how two readers of the same fact start disagreeing.

THE LEGACY ID IS UNIONED, NOT REPLACED. A board mid-rename still has rows stored under the old id, and
a query that skips them silently does nothing — which is the exact failure being fixed. Over-inclusion
costs one extra query whose rows are then filtered by the caller's own predicate; under-inclusion is
invisible. Those are not symmetric.

WHAT THIS IS NOT. It does not tell you what a given CARD's lane is — use `resolveTaskLifecycleColumns`
for that. Answering a per-card question from this union would mark a card as review because some other
workflow calls its column review, which is the flat-set mistake this program has already made four
times.
*/

import { columnsWithFlag, declaresAnyLifecycleTrait } from "./workflows/workflow-lifecycle-traits.js";
import { parseWorkflowIr } from "./workflows/workflow-ir.js";
import type { TraitFlags } from "./workflows/trait-types.js";
/*
FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
The memo the read-only resolvers may opt into. It lives beside this module because it guards exactly
one answer: the project lane vocabulary. The write guards below stay live and are pinned by
`lane-vocabulary-consumer-split.test.ts`.
*/
import { buildLaneVocabularyMemoKey, resolveWithLaneVocabularyMemo } from "./lane-vocabulary-memo.js";

/** The store surface this needs — deliberately narrow so callers can pass a fake. */
export interface ProjectLaneVocabularyStore {
  /*
  FNXC:WorkflowLifecycleColumns 2026-08-01-03:10:
  OPTIONAL, because several call sites hold a deliberately narrow store interface that does not
  declare this method even though the real `TaskStore` behind it has one (`EvalBatchTaskStore` is the
  first such caller). Requiring it would force every narrow interface to widen — a contract change
  rippling into their fakes — to satisfy a helper whose whole contract is "degrade to the legacy ids
  when the workflows cannot be read".

  Absent method and throwing method are therefore the same case, and both are already covered.
  */
  listWorkflowDefinitions?: () => Promise<ReadonlyArray<{ ir?: unknown }>>;

  /*
  FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
  The epoch seam the memo validates its entries against. OPTIONAL and duck-typed for the same reason as
  the method above: a narrowed store interface (and its fakes) must not be forced to widen, and a store
  without the method stays on the TTL-only memo path rather than getting a permanent hit.
  */
  workflowDefinitionEpoch?: () => number;
}

/**
 * Legacy column ids per role, unioned into every answer.
 *
 * NOT lifecycle rules — the ids the built-in board shipped with, kept so a project mid-rename (rows
 * still stored under the old id) is never skipped by a query.
 */
export const LEGACY_COLUMN_IDS_BY_ROLE: Record<string, readonly string[]> = {
  intake: ["todo", "triage"],
  hold: ["todo"],
  countsTowardWip: ["in-progress"],
  mergeOrchestration: ["in-review"],
  mergeBlocker: ["in-review"],
  humanReview: ["in-review"],
  complete: ["done"],
  archived: ["archived"],
};

/**
 * Every column id any workflow in this project declares for the given trait roles, unioned with the
 * legacy ids for those roles.
 *
 * @param roles one or more trait flags — pass several to get a union (e.g. the three review traits).
 * @returns a set safe to iterate as `listTasks({ column })` reads. Never empty: the legacy ids are
 *          always present, so a caller cannot accidentally query nothing.
 */
/*
FNXC:WorkflowLifecycleColumns 2026-07-30-20:30:
THE UNTRAITED-PROJECT OPT-IN — the three-state rule at PROJECT scope, and why it cannot be a default.

This helper seeds the legacy ids and adds whatever workflows DECLARE for the role. A board that renames
its lanes but declares NO lifecycle trait on any column therefore contributes nothing, so its cards are
invisible to every query keyed on a role — the card is not in the result at all, and a correct per-card
fallback downstream never runs for it. Recorded at three self-healing call sites (#2869, #2876).

`untraitedProject: "declared-columns"` widens the answer for exactly that case: when NO workflow in the
project expresses ANY lifecycle trait, every declared column id joins the set. Not "no workflow declares
THIS role" — a board that expresses traits and simply has no review lane has ANSWERED, and widening
there would invent lanes it deliberately does not have.

WHY IT IS OPT-IN AND NOT THE DEFAULT. The safe direction differs by caller, which is the whole finding
of `docs/solutions/workflow-learnings/project-union-versus-per-task-lanes.md`:
  - a SWEEP over-includes harmlessly — the per-card check downstream discards the extra rows, and the
    cost is a few wasted `listTasks` calls;
  - an AGGREGATOR does not — the same widening inflates a number an operator reads (#2864, #2866);
  - an ACTION site does not — over-inclusion means a card routed or notified under a vocabulary that is
    not its own (#2852, #2891).
Making this the default would silently change all three at once, in the one direction two of them must
not move. So it changes nothing until a caller asks for it, and each caller asks for its own reasons.
*/
export interface ProjectLaneResolutionOptions {
  /** Widen to every declared column when the project expresses no lifecycle trait at all. */
  untraitedProject?: "declared-columns";

  /*
  FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
  MEMO IS AN EXPLICIT OPT-IN, never the default: the default keeps the live-read contract byte-identical
  for every caller that has not declared its staleness bounded. Only read-only consumers may take it -
  callers whose answer filters a query or names lanes to scan. A consumer whose answer decides whether a
  row moves, is hidden, or is refused MUST NOT pass this option; `resolveDeclaredArchivedLanes` has no
  such parameter at all, and the consumer-split test fails a call site that opts in from a write guard.
  */
  memo?: "epoch-bound";
}

/** The legacy-id floor for a role set: the answer an unreadable definition list degrades to. */
function legacyColumnsForRoles(roles: ReadonlyArray<keyof TraitFlags & string>): Set<string> {
  const columns = new Set<string>();
  for (const role of roles) {
    for (const legacy of LEGACY_COLUMN_IDS_BY_ROLE[role] ?? []) columns.add(legacy);
  }
  return columns;
}

/*
FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
THE STRICT VARIANT exists so the memo can tell "the read failed" from "the read answered". The public
resolver keeps its contract of degrading to the legacy ids on an unreadable definition list, but a
degraded answer must never be REMEMBERED: serving it for the whole TTL would poison the memo with a
transient store failure. The strict variant throws on a missing method or a rejected read; the memo
stores nothing when it throws, and the public wrapper degrades exactly as before.
*/
async function resolveColumnsForRolesStrict(
  store: ProjectLaneVocabularyStore,
  roles: ReadonlyArray<keyof TraitFlags & string>,
  options: ProjectLaneResolutionOptions,
): Promise<ReadonlySet<string>> {
  if (typeof store.listWorkflowDefinitions !== "function") {
    throw new Error("resolveProjectColumnsForRoles: this store cannot list workflow definitions");
  }
  const columns = legacyColumnsForRoles(roles);
  /* Collected while walking the definitions so the widening needs no second read. */
  const declaredColumnIds = new Set<string>();
  let anyTraitExpressed = false;
  const definitions = await store.listWorkflowDefinitions();

  for (const definition of definitions) {
    /*
    PER-DEFINITION isolation, and the reason is measured rather than defensive: `parseWorkflowIr`
    VALIDATES (it throws on a graph without exactly one start and one end), so a single malformed or
    half-migrated row would otherwise abort the whole loop and silently hand back legacy-only lanes
    for every OTHER workflow too. One bad row must not erase the project's vocabulary — that failure
    would look exactly like the renamed-board bug this helper exists to fix.

    My first draft wrapped the entire loop in one `try`, and the string-IR test is what exposed it.
    */
    try {
      const ir = typeof definition.ir === "string" ? parseWorkflowIr(definition.ir) : definition.ir;
      if (!ir) continue;
      for (const role of roles) {
        for (const id of columnsWithFlag(ir as never, role)) columns.add(id);
      }
      if (options.untraitedProject === "declared-columns") {
        for (const column of (ir as { columns?: { id?: string }[] }).columns ?? []) {
          if (typeof column?.id === "string") declaredColumnIds.add(column.id);
        }
        if (declaresAnyLifecycleTrait(ir as never)) anyTraitExpressed = true;
      }
    } catch {
      continue;
    }
  }

  /*
  Only when the project as a WHOLE expressed nothing. A single traited workflow means the project has a
  vocabulary, and a board inside it that declares no lifecycle trait is that board's own omission — not
  something to paper over by admitting every column in the project.
  */
  if (options.untraitedProject === "declared-columns" && !anyTraitExpressed) {
    for (const id of declaredColumnIds) columns.add(id);
  }

  return columns;
}

export async function resolveProjectColumnsForRoles(
  store: ProjectLaneVocabularyStore,
  roles: ReadonlyArray<keyof TraitFlags & string>,
  options: ProjectLaneResolutionOptions = {},
): Promise<ReadonlySet<string>> {
  if (options.memo === "epoch-bound") {
    /*
    The memoized path degrades to the SAME legacy floor as the live path when the resolution fails, and
    the memo itself stores nothing for a failed resolution (see `resolveColumnsForRolesStrict`), so a
    transient store failure costs one retry, not a five-second degraded answer.
    */
    try {
      return await resolveWithLaneVocabularyMemo(
        store,
        buildLaneVocabularyMemoKey(roles, options),
        () => resolveColumnsForRolesStrict(store, roles, options),
      );
    } catch {
      return legacyColumnsForRoles(roles);
    }
  }
  if (typeof store.listWorkflowDefinitions !== "function") return legacyColumnsForRoles(roles);
  try {
    return await resolveColumnsForRolesStrict(store, roles, options);
  } catch {
    /*
    An unreadable definition LIST leaves the legacy ids alone — the behaviour a caller had before it
    adopted this helper. Throwing here would turn a degraded workflow read into a failed sweep, which
    is strictly worse than a sweep covering only the built-in lanes.
    */
    return legacyColumnsForRoles(roles);
  }
}

/** The three traits that all mean "a card is in review"; see `isReviewColumnRole` for why it is a union. */
export const REVIEW_ROLES = ["mergeOrchestration", "mergeBlocker", "humanReview"] as const;

/** "Finished either way" — the pair `resolveTerminalColumns` answers for a single task. */
export const TERMINAL_ROLES = ["complete", "archived"] as const;

/*
FNXC:ForkedProductLine 2026-11-21-21:12 (RUFU-564):
RE-ADOPTED FROM UPSTREAM, VERBATIM. This function, its `TERMINAL_ROLES` pair, and the `archived` entry
in `LEGACY_COLUMN_IDS_BY_ROLE` were deleted on THIS line by d3204c1eeb ("FN-295: remove task
archiving", 2026-09-05), which is NOT an ancestor of `origin/main` — the removal was our fork's own
decision, taken by misreading upstream's archive HARDENING work (FN-9187 "Bound auto-archive failure
retries") as an upstream removal. Upstream kept the lane and kept developing it (FN-9343, FN-9451,
FN-9466, FN-9468). The text below is upstream's, restored rather than re-authored, including its
`FNXC:WorkflowLifecycleColumns 2026-07-31-04:10` note, because that note is the reason this is one
shared helper and not twelve private copies.

The sentinel that replaced it (`ARCHIVED_SENTINEL_LANES = new Set(["archived"])`) is DELETED, and the
bug it carried is the reason for this card: `getLiveTaskColumn` manufactures the string "archived", and
every write-refusal gate that compared against a literal-only set answered "not historical" for a board
whose archived lane is named anything else, so a genuinely live row in a renamed archived lane was
reported live and the comment, steering, task-document and artifact publication gates opened instead of
refusing. That is the upstream-fixed bug class this restores, not a compile chore.
*/
export async function resolveArchivedLanes(
  store: ProjectLaneVocabularyStore,
  /*
  FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
  The optional second argument exists ONLY so a read-only caller (the `listTasks` hidden-lane filter and
  the page reads that compose it) can pass `{ memo: "epoch-bound" }`. The `undefined`-on-throw contract
  is unchanged: an unavailable vocabulary still answers undefined, and the consumers differ on purpose -
  `listTasks` hides nothing, the archive drain declines to move.
  */
  options: { memo?: "epoch-bound" } = {},
): Promise<ReadonlySet<string> | undefined> {
  try {
    return await resolveProjectColumnsForRoles(store, ["archived"], options);
  } catch {
    return undefined;
  }
}

/*
FNXC:ForkedProductLine 2026-11-21-21:12 (RUFU-564):
DECLARED-ONLY ARCHIVED LANES — the one addition upstream does not need and this line does.

`resolveArchivedLanes` unions `LEGACY_COLUMN_IDS_BY_ROLE.archived`, so its answer is NEVER empty: the
legacy `"archived"` id is always in it. That is correct for a query (over-inclusion costs one wasted
read) and wrong for the archive-to-done drain, whose whole question is "may I move this row out of the
lane it is resting in?". On this line, d3204c1eeb drained every archived card into `done` and deleted
the lane, so a board that has not re-declared an archived column legitimately has leftover rows under
the legacy id that must keep being rehomed; a board that DOES declare one (built-in id or a rename such
as `vault`) must never lose a card to that same drain. Subtracting the legacy ids from the union would
answer "no lane declared" for the very board whose archived column kept its default name, so the answer
has to come from the definitions themselves.

This helper reads only what a workflow DECLARES for the `archived` trait and unions nothing, so an empty
set is a true statement rather than a missing read. It deliberately does not swallow a store failure the
way its sibling does: a caller deciding whether to MOVE cards must not read an unreadable vocabulary as
"no board has an archived lane", so this throws and `archive-reintegration.ts` fails closed by skipping
the pass.

FNXC:ForkedProductLine 2026-12-03-12:40 (RUFU-564, code review round 2):
AN EMPTY ANSWER MUST BE A TRUE STATEMENT ON EVERY BOARD THAT ACTUALLY HAS THE LANE, WHICH FORCED TWO
CHANGES TO THIS FUNCTION'S CONTRACT.

1. A MISSING METHOD IS THE UNREADABLE CASE, NOT THE EMPTY ONE. The note above promises "a THROW ... and
   the caller skips the pass", but `listWorkflowDefinitions` being absent returned an empty set instead,
   which the drain reads as permission to move. Absent and throwing are now one case, as this interface's
   own `FNXC:WorkflowLifecycleColumns 2026-08-01-03:10` note already requires. `TaskStore` always has the
   method, so this arm is reached only by a narrowed store — the one shape that cannot prove the answer.

2. THE THIRD STATE IS CLOSED PER DEFINITION, NOT AT PROJECT SCOPE. `synthesizeDefaultColumns`
   (`workflow-ir.ts`) upgrades a v1 graph by emitting every default column with `traits: []`, and
   `DEFAULT_WORKFLOW_COLUMN_IDS` includes `archived` — so a v1-upgraded board HAS an archived column that
   carries no trait, and `columnsWithFlag` alone answers empty for it. Meanwhile the WRITE-side twin
   `resolveArchiveTargetForTask` (`workflow-lifecycle-traits.ts`) falls back to the literal `"archived"`
   whenever the IR answers no trait, so on that same board archiving puts a card in the column and this
   gate then tells the drain nobody has such a lane: two readers, one column, opposite answers, and the
   loser is a card moved out of the lane it rests in. `declaresAnyLifecycleTrait` is therefore applied
   PER DEFINITION (a project-wide flag would leave the mixed project — one traited workflow plus one
   v1-upgraded board — with the same disagreement), and it protects a column bearing the legacy archive
   id on any definition that did not resolve the trait. That is the per-role legacy fallback this file
   already documents at `resolveTerminalColumns`; here it is applied to a project union.

   WHY THE WIDENING IS ONE-WAY. A false "there is an archive lane" costs a pass that moves nothing — the
   leftover keeps resting in a column the board renders. A false "there is none" moves a card. The gate
   may only err toward not moving, which is why `resolveProjectColumnsForRoles`' project-level
   `untraitedProject: "declared-columns"` widening is NOT reused: it admits every declared column, and
   this helper needs exactly the legacy archive id.
*/

/** Exported so the refusing producer and the test that asserts the refusal read ONE literal. */
export const ARCHIVED_LANE_VOCABULARY_UNREADABLE =
  "resolveDeclaredArchivedLanes: this store cannot list workflow definitions, so it cannot prove the project has no archived lane";

const LEGACY_ARCHIVED_LANE_IDS: readonly string[] = LEGACY_COLUMN_IDS_BY_ROLE.archived ?? [];

/*
FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
THIS RESOLVER HAS NO MEMO PARAMETER, ON PURPOSE, AND THE ABSENCE IS THE FEATURE. It answers "may I move
this row out of the lane it is resting in?", so a memo that answered `archived=null` while the
definition reader was up - or that kept a lane archived after it was renamed away out-of-process -
would move or hide a card on a stale answer. RUFU-564 requires this gate to err toward "don't move",
and the only honest err direction for a gate is a LIVE read on every call. `lane-vocabulary-consumer-split.test.ts`
asserts the counter grows with calls here even after memoized readers have run, so the boundary cannot
be crossed silently.
*/
export async function resolveDeclaredArchivedLanes(
  store: ProjectLaneVocabularyStore,
): Promise<ReadonlySet<string>> {
  if (typeof store.listWorkflowDefinitions !== "function") {
    throw new Error(ARCHIVED_LANE_VOCABULARY_UNREADABLE);
  }
  const columns = new Set<string>();
  for (const definition of await store.listWorkflowDefinitions()) {
    /* Per-definition isolation for the reason measured in `resolveProjectColumnsForRoles`: one
       malformed row must not erase the project's vocabulary. Absence here is a decision that moves
       cards, so a THROW (not a bad row) propagates and the caller skips the pass. */
    try {
      const ir = typeof definition.ir === "string" ? parseWorkflowIr(definition.ir) : definition.ir;
      if (!ir) continue;
      for (const id of columnsWithFlag(ir as never, "archived")) columns.add(id);
      /* Trait-declared lanes plus a column BEARING the legacy id: `resolveArchiveTargetForTask` can put
         a card under that id on this very board (its own degraded arm answers the literal on any read
         failure), so a card resting there is never proven a migration leftover by the absence of a trait. */
      for (const column of (ir as { columns?: readonly { id?: unknown }[] }).columns ?? []) {
        if (typeof column?.id === "string" && LEGACY_ARCHIVED_LANE_IDS.includes(column.id)) {
          columns.add(column.id);
        }
      }
    } catch {
      continue;
    }
  }
  return columns;
}
