/*
FNXC:DashboardBrowserSafeCore 2026-11-25-00:04 (RUFU-943):
THE INVARIANT WIDENS FROM "NO NODE BUILTIN IMPORTS" TO "NO `process` ACCESS DURING MODULE EVALUATION".

The import-edge rule below cannot see the class of defect that actually shipped twice: `process` is not an
import, it is a global, so a module body that reads `process.env.X` while it is being evaluated produces a
bare `ReferenceError: process is not defined` in the browser (vite dev serves untransformed source over
`@fs`, which defines no `process` global) while lint, typecheck, build and every non-browser lane stay green.
Receipt: the `FNXC:DashboardBrowserSafeCore 2026-11-09-10:42 (RUFU-492)` note in
`workflows/workflow-ir-resolver.ts` records that EVERY dashboard-browser-touch fixture died at page load.

Three rules this file now encodes, each with a live fixture in `findEvaluationTimeProcessAccess`:
1. Only an access the engine performs WHILE EVALUATING the module body is a violation. An access behind a
   call is not: a browser that never makes the call never throws. That deliberately declines to flag
   `process/logger.ts`'s `isDebugEnabled()` reading `process.env.FUSION_DEBUG` and
   `process/log-severity-markers.ts`'s `shouldEmitLogLevelMarkers()` reading
   `FUSION_LOG_SEVERITY_MARKERS` — both are function-body reads, and flagging them would disable every
   Node lane for a shape that cannot fail at load. Both modules are browser-reachable all the same, so
   both reads now carry the accepted guard (RUFU-943 Step 3): a call from a dashboard page resolves the
   documented off state instead of throwing.
   The same reading declines a DEFAULT PARAMETER (`= process.env`, the shape at
   `postgres/board-feed.ts:205`), which JavaScript evaluates at call time, not at definition time.
2. A module-scope call to a function declared IN THE SAME FILE is evaluation-time. Without this hop the
   guard misses the exact measured site: `task-store/serialization.ts:64` runs
   `let jsonbReadPassthrough = readJsonbReadPassthrough();` at module scope and the bare read sits three
   lines inside the callee. The hop is followed transitively with a visited set, and IIFEs count.
3. Accepted forms are a CLOSED LIST, not a regex soup: `typeof process` as the operand of `typeof`; a
   reference inside the true-branch of a conditional whose condition tests `typeof process` (the repo's
   shipped shape `typeof process !== "undefined" ? process.env?.X : undefined`, see
   `types/agents/agents.ts:529` and `workflows/workflow-ir-resolver.ts:340`); and `globalThis.process?.`
   with optional chaining. A reference shadowed by a local binding is not the global and is skipped.

Classification is AST-based (`ts.createSourceFile`, no `Program`, no type resolution) rather than
comment-masked text: a mention of the word `process` in a comment or a string literal produces no
identifier node at all, so the masking that `scripts/check-no-node-only-core-imports-in-dashboard.mjs`
needs for its regex is unnecessary here, and the `comment mention` / `string literal` fixtures are what
prove that claim instead of asserting it. HONEST RESIDUAL: a top-level call into a function declared in
ANOTHER file is out of reach of a same-file resolver, so an unguarded cross-file eager read still passes.

Measured on this card's tip: the walk from `types.ts` alone reaches 70 modules, and from the widened
browser-entry seed set (the catalogue in `scripts/lib/dashboard-browser-safe-core-modules.json` plus the
bridge below) it reaches 125-126. `task-store/serialization.ts` and `postgres/embedded-lifecycle.ts` are
OUTSIDE that set — the former because reaching it would require a runtime edge to a module that imports
`node:crypto`, which the import rule above already refuses — so neither is reported here.
*/

import ts from "typescript";
import vm from "node:vm";

/*
FNXC:TaskLogProjections 2026-10-10-20:58 (RUFU-615):
THE CORE TYPES ENTRY MUST STAY A BROWSER LEAF.

The dashboard's browser bundle aliases `@fusion/core` to `packages/core/src/types.ts` precisely so Node
builtins cannot be dragged into the client (`packages/dashboard/vite.config.ts` says so, and
`tasks/in-review-stall.ts`'s header repeats it). RUFU-615 broke exactly that with one well-meaning line:
the write-time projection module needed the `[timing]` sum rule, which lived in
`task-store/serialization.ts`, which imports `node:crypto`. One hop, and `types.ts` reached a Node
builtin through `settings-schema -> in-review-stall -> task-log-projections -> serialization`.

Nothing in `pnpm test` noticed. The failure surfaced only as a `vite build` error —
`"createHash" is not exported by "__vite-browser-external"` — which is the CI build step, i.e. minutes
to hours after the change rather than at the commit. This test moves that feedback to the unit lane:
it walks the value-import graph from the entry that ships to the browser and refuses any reachable
module that imports a Node builtin.

The walk follows RUNTIME edges only: a `import type` / `export type` specifier emits nothing, so the
bundler cannot follow it either, and the graph does already reach Node-tainted modules through
type-only re-export barrels (`config/mcp-config.ts -> plugins/plugin-types.ts -> store.ts`), which a
client never value-imports. Today the runtime graph is 49 modules with zero offenders (RUFU-615's own
measurement; re-measured 2026-11-25 by RUFU-943 at 70 modules, still zero offenders), so the ratchet is
tight rather than aspirational.
*/

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CORE_SRC = fileURLToPath(new URL("../", import.meta.url));
const ENTRY = resolve(CORE_SRC, "types.ts");

/** Import specifiers that cannot exist in a browser bundle. Bare `fs`/`path` are the legacy spellings. */
const NODE_ONLY = /^node:/;
const NODE_LEGACY = new Set(["fs", "path", "crypto", "os", "child_process", "net", "http", "https", "util", "url", "worker_threads", "stream", "events", "sqlite3", "better-sqlite3", "pg"]);

