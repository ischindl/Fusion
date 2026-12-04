/*
FNXC:GateBarrelImportReachability 2026-12-03-22:01 (RUFU-1139):
The `engine-core` merge-gate project resolves `@fusion/core` through a deliberately REDUCED barrel — the
pre-bundled `packages/core/.gate-bundle/core.mjs` built from `src/index.gate.ts` — so a binding that exists
only in `src/index.ts` binds to `undefined` inside that lane instead of failing to resolve. An assertion
comparing that `undefined` to another `undefined` then PASSES. RUFU-369 measured seven verdict assertions in
`review-lane-dispatch-sweep.test.ts` doing exactly that over `CODE_REVIEW_GROUP_ID`; RUFU-453 measured 55
assertions in `merger-merge-lifecycle.test.ts` reporting `recordRunAuditEvent` called 0 times because
`submitRunAuditToSinkWriter` had been added to `index.ts` only. Lint, three typechecks, the build and every
scoped suite stay green through both failure modes.

`gate-barrel-run-audit-parity.test.ts` is the existing guard, and it is family-registry-scoped on purpose:
whole-barrel parity is not implementable here (`index.ts` re-exports ~426 specifiers over ~4,276 names against
the gate barrel's ~337 over ~3,384, so a general export-list assertion arrives red with hundreds of legitimate
entries and gets switched off). But a registry of MODULE FAMILIES is only as wide as its registered families,
and every unregistered family stayed unwatched — that is the scope defect this file closes.

The invariant worth pinning is therefore NOT barrel equality. It is **reachability of what the gate lane
actually imports**: the lane's import surface is derived from the single membership authority (the `engine-core`
`include` array in `packages/engine/vitest.config.ts`, read through `extractTestProjectInclude`, never copied
here), and every VALUE binding those files ask `@fusion/core` for must be a key of the real gate-barrel
namespace. Membership and counts are never frozen: only floors are asserted, so the guard cannot rot when the
lane gains or loses a file.

Two measured facts fix the shape of the oracle, and both must stay true for this file to mean anything.
(1) The oracle is the real module namespace, not a text scan of the barrel's named export lists:
    `scheduler-workflow-cutover.test.ts` imports `buildBootstrapPrompt` as a VALUE, and the barrel supplies it
    only through `export * from "./mesh/mesh-task-replication.js"`. A named-list text scan reports a false
    violation on a symbol the lane genuinely resolves.
(2) Only KEY PRESENCE is asserted, never a resolved value. Under Vite's SSR transform every namespace key is a
    getter into a live binding, so dereferencing one across a module cycle is how a deterministic structural
    guard becomes a flaky one.

Type-only imports are recorded and NOT asserted: `import type { … }` statements and `type`-prefixed specifiers
are erased before the lane resolves anything, so the reduced barrel cannot fail on them, and demanding parity
there would recreate the huge allow-list that keeps this guard honest. `@fusion/core/<subpath>` specifiers are
similarly reported and not asserted — they are alias-resolved to source before the bare `@fusion/core` alias in
both configs, so they never reach the reduced barrel at all. Bracket member accesses on a namespace import are
out of scope: every site in today's corpus uses dot access, and a computed key names no symbol to check.

This is a code-construct guard, not a prose assertion: it reads config, source text, and the live namespace, and
asserts none of it contains an FNXC marker or any other comment.
*/
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { extractTestProjectInclude, stripComments } from "../../../../scripts/lib/vitest-config-parse.mjs";
import * as gateBarrel from "../index.gate.js";

/** The gate lane whose membership defines this scan. */
const GATE_PROJECT = "engine-core";
/** Allow-list entries are relative to this directory, exactly as the config writes them. */
const ENGINE_DIR = new URL("../../../../packages/engine/", import.meta.url);
const ENGINE_CONFIG = new URL("vitest.config.ts", ENGINE_DIR);

/** A witness whose absence already cost a green lane meaningless assertions (RUFU-369). */
const VALUE_WITNESS = "CODE_REVIEW_GROUP_ID";

