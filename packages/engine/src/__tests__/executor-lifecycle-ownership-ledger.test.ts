/*
FNXC:WorkflowExecutionOwnership 2026-07-27-16:10 (U8 / R4, R12 — workflow-owned lifecycle):

U8's goal has one measurable form: **the executor stops deciding what happens next.**
"executor.ts got smaller" does not measure it (a 3,000-line method can shrink while every
lifecycle decision stays exactly where it was), and "the suite is green" measures it least of
all — every disposition counted below already has passing tests, because each one was correct
behavior when it was written. What is wrong is the OWNER, not the behavior.

So this is a LEDGER, not an assertion about correctness. It counts, inside the two junction-box
methods, the call sites where the executor performs a lifecycle disposition ITSELF, against the
sites where it hands the decision back to the graph. Every number here is measured from source,
not estimated.

  runImplementation   — the implementation phase (the agent session and every way out of it)
  handleGraphFailure  — the sink every non-success graph run drains into

WHY THE COUNTS ARE THE POINT. The execute seam collapses that entire implementation phase to one
boolean (`result.taskDone` -> "implemented" | "implementation-incomplete"). The graph therefore
has no vocabulary for "the agent stopped because a review is pending" or "paused after
completing" — so the executor transitions the card itself and the graph finds out afterwards.
`handleGraphFailure`'s `alreadyFinalizedToReview` / `completionFinalized` classifiers exist for
exactly that reason: they are compensation for a transition performed behind the graph's back.
Widening the seam's outcome vocabulary is what lets those counts fall; deleting the compensation
is what proves they fell.

DIRECTION OF TRAVEL. The executor-owned numbers may only go DOWN, and a decrement must land with
the disposition visible as a graph outcome — not merely deleted. An increment is a new
out-of-graph lifecycle decision and needs an explicit justification in its PR, not a quiet edit
to the constant below.

RELATION TO U12. The plan's `no-out-of-graph-lifecycle-writes.test.ts` ratchet is the endpoint of
this ledger: once the counts reach their floor, the assertion becomes "zero, outside the
allowlist" and this file is where that allowlist grows up. Seeded here because a ratchet written
after the migration cannot prove the migration happened.

SELF-CHECK DISCIPLINE. A source-scanning guard that silently matches nothing passes forever, so
two things hold it honest. The extraction is AST-based (`ts.createSourceFile`), not brace
matching over text: a `}` inside a string, a template literal, a regex, or a comment is a token
to the parser, never structure, so ordinary edits to literal content cannot truncate a body or
shift a count. And the extracted bodies are still range-checked below, because "the parser found
something" is not the same as "the parser found the 3.2k-line method we meant".

WHY AST AND NOT GREP (greptile P2, PR #2490). The first cut brace-matched over comment-stripped
text. Its failure mode was demonstrable rather than theoretical — a single `const brace = "}"`
inside `runImplementation` truncated the body to 13 lines — and while the size guard caught that
loudly, the cost landed on whichever unrelated PR happened to add such a literal. A ratchet that
misfires on innocent edits gets deleted, and then it protects nothing.
*/
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const EXECUTOR_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "executor.ts");
/*
FNXC:CodeOrganization 2026-08-03-15:05 (U4 handleGraphFailure peel):
handleGraphFailure's junction-box body lives in executor/handle-graph-failure.ts as a free
function; the class method is a thin deps-bag facade. The U8 ownership ledger must measure the
real disposition sites (deps.store.moveTask / deps.handoffTaskToReview / status:"failed"), not
the facade, or every count collapses to zero while nothing about ownership changed.

FNXC:CodeOrganization 2026-08-03-16:15 (U4 runImplementation peel):
Same for runImplementation — the ~3.4k-line junction box is executor/run-implementation.ts.
*/
const HANDLE_GRAPH_FAILURE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "executor",
  "handle-graph-failure.ts",
);
const RUN_IMPLEMENTATION_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "executor",
  "run-implementation.ts",
);

