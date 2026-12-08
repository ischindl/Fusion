import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createSourceFile,
  forEachChild,
  isBlock,
  isCallExpression,
  isIdentifier,
  isIfStatement,
  isPrefixUnaryExpression,
  isReturnStatement,
  ScriptTarget,
  SyntaxKind,
  type Node,
} from "typescript";

/*
FNXC:RequiredGateResolution 2026-12-07-21:13 (RUFU-364):
A card whose required review gate never ran must never turn green. The intake defect (RUFU-337) was
structural, not behavioral: three per-lane copies of the gate decision each returned an empty gate set
whenever a card carried no own workflow selection, and every consumer read "empty" as "nothing is
required". RUFU-274 collapsed the copies into one delegation to the canonical resolver, but nothing
stopped a fourth private copy from appearing, and no behavioral test can catch that shape: a
fabricated empty set is indistinguishable from an honest opt-out (an explicit empty
`enabledWorkflowSteps`) to every consumer that merely forwards it, so the symptom suites stay green
while the hole reopens. This guard therefore pins the STRUCTURE instead of a behavior:

- Rule A: every product-source call of raw `resolveRequiredPreMergeStepIds(` in engine scope must sit
  in the enumerated allowlist below, one entry per file carrying the dated Step 1 measurement and the
  fencing arm proved by reading that makes each site safe. A call in any other file fails with the
  file, the line, and the canonical authority to call instead. Raw callers inside `packages/core/src`
  resolve over IRs those lanes already own and are deliberately OUT of this scan.
- Rule B: the intake's dead branch, the literal `if (!selection) return undefined` (single-statement
  and single-statement braced forms), must appear in zero engine product sources. The dashboard UI
  helper carrying the same literal is not a gate-resolution site and is out of scan scope.

Scan root: the engine package's OWN src (`join(__dirname, "..")`), enumerated deterministically at
load. The RUFU-618 copy trees (`.fusion/worktrees/**`, `.fusion/recovery/worktrees/**`, `.tmp-fn-*`)
live at the repository root and are structurally unreachable from this root, so this scan cannot
collect them; a static file list could not flag a copy in a file that did not exist when the list was
written, which is the exact failure this guard exists to prevent. The allowlist is the explicit
enumerated list; the scan set is the package's product sources.

Boundary: Rule A catches copies that call the raw symbol; Rule B catches the intake's dead-branch
literal. A private re-implementation that neither reads a `selection` nor calls the raw symbol is
outside both rules by design, and the canonical resolver remains the only sanctioned authority.
*/

const RAW_CALL_SYMBOL = "resolveRequiredPreMergeStepIds";
const DEAD_BRANCH_IDENTIFIER = "selection";
const ENGINE_SRC_ROOT = join(__dirname, "..");

/** The authority every flagged site must call instead of the raw IR-level helper. */
const CANONICAL_AUTHORITY =
  "resolveNoOpFinalizeGateIds in the engine, or resolvePreMergeGateForTask plus deriveRequiredPreMergeStepIds";

type ScannedSite = { file: string; line: number };
type FileScan = { rawGateCalls: ScannedSite[]; deadShapes: ScannedSite[] };

type AllowlistEntry = { file: string; calls: number; reason: string };

