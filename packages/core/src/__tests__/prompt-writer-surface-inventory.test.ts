/*
FNXC:BypassWriterInventory 2026-12-09-11:01 (RUFU-948):
RUFU-536 shipped the publication gate (`inspectPromptDocument` / `assertPromptDocumentPublishable`)
for the store-boundary write, but PROMPT.md has writers that never pass that gate, and its code
review (finding `bypass-writer-classification-missing`) proved the classification of those writers
was never built. This file is that classification's ratchet: a repo-wide scan of every PROMPT.md
write/delete surface across packages/core/src, packages/engine/src, and packages/dashboard/src
against a REGISTERED table. An unregistered site fails this test; a registered site whose counts
drift fails this test; a stale registry row (module gone from disk) fails this test; and a class
without an on-disk proof fails this test. The per-class behavioral "cannot splice" assertions live
in the two proof files named below; the `deletion` class is deliberately proof-exempt and the
exemption is named here (deletion composes no bytes - its ratchet job is catching unregistered
removal surfaces, not proving content behavior).

Scan mechanics, and the two honest limits of them:
- Comments are stripped before matching (block and line), so an FNXC comment that NAMES a writer
  primitive never registers as a site. The strip is line-oriented and a URL inside a live string
  on the same line would truncate that line's tail - accepted, because no registered writer call
  shares a line with a URL and a false negative here fails the falsifiability case below loudly.
- The scan is line-based on purpose: every registered site is a single-line call, and a
  multi-line-aware parser would be a second mini-compiler whose own blind spots are invisible.
  A writer that wraps its call across lines is out of this ratchet's vocabulary; the falsifiability
  case below pins what the scanner DOES catch, which is the contract, not an aspiration.
*/
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const PACKAGE_SRC_ROOTS = ["packages/core/src", "packages/engine/src", "packages/dashboard/src"];

const CORE_PROOF = "packages/core/src/__tests__/prompt-bypass-writer-splice-guard.test.ts";
const ENGINE_PROOF = "packages/engine/src/__tests__/prompt-bypass-writer-splice-guard.test.ts";
const ATOMIC_HELPER_PROOF = "packages/core/src/__tests__/prompt-file-atomic-write.test.ts";

/**
 * Every class the registry may name, bound to the proof test that asserts its cannot-splice
 * contract on the RUFU-519 fixture. `deletion` is deliberately absent: see PROOF_EXEMPT_CLASSES.
 */
const PROOF_CLASSES: Record<string, string> = {
  "gated-publication": CORE_PROOF,
  "rollback-restore": CORE_PROOF,
  "cosmetic-sync": CORE_PROOF,
  "cosmetic-checkbox-reset": CORE_PROOF,
  "heading-only-edit": CORE_PROOF,
  "generated-seed": CORE_PROOF,
  "sanitized-copy": CORE_PROOF,
  "atomic-helper": ATOMIC_HELPER_PROOF,
  "derived-region-hygiene": ENGINE_PROOF,
  "section-append": ENGINE_PROOF,
  "section-injection": ENGINE_PROOF,
  "mock-lane": ENGINE_PROOF,
};

/**
 * Proof-exempt classes, each with its named reason. `deletion` composes no content: a removed
 * document cannot be a spliced document. Its inventory obligation is registration (an unregistered
 * removal surface fails this ratchet), not behavioral proof.
 */
const PROOF_EXEMPT_CLASSES: Record<string, string> = {
  deletion: "deletion composes no bytes; its ratchet obligation is registration of removal surfaces",
};

interface WriterSiteCounts {
  atomic: number;
  raw: number;
  tool: number;
  del: number;
}

interface RegistryRow extends WriterSiteCounts {
  module: string;
  classes: string[];
}

/**
 * The registered table. Measured census of RUFU-948 Step 1 (task document `writer-inventory`),
 * corrected by the Step 3 scan: `packages/engine/src/self-healing.ts` carries four rmSync removal
 * surfaces (duplicate-marker clears) that the intake census missed; they are registered here.
 */
