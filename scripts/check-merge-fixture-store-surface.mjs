#!/usr/bin/env node
/*
FNXC:MergeFixtureStoreSurface 2026-11-28-11:35 (RUFU-919):
A hand-rolled store handed to `runAiMerge`, `aiMergeTask`, or `new SelfHealingManager` may omit a
read production added later, and nothing between authoring and the NON-BLOCKING full-suite lane said
so. Three repairs landed on this same class (RUFU-540, FN-9475, RUFU-686) and each fixed FILES, not
the hole: `non-executor-run-audit-sink-health.test.ts` and the whole
`src/__tests__/reliability-interactions/**` lane are absent from the `engine-core` allow-list, so
`pnpm test:gate` cannot fail on them, and `docs/testing.md` recorded the invariant only as prose.
The two failure shapes are asymmetric, which is why the class survived:

  loud   - `store.getStaleReviewCallbackWaiverReceipts is not a function` (the sentence
           foreign-start-point-no-owned-commit.real-git.test.ts:34 records verbatim);
  silent - `this.store.workflowDefinitionEpoch is not a function` aborts a self-healing pass INSIDE
           the sweep's own catch, so the audit row never appears and the test dies as a bare
           `expected false to be true` (archived-review-failure-merge-wedge.test.ts:56).

This validator is the mechanical form of that invariant. It binds the store argument BY POSITION at
the three entry points (a call site is a CallExpression, never a text match, so
merger-plugin-runner-wiring.test.ts:70 — which asserts on a STRING containing the call spelling —
is not a handoff), resolves where the expression came from, and asks only the reads the consumer
that receives it actually performs. Static AST only: no module evaluation, no vitest, no subprocess,
no network, no timers.

Deliberate limits, stated so nobody has to rediscover them:
- Universe = `.ts` files under a `__tests__` directory in `packages/engine/src`. Production modules
  build their own real stores (`runtimes/in-process-runtime.ts`, `project-engine.ts`) and are
  outside the fixture population by construction, not by an allow-list.
- Seam classification reads store calls inside the ENCLOSED FUNCTIONS named in LOAD_BEARING. A read
  added in a DIFFERENT function on the same merge or sweep path stays outside this seam and needs its
  own entry here; that is the documented blind spot.
- Provenance that cannot be proven fails closed as a suspect. An unprovable receiver never passes
  silently; it either gets a resolver arm or a proof-bearing EXEMPTIONS entry.
- An OPEN factory shape (one that spreads a parameter, `{ ...BASE, ...overrides }`) is answered by
  unioning the call site's own argument keys. That over-approximates a file whose cases differ per
  call: one case supplying a read excuses the file. Narrowing that is a resolver change, not a
  relaxation of the required set.
*/
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
/** Root override so the check path is exercisable over a synthetic fixture tree (Step 5). */
export const DEFAULT_ROOT = resolve(SCRIPT_DIR, "..");
export const ROOT_OVERRIDE_ENV = "FUSION_STORE_SURFACE_ROOT";

const FIXTURE_DIR_NAME = "__tests__";
const SCAN_ROOT = join("packages", "engine", "src");

/*
 * The three consumers. The store is the FIRST positional argument at all three, which is what makes
 * positional binding possible:
 *   runAiMerge(store, projectRootDir, taskId, options, deps)  - merge/merger-ai.ts
 *   aiMergeTask(store, projectRootDir, taskId)                - merger.ts (soft-deprecated, still exercised)
 *   new SelfHealingManager(store, { rootDir, ... })
 * A re-exported-module form (`mergerModule.aiMergeTask(store, ...)`) binds the same first argument.
 */
export const ENTRY_POINTS = [
  { consumer: "merge", callee: "runAiMerge", kind: "call", arg: 0 },
  { consumer: "merge", callee: "aiMergeTask", kind: "call", arg: 0 },
  { consumer: "self-healing", callee: "SelfHealingManager", kind: "new", arg: 0 },
];

/*
 * Load-bearing reads, each pinned to the production call site it is required because of. Contract 4a:
 * the guard AST-proves the `.<method>(` call still exists inside the named enclosing function, so this
 * list cannot keep an entry after the read moves or dies — a dead entry fails the check.
 *
 * FNXC:MergeFixtureStoreSurface 2026-11-28-15:35 (RUFU-919):
 * Each entry names the CONSUMER whose fixtures owe the read, because the required set is not a global
 * union (contract 1) and liveness is per seam: `liveReadsByConsumer()` re-derives from the AST which of
 * these reads production still performs UNGUARDED. A read that moved behind `store.getX?.()` or a
 * `typeof store.getX` test can no longer kill a fixture, so it stops being required automatically -
 * requiring it would be the dead surface RUFU-686 refused - and it comes back the moment the guard is
 * removed, with no edit to this list. `consumer` is declared, not inferred from the path, so moving a
 * read between modules is a visible edit rather than a silent reclassification.
 */
export const LOAD_BEARING = {
  getStaleReviewCallbackWaiverReceipts: [
    { consumer: "merge", file: "packages/engine/src/merge/merger-ai.ts", fn: "assertMergeGateStillOpen" },
    { consumer: "merge", file: "packages/engine/src/merge/merger-ai.ts", fn: "runAiMerge" },
    { consumer: "merge", file: "packages/engine/src/merger.ts", fn: "aiMergeTask" },
  ],
  getProjectId: [
    { consumer: "merge", file: "packages/engine/src/merge/merger-ai.ts", fn: "assertMergeGateStillOpen" },
    { consumer: "merge", file: "packages/engine/src/merge/merger-ai.ts", fn: "runAiMerge" },
    { consumer: "merge", file: "packages/engine/src/merger.ts", fn: "aiMergeTask" },
  ],
  workflowDefinitionEpoch: [
    { consumer: "self-healing", file: "packages/engine/src/self-healing.ts", fn: "batchWorkflowIrCache" },
  ],
  workflowSelectionEpoch: [
    { consumer: "self-healing", file: "packages/engine/src/self-healing.ts", fn: "batchWorkflowSelectionCache" },
  ],
};

/*
 * Every other unguarded store read inside those same enclosing functions, classified so the seam
 * stays an explicit census: a NEW store read appearing in one of those functions is a violation until
 * it is consciously placed in one of the two maps. `non-load-bearing` means "not required of a
 * fixture store", never "not read"; the reason states why the existing suite already guards it.
 */
export const NON_LOAD_BEARING = {
  // Reached on every merge or sweep pass, so a fake missing it dies LOUDLY on first reach. The
  // required set exists for the reads whose absence is swallowed by a surrounding catch.
  getTask: "every-pass read; absence throws at the first reach and cannot hide",
  updateTask: "every-pass merge write; absence throws loudly",
  moveTask: "merge/sweep transition write; absence throws loudly",
  logEntry: "history write on every pass; absence throws loudly",
  appendAgentLog: "agent-log write; absence throws loudly",
  getSettings: "settings read on every merge pass; absence throws loudly",
  clearStaleExecutionStartBranchReferences: "branch-reference cleanup; absence throws loudly",
  enqueueMergeQueue: "merge-queue enqueue; absence throws loudly",
  getActiveMergingTask: "merge-queue read; absence throws loudly",
  getMergeRequestRecordAsync: "merge-request record read; absence throws loudly",
  getVerificationCacheHit: "verification cache read reached only by a verification-bearing pass",
  publishTaskOverlapDeliveries: "overlap-delivery publish reached only inside an overlap-wait episode",
  recordActivity: "activity write reached only by a finalizing pass",
  transitionMergeRequestState: "merge-request state write; reached by the merge-request lane only",
  upsertMergeRequestRecord: "merge-request record write; reached by the merge-request lane only",
  upsertTaskCommitAssociation: "commit-association write; reached only after a land produced commits",
};

/*
 * Reads a `SelfHealingManager` consumer owes only when its own file exercises the sweep that builds
 * the epoch-guarded selection cache. `batchWorkflowSelectionCache()` has exactly ONE call site
 * (inside `reconcilePlanningAdmissionStalls()`), and RUFU-686 established that the sibling selection
 * paths use a plain Map — demanding the seam from a fixture that never calls that sweep would be dead
 * surface, which is exactly what that card refused.
 */
export const SELECTION_EPOCH_SWEEP = "reconcilePlanningAdmissionStalls";

/*
 * Contract 5: a required read may be waived ONLY by a named entry carrying the flow proof. This list
 * may only SHRINK; each entry names one file, one read, and the evidence that the read is never
 * reached. The guard fails an UNUSED entry so the list cannot accumulate.
 */
