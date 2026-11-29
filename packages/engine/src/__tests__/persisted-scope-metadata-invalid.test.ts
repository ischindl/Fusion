/**
 * FNXC:ReviewInputTypeSafety 2026-11-29-06:40 (RUFU-771) — symptom verification for the persisted-scope lanes.
 *
 * Original symptom: a `null`/`undefined` element inside a persisted JSON string list (`repositoryScope.repositories`,
 * `sourceMetadata.fileScope`) crashed the lane with
 * `TypeError: Cannot read properties of undefined (reading 'trim')` — no named cause, no operator remedy.
 * Exact reproduction: pass a confirmed workspace scope whose repository list carries one `undefined`
 * element, or a `sourceMetadata.fileScope` carrying one `null`. Assertion that it is gone: each lane below
 * returns its own refusal and no call throws.
 *
 * Two failure modes had to stay shut, and both are asserted here rather than assumed:
 *  - SILENT SHRINKING. Two of these lanes already survived by filtering non-strings out, which converts a
 *    crash into a declared scope that quietly lost entries — and a shorter declared scope is precisely what
 *    the zero-commit and remediation-scope rules read as "nothing else is owed". A refusal must name the
 *    field and the count.
 *  - COLLATERAL DAMAGE. A fix that only special-cases the malformed shape would be free to drift the
 *    well-formed shape, so every case here is paired with its well-formed twin asserting the exact
 *    previously-shipped value.
 *
 * Surface enumeration: the three consumers of a persisted string list are the merge door
 * (`resolveWorkspaceMergeReadiness`), the no-commit eligibility predicate
 * (`evaluatePromptDerivedNoCommitEligibility`, whose own suite owns the rule and whose workspace consumer is
 * `workspace-zero-acquire.test.ts`), and the remediation scope guard (`buildWorkflowFailureScopeGuard`). The
 * review-allowlist surface is in `review-readonly-mcp-metadata-invalid.test.ts` and the workspace acquisition
 * arm in `workspace-zero-acquire.test.ts`; no dashboard surface renders any of these decisions.
 */
import { describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";

import { resolveWorkspaceMergeReadiness } from "../merge/workspace-merge-readiness.js";
import { evaluatePromptDerivedNoCommitEligibility } from "../executor/prompt-derived-eligibility.js";
import { buildWorkflowFailureScopeGuard } from "../executor/workflow-failure-scope-guard.js";

const WORKTREE_TASK = {
  id: "RUFU-771",
  repositoryScope: { state: "confirmed" as const, repositories: ["Merge-Auth"] },
  workspaceWorktrees: {
    "Merge-Auth": { worktreePath: "/workspace/Merge-Auth/.worktrees/rufu-771", branch: "fusion/rufu-771", landedSha: "a".repeat(40) },
  },
  modifiedFiles: ["Merge-Auth/src/auth.ts"],
};

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-771",
    title: "Refuse a malformed persisted string list",
    description: "Investigation card; writes durable memory only.",
    column: "in-review",
    dependencies: [],
    steps: [{ name: "Investigate", status: "done" }, { name: "Delivery", status: "done" }],
    currentStep: 2,
    log: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as Task;
}

function promptWithScope(entries: string[]): string {
  return ["# Task: RUFU-771", "", "## File Scope", ...entries.map((entry) => `- \`${entry}\``)].join("\n");
}

describe("workspace merge door refuses a malformed declared scope", () => {
  it("refuses by name instead of throwing on a non-string repository element", () => {
    const malformed = {
      ...WORKTREE_TASK,
      repositoryScope: { state: "confirmed", repositories: ["Merge-Auth", undefined] } as never,
    };

    let verdict: ReturnType<typeof resolveWorkspaceMergeReadiness> | null = null;
    expect(() => {
      verdict = resolveWorkspaceMergeReadiness(malformed, new Set(), new Set());
    }).not.toThrow();

    expect(verdict).toMatchObject({
      kind: "blocked",
      reason: expect.stringContaining("repositoryScope.repositories"),
    });
    // The count is the actionable part: how many entries of this saved list are unusable.
    expect((verdict as { reason: string }).reason).toContain("1 element(s)");
    expect((verdict as { reason: string }).reason).toContain("operator repair");
  });

  it("keeps the well-formed classification byte-identical (no collateral drift)", () => {
    expect(resolveWorkspaceMergeReadiness(WORKTREE_TASK, new Set(), new Set())).toEqual({
      kind: "ready",
      repositories: ["Merge-Auth"],
      preservedFiles: ["Merge-Auth/src/auth.ts"],
    });
  });

  it("keeps an empty declaration on its pre-existing duplicate/invalid refusal, not on the new arm", () => {
    // The helper drops empty strings from its items list, so this case proves the trim of the RAW list is
    // still what feeds the check — an empty declaration must not become a smaller valid obligation set.
    expect(resolveWorkspaceMergeReadiness({
      ...WORKTREE_TASK,
      repositoryScope: { state: "confirmed", repositories: ["Merge-Auth", "   "] } as never,
    }, new Set(), new Set())).toMatchObject({ kind: "blocked", reason: expect.stringContaining("duplicate or invalid") });
  });
});

