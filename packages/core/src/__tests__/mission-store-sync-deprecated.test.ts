import { describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { Database } from "../db/db.js";
import type { MissionFeature } from "../missions/mission-types.js";
import { MissionStore } from "../missions/mission-store.js";
import { remediationMarkerCount } from "../tasks/remediation-composition.js";

/*
FNXC:SyncMissionStoreDeprecated 2026-08-27-04:09:
RUFU-141 DEPRECATION RATCHET — "the sync MissionStore is dead in production, and provably stays dead".

Step 1 of RUFU-141 (the operator gate) re-verified at the current main tip: no production path
instantiates or calls the sync `MissionStore` (packages/core/src/missions/mission-store.ts).
`getMissionStoreImpl` (task-store/workflow-definitions.ts) constructs only the AsyncDataLayer-backed
AsyncMissionStore for the PostgreSQL backend, and the only production `instanceof MissionStore`
site is the dashboard CLI's deliberate PG-degrade guard (cli/src/commands/dashboard.ts). The RUFU-134
unlink contract (a not-linked feature must fail with "Feature <id> is not linked to any task" and
emit nothing) is therefore owned by the async store alone, and the sync class is deprecated in its
JSDoc rather than patched.

This test is the ratchet. It is deliberately cheap (grep-level, no store boot — FN-5048: do not add
slow tests):
  1. No non-test source file constructs `new MissionStore(`.
  2. The only construction matches in the whole tree are the known test-only sites, listed below, which
     exercise the sync loop/state-transition contract or the SQL rollup contract.
  3. The only production `instanceof MissionStore` reference is the known dashboard PG-degrade
     guard; a new one is the shape of a production path creeping back.
  4. (RUFU-865 Step 4) Its remediation text composition goes through the shared module instead of an
     inline recursive spelling. Two rounds run over a fake `Database`, with no SQLite boot, because an
     import scan alone would not prove which strings the deprecated path actually writes.

Comments are stripped first, so the deprecation JSDoc (which names both patterns) and explanatory
notes are not read as live references. This file is excluded from its own scan because it names the
patterns in strings and comments.

Deliberately NOT pinned (tolerated until the deletion follow-up): type-level union references
(`MissionStore | AsyncMissionStore` in store.ts / workflow-definitions.ts / engine options) and the
public re-exports (index.ts / index.gate.ts) — those are API-surface typing, not a construction or
call path. Test-side `instanceof MissionStore` mirrors are tolerated (the dashboard backend-guard
test replicates the guard without booting the CLI). Scan scope is .ts/.tsx for parity with
legacy-tombstones.test.ts. Per AGENTS.md this test asserts structure only — it must never assert the
JSDoc/@deprecated prose itself.
*/

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

/** The ratchet's own file — excluded from its own scan (it names the patterns literally). */
const RATCHET_SELF = join(REPO_ROOT, "packages/core/src/__tests__/mission-store-sync-deprecated.test.ts");

/** The deprecated sync store, the surface the RUFU-865 composition-parity assertions read. */
const SYNC_MISSION_STORE = "packages/core/src/missions/mission-store.ts";

/**
 * Construction sites tolerated because they are test-only (RUFU-141 Step 1 census). They stay green
 * against the deprecated class precisely because Step 2 changed no behavior; the next intentional
 * change to this tolerated surface (including the deletion follow-up) updates this list.
 *
 * FNXC:SyncMissionStoreDeprecated 2026-11-23-05:05 (RUFU-865): the census had been stale for six weeks.
 * `mission-rollup-feature-counts.test.ts` landed 2026-10-13 in RUFU-615 (f8f71b9d6c) constructing the sync
 * store over a real in-memory SQLite database on purpose — its subject is the SQL rollup, which a fake
 * cannot falsify — and never registered here, so the ratchet has been red on the default branch ever since.
 * Registering it is the procedure this comment already states; it is not a weakening: the rule is
 * "constructions live only at named test-only sites", and this IS one. The deletion follow-up removes the
 * entry along with the file.
 */
const KNOWN_TEST_CONSTRUCTIONS = [
  "packages/core/src/__tests__/mission-rollup-feature-counts.test.ts",
  "packages/core/src/__tests__/mission-status-recompute-guard.test.ts",
  "packages/core/src/__tests__/mission-store.sync-loop-transition.test.ts",
  "packages/dashboard/src/__tests__/mission-assertion-id-validation.test.ts",
];

/** The single production `instanceof MissionStore` reference: the deliberate PG-degrade guard. */
const KNOWN_INSTANCEOF_SITE = "packages/cli/src/commands/dashboard.ts";

/** Construction pattern; `new AsyncMissionStore(` cannot match (Async prefix sits between `new` and the name). */
const CONSTRUCTION = /new\s+MissionStore\s*\(/;
/** `instanceof AsyncMissionStore` cannot match: no whitespace separates `Async` from `MissionStore`. */
const INSTANCEOF = /instanceof\s+MissionStore\b/;

/** Strip block and line comments so a deprecation note naming a pattern is not read as a live reference. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

interface SourceFile {
  abs: string;
  rel: string;
  inTests: boolean;
}

/** Every package `src` root (dynamic: a new package is covered automatically). */
function packageSrcRoots(): string[] {
  const packagesDir = join(REPO_ROOT, "packages");
  if (!existsSync(packagesDir)) return [];
  return readdirSync(packagesDir)
    .map((name) => join(packagesDir, name, "src"))
    .filter((root) => existsSync(root) && statSync(root).isDirectory());
}

function collectSourceFiles(dir: string, out: SourceFile[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectSourceFiles(full, out);
      continue;
    }
    if (!entry.endsWith(".ts") && !entry.endsWith(".tsx")) continue;
    if (full === RATCHET_SELF) continue;
    const rel = relative(REPO_ROOT, full).split(sep).join("/");
    out.push({ abs: full, rel, inTests: rel.includes("/__tests__/") });
  }
}

describe("RUFU-141 sync MissionStore deprecation ratchet — no production construction or call path", () => {
  const files: SourceFile[] = [];
  for (const root of packageSrcRoots()) collectSourceFiles(root, files);
  const production = files.filter((f) => !f.inTests);
  const stripped = files.map((f) => ({ ...f, code: stripComments(readFileSync(f.abs, "utf8")) }));

  it("scans a non-trivial production source set (guards against a silently empty sweep)", () => {
    expect(production.length).toBeGreaterThan(200);
    // If the core root vanished from the sweep, the ratchet would pass silently — pin the file
    // that is itself the deprecated surface.
    expect(production.some((f) => f.rel === "packages/core/src/missions/mission-store.ts")).toBe(true);
  });

  it("no non-test source file constructs the sync MissionStore", () => {
    const violations = stripped
      .filter((f) => !f.inTests && CONSTRUCTION.test(f.code))
      .map((f) => `new MissionStore( in production source: ${f.rel}`);
    expect(violations).toEqual([]);
  });

  it("the known test-only constructions are the ONLY construction matches", () => {
    const matchedFiles = stripped.filter((f) => CONSTRUCTION.test(f.code)).map((f) => f.rel);
    const unexpected = matchedFiles.filter((rel) => !KNOWN_TEST_CONSTRUCTIONS.includes(rel));
    expect(unexpected).toEqual([]);
    // "Remain" — the tolerated sites must still be at the places the list names, so the
    // tolerance cannot rot into a silent no-op if a site moves or is deleted.
    for (const rel of KNOWN_TEST_CONSTRUCTIONS) {
      const f = stripped.find((x) => x.rel === rel);
      expect(f, `tolerated construction file missing from the sweep: ${rel}`).toBeDefined();
      expect(CONSTRUCTION.test(f!.code), `tolerated construction no longer present: ${rel}`).toBe(true);
    }
  });

  it("the only production instanceof-MissionStore reference is the known dashboard PG-degrade guard", () => {
    const matches = stripped.filter((f) => !f.inTests && INSTANCEOF.test(f.code)).map((f) => f.rel);
    expect(matches).toEqual([KNOWN_INSTANCEOF_SITE]);
  });

  /*
  FNXC:RemediationGrowth 2026-11-23-04:50 (RUFU-865 Step 4):
  Parity half of the same question. RUFU-141 proves the sync store has no PRODUCTION caller; RUFU-615 then
  landed a test that still constructs and triages through it, and the engine's
  `assertNoPendingGeneratedFixFeatures` pairs generated-fix names across stores. So the deprecated path may
  not keep a second, recursive text composition: it must go through the shared module or it becomes the
  second source of the growth this task removes. Two assertions, matched to the two ways that can rot —
  a call-site scan for the spellings that must never return, and one behavioral round that proves the
  shipped strings rather than the imports.
  */
  it("the sync store composes remediation text through the shared module, not inline", () => {
    const code = stripped.find((f) => f.rel === SYNC_MISSION_STORE)?.code ?? "";
    expect(code, "sync MissionStore vanished from the ratchet sweep").toBeTruthy();
    // The two legacy spellings: inline marker nesting, and a predecessor-body append.
    expect(code).not.toMatch(/`Fix: \$\{/);
    expect(code).not.toMatch(/\[\s*source(?:Feature)?\.description\s*,/);
    // The one shared module must be the only composer it knows.
    expect(code).toMatch(/from "\.\.\/tasks\/remediation-composition\.js"/);
    expect(code).toMatch(/composeRemediationTitle\(/);
    expect(code).toMatch(/composeRemediationBody\(/);
  });
});

describe("deprecated sync MissionStore remediation composition parity (RUFU-865 Step 4)", () => {
  const NOW = "2026-11-23T00:00:00.000Z";

  it("numbers a round from lineage and keeps the predecessor body out of the new brief", () => {
    const root: MissionFeature = {
      id: "F-ROOT", sliceId: "SL-1", title: "Folder-share agent MCP access", description: "Root context sentence.",
      status: "in-progress", createdAt: NOW, updatedAt: NOW,
    };
    const firstBody = "## Round 1 delta\n\nresolver returned stale skill list";
    const first: MissionFeature = {
      id: "F-ONE", sliceId: "SL-1", title: "Fix #1 of F-ROOT: Folder-share agent MCP access", description: firstBody,
      status: "defined", createdAt: NOW, updatedAt: NOW, generatedFromFeatureId: "F-ROOT",
    };
    const byId: Record<string, MissionFeature> = { [root.id]: root, [first.id]: first };

    // No SQLite boot (FN-5048: no slow tests): the row the store writes is captured from its own INSERT.
    const written: Record<string, unknown[]> = {};
    const db = {
      prepare: vi.fn((sql: string) => ({
        get: vi.fn(() => undefined),
        all: vi.fn(() => []),
        run: vi.fn((...args: unknown[]) => {
          if (sql.includes("INSERT INTO mission_features")) written.feature = args;
          return { changes: 1 };
        }),
      })),
      transaction: (callback: () => unknown) => callback(),
      transactionImmediate: (callback: () => unknown) => callback(),
      bumpLastModified: vi.fn(),
    } as unknown as Database;

    const store = new MissionStore("/tmp/fusion-remediation-parity", db);
    vi.spyOn(store, "getFeature").mockImplementation((id: string) => byId[id]);
    vi.spyOn(store, "getValidatorRun").mockReturnValue({
      id: "VR-2", featureId: first.id, milestoneId: "MS-1", sliceId: "SL-1", status: "failed",
      triggerType: "scheduled", implementationAttempt: 1, validatorAttempt: 1,
      startedAt: NOW, createdAt: NOW, updatedAt: NOW,
    } as never);
    // Budget accounting is out of scope for RUFU-865; this test reads only what the store writes as text.
    vi.spyOn(store, "updateFeature").mockImplementation(((id: string) => byId[id]) as never);

    const fix = store.createGeneratedFixFeature(first.id, "VR-2", [], "second round failed");
    const description = fix.description ?? "";

    /* One marker, the predecessor's identifier, and the ROOT's wording as headline — never the predecessor's title. */
    expect(fix.title).toBe("Fix #2 of F-ONE: Folder-share agent MCP access");
    expect(remediationMarkerCount(fix.title)).toBe(1);
    expect((fix.title.match(/Fix/gi) ?? []).length).toBe(1);

    /* Counter-proof: the legacy append would have carried the predecessor body verbatim, at offset 0. */
    expect(`${firstBody}\n\nsecond round failed`.startsWith(firstBody)).toBe(true);
    expect(description.startsWith(firstBody)).toBe(false);
    expect(description).toContain("## Round 2 delta");
    expect(description).toContain("Round 1 was F-ONE");
    expect(description).toContain("Root context sentence.");
    /* The root brief is carried exactly once — the constant, not the accumulating text. */
    expect(description.split("Root context sentence.").length - 1).toBe(1);

    /* The SQLite row carries the same composed strings the returned feature reports. */
    expect(written.feature).toBeDefined();
    expect(written.feature?.[2]).toBe(fix.title);
    expect(written.feature?.[3]).toBe(description);
    expect(written.feature?.[9]).toBe(first.id);
  });

  it("gives an unresolvable ancestor chain round 1 rather than a number parsed out of text", () => {
    const orphan: MissionFeature = {
      id: "F-ORPHAN", sliceId: "SL-1", title: "Fix #7 of F-GONE: Legacy row whose ancestor is gone",
      description: "Legacy inherited brief.", status: "defined", createdAt: NOW, updatedAt: NOW,
      generatedFromFeatureId: "F-GONE",
    };
    const db = {
      prepare: vi.fn(() => ({ get: vi.fn(() => undefined), all: vi.fn(() => []), run: vi.fn(() => ({ changes: 1 })) })),
      transaction: (callback: () => unknown) => callback(),
      transactionImmediate: (callback: () => unknown) => callback(),
      bumpLastModified: vi.fn(),
    } as unknown as Database;
    const store = new MissionStore("/tmp/fusion-remediation-parity-orphan", db);
    vi.spyOn(store, "getFeature").mockImplementation((id: string) => (id === orphan.id ? orphan : undefined));
    vi.spyOn(store, "getValidatorRun").mockReturnValue({
      id: "VR-9", featureId: orphan.id, milestoneId: "MS-1", sliceId: "SL-1", status: "failed",
      triggerType: "scheduled", implementationAttempt: 1, validatorAttempt: 1,
      startedAt: NOW, createdAt: NOW, updatedAt: NOW,
    } as never);
    vi.spyOn(store, "updateFeature").mockImplementation(((id: string) => orphan) as never);

    const fix = store.createGeneratedFixFeature(orphan.id, "VR-9", [], "legacy re-drive");

    // Unreadable ancestry is the shape of a fresh root, and the inherited markers are stripped, not counted.
    expect(fix.title).toBe("Fix #1 of F-ORPHAN: Legacy row whose ancestor is gone");
    expect(remediationMarkerCount(fix.title)).toBe(1);
  });
});