export const EXEMPTIONS = [
  {
    file: "packages/engine/src/__tests__/workflow-lifecycle-live-e2e.pg.test.ts",
    method: "workflowDefinitionEpoch",
    proof: "Every `new SelfHealingManager(store, ...)` in this file sits inside a CONVERTED_SWEEPS case whose `run(store, vocab)` is invoked only from driveCase (:653-655), where `store = h.store()` is the shared PostgreSQL harness store (`pg-test-harness.ts:1065` constructs a real `new TaskStore(...)`), which answers the read by construction. The resolver proves `h.store()` itself; what it cannot cross is the `describe.each(CONVERTED_SWEEPS)` callback boundary that hands the case its receiver, so the handoff stays `opaque` rather than `real`.",
  },
];

/** Provenance classes exempt from stubbing, with why. */
export const IMMUNE_PROVENANCE = {
  real: "constructs a real TaskStore, which answers every read by construction",
};

/** Reason vocabulary for fail-closed suspects. This set may only shrink. */
export const SUSPECT_REASONS = [
  "no-initializer-binding",
  "param-receiver",
  "property-receiver",
  "computed-member",
  "destructured-member-unresolved",
  "object-assign-target-unresolved",
  "spread-unresolved",
  "factory-not-found",
  "factory-return-unresolvable",
  "harness-accessor",
  "computed-key",
  /*
   * A receiver the resolver could parse but whose shape it cannot enumerate (a class instance, a call whose
   * return is not a literal). It is reported under this reason rather than a per-callsite sentence so a
   * suspect stays one queryable class instead of N prose strings; the companion suite asserts every reason
   * the guard can emit is declared here, which is what makes an undeclared new class a test failure.
   */
  "opaque-shape",
];

/* ------------------------------------------------------------------ parsing */

function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