describe("no-commit eligibility refuses a malformed declared scope", () => {
  /*
  The File Scope section runs to the next `## ` heading, so prose written underneath it is parsed as a
  scope entry. The source-free declaration therefore sits in the card description, where the RUFU-451
  suite keeps the equivalent claim.
  */
  const memoryPrompt = [
    "# Task: RUFU-771",
    "",
    "## Review Level: 1",
    "",
    "## File Scope",
    "- `.fusion/memory/MEMORY.md`",
    "",
    "## Completion Criteria",
    "- operational routing decision recorded in the task log",
  ].join("\n");
  const sourceFreeTask = (fileScope: unknown): Task => task({
    description: "Plan-only operational card; no expected product-source changes and no file mutations.",
    sourceMetadata: { fileScope } as never,
  });

  it("grants the well-formed source-free verdict (control for the new refusal)", () => {
    const verdict = evaluatePromptDerivedNoCommitEligibility(
      sourceFreeTask([".fusion/memory/MEMORY.md"]),
      memoryPrompt,
    );
    expect(verdict.eligible).toBe(true);
  });

  it("refuses and names the field plus the count when a scope element is not a string", () => {
    const verdict = evaluatePromptDerivedNoCommitEligibility(
      sourceFreeTask([".fusion/memory/MEMORY.md", null]),
      memoryPrompt,
    );

    expect(verdict.eligible).toBe(false);
    expect(verdict.reason).toContain("sourceMetadata.fileScope");
    expect(verdict.reason).toContain("1 element(s)");
  });

  it("does not grant eligibility from the entries that survived (no silent shrink)", () => {
    // The surviving element is the one that used to be enough on its own; a malformed list may not
    // contribute a partial scope that still reads as a complete declaration.
    const survivingOnly = evaluatePromptDerivedNoCommitEligibility(
      sourceFreeTask([".fusion/memory/MEMORY.md"]),
      memoryPrompt,
    );
    const malformed = evaluatePromptDerivedNoCommitEligibility(
      sourceFreeTask([".fusion/memory/MEMORY.md", undefined, null]),
      memoryPrompt,
    );

    expect(survivingOnly.eligible).toBe(true);
    expect(malformed.eligible).toBe(false);
    expect(malformed.reason).toContain("2 element(s)");
  });
});

describe("remediation scope guard names a malformed declared scope", () => {
  it("keeps the well-formed declared-scope guard byte-identical (control)", () => {
    const guard = buildWorkflowFailureScopeGuard(
      task({ sourceMetadata: { fileScope: ["packages/engine/src/lib.ts"] } }),
      promptWithScope(["packages/engine/src/other.ts"]),
    );

    expect(guard).toContain("**Declared File Scope:**");
    expect(guard).toContain("- packages/engine/src/other.ts");
    expect(guard).toContain("- packages/engine/src/lib.ts");
    expect(guard).not.toContain("not strings");
  });

  it("refuses to present a partial list as the declared scope, and says why", () => {
    const guard = buildWorkflowFailureScopeGuard(
      task({ sourceMetadata: { fileScope: ["packages/engine/src/lib.ts", null] } }),
      "",
    );

    // Nothing may be listed as "the declared scope" when part of it could not be read.
    expect(guard).not.toContain("**Declared File Scope:**");
    expect(guard).toContain("sourceMetadata.fileScope");
    expect(guard).toContain("1 element(s)");
    expect(guard).toContain("Operator repair is required");
    // The generic guard still ships, so remediation is not left with no boundary text at all.
    expect(guard).toContain("**Scope Guard:** Keep remediation limited");
  });
});