/** Allow-list entries are config-relative; a failure must name a file an editor can open from the repo root. */
const laneFile = (file: string) => `packages/engine/${file}`;

/** Every `from "@fusion/core"` or `from "@fusion/core/<subpath>"` specifier, whatever the statement kind. */
const CORE_SOURCE_SPECIFIER = /\bfrom\s*"(@fusion\/core(?:\/[^"]*)?)"/g;
/*
The clause character class excludes `;` and `"` so a match can never bleed backwards across a statement
terminator into an earlier import's `from "vitest"` — an unbounded lazy class would do exactly that and then
mis-scan the wrong clause. A specifier that yields no clause stays visible as a scan gap (see `unclassified`).
*/
const IMPORT_FROM_CORE = /\bimport\s+([^;"]*?)\s+from\s*"(@fusion\/core(?:\/[^"]*)?)"/g;
const IMPORT_STATEMENT_TYPE = /^type\s/;
const NAMESPACE_CLAUSE = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/;
const BRACED_CLAUSE = /\{([^}]*)\}/;

interface NamespaceSite {
  file: string;
  namespace: string;
  /** Every `<ns>.<Identifier>` member the file dereferences (dot access only). */
  members: string[];
}

interface LaneImportSurface {
  /** Value binding -> every allow-listed file that imports it. A name imported twice collapses to one key. */
  valueNames: Map<string, Set<string>>;
  /** `type`-marked bindings: recorded so the shape floors can prove the classifier saw them, never asserted. */
  typeNames: Map<string, Set<string>>;
  namespaceSites: NamespaceSite[];
  /** `@fusion/core/<subpath>` specifiers: reported, never asserted. */
  subpathSpecifiers: { file: string; specifier: string }[];
  /** A `@fusion/core` source specifier no classifier claimed, or a clause of an unrecognised shape. */
  unclassified: { file: string; clause: string }[];
  importers: Set<string>;
  /** Per-shape classification counts, asserted as floors (>= 1) and never as exact numbers. */
  shapes: { valueClause: number; inlineType: number; typeStatement: number; namespace: number };
  /** Specifier bookkeeping: proves the bare match neither swallowed a subpath nor missed a bare specifier. */
  counts: { bareSources: number; subpathSources: number; bareClauses: number; subpathClauses: number };
}

/** Splits one braced import clause into names, honouring `as` aliases and inline `type` markers. */
function classifySpecifiers(clause: string): { values: string[]; types: string[] } {
  const braces = BRACED_CLAUSE.exec(clause);
  if (!braces) return { values: [], types: [] };
  const values: string[] = [];
  const types: string[] = [];
  for (const raw of (braces[1] ?? "").split(",")) {
    const entry = raw.trim();
    if (entry.length === 0) continue;
    const isType = /^type\s+/.test(entry);
    const name = (entry.replace(/^type\s+/, "").split(/\s+as\s+/)[0] ?? "").trim();
    if (name.length === 0) continue;
    (isType ? types : values).push(name);
  }
  return { values, types };
}

/** Dot-access member reads of a namespace binding, over comment-free text so prose never becomes a symbol. */
function namespaceMemberReads(commentFree: string, namespace: string): string[] {
  const members = new Set<string>();
  const pattern = new RegExp(`(?:^|[^.\\w$])${namespace}\\.([A-Za-z_$][\\w$]*)`, "g");
  for (const match of commentFree.matchAll(pattern)) {
    const member = match[1];
    if (member) members.add(member);
  }
  return [...members];
}

/** Reads the lane's whole `@fusion/core` import surface from the allow-list itself. */
function readLaneImportSurface(files: string[]): LaneImportSurface {
  const surface: LaneImportSurface = {
    valueNames: new Map(),
    typeNames: new Map(),
    namespaceSites: [],
    subpathSpecifiers: [],
    unclassified: [],
    importers: new Set(),
    shapes: { valueClause: 0, inlineType: 0, typeStatement: 0, namespace: 0 },
    counts: { bareSources: 0, subpathSources: 0, bareClauses: 0, subpathClauses: 0 },
  };
  const note = (map: Map<string, Set<string>>, name: string, file: string) => {
    const seen = map.get(name) ?? new Set<string>();
    seen.add(file);
    map.set(name, seen);
  };

  for (const file of files) {
    const text = readFileSync(new URL(file, ENGINE_DIR), "utf8");
    const sources = [...text.matchAll(CORE_SOURCE_SPECIFIER)].map((match) => match[1]).filter(Boolean);
    if (sources.length === 0) continue;
    surface.importers.add(file);
    for (const specifier of sources) {
      if (specifier.startsWith("@fusion/core/")) surface.counts.subpathSources += 1;
      else surface.counts.bareSources += 1;
    }

    const clauses = [...text.matchAll(IMPORT_FROM_CORE)];
    for (const match of clauses) {
      const clause = (match[1] ?? "").trim();
      const specifier = match[2] ?? "";
      if (specifier !== "@fusion/core") {
        surface.counts.subpathClauses += 1;
        surface.subpathSpecifiers.push({ file: laneFile(file), specifier });
        continue;
      }
      surface.counts.bareClauses += 1;

      const namespaceMatch = NAMESPACE_CLAUSE.exec(clause);
      if (namespaceMatch?.[1]) {
        surface.shapes.namespace += 1;
        surface.namespaceSites.push({ file: laneFile(file), namespace: namespaceMatch[1], members: namespaceMemberReads(stripComments(text), namespaceMatch[1]) });
        continue;
      }
      if (IMPORT_STATEMENT_TYPE.test(clause)) {
        surface.shapes.typeStatement += 1;
        // A whole-statement `import type` erases every name it carries, not just `type`-marked ones.
        for (const name of classifySpecifiers(clause.replace(/^type\s+/, "")).values) note(surface.typeNames, name, file);
        continue;
      }
      const { values, types } = classifySpecifiers(clause);
      if (values.length > 0) surface.shapes.valueClause += 1;
      surface.shapes.inlineType += types.length;
      for (const value of values) note(surface.valueNames, value, file);
      for (const type of types) note(surface.typeNames, type, file);
      if (values.length === 0 && types.length === 0) surface.unclassified.push({ file: laneFile(file), clause });
    }

    // A `@fusion/core` specifier that produced no clause is a scan gap, never a silent pass.
    if (sources.length > clauses.length) {
      surface.unclassified.push({ file: laneFile(file), clause: `${sources.length - clauses.length} @fusion/core specifier(s) produced no classifiable clause` });
    }
  }
  return surface;
}

const allowList = extractTestProjectInclude(readFileSync(ENGINE_CONFIG, "utf8"), GATE_PROJECT);
const surface = readLaneImportSurface(allowList);
const gateExportKeys = new Set(Object.keys(gateBarrel));

describe(`gate-lane @fusion/core imports stay reachable through ${GATE_PROJECT}'s reduced barrel`, () => {
  it("derives a non-empty corpus that exists on disk", () => {
    expect(allowList.length, `${GATE_PROJECT}'s include allow-list parsed empty from packages/engine/vitest.config.ts`).toBeGreaterThan(0);
    const missing = allowList.filter((file) => !existsSync(new URL(file, ENGINE_DIR))).map(laneFile);
    expect(missing, `allow-listed file(s) missing from disk, so their imports could not be read: ${missing.join(", ")}`).toEqual([]);
    expect(surface.importers.size, "not one allow-listed file imports @fusion/core, so this guard would scan nothing").toBeGreaterThan(0);
  });

  it("classifies every @fusion/core import shape it claims to handle", () => {
    expect(surface.unclassified, `unclassified @fusion/core import(s): ${JSON.stringify(surface.unclassified)}`).toEqual([]);
    // The bare match must have claimed exactly the bare specifiers: a loosened pattern that folded a subpath in,
    // or that missed a bare one, shows up here before it can produce a false violation below.
    expect(surface.counts.bareClauses, "the bare-specifier clause count disagrees with the bare specifiers on disk").toBe(surface.counts.bareSources);
    expect(surface.counts.subpathClauses, "a subpath specifier was not bucketed as a subpath").toBe(surface.counts.subpathSources);
    // Floors, never counts: each shape must appear at least once or the classifier may be matching nothing.
    expect(surface.shapes.valueClause, "no plain value import was classified").toBeGreaterThan(0);
    expect(surface.shapes.inlineType, "no inline `type` specifier was classified").toBeGreaterThan(0);
    expect(surface.shapes.typeStatement, "no whole-statement `import type` was classified").toBeGreaterThan(0);
    expect(surface.shapes.namespace, "no `import * as <ns>` site was classified").toBeGreaterThan(0);
  });

  it("collects a non-empty union of value bindings, including the RUFU-369 witness", () => {
    expect(surface.valueNames.size, "the scan collected no value binding from @fusion/core").toBeGreaterThan(0);
    expect([...surface.valueNames.keys()], `${VALUE_WITNESS} was not collected, so the file whose binding it lost is no longer scanned`).toContain(VALUE_WITNESS);
    // Types are a shape witness only: erased before the lane resolves anything, so the barrel answers nothing for them.
    expect(surface.typeNames.size, "no type-only binding was classified, so type/value discrimination is unproven").toBeGreaterThan(0);
  });

  it("resolves every imported value binding to a gate-barrel export", () => {
    const unreachable = [...surface.valueNames.entries()]
      .filter(([name]) => !gateExportKeys.has(name))
      .map(([name, files]) => `${[...files].map(laneFile).join(", ")} imports { ${name} } from "@fusion/core", but packages/core/src/index.gate.ts does not export it`);
    expect(
      unreachable,
      `${unreachable.join("; ")}. Under ${GATE_PROJECT} the alias binds that name to undefined, so its assertions`
        + " compare undefined to undefined while every other lane stays green. Remedy: mirror the export into"
        + " packages/core/src/index.gate.ts in the same commit, or mark the import `type` if it is a type.",
    ).toEqual([]);
  });

  it("resolves every namespace member the lane dereferences to a gate-barrel export", () => {
    expect(surface.namespaceSites.length, "no namespace-import site was classified").toBeGreaterThan(0);
    const unreachable = surface.namespaceSites.flatMap((site) =>
      site.members
        .filter((member) => !gateExportKeys.has(member))
        .map((member) => `${laneFile(site.file)} reads ${site.namespace}.${member} from "@fusion/core", but packages/core/src/index.gate.ts does not export it`),
    );
    expect(
      unreachable,
      `${unreachable.join("; ")}. Under ${GATE_PROJECT} that member read is undefined at runtime. Remedy: mirror`
        + " the export into packages/core/src/index.gate.ts in the same commit, or mark the import `type` if it is a type.",
    ).toEqual([]);
  });

  it("keeps the wildcard-supplied binding reachable, which is why the namespace is the oracle", () => {
    // `buildBootstrapPrompt` appears in no named `export { … }` list of the barrel; a text scan of named lists
    // would report it missing while the lane resolves it through `export * from "./mesh/mesh-task-replication.js"`.
    const wildcardSupplied = "buildBootstrapPrompt";
    expect([...surface.valueNames.keys()], `${wildcardSupplied} must stay a scanned value binding`).toContain(wildcardSupplied);
    expect(gateExportKeys.has(wildcardSupplied), `${wildcardSupplied} is unreachable through the gate barrel namespace`).toBe(true);
  });

  it("reports subpath specifiers without folding them into the bare-specifier scan", () => {
    for (const site of surface.subpathSpecifiers) {
      // Alias-resolved to source ahead of the bare alias in both configs, so the reduced barrel never sees them.
      expect(site.specifier.startsWith("@fusion/core/"), `${site.file}: ${site.specifier} is not a subpath specifier`).toBe(true);
    }
    expect(surface.counts.bareSources, "the bare scan saw no specifier, so its subpath discrimination is unproven").toBeGreaterThan(0);
  });
});