/** Strip the type-level wrappers that say nothing about runtime shape (await, as, parens, satisfies). */
function unwrap(expr) {
  let current = expr;
  while (
    current
    && (ts.isAsExpression(current) || ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current)
      || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current) || ts.isAwaitExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function stripEmitted(jsPath) {
  return jsPath.replace(/\.(?:m?js|cjs)$/, "");
}

/** Resolve a relative import specifier to an authored TypeScript module on disk. */
function resolveModule(fromAbs, specifier) {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(fromAbs), specifier);
  const stem = stripEmitted(base);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${stem}.ts`, `${stem}.tsx`, join(base, "index.ts"), join(stem, "index.ts")]) {
    try { if (existsSync(candidate) && statSync(candidate).isFile()) return candidate; } catch { /* unreadable candidate: keep probing */ }
  }
  return undefined;
}

/**
 * A lexical scope frame. Resolution is scope-aware because a file-wide parameter set would lie:
 * `merger-ai.test.ts` declares BOTH `const store = {...}` inside its `makeStore` factory AND a
 * `store` parameter on an unrelated helper, and treating every `store` identifier as that parameter
 * turned provable fixture stores into "opaque" suspects.
 */
class Scope {
  constructor(node, parent) {
    this.node = node;
    this.parent = parent;
    this.vars = new Map();
    this.params = new Map();
  }
}

const FUNCTION_LIKE = (node) => ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
  || ts.isArrowFunction(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)
  || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);

/** Append to a resolution-index bucket, allocating it on first use. */
function pushIndex(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Walk a source file while carrying a synthetic scope chain, so a call site knows which scope its
 * store argument was written in. The frames carry no declarations - only parameter names - and are
 * linked to the visited file's real scopes through the visited node, which `Module.lookup` reads.
 */
function walkScoped(module, visit) {
  const chain = [];
  const rec = (node) => {
    let frame = null;
    if (FUNCTION_LIKE(node)) {
      frame = module.scopes.get(node) ?? null;
      if (frame) chain.push(frame);
    }
    visit(node, chain[chain.length - 1] ?? module.top);
    node.forEachChild((child) => rec(child));
    if (frame) chain.pop();
  };
  rec(module.sf);
}

/** Names a binding pattern introduces, with the source member each reads. */
function boundNames(name) {
  const names = [];
  walk(name, (node) => {
    if (!ts.isBindingElement(node)) return;
    const source = node.propertyName
      ? (ts.isIdentifier(node.propertyName) ? node.propertyName.text : node.propertyName.getText())
      : (ts.isIdentifier(node.name) ? node.name.text : null);
    if (source) names.push({ local: node.name.getText(), source });
  });
  return names;
}

/** One indexed module: imports, scoped value bindings, and function shapes. */
class Module {
  constructor(absPath) {
    this.absPath = absPath;
    this.sf = ts.createSourceFile(absPath, readFileSync(absPath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    this.text = this.sf.getFullText();
    this.imports = new Map();
    this.fns = new Map();
    this.scopes = new Map();
    this.nodeScopes = new Map();
    // Resolution indexes, built once per module so a handoff never re-walks a 10k-line fixture.
    // `assigns`: every `name = expr`; `memberSets`: every `recv.member = expr` keyed by receiver name;
    // `assignCalls`: every `Object.assign(recv, {...})` keyed by its first argument; `calls`/`news`:
    // every call or construction keyed by the callee's plain or member name.
    this.assigns = new Map();
    this.memberSets = new Map();
    this.assignCalls = new Map();
    this.calls = new Map();
    this.news = new Map();
    this.top = null;
    this.#index();
  }

  #index() {
    const sf = this.sf;
    const chain = [];
    const visit = (node) => {
      const pushes = FUNCTION_LIKE(node) || node === sf;
      if (pushes) {
        const scope = new Scope(node, chain[chain.length - 1] ?? null);
        this.scopes.set(node, scope);
        if (!chain.length) this.top = scope;
        const params = ts.isArrowFunction(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
          || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) ? node.parameters : [];
        params.forEach((param, index) => {
          if (ts.isIdentifier(param.name)) scope.params.set(param.name.text, { index });
          else for (const b of boundNames(param.name)) scope.params.set(b.local, { index });
        });
        if (ts.isFunctionDeclaration(node) && node.name && !this.fns.has(node.name.text)) this.fns.set(node.name.text, { kind: "fn", node, scope });
        if (ts.isMethodDeclaration(node) && node.name && !this.fns.has(node.name.getText())) this.fns.set(node.name.getText(), { kind: "fn", node, scope });
        chain.push(scope);
      }

      if (ts.isImportDeclaration(node) && node.importClause && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        const named = node.importClause.namedBindings;
        if (named && ts.isNamedImports(named)) {
          for (const el of named.elements) this.imports.set(el.name.text, { spec, source: (el.propertyName ?? el.name).text });
        } else if (named && ts.isNamespaceImport(named)) {
          this.imports.set(named.name.text, { spec, source: "*", namespace: true });
        }
        if (node.importClause.name) this.imports.set(node.importClause.name.text, { spec, source: "default" });
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
        && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          this.fns.set(el.name.text, { kind: "reexport", spec: node.moduleSpecifier.text, source: (el.propertyName ?? el.name).text });
        }
      } else if (ts.isVariableStatement(node)) {
        const scope = chain[chain.length - 1];
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            if (!scope.vars.has(decl.name.text)) scope.vars.set(decl.name.text, { kind: "expr", expr: decl.initializer, scope });
            continue;
          }
          for (const b of boundNames(decl.name)) {
            if (!scope.vars.has(b.local)) scope.vars.set(b.local, { kind: "bound", source: b.source, expr: decl.initializer, scope });
          }
        }
      } else if (ts.isVariableDeclaration(node) && node.initializer
        && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
        && ts.isIdentifier(node.name) && !this.fns.has(node.name.text)) {
        // The factory's body resolves in the ARROW's own scope, not where the `const` sits — otherwise
        // every local the factory declares (`const store = createMockStore(...)`) is invisible to it.
        this.fns.set(node.name.text, { kind: "fn", node: node.initializer, scope: this.scopes.get(node.initializer) ?? chain[chain.length - 1] });
      }
      const currentScope = chain[chain.length - 1] ?? null;
      void currentScope;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = unwrap(node.left);
        if (ts.isIdentifier(left)) pushIndex(this.assigns, left.text, node);
        else if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(unwrap(left.expression))) pushIndex(this.memberSets, unwrap(left.expression).text, node);
      } else if (ts.isCallExpression(node)) {
        const calleeText = node.expression.getText(this.sf);
        if (calleeText === "Object.assign" || calleeText.endsWith(".assign")) {
          const first = unwrap(node.arguments[0]);
          if (first && ts.isIdentifier(first)) pushIndex(this.assignCalls, first.text, node);
        }
        if (ts.isIdentifier(node.expression)) pushIndex(this.calls, node.expression.text, node);
        else if (ts.isPropertyAccessExpression(node.expression)) pushIndex(this.calls, node.expression.name.text, node);
      } else if (ts.isNewExpression(node)) {
        pushIndex(this.news, node.expression.getText(this.sf), node);
      }
      this.nodeScopes.set(node, chain[chain.length - 1] ?? null);

      node.forEachChild(visit);
      if (pushes) chain.pop();
    };
    visit(sf);
  }

  /** The nearest visible binding or parameter for `name`, walking the scope chain outward. */
  lookup(name, from) {
    for (let scope = from; scope; scope = scope.parent) {
      if (scope.vars.has(name)) return { binding: scope.vars.get(name), scope };
      if (scope.params.has(name)) return { param: scope.params.get(name), scope };
    }
    return null;
  }

  /** The scope a node inside this module was written in. */
  scopeOf(node) {
    return this.nodeScopes.get(node) ?? null;
  }

  /** The name of the function a scope belongs to, so a parameter-fed store can be answered at its callers. */
  functionName(scope) {
    const node = scope?.node;
    if (!node || !FUNCTION_LIKE(node)) return null;
    if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
    if (node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
    if (node.parent && ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
    if (ts.isMethodDeclaration(node) && node.name) return node.name.getText();
    return null;
  }
}
const moduleCache = new Map();
function loadModule(absPath) {
  if (!moduleCache.has(absPath)) moduleCache.set(absPath, new Module(absPath));
  return moduleCache.get(absPath);
}

/* --------------------------------------------------------- provenance model */

const OPAQUE = (detail) => ({ kind: "opaque", reason: detail ?? null });
const REAL = () => ({ kind: "real" });
const UNRESOLVED = (reason, detail) => ({ kind: "unresolved", reason, detail });

/**
 * Resolve a store-producing expression to its provenance.
 * kinds: `real` (a TaskStore instance - immune), `literal` (a static key set), `opaque` (a value a
 * caller supplies, typically a parameter), `unresolved` (fail closed with a named reason).
 */
const TRACE = process.env.SFS_TRACE ? [] : null;
function trace(msg) { if (TRACE) console.error("[sfs]", msg); }
function resolveExpr(module, expr, scope, depth, seen) {
  const node = unwrap(expr);
  const sf = module.sf;
  if (TRACE && depth < 6) trace(`[${depth}] ${relative(module.absPath, module.absPath)} ${(expr.getText(sf)||"").slice(0,50).replace(/\s+/g," ")} -> ${ts.SyntaxKind[node?.kind]}`);
  if (!node || depth > 8) return UNRESOLVED("no-initializer-binding", "<depth>");
  if (ts.isNewExpression(node)) {
    const name = node.expression.getText(sf);
    if (name === "Proxy" || name.endsWith(".Proxy")) {
      // A Proxy answers as its target: the target literal is the fake's declared floor. Method names the
      // `get` trap compares by name are added; a catch-all trap stays an under-approximation, so a fixture
      // that only satisfies a read through `return vi.fn()` reads as missing and gets repaired to say so.
      const args = node.arguments ?? [];
      if (args.length < 1) return UNRESOLVED("proxy-target-unresolved", node.getText(sf).slice(0, 60));
      const target = resolveExpr(module, args[0], scope, depth + 1, seen);
      const trapped = args.length >= 2 ? trapNamedKeys(args[1]) : [];
      if (target.kind === "real") return target;
      if (target.kind !== "literal" && !trapped.length) return UNRESOLVED("proxy-target-unresolved", node.getText(sf).slice(0, 60));
      const base = target.kind === "literal" ? target.keys : [];
      return { kind: "literal", node: target.node ?? args[0], keys: [...new Set([...base, ...trapped])], spreadOpen: false, computedOpen: false, targetUnknown: false, literalNodes: target.literalNodes ?? [args[0]] };
    }
    if (name === "TaskStore" || name.endsWith(".TaskStore")) return REAL();
    return UNRESOLVED("no-initializer-binding", `new ${name}`);
  }
  if (ts.isObjectLiteralExpression(node)) return shapeOfObjectLiteral(module, node, scope, depth, seen);
  if (ts.isCallExpression(node)) return shapeOfCall(module, node, scope, depth, seen);
  if (ts.isIdentifier(node)) return resolveIdentifier(module, node, scope, depth, seen);
  if (ts.isPropertyAccessExpression(node)) {
    // `h.store` and `custom.store` resolve through the base object's own declaration, so a harness that
    // hands back a real TaskStore under a `store` key is answered as real rather than as a bare name.
    // `this.store` stays a named suspect: a class field is not enumerable from the call site.
    const member = resolvePropertyMember(module, node, scope, depth, seen);
    if (member) return member;
    return UNRESOLVED("property-receiver", node.getText(sf));
  }
  if (ts.isElementAccessExpression(node)) return UNRESOLVED("computed-member", node.getText(sf));
  if (node.kind === ts.SyntaxKind.BinaryExpression
    && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    // A defaulted handoff (`options.store ?? sweepStore(live)`) answers with either side's surface.
    return foldShapes([resolveExpr(module, node.left, scope, depth + 1, seen), resolveExpr(module, node.right, scope, depth + 1, seen)]);
  }
  if (node.kind === ts.SyntaxKind.ConditionalExpression) {
    return foldShapes([resolveExpr(module, node.whenTrue, scope, depth + 1, seen), resolveExpr(module, node.whenFalse, scope, depth + 1, seen)]);
  }
  return UNRESOLVED("unresolved-expression-kind", ts.SyntaxKind[node.kind] ?? String(node.kind));
}

/** String literals a Proxy `get` trap names explicitly (`if (property === "getTask") ...`). */
function trapNamedKeys(handlerArg) {
  const handler = unwrap(handlerArg);
  if (!ts.isObjectLiteralExpression(handler)) return [];
  const names = [];
  for (const prop of handler.properties) {
    if (!ts.isMethodDeclaration(prop) || prop.name.getText() !== "get") continue;
    walk(prop.body, (inner) => {
      if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
        const literal = [inner.left, inner.right].map(unwrap).find((side) => ts.isStringLiteral(side));
        if (literal) names.push(literal.text);
      }
    });
  }
  return [...new Set(names)];
}

function shapeOfObjectLiteral(module, node, scope, depth, seen) {
  const keys = [];
  // `spreadOpen`: a spread parameter may carry any key at the call site, so the call's arguments
  // decide. `computedOpen`: a `[key]: value` property could BE the required method and cannot be
  // named, which stays a fail-closed suspect rather than a silent pass.
  let spreadOpen = false;
  let computedOpen = false;
  let targetUnknown = false;
  for (const prop of node.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const inner = resolveExpr(module, prop.expression, scope, depth + 1, seen);
      if (inner.kind === "real") return REAL();
      if (inner.kind === "opaque") { spreadOpen = true; continue; }
      if (inner.kind !== "literal") { targetUnknown = true; continue; }
      keys.push(...inner.keys);
      if (inner.spreadOpen) spreadOpen = true;
      if (inner.computedOpen) computedOpen = true;
      continue;
    }
    if (ts.isComputedPropertyName(prop.name)) { computedOpen = true; continue; }
    keys.push(prop.name.getText(module.sf).replace(/^["']|["']$/g, ""));
  }
  return { kind: "literal", node, keys, spreadOpen, computedOpen, targetUnknown, literalNodes: [node] };
}

function resolveIdentifier(module, ident, scope, depth, seen) {
  const name = ident.text;
  const found = module.lookup(name, scope);
  if (!found) {
    if (module.fns.has(name)) return UNRESOLVED("harness-accessor", `${name} (function reference, not a store value)`);
    const imported = module.imports.get(name);
    if (imported) return UNRESOLVED("param-receiver", `${name} imported from ${imported.spec}`);
    return UNRESOLVED("no-initializer-binding", name);
  }
  if (found.param) {
    // The store arrives as a parameter of an enclosing function. Its shape belongs to that
    // function's callers, so answer it by unioning the arguments at every call site in this file.
    const unioned = unionParameterCallSites(module, found.scope, found.param.index, depth, seen);
    if (unioned) return unioned;
    return OPAQUE(`${name} (parameter of ${module.functionName(found.scope) ?? "an enclosing function"})`);
  }
  const binding = found.binding;
  if (!binding.expr) {
    // `let store; ... beforeEach(() => { store = createMockStore(); })` is how most engine suites
    // build their fixture: a `let` declaration plus an assignment inside a hook. Union every
    // assignment to the name in this file - the same one-case-excuses-the-file rule an open factory
    // shape already follows.
    const assigned = unionAssignments(module, name, depth, seen);
    return assigned ? withMutations(module, name, assigned, found.scope, depth, seen) : UNRESOLVED("no-initializer-binding", name);
  }
  if (binding.kind === "expr") {
    let resolved = resolveExpr(module, binding.expr, binding.scope ?? scope, depth + 1, seen);
    // A harness placeholder (`let store: TaskStore | null = null` assigned later in `beforeAll`) has an
    // unhelpful initializer; its surface is whatever gets assigned to it in the same file.
    if (resolved.kind === "unresolved" || (resolved.kind === "literal" && !resolved.keys.length)) {
      const assigned = unionAssignments(module, name, depth, seen);
      if (assigned) resolved = foldShapes([assigned, resolved]);
    }
    return withMutations(module, name, resolved, binding.scope ?? scope, depth, seen);
  }

  // `const { store } = makeReliabilityFixture(...)`: resolve the FACTORY MEMBER'S VALUE, never the
  // returned object's key list. A harness handing back a real TaskStore under a `store` key is
  // immune, and reading the key list as the store's surface would demand stubs from a real store.
  const inner = resolveExpr(module, binding.expr, binding.scope ?? scope, depth + 1, seen);
  if (inner.kind !== "literal" || !inner.returnExpr) {
    if (inner.kind === "real" || inner.kind === "opaque") return inner;
    return UNRESOLVED("destructured-member-unresolved", `${name} <- ${binding.source}`);
  }
  const member = memberInitializer(inner.returnExpr, binding.source);
  if (!member) return UNRESOLVED("destructured-member-unresolved", `${name} <- ${binding.source}`);
  return resolveExpr(loadModule(inner.ownerPath), member, inner.returnScope, depth + 1, seen);
}

/** Union the store-shaped arguments passed to every call of a parameter-fed helper inside this file. */
function unionParameterCallSites(module, scope, paramIndex, depth, seen) {
  const fnName = module.functionName(scope);
  if (!fnName) return null;
  const calls = [];
  for (const node of module.calls.get(fnName) ?? []) {
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression) && node.expression.text === fnName) calls.push({ node, scope: module.scopeOf(node) ?? module.top });
  }
  // A table-driven helper invoked as `testCase.run(store, vocab)` has no bare call site. Bind those
  // sites only when the receiver provably carries the method, so an unrelated `.run(...)` never speaks
  // for this helper's parameter.
  if (!calls.length) {
    for (const node of module.calls.get(fnName) ?? []) {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) continue;
      const inner = module.scopeOf(node) ?? module.top;
      const receiver = resolveExpr(module, node.expression.expression, inner, depth + 2, seen);
      if (receiver.kind !== "literal" || !receiver.keys.includes(fnName)) continue;
      calls.push({ node, scope: inner });
    }
  }
  if (!calls.length) return null;
  const keys = [];
  let real = false;
  const anchor = [];
  for (const call of calls) {
    const arg = call.node.arguments[paramIndex];
    if (!arg) continue;
    const resolved = resolveExpr(module, arg, call.scope, depth + 1, seen);
    if (resolved.kind === "real") { real = true; break; }
    if (resolved.kind === "literal") { keys.push(...resolved.keys); anchor.push(...(resolved.literalNodes ?? [])); }
  }
  if (real) return REAL();
  if (!keys.length) return null;
  return { kind: "literal", node: anchor[anchor.length - 1], keys, spreadOpen: false, computedOpen: false, targetUnknown: false, literalNodes: anchor };
}

/**
 * Union the mutations that extend a store object after its initializer: `Object.assign(store, {...})`
 * and `store.method = vi.fn()`. This is how the stall/reliability fakes are built
 * (`const emitter = new EventEmitter() as TaskStore & EventEmitter; Object.assign(emitter, {...})`), so
 * without it a provable surface reads as `new EventEmitter` and the guard would demand keys the file
 * already declares. Searched inside the declaring scope only, so a same-named store in an unrelated
 * test cannot lend its keys.
 */
function withMutations(module, name, shape, scope, depth, seen) {
  void depth; void seen;
  const host = scope?.node ?? module.sf;
  const inside = (node) => node === host || isDescendantOf(node, host);
  const keys = [];
  const anchors = [];
  let lastAssignment = null;
  for (const node of module.memberSets.get(name) ?? []) {
    if (!inside(node)) continue;
    const left = unwrap(node.left);
    if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.name)) keys.push(left.name.text);
    lastAssignment = node;
  }
  for (const call of module.assignCalls.get(name) ?? []) {
    if (!inside(call)) continue;
    for (const arg of call.arguments.slice(1)) {
      const literal = unwrap(arg);
      if (!ts.isObjectLiteralExpression(literal)) continue;
      anchors.push(literal);
      for (const prop of literal.properties) {
        if (ts.isSpreadAssignment(prop) || (prop.name && ts.isComputedPropertyName(prop.name))) continue;
        if (prop.name) keys.push(prop.name.getText().replace(/^["']|["']$/g, ""));
      }
    }
  }
  if (!keys.length) return shape;
  if (shape.kind === "real") return shape;
  const base = shape.kind === "literal" ? shape.keys : [];
  const targetUnknown = shape.kind === "literal" ? shape.targetUnknown : true;
  const literalNodes = [...(shape.kind === "literal" ? shape.literalNodes ?? [] : []), ...anchors];
  const mutationAnchor = lastAssignment
    ? { target: name, after: lastAssignment.getEnd(), file: module.absPath }
    : shape.kind === "literal" ? shape.mutationAnchor : undefined;
  return { kind: "literal", node: literalNodes[literalNodes.length - 1] ?? shape.node ?? undefined, mutationAnchor: mutationAnchor ?? (shape.kind === "literal" ? shape.mutationAnchor : undefined), keys: [...base, ...keys], spreadOpen: false, computedOpen: shape.kind === "literal" ? shape.computedOpen : false, targetUnknown,
    returnExpr: shape.returnExpr, ownerPath: shape.ownerPath, returnScope: shape.returnScope,
    literalNodes };
}

function isDescendantOf(node, host) {
  for (let current = node.parent; current; current = current.parent) if (current === host) return true;
  return false;
}

/** Union every `name = <expr>` assignment in the file (hook-assigned fixture stores). */
function unionAssignments(module, name, depth, seen) {
  const rights = [];
  for (const node of module.assigns.get(name) ?? []) rights.push({ node, expr: node.right });
  if (!rights.length) return null;
  const keys = [];
  let spreadOpen = false;
  let computedOpen = false;
  let targetUnknown = false;
  for (const entry of rights) {
    const resolved = resolveExpr(module, entry.expr, module.scopeOf(entry.node) ?? module.top, depth + 1, seen);
    entry.resolved = resolved;
    if (resolved.kind === "real") return REAL();
    if (resolved.kind !== "literal") { targetUnknown = true; continue; }
    keys.push(...resolved.keys);
    spreadOpen = spreadOpen || resolved.spreadOpen;
    computedOpen = computedOpen || resolved.computedOpen;
  }
  if (!keys.length && !targetUnknown) return null;
  const literalNodes = rights.flatMap((r) => r.resolved?.literalNodes ?? []);
  return { kind: "literal", node: literalNodes[literalNodes.length - 1], mutationAnchor: rights.map((r) => r.resolved?.mutationAnchor).find(Boolean), keys, spreadOpen, computedOpen, targetUnknown, literalNodes };
}

/**
 * Resolve every `return` in a block and fold the results: a factory with an early guard return
 * (`if (missing) return null;`) must not be judged by its first statement, and a factory that hands
 * back a real TaskStore on ANY path is immune.
 */
function allReturned(owner, block, scope, depth, seen) {
  const shapes = [];
  walk(block, (node) => {
    if (ts.isReturnStatement(node) && node.expression && isDirectReturnOf(node, block)) {
      shapes.push(resolveExpr(owner, node.expression, scope, depth, seen));
    }
  });
  return foldShapes(shapes);
}

function isDirectReturnOf(stmt, block) {
  // A `return` nested in a deeper function body belongs to that function, not to this one.
  for (let current = stmt.parent; current && current !== block; current = current.parent) {
    if (FUNCTION_LIKE(current)) return false;
  }
  return true;
}

/** Fold alternative resolution paths: real wins, then a key union, else the first named failure. */
function foldShapes(shapes) {
  const usable = shapes.filter((s) => s && (s.kind === "real" || s.kind === "literal"));
  if (!usable.length) return shapes[0] ?? UNRESOLVED("factory-return-unresolvable", "returns nothing statically");
  if (usable.some((s) => s.kind === "real")) return REAL();
  const keys = [];
  let spreadOpen = false;
  let computedOpen = false;
  let targetUnknown = false;
  for (const shape of usable) {
    keys.push(...shape.keys);
    spreadOpen = spreadOpen || shape.spreadOpen;
    computedOpen = computedOpen || shape.computedOpen;
    targetUnknown = targetUnknown || shape.targetUnknown;
  }
  const first = usable[0];
  const literalNodes = usable.flatMap((s) => s.literalNodes ?? []);
  return { kind: "literal", node: first.node, mutationAnchor: usable.map((sh) => sh.mutationAnchor).find(Boolean), keys, spreadOpen, computedOpen, targetUnknown, returnExpr: first.returnExpr, ownerPath: first.ownerPath, returnScope: first.returnScope, literalNodes };
}

function memberInitializer(returnExpr, memberName) {
  if (!ts.isObjectLiteralExpression(returnExpr)) return undefined;
  for (const prop of returnExpr.properties) {
    if (ts.isPropertyAssignment(prop) && prop.name.getText().replace(/^["']|["']$/g, "") === memberName) return prop.initializer;
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === memberName) return prop.name;
    // A harness that exposes the store as a METHOD (`store(): TaskStore { return real }`) is the same
    // shape seen through a call, so hand back the method node and let the caller read its body.
    if (ts.isMethodDeclaration(prop) && prop.name.getText().replace(/^["']|["']$/g, "") === memberName) return prop;
  }
  return undefined;
}

/**
 * Resolve `base.member` where the base is a harness object, so `h.store` / `custom.store` answers
 * through the harness's own declaration (a harness handing back a real TaskStore stays immune).
 */
function resolvePropertyMember(module, node, scope, depth, seen) {
  const memberName = node.name.text;
  const base = unwrap(node.expression);
  if (!base) return null;
  const baseShape = isThisNode(base)
    ? null
    : resolveExpr(module, base, scope, depth + 1, seen);
  if (baseShape?.kind === "real") return baseShape;
  if (isThisNode(base)) return resolveThisMember(module, node, scope, depth + 1, seen);
  if (!baseShape || baseShape.kind !== "literal" || !baseShape.returnExpr) return null;
  const owner = loadModule(baseShape.ownerPath ?? module.absPath);
  const initializer = memberInitializer(baseShape.returnExpr, memberName);
  if (!initializer) return null;
  return resolveExpr(owner, initializer, baseShape.returnScope ?? owner.top, depth + 1, seen);
}

function isThisNode(node) {
  return !!node && node.kind === ts.SyntaxKind.ThisKeyword;
}

/**
 * `this.store` inside a harness class. A class-built fixture is the shape the pipeline-smoke harness
 * uses (a `get store()` over a constructor parameter property), and its store is only knowable from
 * the class's own declaration plus the `new <Class>(...)` sites in the same file.
 */
function resolveThisMember(module, node, scope, depth, seen) {
  const memberName = node.name.text;
  let klass = null;
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isClassDeclaration(current)) { klass = current; break; }
  }
  if (!klass) return UNRESOLVED("property-receiver", node.getText(module.sf));
  for (const member of klass.members) {
    if (!member.name || member.name.getText() !== memberName) continue;
    if (ts.isGetAccessorDeclaration(member) && member.body) {
      return allReturned(module, member.body, module.scopes.get(member) ?? scope, depth + 1, seen);
    }
    if (ts.isPropertyDeclaration(member) && member.initializer) {
      return resolveExpr(module, member.initializer, module.scopes.get(member) ?? scope, depth + 1, seen);
    }
  }
  // An assignment written as `this.store = ...` (constructor or setup method) is the next proof.
  const assigned = [];
  walkScoped(module, (inner, innerScope) => {
    if (!isDescendantOf(inner, klass)) return;
    if (!ts.isBinaryExpression(inner) || inner.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
    const left = unwrap(inner.left);
    if (!ts.isPropertyAccessExpression(left) || !isThisNode(unwrap(left.expression)) || left.name.text !== memberName) return;
    assigned.push({ expr: inner.right, scope: innerScope ?? scope });
  });
  if (assigned.length) {
    return foldShapes(assigned.map((entry) => resolveExpr(module, entry.expr, entry.scope, depth + 1, seen)));
  }
  // A constructor parameter property (`readonly taskStore: TaskStore`) is answered by the file's own
  // `new <Class>(...)` sites, the same rule a parameter-fed helper follows.
  const ctor = klass.members.find((member) => ts.isConstructorDeclaration(member));
  const paramIndex = (ctor?.parameters ?? []).findIndex((param) => param.name.getText() === memberName);
  if (ctor && paramIndex >= 0) {
    const unioned = unionConstructorArg(module, klass, paramIndex, depth, seen);
    if (unioned) return unioned;
  }
  return UNRESOLVED("property-receiver", node.getText(module.sf));
}

/** Union one constructor argument across every `new <Class>(...)` in the file that declares it. */
function unionConstructorArg(module, klass, paramIndex, depth, seen) {
  const className = klass.name?.getText();
  if (!className) return null;
  const args = [];
  for (const node of module.news.get(className) ?? []) {
    const arg = node.arguments?.[paramIndex];
    if (arg) args.push({ arg, scope: module.scopeOf(node) ?? module.top });
  }
  if (!args.length) return null;
  return foldShapes(args.map((entry) => resolveExpr(module, entry.arg, entry.scope, depth + 1, seen)));
}

/** The value a block-bodied function returns statically, resolved in its own scope. */
function firstReturned(owner, block, scope, depth, seen) {
  for (const stmt of block.statements) {
    if (ts.isReturnStatement(stmt) && stmt.expression) return resolveExpr(owner, stmt.expression, scope, depth, seen);
  }
  return UNRESOLVED("factory-return-unresolvable", "returns nothing statically");
}

/** Look a callee up, following an imported namespace or a re-export to the defining module. */
function locateCallee(module, callee) {
  if (ts.isIdentifier(callee)) return { module, name: callee.text };
  if (!ts.isPropertyAccessExpression(callee)) return { error: "harness-accessor", detail: callee.getText(module.sf) };
  const owner = unwrap(callee.expression);
  const text = callee.getText(module.sf);
  if (!ts.isIdentifier(owner)) return { error: "harness-accessor", detail: text };
  const imported = module.imports.get(owner.text);
  if (!imported) return { error: "harness-accessor", detail: text };
  const abs = resolveModule(module.absPath, imported.spec);
  if (!abs) return { error: "harness-accessor", detail: `${text} (unresolvable module ${imported.spec})` };
  return { module: loadModule(abs), name: callee.name.text };
}

/** Resolve a 0-arg method of a local harness object (`h.store()`). */
function resolveMemberCall(module, callee, scope, depth, seen) {
  const base = unwrap(callee.expression);
  if (!base) return null;
  const baseShape = resolveExpr(module, base, scope, depth + 1, seen);
  if (baseShape.kind === "real") return baseShape;
  if (baseShape.kind !== "literal" || !baseShape.returnExpr) return null;
  const owner = loadModule(baseShape.ownerPath ?? module.absPath);
  const initializer = memberInitializer(baseShape.returnExpr, callee.name.text);
  if (!initializer) return null;
  const fn = unwrap(initializer);
  const memberScope = baseShape.returnScope ?? owner.top;
  if (ts.isMethodDeclaration(fn) || ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) {
    const body = fn.body;
    const inner = body && ts.isBlock(body)
      ? allReturned(owner, body, memberScope, depth + 1, seen)
      : resolveExpr(owner, body, memberScope, depth + 1, seen);
    return finishShape(inner, module, null, scope, depth, seen);
  }
  return resolveExpr(owner, initializer, memberScope, depth + 1, seen);
}

function shapeOfCall(module, node, scope, depth, seen) {
  const calleeText = node.expression.getText(module.sf);
  if (calleeText === "Object.assign" || calleeText.endsWith(".assign")) {
    // The TARGET of an Object.assign store fake is an EventEmitter or an empty base, not a source of
    // store methods; only its unknown-ness is recorded, so an unprovable base never fabricates a
    // "missing method" claim and never silently answers one either.
    const keys = [];
    let targetUnknown = false;
    let spreadOpen = false;
    const anchor = [];
    node.arguments.forEach((arg, index) => {
      const inner = resolveExpr(module, arg, scope, depth + 1, seen);
      if (index > 0 && inner.kind === "literal") anchor.push(...(inner.literalNodes ?? []));
      if (inner.kind === "real") return;
      if (inner.kind === "literal") { keys.push(...inner.keys); spreadOpen = spreadOpen || inner.spreadOpen; return; }
      if (inner.kind === "opaque") { if (index === 0) targetUnknown = true; else spreadOpen = true; return; }
      if (index === 0) targetUnknown = true;
    });
    if (keys.length) return { kind: "literal", node: anchor[anchor.length - 1], keys, spreadOpen, computedOpen: false, targetUnknown, literalNodes: anchor };
    return UNRESOLVED("object-assign-target-unresolved", calleeText);
  }
  const located = locateCallee(module, node.expression);
  if (located.error) {
    // `h.store()`: a method of a local harness object. Resolve the member's own value rather than
    // reporting the whole harness as an accessor the guard cannot read.
    const member = ts.isPropertyAccessExpression(node.expression)
      ? resolveMemberCall(module, node.expression, scope, depth, seen)
      : null;
    if (member) return member;
    return UNRESOLVED(located.error, located.detail);
  }
  let fn = located.module.fns.get(located.name);
  // An imported factory (`import { createMockStore } from "./merger-test-helpers.js"`) is the whole
  // point of the shared-factory repair order, so follow the import to its defining module instead of
  // reporting `factory-not-found` for the suite's most load-bearing shape.
  if (!fn) {
    const imported = located.module.imports.get(located.name);
    const abs = imported ? resolveModule(located.module.absPath, imported.spec) : undefined;
    const importedModule = abs ? loadModule(abs) : undefined;
    fn = importedModule?.fns.get(imported.source);
    if (fn && fn.kind === "reexport") {
      const reAbs = resolveModule(importedModule.absPath, fn.spec);
      const reModule = reAbs ? loadModule(reAbs) : undefined;
      fn = reModule?.fns.get(fn.source);
      if (fn && fn.kind === "fn") return shapeOfFunction(reModule, fn.node, fn.scope, fn.source, depth, seen, module, node, scope);
      return UNRESOLVED("factory-not-found", calleeText);
    }
    if (fn && importedModule) return shapeOfFunction(importedModule, fn.node, fn.scope, located.name, depth, seen, module, node, scope);
  }
  if (!fn) return UNRESOLVED("factory-not-found", calleeText);
  if (fn.kind === "reexport") {
    const abs = resolveModule(located.module.absPath, fn.spec);
    const inner = abs ? loadModule(abs) : undefined;
    const innerFn = inner?.fns.get(fn.source);
    if (!innerFn || innerFn.kind !== "fn") return UNRESOLVED("factory-not-found", calleeText);
    return shapeOfFunction(inner, innerFn.node, innerFn.scope, fn.source, depth, seen, module, node, scope);
  }
  return shapeOfFunction(located.module, fn.node, fn.scope, located.name, depth, seen, module, node, scope);
}

function shapeOfFunction(owner, fnNode, fnScopeOuter, fnName, depth, seen, callSiteModule, callNode, callSiteScope) {
  // A factory's body resolves in the FUNCTION's own scope (its locals live there), not wherever the
  // `const setup = (...) => {...}` binding happened to sit.
  const fnScope = owner.scopes.get(fnNode) ?? fnScopeOuter;
  const key = `${owner.absPath}#${fnName}`;
  if (seen.has(key)) return UNRESOLVED("factory-return-unresolvable", "recursive factory");
  seen.add(key);
  // A factory that constructs a TaskStore inside its own body returns a real store: the reliability
  // helpers build `new TaskStore(...)` and hand it back destructured. Module-wide text is NOT
  // consulted - one file may hold both a real harness and hand-written fakes.
  if (fnNode.getFullText().includes("new TaskStore(")) return REAL();
  const body = fnNode.body;
  if (!body) return UNRESOLVED("factory-return-unresolvable", `${fnName} has no body`);
  if (!ts.isBlock(body)) {
    const shape = resolveExpr(owner, body, fnScope ?? owner.top, depth + 1, seen);
    // An expression-bodied helper (`const setup = (t) => ({ store, manager })`) still has a scope and a
    // home file, and a destructured member must be resolved THERE, not in the caller's scope.
    if (shape.kind === "literal") { shape.returnExpr = unwrap(body); shape.ownerPath = owner.absPath; shape.returnScope = fnScope ?? owner.top; }
    return finishShape(shape, callSiteModule ?? owner, callNode, callSiteScope ?? owner.top, depth, seen);
  }
  let returned = null;
  for (const stmt of body.statements) {
    if (ts.isReturnStatement(stmt) && stmt.expression && isDirectReturnOf(stmt, body)) { returned = stmt; break; }
  }
  if (!returned) return UNRESOLVED("factory-return-unresolvable", `${fnName} returns nothing statically`);
  const shape = allReturned(owner, body, fnScope ?? owner.top, depth + 1, seen);
  if (shape.kind === "literal") { shape.returnExpr = unwrap(returned.expression); shape.ownerPath = owner.absPath; shape.returnScope = fnScope ?? owner.top; }
  return finishShape(shape, callSiteModule ?? owner, callNode, callSiteScope ?? owner.top, depth, seen);
}