interface Edge {
  specifier: string;
  resolved: string | null;
}

/**
 * Every import or barrel re-export that emits a RUNTIME edge. `types.ts` is a barrel, so scanning only
 * `import` statements would walk to it and stop — exactly how a guard like this looks green while
 * proving nothing. Edges whose whole clause is type-only are dropped, for the reason in the header.
 */
function importEdges(file: string): Edge[] {
  const src = readFileSync(file, "utf8");
  const edges: Edge[] = [];
  for (const match of src.matchAll(/(?:^|\n)\s*(import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g)) {
    const [, keyword, typeKeyword, rawClause, specifier] = match;
    if (keyword === undefined || specifier === undefined) continue;
    if (typeKeyword !== undefined) continue;
    const clause = rawClause?.trim() ?? "";
    const named = clause.match(/^\{([\s\S]*)\}$/);
    if (named) {
      const parts = named[1]!.split(",").map((part) => part.trim()).filter(Boolean);
      if (parts.length === 0) continue;
      if (parts.every((part) => part.startsWith("type "))) continue;
    }
    if (/^type\s/.test(clause)) continue;
    edges.push({ specifier, resolved: resolveRelative(file, specifier) });
  }
  return edges;
}

function resolveRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  // Core source spells its own imports with `.js` extensions that do not exist on disk; TypeScript and
  // Vite both rewrite them to `.ts`, so the walk has to make the same substitution or it walks nothing.
  const base = resolve(dirname(fromFile), specifier.replace(/\.js$/, ""));
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts")]) {
    if (existsSync(candidate) && candidate.endsWith(".ts")) return candidate;
  }
  return null;
}

/*
FNXC:DashboardBrowserSafeCore 2026-11-25-00:04 (RUFU-943):
Hoisted from inside the leaf-module case so the browser-reachable walk and the `process`-global scan can
share ONE seed list instead of maintaining two lists that drift. The assertions it feeds are unchanged.
*/
const BROWSER_SAFE_LEAVES = [
  "tasks/log-timing.ts",
  "task-store/task-log-projections.ts",
  "tasks/in-review-stall.ts",
  "tasks/in-review-stalled.ts",
  "tasks/stalled-review-detector.ts",
];

/* ============================== evaluation-time `process` detector ============================== */

/** One access to the `process` global that the engine performs while the module body is being evaluated. */
export interface EvaluationProcessAccess {
  /** Module the access lives in — a repo-relative path for a real file, the fixture's own label otherwise. */
  readonly module: string;
  /** 1-based line of the offending `process` reference. */
  readonly line: number;
  /** How module evaluation reaches the access. */
  readonly shape: "module-scope" | "same-file-call" | "iife" | "static-block";
  /** The offending source line, trimmed, so a failure message is readable without opening the file. */
  readonly snippet: string;
}

type EvaluationShape = EvaluationProcessAccess["shape"];

const FUNCTION_LIKE_KINDS: readonly number[] = [
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
];

const isFunctionLike = (node: ts.Node): boolean => FUNCTION_LIKE_KINDS.includes(node.kind);

/** A `static { … }` block runs while the class declaration is evaluated, i.e. at module evaluation. */
const isStaticBlock = (node: ts.Node): boolean => node.kind === ts.SyntaxKind.ClassStaticBlockDeclaration;

const hasStaticModifier = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node)
    ? (ts.getModifiers(node as ts.HasModifiers) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
    : false;

/**
 * Names a container binds, used to tell the global `process` from a local shadow (a parameter or a
 * same-container binding named `process`). This is deliberately one level deep: a shadow declared inside
 * a nested block would be missed, and core declares no such binding today.
 */
function boundNames(container: ts.Node): Set<string> {
  const names = new Set<string>();
  const bind = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else for (const element of name.elements) if (ts.isBindingElement(element)) bind(element.name);
  };
  if (ts.isSourceFile(container)) {
    for (const statement of container.statements) {
      if (ts.isImportDeclaration(statement) && statement.importClause) {
        const clause = statement.importClause;
        if (clause.name) names.add(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) names.add(clause.namedBindings.name.text);
          else for (const spec of clause.namedBindings.elements) names.add(spec.name.text);
        }
      }
      if (ts.isVariableStatement(statement)) for (const d of statement.declarationList.declarations) bind(d.name);
      if (ts.isFunctionDeclaration(statement) && statement.name) names.add(statement.name.text);
      if (ts.isClassDeclaration(statement) && statement.name) names.add(statement.name.text);
    }
    return names;
  }
  if (isFunctionLike(container) && ts.isFunctionLike(container)) for (const param of container.parameters) bind(param.name);
  const body: ts.Block | undefined = ts.isFunctionLike(container) && ts.isBlock(container.body) ? container.body : undefined;
  if (body) {
    for (const statement of body.statements) {
      if (ts.isVariableStatement(statement)) for (const d of statement.declarationList.declarations) bind(d.name);
      if (ts.isFunctionDeclaration(statement) && statement.name) names.add(statement.name.text);
    }
  }
  return names;
}

/** True when the identifier sits in a value position, i.e. reading it would actually evaluate something. */
function isValueUse(ref: ts.Identifier): boolean {
  const parent = ref.parent as ts.Node | undefined;
  if (!parent) return false;
  if ("name" in parent && (parent as unknown as { name?: ts.Node }).name === ref) return false;
  if (ts.isQualifiedName(parent) && parent.right === ref) return false;
  switch (parent.kind) {
    case ts.SyntaxKind.VariableDeclaration:
    case ts.SyntaxKind.Parameter:
    case ts.SyntaxKind.BindingElement:
    case ts.SyntaxKind.ImportSpecifier:
    case ts.SyntaxKind.ExportSpecifier:
    case ts.SyntaxKind.EnumMember:
    case ts.SyntaxKind.PropertyDeclaration:
    case ts.SyntaxKind.Label:
    case ts.SyntaxKind.TypeParameter:
    case ts.SyntaxKind.NamespaceImport:
      return false;
    default:
      return true;
  }
}