const SOURCE_FILE = ts.createSourceFile(
  EXECUTOR_PATH,
  readFileSync(EXECUTOR_PATH, "utf8"),
  ts.ScriptTarget.ESNext,
  /* setParentNodes */ true,
);

const HANDLE_GRAPH_FAILURE_SOURCE = ts.createSourceFile(
  HANDLE_GRAPH_FAILURE_PATH,
  readFileSync(HANDLE_GRAPH_FAILURE_PATH, "utf8"),
  ts.ScriptTarget.ESNext,
  /* setParentNodes */ true,
);

const RUN_IMPLEMENTATION_SOURCE = ts.createSourceFile(
  RUN_IMPLEMENTATION_PATH,
  readFileSync(RUN_IMPLEMENTATION_PATH, "utf8"),
  ts.ScriptTarget.ESNext,
  /* setParentNodes */ true,
);

/**
 * Find a class method's body by NAME through the AST. Throws rather than returning empty — a
 * silent miss would make every count zero and report "U8 complete" while nothing had changed.
 */
function methodBody(name: string): ts.Block {
  let found: ts.Block | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.body) {
      if (found) throw new Error(`ambiguous method name (declared more than once): ${name}`);
      found = node.body;
    }
    ts.forEachChild(node, visit);
  };
  visit(SOURCE_FILE);
  if (!found) throw new Error(`method not found: ${name}`);
  return found;
}

/**
 * Free-function body by name (U4 peels). Same throw-on-miss discipline as methodBody.
 */
function freeFunctionBody(sourceFile: ts.SourceFile, name: string): ts.Block {
  let found: ts.Block | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name && node.body) {
      if (found) throw new Error(`ambiguous free function name: ${name}`);
      found = node.body;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!found) throw new Error(`free function not found: ${name}`);
  return found;
}

/**
 * Count call expressions of `this.<property>.…(…)` or `deps.<property>.…(…)` shapes inside a
 * method/free-function body.
 * `member` is the dotted path after the receiver — e.g. `store.moveTask` or `handoffTaskToReview`.
 * Matching on the callee EXPRESSION (not text) is what makes a call inside a string impossible
 * to miscount, and a renamed-but-equivalent call impossible to miss.
 *
 * FNXC:CodeOrganization 2026-08-03-15:05: U4 peels rewrite `this.X` to `deps.X`; accept either
 * receiver so the ledger tracks dispositions after the peel without redefining ownership.
 */
function countCalls(body: ts.Block, member: string): number {
  const path = member.split(".");
  let total = 0;
  const matchesPath = (expr: ts.Expression): boolean => {
    let current: ts.Expression = expr;
    for (let i = path.length - 1; i >= 0; i--) {
      if (!ts.isPropertyAccessExpression(current) || current.name.text !== path[i]) return false;
      current = current.expression;
    }
    if (current.kind === ts.SyntaxKind.ThisKeyword) return true;
    return ts.isIdentifier(current) && current.text === "deps";
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && matchesPath(node.expression)) total++;
    ts.forEachChild(node, visit);
  };
  visit(body);
  return total;
}

/** Count calls to a plain identifier (a local callback such as `graphCompletion`). */
function countIdentifierCalls(body: ts.Block, name: string): number {
  let total = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) total++;
    ts.forEachChild(node, visit);
  };
  visit(body);
  return total;
}

/**
 * Count object-literal properties that write a terminal park, i.e. `status: "failed"`.
 * A property assignment is a node, so `status: "failed"` appearing inside a log string or an
 * FNXC note is structurally not a write and is never counted.
 */
function countTerminalParks(body: ts.Block): number {
  let total = 0;
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node)
      && ts.isIdentifier(node.name)
      && node.name.text === "status"
      && ts.isStringLiteral(node.initializer)
      && node.initializer.text === "failed"
    ) total++;
    ts.forEachChild(node, visit);
  };
  visit(body);
  return total;
}

const RUN_IMPLEMENTATION = freeFunctionBody(RUN_IMPLEMENTATION_SOURCE, "runImplementation");
const HANDLE_GRAPH_FAILURE = freeFunctionBody(HANDLE_GRAPH_FAILURE_SOURCE, "handleGraphFailure");