/** A factory whose shape spreads a parameter is answered at the call site: union argument keys in. */
function finishShape(shape, callSiteModule, callNode, callSiteScope, depth, seen) {
  if (!shape || shape.kind !== "literal" || !shape.spreadOpen || !callNode) return shape;
  const keys = [...shape.keys];
  for (const arg of callNode.arguments) {
    const resolved = resolveExpr(callSiteModule, arg, callSiteScope, depth + 1, seen);
    if (resolved.kind === "real") return REAL();
    if (resolved.kind === "literal") keys.push(...resolved.keys);
  }
  return { ...shape, keys, spreadOpen: false };
}

/* ------------------------------------------------------------ seam census */

/** Every distinct store-receiver method name called inside a named function of a production module. */
export function storeCallsInFunction(root, relFile, fnName) {
  const abs = join(root, relFile);
  if (!existsSync(abs)) return { error: `missing ${relFile}` };
  const mod = loadModule(abs);
  const fn = mod.fns.get(fnName);
  if (!fn || fn.kind !== "fn") return { error: `function ${fnName} not found in ${relFile}` };
  const found = new Set();
  const guarded = new Set();
  const unguarded = new Set();
  walk(fn.node, (node) => {
    /*
     * FNXC:MergeFixtureStoreSurface 2026-11-28-15:25 (RUFU-919):
     * A read the CONSUMER tolerates missing cannot be load-bearing. `store.getX?.()` and a
     * `typeof store.getX === "function"` presence test both mean a fixture without the member keeps
     * running, so requiring a stub for it would be the dead surface RUFU-686 refused. The rule is closed
     * and per-name: a name is unguarded here if ANY call to it inside this function carries no optional
     * token and no typeof presence test sits over it - one surviving unguarded call keeps the seam live.
     */
    if (ts.isTypeOfExpression(node) && ts.isPropertyAccessExpression(node.expression) && isStoreReceiver(node.expression.expression.getText(mod.sf))) {
      guarded.add(node.expression.name.text);
      return;
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const receiver = node.expression.expression.getText(mod.sf);
    if (!isStoreReceiver(receiver)) return;
    const name = node.expression.name.text;
    found.add(name);
    const optional = Boolean(node.questionDotToken) || Boolean(node.expression.questionDotToken);
    if (optional) guarded.add(name);
    else unguarded.add(name);
  });
  for (const name of guarded) unguarded.delete(name);
  return { fnName, relFile, methods: [...found].sort(), unguarded: [...unguarded].sort() };
}

/** Does this receiver text name the store (`store`, `x.store`, `h.store()`)? */
function isStoreReceiver(text) {
  return text === "store" || /\.store$/.test(text) || /\bstore\(\)$/.test(text);
}

/** Contract 4a: each load-bearing entry's call must still exist; contract 4b: no unclassified read. */
/** One AST pass over every pinned seam, shared by the seam gate and the liveness derivation. */
const seamCache = new Map();
function scanSeams(root) {
  // Three callers ask the same question per run (gate, liveness, dormancy); the key records the seam files'
  // own size+mtime so a caller that edits a production file and re-runs over the SAME root gets a fresh answer
  // instead of the memoised one. Without the bound the guard costs three parse passes (~600 ms each).
  const seamFiles = [...new Set(Object.values(LOAD_BEARING).flat().map((e) => join(root, e.file)))];
  const stamp = seamFiles.map((f) => { try { const s = statSync(f); return `${f}:${s.size}:${s.mtimeMs}`; } catch { return `${f}:absent`; } }).join("|");
  const hit = seamCache.get(root);
  if (hit && hit.stamp === stamp) return hit.value;
  const rows = [];
  const errors = [];
  for (const [method, entries] of Object.entries(LOAD_BEARING)) {
    for (const entry of entries) {
      const scan = storeCallsInFunction(root, entry.file, entry.fn);
      if (scan.error) { errors.push(`${entry.file}#${entry.fn}: ${scan.error}`); continue; }
      rows.push({ method, consumer: entry.consumer, file: entry.file, fn: entry.fn, methods: scan.methods, unguarded: scan.unguarded });
    }
  }
  const value = { rows, errors };
  seamCache.set(root, { stamp, value });
  return value;
}

/**
 * Which pinned reads production still performs UNGUARDED, per consumer.
 *
 * FNXC:MergeFixtureStoreSurface 2026-11-28-15:35 (RUFU-919):
 * This is what keeps the required set from outliving the read. A call behind `store.getX?.()` or a
 * `typeof store.getX` presence test cannot kill a fixture that omits the member, so requiring the stub
 * would demand exactly the dead surface RUFU-686 refused - and because the state is re-derived from the
 * AST every run, removing the guard in production brings the requirement back with no edit here.
 */
export function liveReadsByConsumer(root) {
  const { rows } = scanSeams(root);
  const live = { merge: new Set(), "self-healing": new Set() };
  for (const [method, entries] of Object.entries(LOAD_BEARING)) {
    for (const entry of entries) live[entry.consumer]?.add(method);
  }
  // Drop a read only on positive proof of guarding at EVERY seam that consumer pins. A seam that could not
  // be read at all (file moved, function renamed) stays required: a guard that turns "I could not read
  // production" into "nothing is owed" fails open on exactly the tree that is already broken.
  for (const [method, entries] of Object.entries(LOAD_BEARING)) {
    for (const consumer of new Set(entries.map((e) => e.consumer))) {
      if (!live[consumer]?.has(method)) continue;
      const seams = entries.filter((e) => e.consumer === consumer).map((e) => rows.find((r) => r.method === method && r.file === e.file && r.fn === e.fn));
      if (seams.some((r) => !r)) continue;
      if (seams.every((r) => r.methods.includes(method) && !r.unguarded.includes(method))) live[consumer].delete(method);
    }
  }
  return live;
}

/** Pinned seams that exist in production but are currently guarded, so no fixture owes them. */
export function dormantReads(root) {
  const out = [];
  for (const row of scanSeams(root).rows) {
    if (row.methods.includes(row.method) && !row.unguarded.includes(row.method)) {
      out.push({ method: row.method, consumer: row.consumer, seam: `${row.file}#${row.fn}` });
    }
  }
  return out;
}

/** Contract 4a: each load-bearing entry's call must still exist; contract 4b: no unclassified read. */
export function verifyLoadBearingEntries(root) {
  const { rows, errors } = scanSeams(root);
  const failures = [...errors];
  const scanned = new Set(rows.map((r) => `${r.file}#${r.fn}`));
  const seen = new Set(rows.filter((r) => r.methods.includes(r.method)).map((r) => `${r.method}|${r.file}#${r.fn}`));
  for (const [method, entries] of Object.entries(LOAD_BEARING)) {
    for (const entry of entries) {
      if (!scanned.has(`${entry.file}#${entry.fn}`)) continue; // already named by the error above
      if (!seen.has(`${method}|${entry.file}#${entry.fn}`)) {
        failures.push(`${entry.file}#${entry.fn} no longer calls .${method}() - the load-bearing entry is dead: remove it or name where the read moved`);
      }
    }
  }
  const seams = new Map(rows.map((r) => [`${r.file}#${r.fn}`, { file: r.file, fn: r.fn, methods: r.methods }]));
  for (const seam of seams.values()) {
    for (const method of seam.methods) {
      if (!LOAD_BEARING[method] && !NON_LOAD_BEARING[method]) {
        failures.push(`${seam.file}#${seam.fn} performs store.${method}() which is neither load-bearing nor classified non-load-bearing - classify it: a new production read must be a conscious decision`);
      }
    }
  }
  return failures;
}

/* ----------------------------------------------------------- census / check */

/** Enumerate `.ts` files under a `__tests__` directory that mention an entry-point name. */
export function candidateFiles(root) {
  const out = [];
  const names = ENTRY_POINTS.map((e) => e.callee);
  const stack = [join(root, SCAN_ROOT)];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) { stack.push(abs); continue; }
      if (!ent.name.endsWith(".ts") || ent.name.endsWith(".d.ts")) continue;
      if (!relative(root, abs).split(sep).includes(FIXTURE_DIR_NAME)) continue;
      let text = "";
      try { text = readFileSync(abs, "utf8"); } catch { continue; }
      if (names.some((n) => text.includes(n))) out.push(abs);
    }
  }
  return out.sort();
}