/**
 * Every `process` reference in `source` that the JavaScript engine evaluates while it evaluates the
 * module body, classified per the three rules in this file's `FNXC:DashboardBrowserSafeCore` header.
 * Pure: same source text and label in, same findings out, no filesystem and no globals touched.
 */
export function findEvaluationTimeProcessAccess(source: string, label: string): EvaluationProcessAccess[] {
  const sourceFile = ts.createSourceFile(label, source, ts.ScriptTarget.Latest, /* setParentNodes */ true, ts.ScriptKind.TS);
  const lineOf = (pos: number): number => sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
  const snippetAt = (pos: number): string => {
    const start = source.lastIndexOf("\n", pos) + 1;
    const end = source.indexOf("\n", pos);
    return (end < 0 ? source.slice(start) : source.slice(start, end)).trim();
  };

  // Functions declared in THIS file that a module-scope call can therefore inline. The repo's measured
  // eager shape is exactly this: a module-scope `const`/`let` initialized from a same-file reader.
  const sameFileCallable = new Map<string, ts.FunctionLikeDeclaration>();
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      if (statement.body) sameFileCallable.set(statement.name.text, statement);
      continue;
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer;
      if (!ts.isIdentifier(declaration.name) || !initializer) continue;
      if ((ts.isFunctionExpression(initializer) || ts.isArrowFunction(initializer)) && initializer.body)
        sameFileCallable.set(declaration.name.text, initializer);
    }
  }

  const conditionTestsProcessTypeOf = (condition: ts.Expression): boolean => {
    let found = false;
    const walk = (node: ts.Node): void => {
      if (found) return;
      if (ts.isTypeOfExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "process") found = true;
      node.forEachChild(walk);
    };
    walk(condition);
    return found;
  };

  const isAccepted = (ref: ts.Identifier): boolean => {
    const parent = ref.parent as ts.Node | undefined;
    if (!parent) return false;
    // (A) `typeof process` — the guard itself, which is exactly what makes the read safe.
    if (ts.isTypeOfExpression(parent) && parent.expression === ref) return true;
    // (C) `globalThis.process?.env` — an optional chain on the receiver, so a browser gets undefined.
    if (ts.isPropertyAccessExpression(parent) && parent.name === ref && ts.isIdentifier(parent.expression)
      && parent.expression.text === "globalThis"
      && source.slice(parent.expression.getEnd(), ref.getStart(sourceFile)).includes("?.")) return true;
    // (B) the true-branch of a conditional whose condition tests `typeof process`.
    for (let child: ts.Node = ref; child.parent; child = child.parent) {
      const ancestor = child.parent as ts.Node;
      if (isFunctionLike(ancestor)) break;
      if (ts.isConditionalExpression(ancestor) && child === ancestor.whenTrue
        && conditionTestsProcessTypeOf(ancestor.condition)) return true;
    }
    return false;
  };

  const findings: EvaluationProcessAccess[] = [];
  const inlined = new Set<ts.Node>();

  const visit = (node: ts.Node, shape: EvaluationShape, shadows: ReadonlySet<string>): void => {
    if (ts.isIdentifier(node)) {
      if (node.text === "process" && !shadows.has("process") && isValueUse(node) && !isAccepted(node))
        findings.push({ module: label, line: lineOf(node.pos), shape, snippet: snippetAt(node.pos) });
      return;
    }
    if (ts.isCallExpression(node)) {
      // Core (and the browser hazard this guards) spells callees through parentheses too, and the TS AST
      // keeps a ParenthesizedExpression node, so unwrapping is required or the hop silently never fires.
      let callee = node.expression;
      while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
      if ((ts.isFunctionExpression(callee) || ts.isArrowFunction(callee)) && callee.body && !inlined.has(callee)) {
        inlined.add(callee);
        visit(callee.body, "iife", new Set([...shadows, ...boundNames(callee)]));
      } else if (ts.isIdentifier(callee)) {
        const target = sameFileCallable.get(callee.text);
        const body = target?.body;
        if (target && body && !inlined.has(target)) {
          inlined.add(target);
          visit(body, "same-file-call", new Set([...shadows, ...boundNames(target)]));
        }
      }
    }
    for (const child of node.getChildren(sourceFile)) {
      // A function body or an instance class field evaluates only when the call or the construction
      // happens, so a `process` read sitting there is not a load-time failure. Static blocks and static
      // class fields DO run while the class declaration is evaluated, so they stay in.
      if (isFunctionLike(child) || (ts.isPropertyDeclaration(child) && !hasStaticModifier(child))) continue;
      visit(child, isStaticBlock(child) ? "static-block" : shape, shadows);
    }
  };

  visit(sourceFile, "module-scope", boundNames(sourceFile));
  return findings;
}

