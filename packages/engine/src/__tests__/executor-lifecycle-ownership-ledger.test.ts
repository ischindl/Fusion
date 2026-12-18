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

FNXC:JunctionBoxIdentity 2026-12-18-12:46 (RUFU-1266):
Addendum to SELF-CHECK DISCIPLINE above: "still range-checked below" now means identity plus a
derived budget, not a hand-typed ceiling. The numeric range's original purpose lapsed when
extraction moved to ts.createSourceFile (its target was brace-matching truncation, which the AST
parser cannot do); the check below instead asserts the measured block IS the named exported-async
declaration in the named file, carries every lifecycle class LEDGER claims nonzero, and stays
inside its own declaration-to-end-of-file span.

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
 * Resolve a free function DECLARATION by name (U4 peels). Same throw-on-miss and
 * throw-on-ambiguous-name discipline as freeFunctionBody, but returns the declaration node so
 * the identity assertions can compare the measured body against the declaration's own body node.
 */
function freeFunctionDeclaration(sourceFile: ts.SourceFile, name: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name && node.body) {
      if (found) throw new Error(`ambiguous free function name: ${name}`);
      found = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!found) throw new Error(`free function not found: ${name}`);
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
FNXC:JunctionBoxIdentity 2026-12-18-12:46 (RUFU-1266):
Identity is not size. These three helpers split the questions the old hand-typed ceilings
conflated: (1) the measured block IS the named exported-async declaration in the named file;
(2) that block carries at least one site for every lifecycle class LEDGER claims nonzero, derived
from LEDGER itself so it can never need a refresh; (3) the extracted range stayed inside the
named declaration's own span. A wrong-body extraction now fails by NAME instead of passing green
because its line count happened to sit under some ceiling.
*/

/**
 * Assert the measured block is genuinely `name`'s body: the source file is the expected file, the
 * named declaration's own `.body` is the very node being measured, and the declaration still
 * carries both the `export` and `async` modifiers. Every failure names the function and the file.
 */
function expectExtractionIdentity(
  body: ts.Block,
  sourceFile: ts.SourceFile,
  name: string,
  expectedPathSuffix: string,
): void {
  if (!sourceFile.fileName.endsWith(expectedPathSuffix)) {
    throw new Error(`extracted body for ${name} came from ${sourceFile.fileName}, not ${expectedPathSuffix}`);
  }
  const declaration = freeFunctionDeclaration(sourceFile, name);
  if (declaration.body !== body) {
    throw new Error(`measured block is not the body of ${name} in ${expectedPathSuffix}: it belongs to another declaration`);
  }
  const modifiers = ts.getModifiers(declaration) ?? [];
  if (!modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
    throw new Error(`${name} is no longer exported in ${expectedPathSuffix}`);
  }
  if (!modifiers.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
    throw new Error(`${name} is no longer async in ${expectedPathSuffix}`);
  }
}

/**
 * Assert the extracted junction-box body still carries at least one lifecycle site for every class
 * the LEDGER entry claims with a count above zero, measured through this file's own `measure()`
 * seam. Derived from LEDGER rather than typed by hand, so it can never need a refresh, and it is
 * the direct answer to "did the parser find the junction box": a renamed declaration, a moved
 * body, or a box hollowed into a facade carries none of the claimed sites and fails by class name.
 */
function expectLedgerSiteClassesPresent(
  body: ts.Block,
  ledger: { readonly [label: string]: number },
  includeHandbacks: boolean,
): void {
  const measured = measure(body, includeHandbacks);
  const missing = Object.entries(ledger)
    .filter(([label, claimed]) => claimed > 0 && (measured[label] ?? 0) === 0)
    .map(([label]) => label);
  if (missing.length > 0) {
    throw new Error(`extracted junction-box body carries none of the lifecycle sites the ledger claims: ${missing.join(", ")}`);
  }
}

/**
 * Guards an extracted range that left its own declaration: the measured body may not span more
 * lines than the named declaration occupies from its own first line to end of file. This replaces
 * the old "smaller than a hand-typed number" claim. Its honest residual value is coarse: once
 * identity holds it is a smoke guard against an extractor whose returned range escaped the
 * declaration (an extractor returning the rest of the file, say), not the primary defense - a
 * legitimate edit inside a body can never tighten or trip it, so no card ever raises a number.
 */