/** Handoffs in one parsed file: {line, consumer, callee, arg}. Strings are not call sites. */
export function enumerateHandoffs(module) {
  const out = [];
  const text = module.text;
  if (!ENTRY_POINTS.some((e) => text.includes(e.callee))) return out;
  walkScoped(module, (node, scope) => {
    const isNew = ts.isNewExpression(node);
    if (!isNew && !ts.isCallExpression(node)) return;
    const calleeName = ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : ts.isIdentifier(node.expression) ? node.expression.text : null;
    const entry = ENTRY_POINTS.find((e) => e.callee === calleeName && (e.kind === "new" ? isNew : !isNew));
    if (!entry) return;
    const arg = node.arguments[entry.arg];
    if (!arg) return;
    out.push({
      line: module.sf.getLineAndCharacterOfPosition(node.getStart(module.sf)).line + 1,
      consumer: entry.consumer,
      callee: calleeName,
      arg,
      scope,
    });
  });
  return out;
}

/**
 * Does this file actually invoke the sweep that builds the epoch-guarded selection cache?
 *
 * FNXC:MergeFixtureStoreSurface 2026-11-28-13:42 (RUFU-919):
 * This is an AST reachability probe, deliberately NOT a text search. A first draft asked whether the
 * file's text contained the sweep name, and a comment then decided the required set: the RUFU-919
 * repair pass wrote an explanatory note naming `reconcilePlanningAdmissionStalls` above an epoch stub,
 * and every OTHER store literal in that same file inherited `workflowSelectionEpoch` as a requirement
 * from prose beside an unrelated harness. Prose that explains a fixture cannot be allowed to widen what
 * the fixture owes, so only a call expression (`manager.reconcilePlanningAdmissionStalls()`) counts.
 */