/** The three ways the executor performs a lifecycle disposition itself. */
const EXECUTOR_OWNED_LABELS = [
  "column transitions (store.moveTask)",
  /*
  FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
  The guarded rebound seam is listed as executor-owned, NOT dropped from the ledger. RUFU-670 moved
  eleven raw `store.moveTask(id, reboundColumn, …)` sites behind `moveTaskToReboundLane`, which asks
  containment for the destination before it moves — but the executor still performs the move. Counting
  them as zero because the callee stopped being a `deps.store.` member call would be the exact
  laundering this ledger's own header forbids ("a decrement must land with the disposition visible …
  not merely deleted"). It is visible here instead: 11 transitions, one owner, one guard.
  */
  "rebound lane moves (moveTaskToReboundLane)",
  "review transitions (handoffTaskToReview)",
  "terminal parks (status: \"failed\")",
] as const;

/** The one way the implementation phase hands the decision back to the graph. */
const GRAPH_HANDBACK_LABEL = "graph handbacks (graphCompletion)";

function bodyLineCount(body: ts.Block, sourceFile: ts.SourceFile = SOURCE_FILE): number {
  const { line: start } = sourceFile.getLineAndCharacterOfPosition(body.getStart(sourceFile));
  const { line: end } = sourceFile.getLineAndCharacterOfPosition(body.getEnd());
  return end - start + 1;
}

function measure(body: ts.Block, includeHandbacks: boolean): Record<string, number> {
  const measured: Record<string, number> = {
    "column transitions (store.moveTask)": countCalls(body, "store.moveTask"),
    /*
    FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
    Measured as a plain identifier call for the same reason `graphCompletion` is: after RUFU-670 the
    rebound destination is resolved INSIDE the seam, so no receiver path names it any more. The seam's
    own internal `store.moveTask` lives in `lifecycle-columns.ts`, outside either junction-box body,
    which is why the raw count below falls to zero without any disposition leaving the executor.
    */
    "rebound lane moves (moveTaskToReboundLane)": countIdentifierCalls(body, "moveTaskToReboundLane"),
    "review transitions (handoffTaskToReview)": countCalls(body, "handoffTaskToReview"),
    "terminal parks (status: \"failed\")": countTerminalParks(body),
  };
  if (includeHandbacks) measured[GRAPH_HANDBACK_LABEL] = countIdentifierCalls(body, "graphCompletion");
  return measured;
}