const WRITER_REGISTRY: RegistryRow[] = [
  { module: "packages/core/src/task-store/task-update.ts", atomic: 4, raw: 0, tool: 0, del: 1, classes: ["gated-publication", "rollback-restore", "cosmetic-sync"] },
  { module: "packages/core/src/task-store/task-creation.ts", atomic: 3, raw: 0, tool: 0, del: 0, classes: ["heading-only-edit", "generated-seed"] },
  { module: "packages/core/src/task-store/update-task-deps.ts", atomic: 1, raw: 0, tool: 0, del: 0, classes: ["sanitized-copy"] },
  { module: "packages/core/src/task-store/project-store-ops.ts", atomic: 1, raw: 0, tool: 0, del: 0, classes: ["sanitized-copy"] },
  { module: "packages/core/src/task-store/archive-lifecycle-2.ts", atomic: 1, raw: 0, tool: 0, del: 0, classes: ["sanitized-copy"] },
  { module: "packages/core/src/task-store/branch-and-pr-entities.ts", atomic: 1, raw: 0, tool: 0, del: 0, classes: ["cosmetic-checkbox-reset"] },
  { module: "packages/core/src/task-store/prompt-file.ts", atomic: 0, raw: 0, tool: 0, del: 1, classes: ["atomic-helper"] },
  /*
  FNXC:WriterInventoryRatchet 2026-12-18-07:06:
  RUFU-1105/RUFU-816 added derived-region PROMPT.md writers to triage.ts after the RUFU-948 census
  (section repair, hygiene rewrite, Created-header stamp) without re-measuring this registry, and one
  routes deletion site was removed, so the registered counts drifted from the scan. Counts now state
  the measured present: triage.ts carries four raw derived-region writers (all under the existing
  derived-region-hygiene class); the routes module carries six deletion surfaces.
  */
  { module: "packages/engine/src/triage.ts", atomic: 0, raw: 4, tool: 0, del: 1, classes: ["derived-region-hygiene", "deletion"] },
  { module: "packages/engine/src/self-healing.ts", atomic: 0, raw: 0, tool: 0, del: 4, classes: ["deletion"] },
  { module: "packages/engine/src/merge/merger-scope-auto-widen.ts", atomic: 0, raw: 1, tool: 0, del: 0, classes: ["section-append"] },
  { module: "packages/engine/src/executor/workflow-step-failure-injection.ts", atomic: 0, raw: 2, tool: 0, del: 0, classes: ["section-injection"] },
  { module: "packages/engine/src/providers/mock-provider.ts", atomic: 0, raw: 1, tool: 1, del: 0, classes: ["mock-lane"] },
  { module: "packages/dashboard/src/routes/register-task-workflow-routes.ts", atomic: 2, raw: 0, tool: 0, del: 6, classes: ["generated-seed", "deletion"] },
  { module: "packages/dashboard/src/routes/task-restart-stage.ts", atomic: 0, raw: 0, tool: 0, del: 1, classes: ["deletion"] },
];

/** Strip block and line comments so a comment naming a primitive never registers as a site. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ""))
    .replace(/(^|[^:"'\\])\/\/[^\n]*/g, "$1");
}