export function callsSweep(module, sweepName) {
  let found = false;
  walk(module.sf, (node) => {
    if (found) return;
    if (ts.isPropertyAccessExpression(node) && node.name.text === sweepName) found = true;
  });
  return found;
}

/** The reads a consumer performs; `workflowSelectionEpoch` binds to the one sweep that reaches it. */
export function requiredReadsFor(consumer, reachesSelectionSweep, liveReads) {
  // `liveReads` is the consumer's live set from `liveReadsByConsumer()`; omitted means "every pinned read",
  // which is what a unit of the binding asks for. A read production guarded away is never required.
  const live = (m) => !liveReads || liveReads.has(m);
  if (consumer === "merge") return ["getStaleReviewCallbackWaiverReceipts", "getProjectId"].filter(live);
  if (consumer !== "self-healing") return live("workflowDefinitionEpoch") ? ["workflowDefinitionEpoch"] : [];
  return reachesSelectionSweep
    ? ["workflowDefinitionEpoch", "workflowSelectionEpoch"].filter(live)
    : ["workflowDefinitionEpoch"].filter(live);
}

export function exempt(file, method) {
  return EXEMPTIONS.find((e) => e.file === file && e.method === method);
}

/** Where a repairer must add the missing read: the resolved store literal's own closing position. */
function patchSite(provenance) {
  const anchor = provenance?.mutationAnchor ?? null;
  if (anchor && !provenance.node) return { file: anchor.file, end: anchor.after, assign: anchor.target };
  const node = provenance?.node ?? null;
  if (!node) return null;
  const file = node.getSourceFile()?.fileName ?? null;
  if (!file) return null;
  return { file, end: node.getEnd(), start: node.getStart() };
}