function expectBodyInsideOwnDeclaration(body: ts.Block, sourceFile: ts.SourceFile, name: string): void {
  const declaration = freeFunctionDeclaration(sourceFile, name);
  const declarationLine = sourceFile.getLineAndCharacterOfPosition(declaration.getStart(sourceFile)).line;
  const lastFileLine = sourceFile.getLineAndCharacterOfPosition(sourceFile.getEnd()).line;
  const budget = lastFileLine - declarationLine + 1;
  const actual = bodyLineCount(body, sourceFile);
  if (actual > budget) {
    throw new Error(`junction-box extraction for ${name} spans ${actual} lines, more than the ${budget} lines its declaration can hold in ${sourceFile.fileName}`);
  }
}

/*
FNXC:JunctionBoxIdentity 2026-12-18-12:46 (RUFU-1266):
Lower floors, NOT ratchets. A floor fires when a junction box shrinks below recognition, which
genuinely means the extraction moved (a rename, a peel, a hollowed facade); no amount of
legitimate growth inside a body can trip it, so no card ever needs to raise one. Values are the
hand-typed floors the owned case already carried (2000 / 500), unchanged - this constant only
names them.
*/
const JUNCTION_BOX_BODY_FLOOR_LINES = {
  runImplementation: 2000,
  handleGraphFailure: 500,
} as const;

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
  that gave up, or a body hollowed into a facade. The old hand-typed size ceilings conflated
  identity with size and became a tax: five cards raised them for growth that was not theirs
  (see the historical notes below), and a wrong extraction that happened to fall under a ceiling
  still passed green. This case now asks the two questions separately: identity (the measured
  block IS the named exported-async declaration in the named file and carries every lifecycle
  class LEDGER claims nonzero) and a derived budget (the extracted range stayed inside its own
  declaration). The size ratchet is gone; the floors below are not.
  */
  it("extracts both junction-box method bodies at their real size", () => {
    // Identity first: a wrong body must fail BY NAME, before any line count can report a
    // number that reads as if size were the subject (see the M1 mutation proof in the
    // JunctionBoxIdentity note above).
    expectExtractionIdentity(RUN_IMPLEMENTATION, RUN_IMPLEMENTATION_SOURCE, "runImplementation", "executor/run-implementation.ts");
    expectExtractionIdentity(HANDLE_GRAPH_FAILURE, HANDLE_GRAPH_FAILURE_SOURCE, "handleGraphFailure", "executor/handle-graph-failure.ts");
    // Site classes: the box still carries every lifecycle disposition LEDGER claims it owns.
    expectLedgerSiteClassesPresent(RUN_IMPLEMENTATION, LEDGER.runImplementation, true);
    expectLedgerSiteClassesPresent(HANDLE_GRAPH_FAILURE, LEDGER.handleGraphFailure, false);
    // Free-function bodies after U4 peels — still the multi-k junction boxes, not facades.
    // Floors are named, documented, and NOT ratchets (see JUNCTION_BOX_BODY_FLOOR_LINES above).
    expect(bodyLineCount(RUN_IMPLEMENTATION, RUN_IMPLEMENTATION_SOURCE)).toBeGreaterThan(JUNCTION_BOX_BODY_FLOOR_LINES.runImplementation);
    expect(bodyLineCount(HANDLE_GRAPH_FAILURE, HANDLE_GRAPH_FAILURE_SOURCE)).toBeGreaterThan(JUNCTION_BOX_BODY_FLOOR_LINES.handleGraphFailure);
    // Derived budget: the extracted range stayed inside its own declaration-to-EOF span.
    expectBodyInsideOwnDeclaration(RUN_IMPLEMENTATION, RUN_IMPLEMENTATION_SOURCE, "runImplementation");
    expectBodyInsideOwnDeclaration(HANDLE_GRAPH_FAILURE, HANDLE_GRAPH_FAILURE_SOURCE, "handleGraphFailure");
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
    /*
    FNXC:JunctionBoxIdentity 2026-12-18-12:46 (RUFU-1266):
    Addendum to the five raise notes above: the hand-typed ceiling they all negotiated (1600 -> 1800
    -> 1950 -> 1960 -> 2100 -> 2300) is GONE. A bound five cards had to raise to land legitimate work
    is a tax, not a sanity check, and one card moved product code into a separate free function
    rather than pay it. The numeric range's purpose lapsed when extraction moved from brace matching
    to ts.createSourceFile — truncation on a brace inside a string, template literal, regex, or
    comment is structurally impossible now. Identity and the derived declaration budget replace it;
    the notes above stay as provenance for why the number moved so many times.

    FNXC:JunctionBoxIdentity 2026-12-18-12:55 (RUFU-1266):
    Mutation proof, executed and reverted on the committed tree (porcelain clean after each revert):
    M1 - retargeted this case's HANDLE_GRAPH_FAILURE extraction at the sibling `recordHandoffHonored`
    in the same source file; the case went RED with "measured block is not the body of
    handleGraphFailure in executor/handle-graph-failure.ts: it belongs to another declaration" - a
    named identity failure, not a line count. Honest scope: `recordHandoffHonored` is ~20 lines and
    neither exported nor async, so the floor and modifier checks would also reject it; M1 alone does
    not separate identity from size. The padded decoy case below is the assertion that does: it
    proves a body large enough to clear the floor is still rejected BY NAME.
    M2 - disabled the `declaration.body !== body` identity check inside expectExtractionIdentity;
    "rejects a wrong-body extraction that clears the size floor" went RED with "wrong-body decoy
    must be rejected by name via the handleGraphFailure identity check: expected undefined to be an
    instance of Error" - the durable proof that removing the identity assertion un-greens the decoy
    case. Both mutations were reverted with git restore; each revert verified porcelain-clean.
    */
  });

  /*
  FNXC:JunctionBoxIdentity 2026-12-18-12:46 (RUFU-1266):
  The durable form of the lesson the five raise notes above taught: a size bound cannot tell a
  wrong body from a right one. This case builds a decoy that comfortably clears the retained size
  floor under the name the ledger means, and shows the size check passes while the identity check
  rejects it BY NAME. Hermetic and fast: in-memory fixture, generated padding, no filesystem,
  no timers, no subprocess. It never reads the real handle-graph-failure.ts, so it stays green
  regardless of how the real body grows.
  */
  it("rejects a wrong-body extraction that clears the size floor", () => {
    const padding = Array.from(
      { length: JUNCTION_BOX_BODY_FLOOR_LINES.handleGraphFailure + 50 },
      (_, i) => `  const padLine${i} = ${i};`,
    ).join("\n");
    // The synthetic file still ends with the suffix the identity helper expects, so the failing
    // assertion is the declaration mismatch — not the path check, not the modifier checks.
    const fixture = ts.createSourceFile(
      "virtual/executor/handle-graph-failure.ts",
      [
        "async function decoyHelper() {",
        padding,
        "}",
        "export async function handleGraphFailure(): Promise<void> {",
        "  return;",
        "}",
        "",
      ].join("\n"),
      ts.ScriptTarget.ESNext,
      /* setParentNodes */ true,
    );
    const decoyBody = freeFunctionBody(fixture, "decoyHelper");
    // Size alone cannot distinguish the decoy from the real junction box: it clears the floor.
    expect(bodyLineCount(decoyBody, fixture)).toBeGreaterThan(JUNCTION_BOX_BODY_FLOOR_LINES.handleGraphFailure);
    // Identity can: the measured block is not the body of handleGraphFailure, and the failure
    // names the declaration rather than reporting a line count. The custom message keeps the
    // RED failure named under mutation (disabling the identity check must fail HERE, naming
    // handleGraphFailure, not as an anonymous "expected [Function] to throw").
    let rejection: unknown;
    try {
      expectExtractionIdentity(decoyBody, fixture, "handleGraphFailure", "executor/handle-graph-failure.ts");
    } catch (err) {
      rejection = err;
    }
    expect(rejection, "wrong-body decoy must be rejected by name via the handleGraphFailure identity check").toBeInstanceOf(Error);
    expect((rejection as Error).message).toMatch(/handleGraphFailure/);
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