const ATOMIC_CALL = /writePromptFileAtomic\s*\(/;
const ATOMIC_DECLARATION = /function\s+writePromptFileAtomic/;
const RAW_WRITE = /write(?:File|FileSync)\s*\(\s*(?:promptPath\b|join\([^\n]*"PROMPT\.md")/;
const TOOL_WRITE = /invokeTool\(\s*"write"/;
const DELETE_CALL = /\b(?:unlink|unlinkSync|rm|rmSync)\s*\(\s*(?:promptPath\b|join\([^\n]*"PROMPT\.md")/;

function scanFile(source: string): WriterSiteCounts {
  const counts: WriterSiteCounts = { atomic: 0, raw: 0, tool: 0, del: 0 };
  for (const rawLine of stripComments(source).split("\n")) {
    const line = rawLine.trim();
    if (ATOMIC_CALL.test(line) && !ATOMIC_DECLARATION.test(line)) counts.atomic += 1;
    if (RAW_WRITE.test(line)) counts.raw += 1;
    if (TOOL_WRITE.test(line)) counts.tool += 1;
    if (DELETE_CALL.test(line)) counts.del += 1;
  }
  return counts;
}

function* walkTypeScriptFiles(rootDir: string): Generator<string> {
  for (const entry of readdirSync(rootDir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "__tests__" || entry === "__test-utils__") continue;
    const fullPath = join(rootDir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      yield* walkTypeScriptFiles(fullPath);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
      yield fullPath;
    }
  }
}

function scanPackageRoot(rootDir: string): Map<string, WriterSiteCounts> {
  const discovered = new Map<string, WriterSiteCounts>();
  for (const file of walkTypeScriptFiles(rootDir)) {
    const counts = scanFile(readFileSync(file, "utf-8"));
    if (counts.atomic === 0 && counts.raw === 0 && counts.tool === 0 && counts.del === 0) continue;
    discovered.set(relative(REPO_ROOT, file), counts);
  }
  return discovered;
}

describe("PROMPT.md writer surface inventory (RUFU-948)", () => {
  it("registers every writer site: discovered set equals the registered table exactly", () => {
    const discovered = new Map<string, WriterSiteCounts>();
    for (const root of PACKAGE_SRC_ROOTS) {
      for (const [module, counts] of scanPackageRoot(join(REPO_ROOT, root))) {
        discovered.set(module, counts);
      }
    }

    const registered = new Map(WRITER_REGISTRY.map((row) => [row.module, row]));
    const unregistered = [...discovered.keys()].filter((module) => !registered.has(module));
    const staleRows = [...registered.keys()].filter((module) => !discovered.has(module));
    const drifted: string[] = [];
    for (const [module, counts] of discovered) {
      const row = registered.get(module);
      if (!row) continue;
      for (const key of ["atomic", "raw", "tool", "del"] as const) {
        if (counts[key] !== row[key]) {
          drifted.push(`${module}: ${key} discovered ${counts[key]} != registered ${row[key]}`);
        }
      }
    }

    expect(unregistered, `unregistered PROMPT.md writer sites (register them or justify them): ${unregistered.join(", ")}`).toEqual([]);
    expect(staleRows, `registry rows whose module no longer carries writer sites: ${staleRows.join(", ")}`).toEqual([]);
    expect(drifted, `registered counts drifted from measurement: ${drifted.join("; ")}`).toEqual([]);
  });

  it("is not vacuous: each package root yields at least one writer site", () => {
    for (const root of PACKAGE_SRC_ROOTS) {
      const discovered = scanPackageRoot(join(REPO_ROOT, root));
      expect(discovered.size, `${root} discovered zero writer sites - the scan is broken or the surface moved`).toBeGreaterThan(0);
    }
  });

  it("every registry row's module exists on disk", () => {
    for (const row of WRITER_REGISTRY) {
      expect(existsSync(join(REPO_ROOT, row.module)), `registry row names a missing module: ${row.module}`).toBe(true);
    }
  });

  it("every registry class names an existing proof test, or an explicitly exempted class", () => {
    for (const row of WRITER_REGISTRY) {
      for (const className of row.classes) {
        const proof = PROOF_CLASSES[className];
        if (proof) {
          expect(existsSync(join(REPO_ROOT, proof)), `class ${className} names a missing proof test: ${proof}`).toBe(true);
        } else {
          expect(PROOF_EXEMPT_CLASSES[className], `class ${className} has no proof and no named exemption`).toBeDefined();
        }
      }
    }
  });

  it("falsifiability: the scanner catches a planted unregistered site and ignores commented mentions", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "rufu-948-inventory-"));
    try {
      const planted = join(fixtureRoot, "planted-writer.ts");
      writeFileSync(planted, [
        "// FNXC:Fake 2026-12-09-11:01: this comment mentions writePromptFileAtomic(promptPath and",
        "// rm(promptPath and invokeTool(\"write\" - none of these are sites.",
        "export async function plant(promptPath: string): Promise<void> {",
        "  await writeFile(promptPath, \"# Task\\n\");",
        "}",
        "",
      ].join("\n"));
      const counts = scanFile(readFileSync(planted, "utf-8"));
      // The planted live call is caught; the three commented mentions are not.
      expect(counts.raw).toBe(1);
      expect(counts.atomic).toBe(0);
      expect(counts.tool).toBe(0);
      expect(counts.del).toBe(0);

      // A deletion-shaped plant is caught too, including the join-literal form.
      const plantedDelete = join(fixtureRoot, "planted-delete.ts");
      writeFileSync(plantedDelete, [
        "await rm(promptPath, { force: true });",
        "await rm(join(root, \".fusion\", \"tasks\", id, \"PROMPT.md\"), { force: true });",
        "",
      ].join("\n"));
      const deleteCounts = scanFile(readFileSync(plantedDelete, "utf-8"));
      expect(deleteCounts.del).toBe(2);

      // The atomic helper's own declaration line never registers as a site.
      const declaration = "export async function writePromptFileAtomic(promptPath: string, content: string): Promise<void> {}";
      expect(scanFile(declaration).atomic).toBe(0);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});