describe("core types entry stays free of Node builtins for the dashboard browser bundle", () => {
  it("no module reachable from types.ts imports a Node builtin", () => {
    const previous = new Map<string, string | null>([[ENTRY, null]]);
    expect(existsSync(ENTRY), `${ENTRY} is the module the browser aliases; it must exist`).toBe(true);
    const queue: string[] = [ENTRY];
    const violations: string[] = [];

    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const edge of importEdges(current)) {
        if (NODE_ONLY.test(edge.specifier) || NODE_LEGACY.has(edge.specifier)) {
          const chain: string[] = [`${current.replace(CORE_SRC, "")} -> ${edge.specifier}`];
          let walker: string | null | undefined = current;
          while (walker) {
            chain.push(walker.replace(CORE_SRC, ""));
            walker = previous.get(walker) ?? null;
          }
          violations.push(chain.reverse().join(" -> "));
        }
        if (!edge.resolved || previous.has(edge.resolved)) continue;
        previous.set(edge.resolved, current);
        queue.push(edge.resolved);
      }
    }

    // A green run should say something about the size of what it just proved, or the next author
    // cannot tell a tight ratchet from a walk that reached nothing.
    expect(previous.size, "the walk from types.ts reached only the entry, so it proves nothing").toBeGreaterThan(20);
    expect(
      violations,
      "Node builtins are reachable from packages/core/src/types.ts, which the dashboard browser bundle "
        + "aliases as `@fusion/core`. Move the shared logic into a browser-safe leaf (see "
        + "`packages/core/src/tasks/log-timing.ts` for the pattern RUFU-615 used) rather than widening "
        + "the alias.\n" + violations.join("\n"),
    ).toEqual([]);
  });

  /*
  FNXC:TaskLogProjections 2026-10-10-21:08 (RUFU-615):
  The direct half of the same invariant, and the half that actually catches this regression. The entry
  walk above follows the runtime graph from `types.ts`, and RUFU-615's bad edge sat one hop behind a
  type-only import the bundler-approximating walk declines to follow — while `vite build` still failed.
  So the entry walk alone is a ratchet, not a proof. What IS a proof for these modules is asking about
  them directly: the log-signal leaf modules the dashboard's stall copy depends on must reach nothing
  Node-only themselves, at any depth. With `task-log-projections.ts` importing `task-store/serialization`
  this list is 9 entries deep in `node:crypto`, `node:fs`, and the SQLite driver; today it is empty over
  22 reachable modules.
  */
  it("the log-signal leaf modules stay free of Node builtins at any depth", () => {
    const seeds = BROWSER_SAFE_LEAVES.map((rel) => resolve(CORE_SRC, rel));
    for (const seed of seeds) expect(existsSync(seed), `${seed} must exist for this guard to mean anything`).toBe(true);

    const previous = new Map<string, string | null>(seeds.map((seed) => [seed, null]));
    const queue: string[] = [...seeds];
    const violations: string[] = [];

    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const edge of importEdges(current)) {
        if (NODE_ONLY.test(edge.specifier) || NODE_LEGACY.has(edge.specifier)) {
          const chain: string[] = [`${current.replace(CORE_SRC, "")} -> ${edge.specifier}`];
          let walker: string | null | undefined = current;
          while (walker) {
            chain.push(walker.replace(CORE_SRC, ""));
            walker = previous.get(walker) ?? null;
          }
          violations.push(chain.reverse().join(" -> "));
        }
        if (!edge.resolved || previous.has(edge.resolved)) continue;
        previous.set(edge.resolved, current);
        queue.push(edge.resolved);
      }
    }

    expect(
      violations,
      "a browser-safe log-signal leaf reaches a Node builtin. RUFU-615 hit exactly this: the `[timing]` "
        + "rule lived in `task-store/serialization.ts`, which imports `node:crypto`, and moving the rule "
        + "to `tasks/log-timing.ts` (a pure leaf) is the fix pattern.\n" + [...new Set(violations)].join("\n"),
    ).toEqual([]);
  });
});

/*
FNXC:DashboardBrowserSafeCore 2026-11-25-00:04 (RUFU-943):
Fixtures for the detector above, and the `node:vm` leg that proves the classification encodes what the
JavaScript engine actually does rather than what this file's author assumed. Every fixture is an inline
source string, so the red-before-green proof of this invariant is repeatable on any checkout instead of
depending on `main` being broken.
*/

/**
 * vm evaluates a Script, not a Module, so the `export` keyword has to go before evaluation. Only the
 * keyword disappears: every statement module evaluation would run still runs, in the same order.
 */
function asScript(source: string): string {
  return source.replace(/^export\s+\{[^}]*\};?[ \t]*$/gm, "").replace(/^export\s+/gm, "");
}

/** Evaluates `source` the way a browser module graph would: in a context that has no `process` binding. */
function evaluateWithoutProcess(source: string): { ok: boolean; errorName?: string; message?: string } {
  const context = vm.createContext({});
  try {
    vm.runInContext(asScript(source), context);
    return { ok: true };
  } catch (error) {
    const failure = error as { name?: string; message?: string };
    return { ok: false, errorName: failure?.name, message: failure?.message };
  }
}

const EAGER_SOURCE = "const FEATURE = process.env.FUSION_RUFU943_FLAG;\nexport { FEATURE };\n";
const GUARDED_SOURCE = "const TTL = typeof process !== \"undefined\" ? process.env?.FUSION_RUFU943_TTL : undefined;\nexport { TTL };\n";
const LAZY_SOURCE = "export function readFlag() { return process.env.FUSION_RUFU943_FLAG; }\n";
// Spelled by concatenation so the fixture text itself carries a real block comment.
const BLOCK_COMMENT = ["/*", " process.env.FUSION_RUFU943_FLAG is documented here ", "*/"].join("");