/*
FNXC:WorkflowExecutionOwnership 2026-10-04-12:28:
FN-9471 refreshes this AST-derived fixture ledger after graph-routing extractions moved lifecycle writes. The current counts remain a ratchet: lower them only when the graph owns the visible outcome, and justify every increase as a new executor-owned lifecycle decision.
*/
const LEDGER = {
  runImplementation: {
    /*
     * FNXC:RecoveryOwnership 2026-10-06-17:39:
     * FN-9512 adds the fenced exhausted-transient reseed move. It is executor-owned only until
     * the graph can model this recovery outcome; the live-row fence and resolved rebound lane
     * prevent it from bypassing an operator pause or inventing a terminal park.
     *
     * FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
     * 11 -> 0. Two facts are kept apart deliberately. The body measured NINE raw `deps.store.moveTask`
     * calls at the commit this card branched from (aebafbc6f4), so this constant was already two high —
     * a two-high drift whose mover is named in the addendum below. RUFU-670 then converted those nine:
     * every rebound in this method is now a `moveTaskToReboundLane` call counted on the next line.
     * No executor-owned column transition disappeared; they stopped being raw calls that core's direction
     * policy never saw (`store.moveTask` with no `moveSource` is the documented operator-compatible
     * legacy route), which is how a recovery rebound could drop an approved card out of review into the
     * ready lane, where its own merge retry can no longer legally leave.
     *
     * FNXC:WorkflowExecutionOwnership 2026-11-30-11:53 (RUFU-1000): attribution correction. This note
     * formerly booked the two-high drift to "RUFU-433's two removals". It was not RUFU-433. Measured
     * through this file's own AST classifier: the body measures 9 raw `deps.store.moveTask` calls at
     * b98c3c4f1b^ AND 9 at b98c3c4f1b itself, and that commit's entire footprint in
     * `run-implementation.ts` is the `createArtifactRetractTool` import, its registration, and a
     * comment — none of which any bucket here counts. RUFU-433 moved ZERO counts in this ledger.
     * The 11 -> 9 decrement arrived a month earlier at merge e1c427d107, which reconciled the FN-9514
     * lineage (body 11 at 58fa1681ea, the revision that wrote this constant) with the other lineage
     * (body 8 at 8a0a25ef5e) at 9. That reconciliation moved two sites OUT of the measured body; it
     * made no transition a graph outcome, so it books no U8 progress. A decrement is only creditable
     * when the disposition becomes visible as a graph outcome, and here it became visible as a scope
     * artifact instead.
     */
    "column transitions (store.moveTask)": 0,
    /*
    FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670): the eleven rebounds from this method, now guarded
    — nine live inside this body and two sit in the module-level recovery helpers below its closing
    brace, which is the same accounting note the `handleGraphFailure` entry below already carries.
    Measured through this file's own AST extraction (`runImplementation` body, lines 610-4779): 9.
    */
    "rebound lane moves (moveTaskToReboundLane)": 9,
    /* U8: 3 -> 2. The pending-review handoff left this method — the graph's
       `review-pending-handoff` node performs it now. A decrement here is the unit working. */
    "review transitions (handoffTaskToReview)": 2,
    /*
     * FNXC:RecoveryOwnership 2026-10-06-17:39:
     * FN-9512 replaces three ordinary exhausted transient-failure parks with owner-preserving
     * reseeds. Explicit external obstacles and irreversible failures remain terminal where their
     * existing policy requires it; this reduction must not be read as weakening those fences.
     *
     * FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670): 6 -> 9, and RUFU-670 authored none of them.
     * The body measured 9 at aebafbc6f4, the commit this card branched from — the drift the bound note
     * below already anticipated (RUFU-425's added parks, plus one more landed since; measured by
     * RUFU-1000 as 6 -> 8 at 618af6bc98 (RUFU-425) and 8 -> 9 at f336f52e28 (RUFU-1040), the
     * file-scope overlap HOLD refusal at the implementation entry) — so this assertion
     * was already red before this card opened. Recorded rather than absorbed, the way the
     * `handleGraphFailure` entry records its own 7 -> 9, because a drift nobody owns is how a ledger
     * becomes fiction. This change added zero `status: "failed"` writes: that commit and the working
     * tree both carry 11 in the file.
     */
    "terminal parks (status: \"failed\")": 9,
    "graph handbacks (graphCompletion)": 3,
  },
  /*
  handleGraphFailure moves NO card itself, and owned NO review handoff at baseline — every
  disposition was a terminal park. It now carries exactly ONE review handoff: the named compat
  path for user-authored graphs that do not declare the `outcome:review-pending` edge. For those
  shapes the pending-review transition is RELOCATED here from the session loop, not eliminated,
  and this entry going 0 -> 1 while `runImplementation` went 3 -> 2 is the honest record of that.
  The zero moveTask count is measured, not assumed: the calls that look like they belong to this
  method sit past its closing brace, in the recovery helpers below it.
  */
  handleGraphFailure: {
    "column transitions (store.moveTask)": 1,
    /*
    FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
    Measured zero, and stated as its own row so the claim survives: the failure sink performs no
    guarded rebound move at all. Its one remaining column transition is the raw call the note below
    already describes, which sits past this body's closing brace.
    */
    "rebound lane moves (moveTaskToReboundLane)": 0,
    /* U8: 0 -> 1. The named compat classifier for user-authored graphs that do not declare the
       `outcome:review-pending` edge. For those shapes the transition is RELOCATED, not removed —
       stated plainly so the ledger is not read as more progress than it is. */
    "review transitions (handoffTaskToReview)": 1,
    /*
    FNXC:WorkflowExecutionOwnership 2026-08-23-18:45: 7 -> 9. Two deliberate pre-session failure
    classifiers landed after the wave-18 peel and neither updated this ledger, so the increment is
    recorded here rather than absorbed:
      - 3717fc5af1 (FN-107) parks BRANCH_WRITE_PROVENANCE_FAILURE_VALUE once, ahead of every retry
        classifier, because a rejected branch provenance is deterministic mutation input rather than
        a provider outage and must not consume graph/provider retry budgets.
      - 10c399d01e (FN-120) parks an unrecoverable workspace-preparation failure after the durable
        worktree-recovery route declines it, so the Git diagnostic survives as operator-actionable.
    Both are failures raised BEFORE any model session exists, so neither is a disposition the graph
    could have taken instead today; widening the seam's pre-session failure vocabulary is what would
    let these two fall.

    FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516): 10 -> 11, and the increment IS owned
    by this card, stated here as the ledger's own rule requires: 65690396fb added the
    the REVIEW_GATE_REMEDIATION_UNSCHEDULED visible park for a failed pre-merge row that no
    remediation route claimed. That park is a new executor-owned terminal disposition, justified
    explicitly: before it, the fall-through left `status`/`error` null with one unlabeled sentence —
    the RUFU-290 ownerless shape. It writes no column and no review verdict; widening the graph's
    failure vocabulary (a remediation-scheduling outcome the graph itself owns) is what would let
    this count fall again.
    */
    "terminal parks (status: \"failed\")": 11,
  },
} as const;