/** The whole check over a root: census rows, violations, unused exemptions, and seam findings. */
export function runSurfaceCheck({ root = process.env[ROOT_OVERRIDE_ENV] || DEFAULT_ROOT } = {}) {
  const files = candidateFiles(root);
  const violations = [];
  const census = [];
  const usedExemptions = new Set();
  // Required sets follow production's CURRENT unguarded reads, re-derived per run (contract 4a's live half).
  const liveReads = liveReadsByConsumer(root);
  for (const abs of files) {
    const rel = relative(root, abs).split(sep).join("/");
    const text = readFileSync(abs, "utf8");
    const mod = loadModule(abs);
    // One AST walk per file, not per handoff: the probe is a property of the file, and re-walking the
    // whole source for each of ~1300 handoffs cost more than every resolver arm combined.
    const reachesSelectionSweep = callsSweep(mod, SELECTION_EPOCH_SWEEP);
    for (const handoff of enumerateHandoffs(mod)) {
      const provenance = resolveExpr(mod, handoff.arg, handoff.scope ?? mod.top, 0, new Set());
      const required = requiredReadsFor(handoff.consumer, reachesSelectionSweep, liveReads[handoff.consumer]);
      const row = {
        file: rel,
        line: handoff.line,
        consumer: handoff.consumer,
        callee: handoff.callee,
        expr: handoff.arg.getText(mod.sf).slice(0, 70).replace(/\s+/g, " "),
        provenance: provenance.kind,
        reason: provenance.reason ?? null,
        answers: [],
        missing: [],
      };
      if (provenance.kind === "real") { row.answers = [...required]; census.push(row); continue; }
      const unknown = provenance.kind === "opaque" ? "opaque-shape" : provenance.reason;
      if (provenance.kind === "unresolved" || provenance.kind === "opaque") {
        row.provenance = provenance.kind === "opaque" ? "opaque" : "unresolved";
        const pending = required.filter((m) => !exempt(rel, m));
        for (const m of required) if (exempt(rel, m)) usedExemptions.add(`${rel}#${m}`);
        if (pending.length) {
          violations.push({ file: rel, line: handoff.line, consumer: handoff.consumer, callee: handoff.callee, method: pending[0], suspect: true, reason: unknown, candidates: pending });
        }
        row.missing = pending;
        census.push(row);
        continue;
      }
      row.answers = required.filter((m) => provenance.keys.includes(m));
      for (const method of required) {
        if (provenance.keys.includes(method)) continue;
        if (provenance.computedOpen) {
          violations.push({ file: rel, line: handoff.line, consumer: handoff.consumer, callee: handoff.callee, method, suspect: true, reason: "computed-key", candidates: [method] });
          row.missing.push(method);
          continue;
        }
        const waiver = exempt(rel, method);
        if (waiver) { usedExemptions.add(`${rel}#${method}`); continue; }
        violations.push({ file: rel, line: handoff.line, consumer: handoff.consumer, callee: handoff.callee, method, suspect: false, patch: patchSite(provenance) });
        row.missing.push(method);
      }
      census.push(row);
    }
  }
  const unusedExemptions = EXEMPTIONS.filter((e) => !usedExemptions.has(`${e.file}#${e.method}`));
  return { files, census, violations, unusedExemptions, seamFailures: verifyLoadBearingEntries(root), dormant: dormantReads(root), root };
}