describe("evaluation-time process access in a browser-reachable core module", () => {
  it.each([
    {
      name: "bare top-level read",
      source: EAGER_SOURCE,
      expected: [{ line: 1, shape: "module-scope" }],
    },
    {
      // The exact shape measured in task-store/serialization.ts: the read is textually inside a
      // function, but the module body calls that reader while it evaluates.
      name: "top-level read reached through a same-file reader",
      source: [
        "let passthrough = readPassthrough();",
        "function readPassthrough(): boolean {",
        "  const raw = process.env.FUSION_JSONB_READ_PASSTHROUGH;",
        "  return raw === undefined;",
        "}",
        "export { passthrough };",
      ].join("\n"),
      expected: [{ line: 3, shape: "same-file-call" }],
    },
    {
      name: "immediately-invoked top-level arrow",
      source: "const banner = (() => process.env.FUSION_RUFU943_BANNER)();\nexport { banner };\n",
      expected: [{ line: 1, shape: "iife" }],
    },
    {
      name: "unguarded process.platform in a module-scope call argument",
      source: [
        "export const DEFAULT_FLAGS = defaultFlagsFor(process.platform);",
        "function defaultFlagsFor(platform: string): string[] { return [platform]; }",
      ].join("\n"),
      expected: [{ line: 1, shape: "module-scope" }],
    },
    {
      name: "static class block and static class field",
      source: [
        "export class Holder {",
        "  static fromEnv = process.env.FUSION_RUFU943_HOLDER;",
        "  static {",
        "    const boot = process.env.FUSION_RUFU943_BOOT;",
        "    void boot;",
        "  }",
        "}",
      ].join("\n"),
      expected: [
        { line: 2, shape: "module-scope" },
        { line: 4, shape: "static-block" },
      ],
    },
  ])("reports the $name shape", ({ source, expected }) => {
    const found = findEvaluationTimeProcessAccess(source, "fixture.ts");
    expect(found.map((finding) => ({ line: finding.line, shape: finding.shape }))).toEqual(expected);
    for (const finding of found) {
      expect(finding.module).toBe("fixture.ts");
      expect(finding.snippet).toContain("process");
    }
  });

  it.each([
    { name: "read inside a function body", source: LAZY_SOURCE },
    {
      // JavaScript evaluates a default parameter when the CALL happens, so a browser that never calls
      // this function never throws: the board-feed default-parameter shape, deliberately not flagged.
      name: "default parameter value",
      source: "export function run(env: Record<string, string | undefined> = process.env) { return env.FUSION_RUFU943_FLAG; }\n",
    },
    {
      name: "guarded typeof shape, at module scope and inside a function",
      source: GUARDED_SOURCE + "\nexport function later() { return typeof process !== \"undefined\" ? process.env?.FUSION_RUFU943_TTL : undefined; }\n",
    },
    {
      name: "globalThis.process with optional chaining",
      source: "export const home = globalThis.process?.env?.HOME;\n",
    },
    {
      name: "?? process.env fallback inside a function body",
      source: "export function envOf(over?: Record<string, string>) { return over ?? process.env; }\n",
    },
    {
      name: "read inside a method body",
      source: "export class Settings { read(): string | undefined { return process.env.FUSION_RUFU943_FLAG; } }\n",
    },
    {
      // The construction-time half of the same reading: a class FIELD initializer runs per construction.
      name: "instance class field initializer",
      source: "export class C { field = process.env.FUSION_RUFU943_FLAG; }\n",
    },
    {
      name: "module-scope reference to a reader that module evaluation never calls",
      source: "function readIt(): string | undefined { return process.env.FUSION_RUFU943_FLAG; }\nexport const go = readIt;\n",
    },
    {
      name: "comment mention only",
      source: "// reads process.env.FUSION_RUFU943_FLAG eagerly\n" + BLOCK_COMMENT + "\nconst value = 1;\nexport { value };\n",
    },
    { name: "string-literal mention only", source: "const doc = \"set process.env.FUSION_RUFU943_FLAG=1 to opt in\";\nexport { doc };\n" },
    {
      // A local binding named `process` is not the global; the reference resolves to the shadow.
      name: "reference shadowed by a same-file binding",
      source: "const process = { env: {} as Record<string, string | undefined> };\nexport const v = process.env.FUSION_RUFU943_FLAG;\n",
    },
  ])("does not report the $name shape", ({ source }) => {
    expect(findEvaluationTimeProcessAccess(source, "fixture.ts")).toEqual([]);
  });

  // Non-vacuity FIRST: a leg that cannot produce the ReferenceError is not evidence about the engine.
  it("non-vacuity control: the vm context really has no process binding", () => {
    const control = evaluateWithoutProcess(EAGER_SOURCE);
    expect(control.ok, "an eager module-scope read must throw in a process-free context").toBe(false);
    expect(control.errorName).toBe("ReferenceError");
    expect(control.message ?? "").toContain("process");
  });

  it.each([
    { name: "eager module-scope read", source: EAGER_SOURCE, throwsAtLoad: true },
    { name: "guarded typeof read", source: GUARDED_SOURCE, throwsAtLoad: false },
    { name: "read behind an uncalled function", source: LAZY_SOURCE, throwsAtLoad: false },
  ])("the detector and the engine agree on the $name shape", ({ source, throwsAtLoad }) => {
    const evaluated = evaluateWithoutProcess(source);
    expect({ ok: evaluated.ok, errorName: evaluated.errorName }, `engine verdict for: ${source}`).toEqual(
      throwsAtLoad ? { ok: false, errorName: "ReferenceError" } : { ok: true, errorName: undefined },
    );
    // Same verdict from two independent readings: the AST classifier and the JavaScript engine itself.
    expect(findEvaluationTimeProcessAccess(source, "fixture.ts").length, source).toBe(throwsAtLoad ? 1 : 0);
  });
});

/*
FNXC:DashboardBrowserSafeCore 2026-11-25-00:04 (RUFU-943):
THE BROWSER DOES NOT ENTER `@fusion/core` ONLY AT THE ROOT ALIAS, SO THE GUARD MUST NOT WALK ONLY THERE.

`packages/dashboard/vite.config.ts` aliases the package root to `types.ts` AND aliases the reviewed
subpaths individually, and the dashboard also reaches core by relative value imports that no alias
mentions at all. The RUFU-492 page-load death came through exactly such an edge
(`TaskCard.tsx` -> `core/src/merge/task-merge` -> `required-pre-merge-steps` -> `workflow-ir-resolver`),
which a `types.ts`-only walk never crosses. The seed set below is therefore built from the repository's
own browser-safe-module catalogue plus this file's leaf list, so the set the guard watches is the set the
browser loads.

WHY A CATALOGUE NAME IS NOT A PATH FORMULA (measured 2026-11-25 over the 18 catalogue entries): only 4
names resolve as `src/<name>.ts` (`types`, `column-roles`, `task-delete-attribution`,
`agents/agent-pause-reasons`, the last already spelled as a path); 13 resolve only under a subdirectory
(`task-merge` lives in `merge/`, `chat-liveness` in `chat/`, `settings-schema` in `config/`, and so on);
and `detect-content-language` is genuinely ambiguous — `src/detect-content-language.ts` and
`src/i18n/detect-content-language.ts` both exist, and `packages/dashboard/vite.config.ts` is what maps the
subpath to the subdirectory file. A `src/<name>.ts` formula would have seeded the wrong files for
`types` under a basename search and missed all 13 subdirectory modules, so the rule here is: resolve the
formula, and where it does not resolve uniquely, consult the dated bridge below. A name that resolves
neither way is printed as data — it is vocabulary drift belonging to the catalogue's owner, and it must
never turn the lane this file was admitted to red on the day it lands. The catalogue itself is read here
and never edited by this card.
*/
const REPO_ROOT = resolve(CORE_SRC, "../../..");
const BROWSER_SAFE_CATALOGUE_PATH = resolve(REPO_ROOT, "scripts/lib/dashboard-browser-safe-core-modules.json");