describe("U8 execution-lifecycle ownership ledger", () => {
  /*
  The extraction guard. Parsing cannot silently truncate a body the way brace matching could,
  but it CAN silently find the wrong thing — a renamed method, a moved declaration, a parser
  that gave up. `runImplementation` is ~3.2k lines and `handleGraphFailure` ~0.9k; anything far
  outside that is not the method this ledger is about, and every count below would be measuring
  something else while still reporting a comfortable pass.
  */
  it("extracts both junction-box method bodies at their real size", () => {
    // Free-function bodies after U4 peels — still the multi-k junction boxes, not facades.
    expect(bodyLineCount(RUN_IMPLEMENTATION, RUN_IMPLEMENTATION_SOURCE)).toBeGreaterThan(2000);
    expect(bodyLineCount(RUN_IMPLEMENTATION, RUN_IMPLEMENTATION_SOURCE)).toBeLessThan(4500);
    expect(bodyLineCount(HANDLE_GRAPH_FAILURE, HANDLE_GRAPH_FAILURE_SOURCE)).toBeGreaterThan(500);
    /*
    FNXC:WorktreeLiveness 2026-11-12-15:17 (RUFU-609):
    1600 -> 1800. This bound is the extraction sanity check named above — it asks "did the parser
    find the junction box, or some small function that happens to share its name?" — so it is a
    range, not a size ratchet, and a release line added inside the sink legitimately moves it.
    RUFU-609's six committed-write releases plus their FNXC notes put the body at 1750 lines.
    Measured, not assumed: main already sat at 1689 lines and therefore already tripped 1600 when
    this card branched (`git show main:packages/engine/src/executor/handle-graph-failure.ts` read
    through the same AST), so the bound was stale here BEFORE this change added its 61 lines; the
    new ceiling covers both. `runImplementation`'s ledger counts drifting on main (RUFU-425 added
    two `status: "failed"` parks; the `store.moveTask` drift belongs to merge e1c427d107 and NOT to
    RUFU-433, which moved zero counts — see the addendum above) is deliberately NOT
    folded into this number — refreshing those constants needs each increment justified in its own
    PR per the note above the ledger, so it stays owned by the commits that moved them.
    */
    /*
    FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
    1800 -> 1950. Same character as the RUFU-609 note above: this is the extraction sanity range, not
    a size ratchet. The body measured 1886 lines at aebafbc6f4, the commit this card branched from, so
    the ceiling was already stale when this card opened — `handle-graph-failure.ts` is not in this
    change's diff and its content is byte-identical to that commit. Stated rather than silently
    widened, because a bound that is quietly raised stops being evidence.

    FNXC:OverlapWaitAttribution 2026-12-02-14:53 (RUFU-1133):
    1950 -> 1960. The same range, re-recorded for the same reason the two notes above re-recorded it:
    the overlap-wait exhaustion arm added 12 lines inside the sink (the attribution call plus its FNXC
    note), putting the body at 1953 through this very AST. Measured, not assumed: `git show
    45ffd973:packages/engine/src/executor/handle-graph-failure.ts` read 1941 lines, so the pre-image
    still cleared 1950 and this increment is genuinely this change's. The arm stayed in the sink on
    purpose — RUFU-1133 peeled the narration itself out to `overlap-wait-exhaustion-notice.ts` so the
    growth is 12 lines rather than 72 — so the bound moves with the lines instead of the contract note
    being cut to keep a range that is explicitly not a size ratchet.
    */
    /*
    FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516): the bound above was already stale at
    this card's base (measured 1959 at HEAD before any RUFU-516 working-tree change; main's own
    RUFU-609-era notes measured the body at 1750 and raised the bound to 1800 there). RUFU-516 adds
    the Door 3 outside-review arm plus its FNXC notes (~80 lines), measuring 2039. This stays a
    sanity range — "did the parser find the junction box" — not a size ratchet; the honest numbers
    live in the disposition counts above.
    */
    /*
    FNXC:MergeResolution 2026-12-07-23:20 (RUFU-516 squash merge):
    2100 -> 2300. The squash merge lands BOTH sides of `handle-graph-failure.ts`: main's post-2026-12-02
    sink content (RUFU-1133's overlap-wait arm and later landings) AND this branch's Door 3
    outside-review arm. The branch measured 2039 at its own base, which predates that main content, so
    2100 cleared the branch and main separately but not the merged body: this very AST measures 2252
    on the merged tree. Same character as every note above — the extraction sanity range is re-recorded
    at the measured value rather than quietly widened, and the disposition counts above stay the
    honest numbers (they match the merged bodies as measured).
    */
    expect(bodyLineCount(HANDLE_GRAPH_FAILURE, HANDLE_GRAPH_FAILURE_SOURCE)).toBeLessThan(2300);
  });

  it("runImplementation: executor-owned dispositions match the ledger", () => {
    expect(measure(RUN_IMPLEMENTATION, true)).toEqual(LEDGER.runImplementation);
  });

  it("handleGraphFailure: executor-owned dispositions match the ledger", () => {
    expect(measure(HANDLE_GRAPH_FAILURE, false)).toEqual(LEDGER.handleGraphFailure);
  });

  /*
  FNXC:WorkflowExecutionOwnership 2026-10-04-12:28:
  The headline ratio is derived from the AST ledger so graph-routing extractions cannot leave a stale ownership claim. It remains deliberately smaller than the executor-owned count while the migration is incomplete.
  */
  it("states the U8 baseline ratio: the implementation phase decides far more than it asks", () => {
    const owned = EXECUTOR_OWNED_LABELS.reduce<number>((sum, label) => sum + LEDGER.runImplementation[label], 0);
    const handbacks = LEDGER.runImplementation[GRAPH_HANDBACK_LABEL];
    /*
    FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
    19 -> 20. Not because the executor decides more than before — the rebound moves it already made are
    now counted under their new label, and the drift the bound note above already anticipated (merge
    e1c427d107's two relocated `store.moveTask` sites and RUFU-425's added parks — NOT RUFU-433, which
    moved zero counts in this ledger per the addendum above) is recorded at its measured value. The
    ratio's claim is unchanged and still uncomfortable: 20 dispositions performed vs 3 handed back.
    */
    expect({ owned, handbacks }).toEqual({ owned: 20, handbacks: 3 });
  });
});