/*
The measured census (2026-12-07, RUFU-364 Step 1, live symbol grep): six raw calls across four files.
The planning spec said "five files" but enumerated four; the grep corrects it. Each reason names the
fencing arm proved by reading that arm's source, so widening this list is a review-visible edit that
must state the new arm. The count per file is the ratchet's teeth: a seventh call added to an
allowlisted file fails instead of inheriting the entry's blanket approval.
*/
const RAW_GATE_CALL_ALLOWLIST: AllowlistEntry[] = [
  {
    file: "project-engine.ts",
    calls: 1,
    reason: "classifyMergeSweepCandidate gatesSatisfied block (measured 2026-12-07 at :4651): fenced by classifyMergeSweepAdmission's gates-unsatisfied fence (evaluated first) and the irTrust === 'unresolved-selection' arm, plus the merge door's canonical refusal for an unresolvable workflow",
  },
  {
    file: "self-healing.ts",
    calls: 2,
    reason: "hold-sweep evidence test (.some(...) fail-safe: an unresolvable IR keeps the hold on any failed/advisory row) and the no-op finalize required-gate map (unresolved cards are warned and keep the stricter results-only answer); measured 2026-12-07 at :14333 and :20518",
  },
  {
    file: "merge/merger-ai.ts",
    calls: 1,
    reason: "workspace finalize pre-check (measured 2026-12-07 at :3652): fenced by the requiresRepositoryReviewEvidence fallback arms that fail closed at the repository boundary regardless of the canonical evaluator's required set",
  },
  {
    file: "workflows/workflow-graph-executor.ts",
    calls: 2,
    reason: "graph node gate membership over the graph's own resolved IR (measured 2026-12-07 at :1730 and :3173): membership only ADDS required-gate authority inside the run and feeds no merge or hold authority",
  },
];

/** Enumerate the engine's product sources: every .ts under src except __tests__ and test files. */
function listEngineProductSources(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : listEngineProductSources(path);
    return entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".spec.ts")
      ? [path]
      : [];
  });
}

/**
 * AST scan of one source: comments and string literals are excluded by construction because the
 * walker only matches CallExpression/IfStatement nodes. Rule A matches the raw resolver call; Rule B
 * matches `if (!selection) return undefined` in its single-statement and single-statement braced
 * forms. Identifier text is matched exactly, so a near-miss (`return new Set()`, a renamed operand,
 * a missing negation) is deliberately not flagged.
 */
function scanSource(file: string, source: string): FileScan {
  const sourceFile = createSourceFile(file, source, ScriptTarget.Latest, false);
  const rawGateCalls: ScannedSite[] = [];
  const deadShapes: ScannedSite[] = [];
  const lineAt = (node: Node): number => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const returnsUndefined = (stmt: Node | undefined): boolean => {
    if (!stmt) return false;
    if (isReturnStatement(stmt)) {
      // Pitfall: TypeScript parses `undefined` as a plain Identifier node, not a dedicated
      // keyword node, so the keyword kind would never match. Match the identifier text.
      const expr = stmt.expression;
      return !!expr && isIdentifier(expr) && expr.text === "undefined";
    }
    return isBlock(stmt) && stmt.statements.length === 1 && returnsUndefined(stmt.statements[0]);
  };
  const visit = (node: Node): void => {
    if (isCallExpression(node) && isIdentifier(node.expression) && node.expression.text === RAW_CALL_SYMBOL) {
      rawGateCalls.push({ file, line: lineAt(node.expression) });
    }
    if (
      isIfStatement(node) &&
      isPrefixUnaryExpression(node.expression) &&
      node.expression.operator === SyntaxKind.ExclamationToken &&
      isIdentifier(node.expression.operand) &&
      node.expression.operand.text === DEAD_BRANCH_IDENTIFIER &&
      returnsUndefined(node.thenStatement)
    ) {
      deadShapes.push({ file, line: lineAt(node) });
    }
    forEachChild(node, visit);
  };
  visit(sourceFile);
  return { rawGateCalls, deadShapes };
}

/**
 * Rule A enforcement: violations for raw resolver calls the allowlist does not audit (file absent
 * from the list) or audits beyond its measured count. Violations name the file, the line, and the
 * canonical authority to call instead.
 */
