import { describe, expect, it, vi } from "vitest";
import { extractFileScopeTokens } from "@fusion/core";
import type { Task } from "@fusion/core";
import { planRemediationPlacement } from "@fusion/core";
import { appendReviewRemediationSteps, widenPromptFileScopeContent } from "../executor/append-review-remediation-steps.js";

/*
FNXC:FileScopeWriterReader 2026-12-13-10:44:
RUFU-1186 regression suite for the remediation writer of the `## File Scope` declaration.
`widenPromptFileScopeContent` used to hold two private rules over the same declaration: a
two-hash-only section end (`rest.search(/^##\s/m)`) and a whole-section backtick scan as the
"already declared" set. Both are gone; the writer now delegates to core's `locateFileScopeSection`
and `extractFileScopeTokens`, the exact pair `widenPromptFileScope` (and every other reader) uses.
Every placement assertion here uses `extractFileScopeTokens` as the oracle AND asserts position
against the successor heading, because "present in the string" is exactly what the pre-fix writer
failed at: a bullet written at the file's tail is present but undeclared.
*/

describe("widenPromptFileScopeContent (RUFU-1186 Symptom Case A: placement)", () => {
  /*
  The reported shape: only a ONE-hash heading follows the section, plus a fenced block carrying a
  `##` line and a backtick token. Pre-fix the private section end ran to end-of-document (or to the
  fenced `##` line), so the new bullet landed outside the section where no reader looks, and the
  fenced `## File Scope` heading even re-opened a quoted section.
  */
  it("writes the new bullet as the section's last line when only a one-hash heading follows", () => {
    const prompt = [
      "## File Scope",
      "",
      "- `src/declared.ts`",
      "",
      "# Appendix",
      "",
      "```text",
      "## File Scope",
      "- `src/quoted.ts`",
      "```",
      "",
    ].join("\n");

    const result = widenPromptFileScopeContent(prompt, ["src/new.ts"]);
    expect(result).toBeDefined();

    // The added bullet is the section's LAST line and appears BEFORE the one-hash heading.
    const bulletIdx = result!.indexOf("- `src/new.ts`");
    const appendixIdx = result!.indexOf("# Appendix");
    expect(bulletIdx).toBeGreaterThan(-1);
    expect(bulletIdx).toBeLessThan(appendixIdx);
    // The last non-empty line of the section body is the new bullet.
    const sectionBody = result!.slice(0, appendixIdx);
    const lastLine = sectionBody.trimEnd().split("\n").pop();
    expect(lastLine).toBe("- `src/new.ts`");

    // The shared oracle: old and new paths are declared; the fenced sample declares nothing.
    const tokens = extractFileScopeTokens(result!);
    expect(tokens).toContain("src/declared.ts");
    expect(tokens).toContain("src/new.ts");
    expect(tokens).not.toContain("src/quoted.ts");
  });

  it("does not open a `## File Scope` heading that only appears inside a fenced block", () => {
    const prompt = [
      "## Mission",
      "",
      "```markdown",
      "## File Scope",
      "- `src/quoted.ts`",
      "```",
      "",
      "## Steps",
      "1. Go.",
      "",
    ].join("\n");

    // No non-fenced section exists: the prompt is returned unchanged (accepted delta 3).
    expect(widenPromptFileScopeContent(prompt, ["src/new.ts"])).toBe(prompt);
  });

  it("keeps the section intact across a fenced block inside it and appends before the real successor heading", () => {
    const prompt = [
      "## File Scope",
      "",
      "- `src/declared.ts`",
      "",
      "```text",
      "## File Scope",
      "- `src/fenced.ts`",
      "```",
      "",
      "## Steps",
      "1. Go.",
      "",
    ].join("\n");

    const result = widenPromptFileScopeContent(prompt, ["src/new.ts"]);
    expect(result).toBeDefined();

    // The bullet sits inside the section: after the fence, before the real `## Steps`.
    const bulletIdx = result!.indexOf("- `src/new.ts`");
    const stepsIdx = result!.indexOf("## Steps");
    expect(bulletIdx).toBeGreaterThan(result!.indexOf("```text"));
    expect(bulletIdx).toBeLessThan(stepsIdx);

    const tokens = extractFileScopeTokens(result!);
    expect(tokens).toContain("src/declared.ts");
    expect(tokens).toContain("src/new.ts");
    // A backtick token inside a fenced block no longer counts as declared, and declares nothing.
    expect(tokens).not.toContain("src/fenced.ts");
  });
});

