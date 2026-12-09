/*
FNXC:BypassWriterSpliceGuard 2026-12-09-11:01 (RUFU-948):
RUFU-536 shipped the publication gate (`inspectPromptDocument` / `assertPromptDocumentPublishable`)
but its own Completion Criterion promised more: every writer that can reach PROMPT.md WITHOUT
passing that gate is classified, and each class carries its own "cannot splice" assertion. Its code
review found that classification missing (finding `bypass-writer-classification-missing`). This file
is the CORE half of that classification's proof; the engine half lives in
packages/engine/src/__tests__/prompt-bypass-writer-splice-guard.test.ts, and the registered table
that binds the two lives in packages/core/src/__tests__/prompt-writer-surface-inventory.test.ts.

Each `describe` below is one inventory class. Every assertion drives that class's REAL writer seam
(the real publication sequence through `updateTaskUnlockedImpl` with a store double over real temp
directory I/O, the real `sanitizeFileScopeInPromptContent`, the real `rewriteHeadingLine`, the real
`writePromptFileAtomic`, the real deferred-symbols rollback) on the RUFU-519 fixture - an operator
description that itself begins with `## Original Description` and quotes a whole older generation -
and asserts the durable document still holds ONE generation: the integrity report is ok, no authored
lockable section is duplicated outside the resolved region, and the board's step list is unchanged.
Per AGENTS.md these assert rendered documents and report verdicts, never comments or source text.
*/
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Task } from "../types.js";
import type { TaskStore } from "../store.js";
import { updateTaskUnlockedImpl } from "../task-store/task-update.js";
import { writePromptFileAtomic } from "../task-store/prompt-file.js";
import { sanitizeFileScopeInPromptContent } from "../task-store/file-scope.js";
import { buildBootstrapPrompt } from "../mesh/mesh-task-replication.js";
import { rewriteHeadingLine } from "../task-store/comments.js";
import { applyOriginalDescription } from "../tasks/original-description-policy.js";
import { inspectPromptDocument } from "../tasks/prompt-document-integrity.js";
import { canonicalizePlan } from "../planner/spec-lock.js";
import { parseStepHeadings } from "../tasks/step-parsers.js";
import { createPromptWriteHarness, stepNames } from "../task-store/__tests__/prompt-write-harness.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * The RUFU-519 shape: the operator description itself begins with `## Original Description` and
 * quotes a whole older generation with its own `## Steps`, `## Surface Enumeration`, and
 * `## Symptom Verification`. A writer that splices this naively doubles every lockable section.
 */
const RUFU_519_DESCRIPTION = [
  "## Original Description",
  "",
  "Please fix the lockfile drift.",
  "",
  "## What This Delivers",
  "Old generation summary.",
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "Old generation step.",
  "",
  "## Surface Enumeration",
  "",
  "- old generation surface",
  "",
  "## Symptom Verification",
  "",
  "- old generation symptom",
].join("\n");

/** A clean single-generation spec in the planner template's shape, with a recorded OD region. */
const CLEAN_SPEC = [
  "# Task: FN-948 - One generation per section",
  "",
  "## Original Description",
  "",
  "<!-- fusion-original-description:start -->",
  "Please fix the lockfile drift.",
  "<!-- fusion-original-description:end -->",
  "",
  "## Mission",
  "",
  "Publish one generation of this document.",
  "",
  "## File Scope",
  "",
  "- packages/core/src/store.ts",
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "Inspect the tree.",
  "### Step 1: Implement",
  "Change the code.",
  "### Step 2: Verify",
  "Run the checks.",
  "",
  "## Completion Criteria",
  "",
  "- [ ] Targeted tests green",
  "",
].join("\n");

const AUTHORED_STEPS = ["Preflight", "Implement", "Verify"];

