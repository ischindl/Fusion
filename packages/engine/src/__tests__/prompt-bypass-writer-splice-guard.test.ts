/*
FNXC:BypassWriterSpliceGuard 2026-12-09-11:01 (RUFU-948):
The ENGINE half of the RUFU-536 bypass-writer classification. RUFU-536 shipped the publication gate
(`inspectPromptDocument` / `assertPromptDocumentPublishable`) but its own Completion Criterion
promised more: every writer that can reach PROMPT.md WITHOUT passing that gate is classified, and
each class carries its own "cannot splice" assertion (code review finding
`bypass-writer-classification-missing`). This file is the proof owner for the engine-side classes:
section-append (merger-scope-auto-widen), section-injection (workflow-step-failure-injection, both
writers), finalize-hygiene (triage's hygiene composition, at its narrowest reachable exported owner),
and mock-lane (the mock provider's triage script). The core-side classes are proved in
packages/core/src/__tests__/prompt-bypass-writer-splice-guard.test.ts, and the registered table that
binds every class to its proof lives in
packages/core/src/__tests__/prompt-writer-surface-inventory.test.ts.

Every class drives its REAL writer seam on the RUFU-519 fixture - an operator description that
itself begins with `## Original Description` and quotes a whole older generation - and asserts the
durable document still holds ONE generation: the integrity report is ok, no lockable section is
duplicated outside the resolved region, and the board's step list is unchanged.

Named limitation (finalize-hygiene): `TriageProcessor`'s private hygiene composition method is not
reachable in-process without the full processor harness, so this file asserts the two exported
owners that compose the bytes it wraps - `applyOriginalDescription` (the region composer the
hygiene path uses, driven twice for idempotence) and `assertPromptDocumentPublishable` (the exact
predicate the hygiene admission self-check consults at its write site, triage.ts). The inventory
registers the class against this file and names that limitation here.
*/
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { appendAutoWidenedScopeToPrompt } from "../merge/merger-scope-auto-widen.js";
import { injectReviewAdvisoryNotes, injectWorkflowStepFailureInstructions } from "../executor/workflow-step-failure-injection.js";
import { resolveMockScript } from "../providers/mock-provider.js";
import {
  applyOriginalDescription,
  assertPromptDocumentPublishable,
  canonicalizePlan,
  inspectPromptDocument,
  parseStepHeadings,
  type Task,
  type TaskStore,
  type WorkflowReviewFinding,
} from "@fusion/core";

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
 * `## Symptom Verification`.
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

/** A clean single-generation spec with a recorded OD region and a File Scope section. */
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
  "- `packages/core/src/store.ts`",
  "",
  "## Acceptance Criteria",
  "",
  "- Targeted tests green",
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
].join("\n");

const AUTHORED_STEPS = ["Preflight", "Implement", "Verify"];

function expectSingleGeneration(document: string, expectedSteps: readonly string[] = AUTHORED_STEPS): void {
  const report = inspectPromptDocument(document);
  expect(report.ok, `integrity report must be ok, issues: ${JSON.stringify(report.issues)}`).toBe(true);
  expect(report.duplicatedSections).toEqual([]);
  const plan = canonicalizePlan(document);
  expect(plan.status).toBe("available");
  expect(parseStepHeadings(document).map((step) => step.name)).toEqual(expectedSteps);
}

/** A task directory holding `document` as PROMPT.md, plus the store doubles the writers pick from. */
function seedTaskDir(document: string, taskId: string): { fusionDir: string; taskDir: string; promptPath: string } {
  const fusionDir = makeTempDir("rufu-948-engine-");
  const taskDir = join(fusionDir, "tasks", taskId);
  mkdirSync(taskDir, { recursive: true });
  const promptPath = join(taskDir, "PROMPT.md");
  writeFileSync(promptPath, document, "utf-8");
  return { fusionDir, taskDir, promptPath };
}

function fakeStoreForTaskDir(fusionDir: string, taskDir: string): Pick<TaskStore, "getFusionDir" | "getTaskDir"> {
  return {
    getFusionDir: () => fusionDir,
    getTaskDir: () => taskDir,
  } as Pick<TaskStore, "getFusionDir" | "getTaskDir">;
}

function task(id: string): Task {
  return { id } as Task;
}

function openFinding(id: string, body: string): WorkflowReviewFinding {
  return { id, title: `Finding ${id}`, body, severity: "high" };
}