/**
 * Seeds that come from reading dashboard source rather than from the catalogue. A two-segment relative
 * import is invisible to BOTH the catalogue's name vocabulary and to the single-segment regex in
 * `scripts/check-no-node-only-core-imports-in-dashboard.mjs`, so the leaf it reaches would otherwise sit
 * outside every guard: `packages/dashboard/app/components/MailboxTaskRecommendations.tsx` imports
 * `../../../core/src/tasks/recommendation-validation`.
 */
const ADDITIONAL_BROWSER_ENTRY_SEEDS: readonly string[] = [
  "tasks/recommendation-validation.ts",
];

/** Catalogue name -> path under `src`, for the names the path formula cannot resolve (see the note above). */
const CATALOGUE_NAME_BRIDGE: Readonly<Record<string, string>> = {
  "active-merge-status": "merge/active-merge-status.ts",
  "blocker-fanout": "tasks/blocker-fanout.ts",
  "chat-liveness": "chat/chat-liveness.ts",
  "heartbeat-recovery-state": "agents/heartbeat-recovery-state.ts",
  "heartbeat-timer-liveness": "agents/heartbeat-timer-liveness.ts",
  "live-agent-count": "agents/live-agent-count.ts",
  "mobile-nav-primary-items": "board/mobile-nav-primary-items.ts",
  "model-pricing": "ai/model-pricing.ts",
  "near-duplicate-canonical": "duplicates/near-duplicate-canonical.ts",
  "session-advisor": "agents/session-advisor.ts",
  "settings-schema": "config/settings-schema.ts",
  "task-merge": "merge/task-merge.ts",
  "workflow-settings-resolver": "workflows/workflow-settings-resolver.ts",
};

/** Margin below the measured seed count (24) and closure size (126), so a resolution regression is a red. */
const MIN_RESOLVED_SEEDS = 20;
const MIN_BROWSER_CLOSURE = 100;

function catalogueModuleNames(): string[] {
  const raw = JSON.parse(readFileSync(BROWSER_SAFE_CATALOGUE_PATH, "utf8")) as { modules?: { module?: unknown }[] };
  return (raw.modules ?? []).map((entry) => String(entry.module)).filter((name) => name.length > 0);
}

/** Browser entries: the root alias, the leaf list, the measured extra seeds, and the catalogue. */
function resolveBrowserEntrySeeds(): { seeds: string[]; unresolved: string[] } {
  const seeds = [ENTRY, ...BROWSER_SAFE_LEAVES.map((rel) => resolve(CORE_SRC, rel)),
    ...ADDITIONAL_BROWSER_ENTRY_SEEDS.map((rel) => resolve(CORE_SRC, rel))];
  const unresolved: string[] = [];
  for (const name of catalogueModuleNames()) {
    const formulaHits = [resolve(CORE_SRC, `${name}.ts`), resolve(CORE_SRC, name, "index.ts")].filter((candidate) => existsSync(candidate));
    if (formulaHits.length === 1) {
      seeds.push(formulaHits[0]!);
      continue;
    }
    const bridged = CATALOGUE_NAME_BRIDGE[name];
    // An ambiguous formula result with no bridge entry, or a name that resolves to nothing at all, is
    // reported rather than guessed; only an unambiguous formula hit or a bridge entry becomes a seed.
    if (bridged && formulaHits.length === 0) seeds.push(resolve(CORE_SRC, bridged));
    else unresolved.push(`${name} (formula hits: ${formulaHits.length})`);
  }
  return { seeds: [...new Set(seeds)], unresolved };
}

/** BFS over runtime value-import edges from `seeds`, keeping the first entry that reached each module. */
function walkRuntimeClosure(seeds: readonly string[]): Map<string, string | null> {
  const previous = new Map<string, string | null>(seeds.map((seed) => [seed, null]));
  const queue: string[] = [...seeds];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of importEdges(current)) {
      if (!edge.resolved || previous.has(edge.resolved)) continue;
      previous.set(edge.resolved, current);
      queue.push(edge.resolved);
    }
  }
  return previous;
}

/** The entry-to-module chain in the same shape as this file's Node-builtin violation strings. */
function chainFrom(previous: Map<string, string | null>, file: string): string {
  const chain: string[] = [];
  let walker: string | null | undefined = file;
  while (walker) {
    chain.push(walker.replace(CORE_SRC, ""));
    walker = previous.get(walker) ?? null;
  }
  return chain.reverse().join(" -> ");
}