/* -------------------------------------------------------------- reporting */

/*
FNXC:MergeFixtureStoreSurface 2026-11-28-14:55 (RUFU-919):
The failure line is the deliverable, not a log line: `file:line -> <consumer> requires <method>` is the
shape the spec fixes because a repairer must be able to act from the message alone - the file, the handoff
line, the entry point to grep, and the one method to add. The consumer slot carries the callee (the grep
target) plus the bound role in parentheses, because `SelfHealingManager` names the call site while
`self-healing` names the required set, and a reader who sees only one of the two has to open the source.
Suspects keep the same prefix so a single grep over the output catches both classes, then say what could
not be proven rather than silently passing an unproven handoff.
*/
export function formatViolation(v) {
  const who = `${v.callee} (${v.consumer})`;
  return v.suspect
    ? `${v.file}:${v.line} -> ${who} requires ${v.candidates.join(" / ")}, but the store's provenance is ${v.reason}: the guard cannot prove it answers the read`
    : `${v.file}:${v.line} -> ${who} requires ${v.method}`;
}

/*
FNXC:MergeFixtureStoreSurface 2026-11-28-15:20 (RUFU-919):
An unused exemption is a claim about the tree the list SHIPS with, so it is only answerable against that
 tree. `EXEMPTIONS` names real fixture files; over a synthetic root (the ROOT_OVERRIDE_ENV probe the
companion suite drives) none of those files exists, so every entry would report as unused and one
 unrelated exemption would decide the exit code of a probe measuring something else. Same reason the
 seam check takes a root: a finding must be scoped to what was actually read.
*/
export function formatViolations(result) {
  const lines = [];
  for (const v of result.violations) {
    lines.push(formatViolation(v));
  }
  if (result.root === DEFAULT_ROOT) {
    for (const e of result.unusedExemptions) lines.push(`${e.file} - the exemption for ${e.method} is unused: delete it, this list may only shrink`);
  }
  for (const failure of result.seamFailures) lines.push(`production seam: ${failure}`);
  return lines;
}

export const REPAIR_ORDER = [
  "Repair order (docs/testing.md): shared factory first (merger-test-helpers.ts createMockStore,",
  "_self-healing-store-fake.ts), then the file's own store factory, then the inline literal.",
  "Each stub returns the honest neutral value the already-repaired fixtures use:",
  "  getStaleReviewCallbackWaiverReceipts -> vi.fn().mockResolvedValue([])",
  "  getProjectId -> the project id the fixture already assumes",
  "  workflowDefinitionEpoch -> () => 0 (the test never syncs a workflow definition mid-pass)",
  "Or add a proof-bearing EXEMPTIONS entry naming the guard that prevents the read and the test that proves it.",
];

function printCensus(result) {
  const tally = new Map();
  for (const row of result.census) {
    const label = `${row.provenance}${row.reason ? `(${row.reason})` : ""}`;
    tally.set(label, (tally.get(label) ?? 0) + 1);
  }
  for (const row of result.census) {
    const state = row.provenance === "real" ? "real-store (immune)" : row.missing.length ? `MISSING ${row.missing.join(",")}` : "answers required set";
    console.log(`${row.file}:${row.line}\t${row.consumer}\t${row.provenance}${row.reason ? `(${row.reason})` : ""}\t${state}\t[${row.expr}]`);
  }
  console.log(`\nfiles scanned: ${result.files.length}; handoffs: ${result.census.length}`);
  console.log(`provenance tally: ${[...tally].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  for (const d of result.dormant ?? []) {
    console.log(`dormant seam: ${d.method} (${d.consumer}) is only reached through a guard at ${d.seam}, so no fixture owes it`);
  }
}

export function main(argv = process.argv.slice(2)) {
  const report = argv.includes("--report");
  const started = Date.now();
  const result = runSurfaceCheck();
  if (argv.includes("--patch-plan")) {
    // Machine-readable repair plan: one line per (store literal, missing read), pointing at the exact
    // literal the resolver proved, so a repairer inserts the read where it belongs instead of guessing.
    const plan = new Map();
    for (const v of result.violations) {
      if (v.suspect || !v.patch) continue;
      const key = `${v.patch.file}\t${v.patch.end}\t${v.patch.assign ?? ""}`;
      plan.set(key, [...(plan.get(key) ?? []), v.method]);
    }
    for (const [key, methods] of plan) console.log(`${key}\t${[...new Set(methods)].join(",")}`);
    return 0;
  }
  if (report) {
    printCensus(result);
    for (const line of formatViolations(result)) console.error(line);
    console.error(`\nreport mode: ${result.violations.length} violation(s), ${result.seamFailures.length} seam finding(s) (${Date.now() - started} ms)`);
    return 0;
  }
  const lines = formatViolations(result);
  if (lines.length) {
    for (const line of lines) console.error(line);
    console.error(`\n${lines.length} finding(s). A fixture store that does not answer a read production performs makes the merge or`);
    console.error("sweep die quietly instead of asserting, which is how this class reached main three times (RUFU-540, FN-9475, RUFU-686).");
    for (const line of REPAIR_ORDER) console.error(line);
    return 1;
  }
  console.error(`[check-merge-fixture-store-surface] ok (${result.files.length} fixture files, ${result.census.length} store handoffs, 0 findings in ${Date.now() - started}ms)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}

export const __internals = { loadModule, resolveExpr, enumerateHandoffs, walkScoped, requiredReadsFor, callsSweep };