describe("widenPromptFileScopeContent (RUFU-1186 Symptom Case B: annotation dedupe)", () => {
  it("adds the annotation's second path instead of skipping it as already declared", () => {
    const prompt = [
      "## File Scope",
      "",
      "- `src/a.ts` -- pozri `src/b.ts`",
      "",
      "## Steps",
      "1. Go.",
      "",
    ].join("\n");

    const result = widenPromptFileScopeContent(prompt, ["src/b.ts"]);
    expect(result).toBeDefined();

    // src/b.ts is appended, not skipped.
    expect(result).toContain("- `src/b.ts`");
    // The operator's annotated bullet survives verbatim (no laundering).
    expect(result).toContain("- `src/a.ts` -- pozri `src/b.ts`");
    // Position: inside the section, before the successor heading.
    const bulletIdx = result!.indexOf("- `src/b.ts`");
    expect(bulletIdx).toBeLessThan(result!.indexOf("## Steps"));

    // The oracle: each path is declared exactly once.
    const tokens = extractFileScopeTokens(result!);
    expect(tokens.filter((token) => token === "src/a.ts")).toHaveLength(1);
    expect(tokens.filter((token) => token === "src/b.ts")).toHaveLength(1);
  });

  it("still treats a genuinely leading-declared path as declared and returns the prompt unchanged", () => {
    const prompt = "## File Scope\n\n- `src/declared.ts`\n\n## Steps\n1. Go.\n";
    expect(widenPromptFileScopeContent(prompt, ["src/declared.ts"])).toBe(prompt);
  });
});

describe("widenPromptFileScopeContent (RUFU-1186 remaining delta shapes)", () => {
  it("appends before a two-hash successor heading (ordinary shape stays green)", () => {
    const prompt = "## File Scope\n\n- `src/declared.ts`\n\n## Steps\n1. Go.\n";
    const result = widenPromptFileScopeContent(prompt, ["src/new.ts"]);
    expect(result).toBeDefined();
    expect(result!.indexOf("- `src/new.ts`")).toBeLessThan(result!.indexOf("## Steps"));
    const tokens = extractFileScopeTokens(result!);
    expect(tokens).toEqual(expect.arrayContaining(["src/declared.ts", "src/new.ts"]));
  });

  it("writes only into the FIRST real `## File Scope` section when a second one follows", () => {
    const prompt = [
      "## File Scope",
      "",
      "- `src/first.ts`",
      "",
      "## Notes",
      "",
      "## File Scope",
      "",
      "- `src/second.ts`",
      "",
    ].join("\n");

    const result = widenPromptFileScopeContent(prompt, ["src/new.ts"]);
    expect(result).toBeDefined();
    const bulletIdx = result!.indexOf("- `src/new.ts`");
    expect(bulletIdx).toBeLessThan(result!.indexOf("## Notes"));
    // The oracle reads the first section too, so both declared paths stay visible.
    const tokens = extractFileScopeTokens(result!);
    expect(tokens).toContain("src/first.ts");
    expect(tokens).toContain("src/new.ts");
  });

  it("treats a bare unbackticked bullet as declaring nothing and adds the backticked path", () => {
    const prompt = "## File Scope\n\n- src/guard.ts\n\n## Steps\n1. Go.\n";
    const result = widenPromptFileScopeContent(prompt, ["src/guard.ts"]);
    expect(result).toBeDefined();
    const tokens = extractFileScopeTokens(result!);
    // Exactly one declared entry: the newly written bullet. The bare line declares nothing.
    expect(tokens.filter((token) => token === "src/guard.ts")).toHaveLength(1);
  });

  it("writes into an empty section body with the unchanged empty-body insertion shape", () => {
    const prompt = "## File Scope\n\n## Steps\n1. Go.\n";
    const result = widenPromptFileScopeContent(prompt, ["src/new.ts"]);
    expect(result).toBeDefined();
    const bulletIdx = result!.indexOf("- `src/new.ts`");
    expect(bulletIdx).toBeGreaterThan(result!.indexOf("## File Scope"));
    expect(bulletIdx).toBeLessThan(result!.indexOf("## Steps"));
    expect(extractFileScopeTokens(result!)).toContain("src/new.ts");
  });

  it("returns the prompt unchanged for undefined/empty prompts and empty file lists", () => {
    expect(widenPromptFileScopeContent(undefined, ["src/a.ts"])).toBeUndefined();
    expect(widenPromptFileScopeContent("", ["src/a.ts"])).toBe("");
    const prompt = "## File Scope\n\n- `src/a.ts`\n";
    expect(widenPromptFileScopeContent(prompt, [])).toBe(prompt);
    expect(widenPromptFileScopeContent(prompt, ["  "])).toBe(prompt);
  });

  it("trims and de-duplicates the requested files before declaring them", () => {
    const prompt = "## File Scope\n\n- `src/a.ts`\n";
    const result = widenPromptFileScopeContent(prompt, [" src/new.ts ", "src/new.ts"]);
    expect(result).toBeDefined();
    const tokens = extractFileScopeTokens(result!);
    expect(tokens.filter((token) => token === "src/new.ts")).toHaveLength(1);
  });
});