describe("browser-reachable core modules stay free of evaluation-time process access", () => {
  const { seeds, unresolved } = resolveBrowserEntrySeeds();
  const closure = walkRuntimeClosure(seeds);
  // `CORE_SRC` keeps its trailing separator (fileURLToPath of a directory URL), so a path under it comes
  // back with NO leading slash. Every witness below is spelled the way the map spells it.
  const relativeOf = (file: string): string => file.replace(CORE_SRC, "");

  it("resolves the browser entry set from the repository's catalogue instead of a name-to-path guess", () => {
    for (const seed of seeds) expect(existsSync(seed), `${seed} must exist for this guard to mean anything`).toBe(true);
    for (const [name, rel] of Object.entries(CATALOGUE_NAME_BRIDGE))
      expect(existsSync(resolve(CORE_SRC, rel)), `bridge entry for catalogue name "${name}" must exist`).toBe(true);
    expect(seeds.length, `the resolved seed count collapsed, so the walk below proves nothing; resolved ${seeds.length}: ${seeds.map(relativeOf).join(", ")}`).toBeGreaterThanOrEqual(MIN_RESOLVED_SEEDS);
    // Resolution misses are data for the catalogue's owner, never a red on a blocking lane.
    if (unresolved.length > 0) console.log(`[RUFU-943] catalogue names this guard could not resolve and therefore did not seed: ${unresolved.join(", ")}`);
  });

  it("the widened walk reaches what the browser loads and leaves the Node-only modules out", () => {
    const reached = [...closure.keys()].map(relativeOf).sort();
    expect(closure.size, `the widened walk reached only ${closure.size} modules, so it is no longer the browser graph: ${reached.join(", ")}`).toBeGreaterThanOrEqual(MIN_BROWSER_CLOSURE);
    // Measured 2026-11-25: workflow-ir-resolver.ts is reached through workflow-settings-resolver, i.e.
    // NOT through types.ts, which is the whole reason this walk exists next to the entry walk.
    for (const inside of ["merge/task-merge.ts", "workflows/workflow-ir-resolver.ts", "process/logger.ts", "process/log-severity-markers.ts"])
      expect(reached, `${inside} is browser-reachable and must stay inside the watched set`).toContain(inside);
    // Measured 2026-11-25: neither of these is reachable from any browser entry. serialization.ts imports
    // node:crypto, so if it ever entered this set the Node-builtin rule would be red before this one.
    for (const outside of ["postgres/embedded-lifecycle.ts", "task-store/serialization.ts"])
      expect(reached, `${outside} is a Node-only module: if this goes red it became browser-reachable`).not.toContain(outside);
  });

  it("no module the browser loads reads the process global while it is being evaluated", () => {
    const findings: string[] = [];
    const scanned = new Map<string, EvaluationProcessAccess[]>();
    for (const module of closure.keys()) {
      let found = scanned.get(module);
      if (found === undefined) {
        found = findEvaluationTimeProcessAccess(readFileSync(module, "utf8"), relativeOf(module));
        scanned.set(module, found);
      }
      for (const access of found)
        findings.push(`${chainFrom(closure, module)} [${access.shape} at ${access.module}:${access.line}] ${access.snippet}`);
    }
    expect(
      findings,
      "a module the dashboard browser loads touches the `process` global WHILE EVALUATING its own module "
        + "body. A browser has no `process` binding, so every page dies at load with "
        + "`ReferenceError: process is not defined` and the browser spec reports only a timeout. Wrap the "
        + "read in the repo's established shape — `typeof process !== \"undefined\" ? process.env?.X : "
        + "undefined` as shipped in `packages/core/src/types/agents/agents.ts` — and keep it where it is; "
        + "a browser then resolves the same documented default an unset variable produces on Node. "
        + "A read that only runs when a function is CALLED needs nothing here.\n" + findings.join("\n"),
    ).toEqual([]);
  });

  it("the measured call-time sites inside the set are real reads that the guard does not report", () => {
    // Non-vacuity for the zero-findings verdict above: each of these files DOES carry a bare or guarded
    // `process.env` read today, and each is browser-reachable, and the detector reports none of them
    // because none of them runs during module evaluation.
    const callTimeSites = [
      "process/logger.ts",
      "process/log-severity-markers.ts",
      "workflows/workflow-ir-resolver.ts",
      "types/agents/agents.ts",
    ];
    for (const site of callTimeSites) {
      const absolute = resolve(CORE_SRC, site);
      expect(closure.has(absolute), `${site} must be inside the watched set for this witness to mean anything`).toBe(true);
      const source = readFileSync(absolute, "utf8");
      expect(source, `${site} is supposed to carry a process.env read`).toContain("process.env");
      expect(findEvaluationTimeProcessAccess(source, site), site).toEqual([]);
    }
  });

  it("classifies the out-of-set module-scope read that the reachability filter keeps unreported", () => {
    // The pair to the case above: the DETECTOR reports this shape, the GUARD does not, because the file
    // is not reachable from a browser entry. If reachability ever changes, the import rule and this
    // assertion both move, and neither silently.
    const nodeOnly = resolve(CORE_SRC, "postgres/embedded-lifecycle.ts");
    expect(closure.has(nodeOnly), "embedded-lifecycle.ts became browser-reachable: this is now a real defect").toBe(false);
    const found = findEvaluationTimeProcessAccess(readFileSync(nodeOnly, "utf8"), "postgres/embedded-lifecycle.ts");
    expect(found.length, "the detector must classify a module-scope process.platform read, even in a module the browser never loads").toBeGreaterThan(0);
    expect(found.map((access) => access.shape)).toContain("module-scope");
  });
});