function classifyRawGateCallSites(census: Map<string, ScannedSite[]>): string[] {
  const violations: string[] = [];
  const allowlisted = new Map(RAW_GATE_CALL_ALLOWLIST.map((entry) => [entry.file, entry]));
  for (const [file, sites] of census) {
    if (sites.length === 0) continue;
    const entry = allowlisted.get(file);
    if (!entry) {
      for (const site of sites) {
        violations.push(
          `${site.file}:${site.line} calls raw ${RAW_CALL_SYMBOL} in a file outside the allowlist; call ${CANONICAL_AUTHORITY} instead`
        );
      }
      continue;
    }
    if (sites.length > entry.calls) {
      for (const site of sites.slice(entry.calls)) {
        violations.push(
          `${site.file}:${site.line} is a raw ${RAW_CALL_SYMBOL} call beyond the ${entry.calls} the allowlist audits for this file (${entry.reason}); call ${CANONICAL_AUTHORITY} instead`
        );
      }
    }
  }
  return violations;
}

/**
 * Shrink-only ratchet: an allowlist entry that over-declares against the measured census (sites
 * refactored away without shrinking the entry) is itself a violation, so the list can never linger
 * above the measured truth.
 */
function classifyStaleAllowlistEntries(census: Map<string, ScannedSite[]>): string[] {
  const violations: string[] = [];
  for (const entry of RAW_GATE_CALL_ALLOWLIST) {
    const discovered = census.get(entry.file)?.length ?? 0;
    if (discovered < entry.calls) {
      violations.push(
        `allowlist entry ${entry.file} declares ${entry.calls} raw ${RAW_CALL_SYMBOL} calls but ${discovered} remain; shrink the entry to the measured count or restore the lost site`
      );
    }
  }
  return violations;
}

type EngineScan = {
  productFiles: string[];
  files: Map<string, FileScan>;
  deadShapeHits: ScannedSite[];
};

let cachedScan: EngineScan | undefined;

/** Parse every engine product source once per worker; both rules share the parse. */
function engineScan(): EngineScan {
  if (cachedScan) return cachedScan;
  const productFiles = listEngineProductSources(ENGINE_SRC_ROOT)
    .map((path) => relative(ENGINE_SRC_ROOT, path))
    .sort();
  const files = new Map<string, FileScan>();
  const deadShapeHits: ScannedSite[] = [];
  for (const file of productFiles) {
    const fileScan = scanSource(file, readFileSync(join(ENGINE_SRC_ROOT, file), "utf8"));
    files.set(file, fileScan);
    deadShapeHits.push(...fileScan.deadShapes);
  }
  deadShapeHits.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
  cachedScan = { productFiles, files, deadShapeHits };
  return cachedScan;
}

function buildRawCallCensus(scan: EngineScan): Map<string, ScannedSite[]> {
  const census = new Map<string, ScannedSite[]>();
  for (const [file, fileScan] of scan.files) census.set(file, fileScan.rawGateCalls);
  return census;
}