/*
Class: section-append (merger-scope-auto-widen.ts appendAutoWidenedScopeToPrompt).
The writer appends scope entries inside the existing `## File Scope` section only; it never
composes a new section, so the source verdict is preserved.
*/
describe("section-append cannot splice", () => {
  it("appends widened files inside the existing File Scope section", async () => {
    const h = seedTaskDir(CLEAN_SPEC, "FN-948-A");
    const store = fakeStoreForTaskDir(h.fusionDir, h.taskDir);
    const added = await appendAutoWidenedScopeToPrompt({ store, taskId: "FN-948-A", files: ["packages/engine/src/merge/merger-scope-auto-widen.ts"] });
    expect(added).toEqual(["packages/engine/src/merge/merger-scope-auto-widen.ts"]);

    const durable = readFileSync(h.promptPath, "utf-8");
    expect(durable).toContain("packages/engine/src/merge/merger-scope-auto-widen.ts");
    expect(durable.match(/^##\s+File Scope\s*$/gm)).toHaveLength(1);
    expectSingleGeneration(durable);
  });

  it("keeps one generation when the document carries the RUFU-519 fixture", async () => {
    const composed = applyOriginalDescription(CLEAN_SPEC, RUFU_519_DESCRIPTION);
    const h = seedTaskDir(composed, "FN-948-B");
    const store = fakeStoreForTaskDir(h.fusionDir, h.taskDir);
    await appendAutoWidenedScopeToPrompt({ store, taskId: "FN-948-B", files: ["packages/core/src/store.ts", "docs/testing.md"] });

    const durable = readFileSync(h.promptPath, "utf-8");
    expectSingleGeneration(durable);
    // The quoted older generation's steps never reach the board.
    expect(parseStepHeadings(durable).map((step) => step.name)).toEqual(AUTHORED_STEPS);
  });
});

/*
Class: section-injection (workflow-step-failure-injection.ts, BOTH writers).
Each writer replaces-or-appends its own heading-delimited section. The cannot-splice contract: a
second injection never produces two of the injector's own section, and never produces a second
copy of any LOCKABLE section.
*/
describe("section-injection cannot splice", () => {
  it("a second failure-injection replaces the existing section instead of splicing a second copy", async () => {
    const first = injectWorkflowStepFailureInstructions;
    const h = seedTaskDir(CLEAN_SPEC, "FN-948-C");
    const store = fakeStoreForTaskDir(h.fusionDir, h.taskDir);
    const t = task("FN-948-C");

    await first(store, t, "First failure feedback.", "Implement", { attempt: 1, max: 3 });
    const afterFirst = readFileSync(h.promptPath, "utf-8");
    expect(afterFirst.match(/^##\s+Workflow Step Failure\s*$/gm)).toHaveLength(1);
    expectSingleGeneration(afterFirst);

    await first(store, t, "Second failure feedback.", "Verify", { attempt: 2, max: 3 });
    const afterSecond = readFileSync(h.promptPath, "utf-8");
    expect(afterSecond.match(/^##\s+Workflow Step Failure\s*$/gm)).toHaveLength(1);
    expect(afterSecond).toContain("Second failure feedback.");
    expect(afterSecond).not.toContain("First failure feedback.");
    expectSingleGeneration(afterSecond);
  });

  it("a second advisory injection replaces the existing section instead of splicing a second copy", async () => {
    const h = seedTaskDir(CLEAN_SPEC, "FN-948-D");
    const store = fakeStoreForTaskDir(h.fusionDir, h.taskDir);
    const t = task("FN-948-D");

    await injectReviewAdvisoryNotes(store, t, "Plan Review", [openFinding("F-1", "First advisory body.")]);
    const afterFirst = readFileSync(h.promptPath, "utf-8");
    expect(afterFirst.match(/^##\s+Review Advisory Notes\s*$/gm)).toHaveLength(1);
    expectSingleGeneration(afterFirst);

    await injectReviewAdvisoryNotes(store, t, "Code Review", [openFinding("F-2", "Second advisory body.")]);
    const afterSecond = readFileSync(h.promptPath, "utf-8");
    expect(afterSecond.match(/^##\s+Review Advisory Notes\s*$/gm)).toHaveLength(1);
    expect(afterSecond).toContain("Second advisory body.");
    expect(afterSecond).not.toContain("First advisory body.");
    expectSingleGeneration(afterSecond);
  });

  it("injects into the RUFU-519 fixture without duplicating any lockable section", async () => {
    const composed = applyOriginalDescription(CLEAN_SPEC, RUFU_519_DESCRIPTION);
    const h = seedTaskDir(composed, "FN-948-E");
    const store = fakeStoreForTaskDir(h.fusionDir, h.taskDir);
    const t = task("FN-948-E");

    await injectWorkflowStepFailureInstructions(store, t, "Failure feedback.", "Implement", { attempt: 1 });
    await injectReviewAdvisoryNotes(store, t, "Plan Review", [openFinding("F-3", "Advisory body.")]);

    const durable = readFileSync(h.promptPath, "utf-8");
    expectSingleGeneration(durable);
    expect(durable.match(/^##\s+Workflow Step Failure\s*$/gm)).toHaveLength(1);
    expect(durable.match(/^##\s+Review Advisory Notes\s*$/gm)).toHaveLength(1);
  });

  /*
  The one case the class can genuinely splice: a reviewer finding whose body carries its own H2
  heading (`## Steps`, `### Step 99: ...`) renders verbatim into the injected section body, which
  would place a second copy of a lockable heading OUTSIDE the region. The writers therefore
  validate the composed string through `inspectPromptDocument` and WITHHOLD the write when the
  composition introduces a blocking integrity issue - the document on disk stays byte-identical.
  */
  it("withholds the write when a finding body would splice a second lockable section", async () => {
    const splicingBody = "Looks fine.\n\n## Steps\n\n### Step 99: Injected generation\nDo the wrong thing.";
    const h = seedTaskDir(CLEAN_SPEC, "FN-948-F");
    const store = fakeStoreForTaskDir(h.fusionDir, h.taskDir);
    const t = task("FN-948-F");

    await injectWorkflowStepFailureInstructions(store, t, "Feedback.", "Implement", { attempt: 1 }, [openFinding("F-4", splicingBody)]);
    // The spliced composition never landed: the durable bytes are the source document.
    expect(readFileSync(h.promptPath, "utf-8")).toBe(CLEAN_SPEC);
    expectSingleGeneration(readFileSync(h.promptPath, "utf-8"));

    await injectReviewAdvisoryNotes(store, t, "Code Review", [openFinding("F-5", splicingBody)]);
    expect(readFileSync(h.promptPath, "utf-8")).toBe(CLEAN_SPEC);
    expectSingleGeneration(readFileSync(h.promptPath, "utf-8"));
  });
});

/*
Class: finalize-hygiene (triage.ts hygiene composition). Named limitation: the private
TriageProcessor composition method is not reachable in-process without the full processor harness,
so this class asserts the two exported owners that compose the bytes it wraps:
`applyOriginalDescription` (the region composer, driven twice for idempotence) and
`assertPromptDocumentPublishable` (the exact predicate the hygiene admission self-check consults
at its write site). A truly spliced document is refused by that predicate; the recorded region is
a record, not a mirror, so re-applying hygiene never splices a second generation over it.
*/
describe("finalize-hygiene cannot splice", () => {
  it("re-applying the region composer over the RUFU-519 fixture is idempotent and stays one generation", () => {
    const once = applyOriginalDescription(CLEAN_SPEC, RUFU_519_DESCRIPTION);
    const twice = applyOriginalDescription(once, RUFU_519_DESCRIPTION);
    expect(twice).toBe(once);
    expectSingleGeneration(twice);
    // The quoted older generation's headings never become authored structure.
    const report = inspectPromptDocument(twice);
    expect(report.issues.filter((issue) => issue.kind === "original-description-heading-duplicated")).toEqual([]);
  });

  it("refuses a truly spliced document through the predicate the hygiene write site consults", () => {
    const spliced = `${CLEAN_SPEC}\n## Steps\n\n### Step 9: Older plan\n`;
    expect(() => assertPromptDocumentPublishable("FN-948-H", spliced)).toThrow();
    // The clean document passes the same predicate.
    expect(() => assertPromptDocumentPublishable("FN-948-H", CLEAN_SPEC)).not.toThrow();
  });
});

/*
Class: mock-lane (providers/mock-provider.ts triage script). Driven through the real exported
owner the script resolves from - `resolveMockScript({sessionPurpose:"triage"})` - with a capturing
`write` tool, so the asserted bytes are exactly what the mock provider hands the write tool.
*/
describe("mock-lane cannot splice", () => {
  it("the mock triage script writes a skeleton that reports one generation", async () => {
    const cwd = makeTempDir("rufu-948-mock-");
    let writtenPath = "";
    let writtenContent = "";
    const script = resolveMockScript({ sessionPurpose: "triage" });
    await script.run({
      sessionPurpose: "triage",
      prompt: "Mock triage prompt",
      options: { cwd } as never,
      tools: [{ name: "write" }] as never,
      taskId: "FN-948-G",
      invokeTool: async (name, args) => {
        if (name === "write") {
          writtenPath = String(args.path);
          writtenContent = String(args.content);
        }
        return undefined;
      },
    });

    expect(writtenPath).toContain(join(".fusion", "tasks", "FN-948-G", "PROMPT.md"));
    expect(writtenContent).toContain("# Task: FN-948-G");
    const report = inspectPromptDocument(writtenContent);
    expect(report.ok).toBe(true);
    expect(report.duplicatedSections).toEqual([]);
    const plan = canonicalizePlan(writtenContent);
    expect(plan.status).toBe("available");
  });
});