/*
FNXC:DashboardBrowserSafeCore 2026-11-25-00:44 (RUFU-943):
THE END-TO-END WITNESS FOR THE SHIPPED FIX, NOT ANOTHER FIXTURE.

The fixtures above prove the classifier; this leg proves the two files the browser actually loads. It
transpiles the REAL shipped source of `process/logger.ts` to the CommonJS a bundler hands the engine,
resolves its one relative dependency the same way, and runs it in a context that carries a recording
console and NOTHING else: no `process`, no `global`, no `Buffer`. Before RUFU-943 Step 3 this leg threw
`ReferenceError: process is not defined` out of module evaluation, and the second half of the case keeps
that red state permanently reachable by re-inserting the unguarded shape into the same harness, so the
harness itself cannot rot into a test that passes on everything.
*/
describe("the shipped browser-reachable logger survives a context with no process binding", () => {
  /** A host-side module loader for the transpiled source, in a context that owns only a console stub. */
  function loadInProcessFreeContext(entry: string, overrides: ReadonlyMap<string, string> = new Map()): { exports: Record<string, unknown>; logged: string[] } {
    const logged: string[] = [];
    const record = (...args: unknown[]) => logged.push(args.map((arg) => String(arg)).join(" "));
    const context = vm.createContext({ console: { log: record, info: record, warn: record, error: record } });
    const cache = new Map<string, Record<string, unknown>>();

    const load = (file: string): Record<string, unknown> => {
      const cached = cache.get(file);
      if (cached) return cached;
      const source = overrides.get(file) ?? readFileSync(file, "utf8");
      const code = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      }).outputText;
      const module: { exports: Record<string, unknown> } = { exports: {} };
      const requireFrom = (specifier: string): Record<string, unknown> => {
        if (!specifier.startsWith(".")) throw new Error(`a browser bundle reaches no Node builtin: ${specifier}`);
        const base = resolve(dirname(file), specifier.replace(/\.js$/, ""));
        const target = [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts")].find((candidate) => existsSync(candidate) && candidate.endsWith(".ts"));
        if (!target) throw new Error(`unresolved browser-side import ${specifier} from ${file}`);
        return load(target);
      };
      type CommonJsFactory = (exports: Record<string, unknown>, require: (specifier: string) => Record<string, unknown>, module: unknown, filename: string, directory: string) => void;
      const factory = vm.runInContext(`(function (exports, require, module, __filename, __dirname) {\n${code}\n})`, context, { filename: file }) as CommonJsFactory;
      factory(module.exports, requireFrom, module, file, dirname(file));
      cache.set(file, module.exports);
      return module.exports;
    };

    return { exports: load(entry), logged };
  }

  const LOGGER = resolve(CORE_SRC, "process/logger.ts");
  const MARKERS = resolve(CORE_SRC, "process/log-severity-markers.ts");
  const UNGUARDED_DEBUG = "const raw = process.env.FUSION_DEBUG?.trim();";
  const GUARDED_DEBUG = 'const raw = typeof process !== "undefined" ? process.env?.FUSION_DEBUG?.trim() : undefined;';
  const UNGUARDED_MARKERS = "const raw = process.env.FUSION_LOG_SEVERITY_MARKERS?.trim();";
  const GUARDED_MARKERS = 'const raw = typeof process !== "undefined" ? process.env?.FUSION_LOG_SEVERITY_MARKERS?.trim() : undefined;';

  /** Calls the two page-side entry points, each of which reaches one of the guarded reads. */
  function exerciseLogger(loaded: { exports: Record<string, unknown> }): void {
    const createLogger = loaded.exports.createLogger as (prefix: string) => Record<string, (...args: unknown[]) => void>;
    const logger = createLogger("browser-witness");
    logger.log("plain line");
    logger.debug("chatter");
  }

  it("evaluates, logs byte-clean text, and stays silent on debug, exactly as an unset env behaves", () => {
    expect(readFileSync(LOGGER, "utf8"), "the guarded debug read moved: rebase this witness").toContain(GUARDED_DEBUG);
    expect(readFileSync(MARKERS, "utf8"), "the guarded marker read moved: rebase this witness").toContain(GUARDED_MARKERS);
    const loaded = loadInProcessFreeContext(LOGGER);
    exerciseLogger(loaded);

    // `log` reached the console with no NUL severity marker: the documented byte-clean default of an
    // unset FUSION_LOG_SEVERITY_MARKERS, which is what a browser with no environment must resolve to.
    // `debug` emitted nothing: the documented off state of an unset FUSION_DEBUG. Both reads ran, and
    // neither threw, in a context that has no `process` binding at all.
    expect(loaded.logged, "a page-side log call must not throw and must emit plain text").toEqual(["[browser-witness] plain line"]);
    expect(loaded.logged[0].includes("\u0000"), "plain stderr carries zero NUL bytes (RUFU-666)").toBe(false);

    const markers = loadInProcessFreeContext(MARKERS);
    const shouldEmit = markers.exports.shouldEmitLogLevelMarkers as () => boolean;
    expect(typeof shouldEmit).toBe("function");
    expect(shouldEmit(), "a page with no capture installed and no environment emits no marker").toBe(false);
  });

  it.each([
    { name: "FUSION_DEBUG", file: LOGGER, guarded: GUARDED_DEBUG, unguarded: UNGUARDED_DEBUG },
    { name: "FUSION_LOG_SEVERITY_MARKERS", file: MARKERS, guarded: GUARDED_MARKERS, unguarded: UNGUARDED_MARKERS },
  ])("the same harness still throws on the unguarded $name shape this card removed", ({ file, guarded, unguarded }) => {
    // The pre-fix state, kept permanently reachable: the shipped source with its guard textually reverted
    // to the bare read. Both reads sit behind a call, so the throw surfaces on the page-side call, which
    // is the shape that actually died before RUFU-943 Step 3.
    const shipped = readFileSync(file, "utf8");
    expect(shipped, `${file} no longer carries the guarded shape: rebase this witness`).toContain(guarded);
    let thrown: string | undefined;
    try {
      exerciseLogger(loadInProcessFreeContext(LOGGER, new Map([[file, shipped.replace(guarded, unguarded)]])));
    } catch (error) {
      const failure = error as { name?: string; message?: string };
      thrown = `${failure?.name}: ${failure?.message}`;
    }
    expect(thrown ?? "<no throw: the harness stopped catching the shape it exists to catch>")
      .toContain("ReferenceError: process is not defined");
  });
});