/*
FNXC:FileScopeWriterReader 2026-12-13-10:44:
RUFU-1186 Symptom Case C: production reachability, not helper-only. The real
`appendReviewRemediationSteps` (the branch Code Review takes through the attemptClaim transaction at
append-review-remediation-steps.ts) must widen the declaration for the finding's file, using the
existing named-remediation harness shape from review-gated-remediation-steps.test.ts.
*/
describe("appendReviewRemediationSteps widens the declaration on the review lane (RUFU-1186 Case C)", () => {
  function subject(overrides: Partial<Task> = {}): Task {
    return {
      id: "FN-1186-C",
      column: "in-review",
      status: null,
      paused: false,
      worktree: "/tmp/fn-1186-case-c",
      prompt: "## File Scope\n\n- `src/a.ts` -- pozri `src/b.ts`\n",
      modifiedFiles: ["src/b.ts"],
      steps: [],
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        verdict: "REVISE",
        startedAt: "2026-12-13T02:24:00.000Z",
        completedAt: "2026-12-13T02:24:01.000Z",
      }],
      ...overrides,
    } as Task;
  }

  function storeFor(task: Task) {
    const logEntry = vi.fn(async () => undefined);
    return {
      logEntry,
      updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch)),
      getTask: vi.fn(async () => task),
      appendRemediationSteps: vi.fn(async (_id: string, candidates: readonly any[], options: { wave: number }) => {
        const placement = planRemediationPlacement(task.steps ?? [], candidates);
        task.steps = placement.steps;
        return { task, appended: candidates, appendedCount: candidates.length, wave: options.wave, ...placement };
      }),
      updateTaskAtomic: vi.fn(async (_id: string, callback: (current: Task) => Partial<Task> | null) => {
        const patch = callback(task);
        if (patch) Object.assign(task, patch);
        return task;
      }),
    };
  }

  it("declares the finding's file on the widened prompt after a named remediation appends", async () => {
    const task = subject();
    const store = storeFor(task);
    const outcome = await appendReviewRemediationSteps(
      { store: store as never, readTaskArtifact: async () => task.prompt, sendTaskBackForFix: vi.fn(async () => undefined) },
      task,
      {
        stepName: "Code Review",
        feedback: "fix the retry guard",
        phase: "pre-merge",
        status: "failed",
        verdict: "REVISE",
        nodeId: "code-review",
        findings: [{ id: "finding-b", title: "retry guard", body: "Reverse the guard", filePath: "src/b.ts", severity: "critical" }],
      },
      { attemptClaim: { revisionKey: "code-review", stepName: "Code Review", status: "failed", maxRevisions: "unbounded" } },
    );

    expect(outcome).toBe("appended");
    // The named fix step exists...
    expect(task.steps).toContainEqual(expect.objectContaining({
      status: "pending",
      remediation: expect.objectContaining({ filePath: "src/b.ts" }),
    }));
    // ...and the same revision-fenced mutation widened PROMPT.md: src/b.ts is now DECLARED, not
    // skipped as an annotation token, and the writer's bullet is inside the section.
    const tokens = extractFileScopeTokens(task.prompt!);
    expect(tokens).toContain("src/a.ts");
    expect(tokens).toContain("src/b.ts");
    expect(task.prompt).toContain("- `src/b.ts`");
  });
});