describe("required-gate resolution ratchet (RUFU-364)", () => {
  it("Rule A: every raw resolveRequiredPreMergeStepIds call site sits in the enumerated allowlist", () => {
    const census = buildRawCallCensus(engineScan());
    expect(classifyRawGateCallSites(census)).toEqual([]);
    expect(classifyStaleAllowlistEntries(census)).toEqual([]);
  });

  it("Rule A non-vacuity: the scan sees the package and reports the measured census it allowlists", () => {
    const scan = engineScan();
    // Vacuity kill: a scan rooted at nothing, or a package that renamed its layout, matches no
    // source and reads as green forever. The anchors are product sources this guard's invariant
    // depends on; the floor is a measured 845 (2026-12-07) with headroom for legitimate churn.
    expect(scan.productFiles.length).toBeGreaterThanOrEqual(700);
    for (const anchor of [
      "project-engine.ts",
      "self-healing.ts",
      "merge/merger-ai.ts",
      "merge/zero-commit-finalization-guard.ts",
      "workflows/workflow-graph-executor.ts",
    ]) {
      expect(scan.productFiles).toContain(anchor);
    }
    const reported = [...scan.files.entries()]
      .filter(([, fileScan]) => fileScan.rawGateCalls.length > 0)
      .map(([file, fileScan]) => `${file}:${fileScan.rawGateCalls.length}`)
      .sort();
    expect(reported).toEqual([
      "merge/merger-ai.ts:1",
      "project-engine.ts:1",
      "self-healing.ts:2",
      "workflows/workflow-graph-executor.ts:2",
    ]);
  });

  it("Rule B: the dead shape appears in zero engine product sources", () => {
    expect(engineScan().deadShapeHits).toEqual([]);
  });

  it("negative control: a fabricated empty-gate copy in a new file is flagged and named", () => {
    const fake = [
      `import { ${RAW_CALL_SYMBOL} } from "@fusion/core";`,
      "function gateIds(store: TaskStore, task: Task) {",
      "  const selection = store.getTaskWorkflowSelection(task.id);",
      "  if (!selection) return undefined;",
      `  return ${RAW_CALL_SYMBOL}(resolveWorkflowIr(store), task.enabledWorkflowSteps);`,
      "}",
    ].join("\n");
    const scanned = scanSource("fake-lane.ts", fake);
    expect(scanned.deadShapes).toHaveLength(1);
    expect(scanned.deadShapes[0].line).toBe(4);
    expect(scanned.rawGateCalls).toHaveLength(1);
    expect(scanned.rawGateCalls[0].line).toBe(5);
    const violations = classifyRawGateCallSites(new Map([["fake-lane.ts", scanned.rawGateCalls]]));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("fake-lane.ts:5");
    expect(violations[0]).toContain("resolveNoOpFinalizeGateIds");
  });

  it("negative control: the braced dead shape is flagged too", () => {
    const braced = [
      "function gateIds(selection: unknown) {",
      "  if (!selection) {",
      "    return undefined;",
      "  }",
      "  return new Set<string>();",
      "}",
    ].join("\n");
    expect(scanSource("fake-braced.ts", braced).deadShapes).toHaveLength(1);
  });

  it("allowlist entries that over-declare are flagged (shrink-only ratchet)", () => {
    // A census where three entries match their measured counts and one file lost its site:
    // exactly one violation, naming the file that over-declares.
    const site = (file: string, line: number): ScannedSite => ({ file, line });
    const census = new Map<string, ScannedSite[]>([
      ["project-engine.ts", []],
      ["self-healing.ts", [site("self-healing.ts", 1), site("self-healing.ts", 2)]],
      ["merge/merger-ai.ts", [site("merge/merger-ai.ts", 1)]],
      ["workflows/workflow-graph-executor.ts", [site("workflows/workflow-graph-executor.ts", 1), site("workflows/workflow-graph-executor.ts", 2)]],
    ]);
    const violations = classifyStaleAllowlistEntries(census);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("project-engine.ts");
  });

  it("near misses are not flagged: other returns, other identifiers, no negation", () => {
    const nearMisses = [
      "function a(selection: unknown) { if (!selection) return new Set<string>(); }",
      "function b(workflowSelection: unknown) { if (!workflowSelection) return undefined; }",
      "function c(selection: unknown) { if (selection) return undefined; }",
      "function d() { return undefined; }",
    ].join("\n");
    expect(scanSource("fake-near-misses.ts", nearMisses).deadShapes).toHaveLength(0);
  });

  it("comments and string literals never flag (the false-positive class prose assertions would hit)", () => {
    const commentary = [
      "// Do NOT call resolveRequiredPreMergeStepIds(ir, steps) here; use the canonical resolver.",
      "/* if (!selection) return undefined; was the intake's dead branch. */",
      'const doc = "if (!selection) return undefined";',
    ].join("\n");
    const scanned = scanSource("fake-docs.ts", commentary);
    expect(scanned.rawGateCalls).toHaveLength(0);
    expect(scanned.deadShapes).toHaveLength(0);
  });
});