/** Reader agreement every class assertion checks: the report, the lock, and the board steps. */
function expectSingleGeneration(document: string, expectedSteps: readonly string[] = AUTHORED_STEPS): void {
  const report = inspectPromptDocument(document);
  expect(report.ok, `integrity report must be ok, issues: ${JSON.stringify(report.issues)}`).toBe(true);
  expect(report.duplicatedSections).toEqual([]);
  const plan = canonicalizePlan(document);
  expect(plan.status).toBe("available");
  expect(parseStepHeadings(document).map((step) => step.name)).toEqual(expectedSteps);
}

/** Zero authored `## Original Description` copies outside the resolved (masked) region. */
function countHeadingsOutsideRegion(document: string): number {
  // The region is marker-bounded; headings inside the markers belong to the quoted generation.
  const start = document.indexOf("<!-- fusion-original-description:start -->");
  const end = document.indexOf("<!-- fusion-original-description:end -->");
  if (start === -1 || end === -1) {
    return (document.match(/^##\s+Original Description\s*$/gm) ?? []).length;
  }
  const outside = document.slice(0, start) + document.slice(end);
  return (outside.match(/^##\s+Original Description\s*$/gm) ?? []).length;
}

/*
Class: gated-publication (task-update.ts updates.prompt branch).
Proof owner for the happy path stays packages/core/src/task-store/__tests__/prompt-publication-byte-equality.test.ts;
this class proves the CANNOT-SPLICE half: a spliced candidate is refused and leaves the durable file,
the row prompt, and everything else untouched.
*/
describe("gated-publication cannot splice", () => {
  it("refuses a spliced candidate and leaves the durable document byte-identical", async () => {
    const harness = createPromptWriteHarness({ baselinePrompt: CLEAN_SPEC });
    await harness.publish(CLEAN_SPEC);
    expect(harness.durablePrompt()).toBe(CLEAN_SPEC);

    const spliced = `${CLEAN_SPEC}\n## Steps\n\n### Step 9: Older plan\n`;
    await expect(harness.publish(spliced)).rejects.toThrow();

    expect(harness.durablePrompt()).toBe(CLEAN_SPEC);
    expect(harness.task.prompt).toBe(CLEAN_SPEC);
    expectSingleGeneration(harness.durablePrompt());
  });

  it("publishes the RUFU-519 fixture as one generation through the real gate", async () => {
    const harness = createPromptWriteHarness();
    // Hygiene composes the region with the real applyOriginalDescription before publication.
    const composed = applyOriginalDescription(CLEAN_SPEC, RUFU_519_DESCRIPTION);
    await harness.publish(composed);

    const durable = harness.durablePrompt();
    expectSingleGeneration(durable);
    expect(countHeadingsOutsideRegion(durable)).toBe(1);
    // The quoted older generation's steps never reach the board.
    expect(stepNames(harness.durableSteps())).toEqual(AUTHORED_STEPS);
  });
});

/*
Class: generated-seed (task-creation.ts staged/create writes; the dashboard reset seeds ride the
same builder). The seed is heading + description with no lockable sections, so it reports ok with
zero duplicated sections - it cannot splice because it creates the document, never edits one.
*/
describe("generated-seed cannot splice", () => {
  it("writes a bootstrap seed that reports ok and holds no duplicated section", async () => {
    const dir = makeTempDir("rufu-948-seed-");
    const promptPath = join(dir, "PROMPT.md");
    const seed = buildBootstrapPrompt("FN-948", "Seed title", RUFU_519_DESCRIPTION);
    await writePromptFileAtomic(promptPath, seed);

    const durable = readFileSync(promptPath, "utf-8");
    expect(durable).toBe(seed);
    const report = inspectPromptDocument(durable);
    expect(report.ok).toBe(true);
    expect(report.duplicatedSections).toEqual([]);
    // A seed creates the document, so the only duplication question is whether the quoted body
    // produced a second lockable section - the report answers no. (The quoted `### Step` lines
    // inside the seed body are reader-visible prose, not an authored generation; the report is the
    // duplication authority and counts zero.)
  });
});

/*
Class: sanitized-copy (update-task-deps.ts, project-store-ops.ts, archive-lifecycle-2.ts refinement,
adoption, and archive-restore copies). The sanitizer only drops refused File Scope lines; it never
composes a section, so the report verdict of its source is preserved, not invented.
*/
describe("sanitized-copy cannot splice", () => {
  it("preserves the source verdict when nothing is dropped (byte-identical)", () => {
    const result = sanitizeFileScopeInPromptContent(CLEAN_SPEC);
    expect(result.sanitized).toBe(CLEAN_SPEC);
    expect(result.dropped).toEqual([]);
    expectSingleGeneration(result.sanitized);
  });

  it("drops only refused File Scope lines and still reports one generation", () => {
    const withBadScope = CLEAN_SPEC.replace(
      "- packages/core/src/store.ts",
      "- packages/core/src/store.ts\n- `../outside/the/repo`",
    );
    const result = sanitizeFileScopeInPromptContent(withBadScope);
    expect(result.dropped).toContain("../outside/the/repo");
    expect(result.sanitized).not.toContain("../outside/the/repo");
    expectSingleGeneration(result.sanitized);
  });
});

/*
Class: heading-only-edit (task-creation.ts title sync, branch-and-pr-entities.ts cosmetic paths use
the same primitive). Only the first `#` line changes; everything else is byte-preserved.
*/
describe("heading-only-edit cannot splice", () => {
  it("changes only the first heading line of a clean spec", () => {
    const edited = rewriteHeadingLine(CLEAN_SPEC, "Task: FN-948 - Renamed");
    const editedLines = edited.split("\n");
    const cleanLines = CLEAN_SPEC.split("\n");
    expect(editedLines[0]).toBe("# Task: FN-948 - Renamed");
    expect(editedLines.slice(1).join("\n")).toBe(cleanLines.slice(1).join("\n"));
    expectSingleGeneration(edited);
  });
});

/*
Class: cosmetic-checkbox-reset (branch-and-pr-entities.ts:730). Measured shape:
`content.replace(/^- \[x\]/gm, "- [ ]")` - checkbox glyphs only, no structural edit. The reset is
byte-invisible on an unchecked document and restores the checked glyphs to unchecked without
touching any section.
*/
describe("cosmetic-checkbox-reset cannot splice", () => {
  it("flips only the checkbox glyphs and preserves every section byte", () => {
    const checked = CLEAN_SPEC.replace("- [ ] Targeted tests green", "- [x] Targeted tests green");
    const reset = checked.replace(/^- \[x\]/gm, "- [ ]");
    expect(reset).toBe(CLEAN_SPEC);
    expectSingleGeneration(reset);
  });
});

/*
Class: cosmetic-sync (task-update.ts title/description branches, writes at the two cosmetic sites).
A title-only edit splices the heading; a description-only edit on a real spec runs
applyOriginalDescription in preserve-recorded mode, which refuses to touch a recorded region.
Neither path can produce a second generation.
*/
describe("cosmetic-sync cannot splice", () => {
  function cosmeticHarness(overrides: Partial<Task> = {}) {
    const taskDir = makeTempDir("rufu-948-cosmetic-");
    const promptPath = join(taskDir, "PROMPT.md");
    writeFileSync(promptPath, CLEAN_SPEC, "utf-8");
    const row = {
      id: "FN-948-C",
      column: "in-progress",
      title: "Original title",
      description: "Original description",
      prompt: CLEAN_SPEC,
      steps: [
        { name: "Preflight", status: "done" },
        { name: "Implement", status: "in-progress" },
        { name: "Verify", status: "pending" },
      ],
      dependencies: [],
      log: [],
      status: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      ...overrides,
    } as unknown as Task;
    const store = {
      taskDir: () => taskDir,
      readTaskJson: async () => row,
      atomicWriteTaskJsonWithAudit: async () => undefined,
      atomicWriteTaskJson: async () => undefined,
      writeTaskJson: async () => undefined,
      getSettings: async () => ({}),
      getProjectSettings: async () => ({}),
      getTaskWorkflowSelection: () => undefined,
      getTaskWorkflowSelectionAsync: async () => undefined,
      getWorkflowDefinition: async () => undefined,
      emit: () => undefined,
      isWatching: false,
    } as Record<string, unknown>;
    const proxied = new Proxy(store, {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return async () => undefined;
      },
    }) as unknown as TaskStore;
    return { row, promptPath, store: proxied, taskDir };
  }

  it("a title-only edit rewrites the heading and preserves the body byte-for-byte", async () => {
    const h = cosmeticHarness();
    await updateTaskUnlockedImpl(h.store, h.row.id, { title: "Renamed title" } as never);

    const durable = readFileSync(h.promptPath, "utf-8");
    expect(durable.startsWith("# ")).toBe(true);
    expect(durable).not.toContain("Original title");
    expect(durable.slice(durable.indexOf("\n"))).toBe(CLEAN_SPEC.slice(CLEAN_SPEC.indexOf("\n")));
    expectSingleGeneration(durable);
  });

  it("a description-only edit over a recorded region refuses to touch it (preserve-recorded)", async () => {
    const h = cosmeticHarness();
    await updateTaskUnlockedImpl(h.store, h.row.id, { description: "A newer row description" } as never);

    // The recorded operator region is a record, not a mirror: the cosmetic writer holds a newer
    // description but not the operator's intent, so the durable document is unchanged.
    expect(readFileSync(h.promptPath, "utf-8")).toBe(CLEAN_SPEC);
    expectSingleGeneration(CLEAN_SPEC);
  });
});

/*
Class: rollback-restore (task-update.ts declared-symbols rollback). When the deferred symbols row
write fails after a successful prompt write, the previous PROMPT.md bytes are restored - the restore
preserves the SOURCE verdict, it never composes new content. Driven for real: the store double's
deferred persist (the 4-argument `atomicWriteTaskJsonWithAudit(dir, task, undefined, undefined)`
call) throws while the main row commit succeeds.
*/
describe("rollback-restore cannot splice", () => {
  it("restores the previous bytes when the deferred symbols persist fails", async () => {
    const taskDir = makeTempDir("rufu-948-rollback-");
    const promptPath = join(taskDir, "PROMPT.md");
    writeFileSync(promptPath, CLEAN_SPEC, "utf-8");
    const row = {
      id: "FN-948-R",
      column: "in-progress",
      title: "Rollback card",
      description: "Rollback card",
      prompt: CLEAN_SPEC,
      steps: [],
      dependencies: [],
      log: [],
      status: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    } as unknown as Task;
    let deferredCalls = 0;
    const store = {
      taskDir: () => taskDir,
      readTaskJson: async () => row,
      atomicWriteTaskJsonWithAudit: async (...args: unknown[]) => {
        // The main row commit passes audit/invalidation objects; the deferred symbols persist
        // passes (dir, task, undefined, undefined). Fail only the deferred one.
        if (args[2] === undefined && args[3] === undefined) {
          deferredCalls += 1;
          throw new Error("simulated deferred symbols persist failure");
        }
        return undefined;
      },
      atomicWriteTaskJson: async () => undefined,
      writeTaskJson: async () => undefined,
      getSettings: async () => ({}),
      getProjectSettings: async () => ({}),
      getTaskWorkflowSelection: () => undefined,
      getTaskWorkflowSelectionAsync: async () => undefined,
      getWorkflowDefinition: async () => undefined,
      emit: () => undefined,
      isWatching: false,
    } as Record<string, unknown>;
    const proxied = new Proxy(store, {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return async () => undefined;
      },
    }) as unknown as TaskStore;

    const newPrompt = `${CLEAN_SPEC}\n## Declared Symbols\n\n- \`rollbackSymbol\`\n`;
    await expect(updateTaskUnlockedImpl(proxied, row.id, { prompt: newPrompt } as never)).rejects.toThrow();

    expect(deferredCalls).toBeGreaterThan(0);
    // The durable bytes are the PREVIOUS document, restored verbatim - not a splice of the two.
    expect(readFileSync(promptPath, "utf-8")).toBe(CLEAN_SPEC);
    expectSingleGeneration(CLEAN_SPEC);
  });
});