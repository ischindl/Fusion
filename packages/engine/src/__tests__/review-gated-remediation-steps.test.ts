import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStep } from "@fusion/core";
import { hasOpenEquivalentRemediationStep, planRemediationPlacement } from "@fusion/core";
import { deriveRemediationSteps } from "../executor/derive-remediation-steps.js";
import { appendReviewRemediationSteps } from "../executor/append-review-remediation-steps.js";

describe("deriveRemediationSteps", () => {
  const base = { gateStepId: "code-review", wave: 1, prompt: "## File Scope\n- `src/**`", changedFiles: [] } as const;

  it("turns each blocking code-review finding into title-labelled provenance-backed work", () => {
    const body = [
      "Reverse the guard before the retry executes.",
      "The current condition lets invalid retries proceed.",
    ].join("\n");
    const result = deriveRemediationSteps({
      ...base,
      gate: "Code Review",
      findings: [{ id: "finding-1", title: "wrong guard", body, filePath: "src/guard.ts", line: 8, severity: "critical" }],
    });
    expect(result.steps).toEqual([expect.objectContaining({
      name: "Fix: wrong guard",
      status: "pending",
      remediation: expect.objectContaining({
        gate: "Code Review",
        findingId: "finding-1",
        filePath: "src/guard.ts",
        line: 8,
        detail: body,
      }),
    })]);
    expect(result.steps[0]!.name).not.toContain("Reverse the guard");
    expect(result.steps[0]!.name).not.toContain("\n");
    expect(result.steps[0]!.name).not.toMatch(/test|verif|qa|review/i);
  });

  it("falls back to the body for a legacy code-review finding with a blank title", () => {
    const result = deriveRemediationSteps({
      ...base,
      gate: "Code Review",
      findings: [{ id: "legacy", title: " \n\t", body: "Preserve the fallback detail", filePath: "src/legacy.ts", severity: "critical" }],
    });

    expect(result.steps[0]).toMatchObject({
      name: "Fix: Preserve the fallback detail",
      remediation: { detail: "Preserve the fallback detail" },
    });
  });

  it("deduplicates code-review findings by durable body rather than title", () => {
    const result = deriveRemediationSteps({
      ...base,
      gate: "Code Review",
      findings: [
        { id: "same-1", title: "first headline", body: "Same durable finding body", filePath: "src/guard.ts", severity: "critical" },
        { id: "same-2", title: "second headline", body: "Same durable finding body", filePath: "src/guard.ts", severity: "critical" },
      ],
    });

    expect(result.steps.map((step) => step.name)).toEqual(["Fix: first headline", "Fix: second headline"]);
    expect(hasOpenEquivalentRemediationStep([result.steps[0]!], result.steps[1]!)).toBe(true);
  });

  it("uses titles for findings inside a confirmed workspace repository", () => {
    const result = deriveRemediationSteps({
      ...base,
      gate: "Code Review",
      prompt: "## File Scope\n- `repo-b/**`",
      confirmedRepositories: ["repo-a"],
      findings: [{ id: "workspace", title: "workspace guard", body: "Repair the workspace guard", filePath: "repo-a/src/x.ts", severity: "critical" }],
    });

    expect(result).toMatchObject({ outOfScope: [] });
    expect(result.steps[0]).toMatchObject({
      name: "Fix: workspace guard",
      remediation: { detail: "Repair the workspace guard", filePath: "repo-a/src/x.ts" },
    });
  });

  it("does not create work for non-blocking or out-of-scope findings", () => {
    const nonBlocking = deriveRemediationSteps({
      ...base, gate: "Code Review",
      findings: [{ id: "note", title: "note", body: "note", filePath: "src/a.ts", severity: "medium" }],
    });
    expect(nonBlocking.steps).toEqual([]);

    const upstream = deriveRemediationSteps({
      ...base, gate: "Code Review",
      findings: [{ id: "upstream", title: "upstream", body: "outside", filePath: "other/a.ts", severity: "critical" }],
    });
    expect(upstream).toMatchObject({ steps: [], reason: "upstream-out-of-scope" });
    expect(upstream.outOfScope).toEqual([{ filePath: "other/a.ts", detail: "outside" }]);
  });

  it("derives distinct verification files and a fallback when output has none", () => {
    const files = deriveRemediationSteps({ ...base, gate: "Verification", gateStepId: "verification", verificationCommandLabel: "testCommand", verificationOutput: "src/a.ts:3 failed\nsrc/b.ts:6 failed" });
    expect(files.steps.map((step) => step.remediation?.filePath)).toEqual(["src/a.ts", "src/b.ts"]);
    const fallback = deriveRemediationSteps({ ...base, gate: "Verification", gateStepId: "verification", verificationCommandLabel: "buildCommand", verificationOutput: "failed" });
    expect(fallback.steps).toHaveLength(1);
    expect(fallback.steps[0].name).toBe("Fix: Fix failing buildCommand");
  });

  /*
  FNXC:FileScopeSharedReader 2026-11-23-11:48 (RUFU-960):
  This lane is the second production consumer of the declared File Scope list, and it is the ONLY one
  for which an empty declared list is not a skip: emptiness drops the `matchesScope` clause from the
  `allowed` disjunction, so a candidate that is neither in `changedFiles` nor inside a confirmed
  repository is refused as upstream work. Because RUFU-960 routes the declared list through the shared
  core harvest, the shapes below are now decided the same way the board decides them. Each case names
  its pre-fix verdict, since on this lane the change moves a real disposition rather than silence.
  */
  it("honors a dash-annotated declaration and gives the finding its named fix step (symptom)", () => {
    const prompt = "## File Scope\n- `src/guard.ts` -- the retry guard\n";
    const result = deriveRemediationSteps({
      ...base, gate: "Code Review", prompt,
      findings: [{ id: "annotated", title: "wrong guard", body: "Reverse the guard", filePath: "src/guard.ts", severity: "critical" }],
    });

    expect(result.outOfScope).toEqual([]);
    expect(result).not.toHaveProperty("reason");
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({ name: "Fix: wrong guard", remediation: { filePath: "src/guard.ts" } });
  });

  it("harvests only the annotated path, not the annotation, when it refuses the annotation's file", () => {
    // No-widening control for the delegation: the annotation names a real second path, and the shared
    // harvest declares only the leading one, so that path stays outside scope exactly as it was while
    // the private rule harvested nothing at all.
    const prompt = "## File Scope\n- `packages/engine/src/guard.ts` -- see `packages/dashboard/app/Legacy.tsx`\n";
    const result = deriveRemediationSteps({
      ...base, gate: "Code Review", prompt,
      findings: [{ id: "annotation", title: "legacy guard", body: "Outside the declaration", filePath: "packages/dashboard/app/Legacy.tsx", severity: "critical" }],
    });

    expect(result).toMatchObject({ steps: [], reason: "upstream-out-of-scope" });
    expect(result.outOfScope).toEqual([{ filePath: "packages/dashboard/app/Legacy.tsx", detail: "Outside the declaration" }]);
  });

  it("refuses a candidate whose only declaration is a bare bullet (accepted narrowing)", () => {
    // Pre-fix the merger's private regex harvested `src/guard.ts` here and the step was created. The
    // shared harvest treats a bare bullet as prose, so the declared list is empty and this lane
    // refuses; the SAME input stays silent on the diff-scope surface, asserted in
    // __tests__/merger-diff-scope.test.ts. The appender widens PROMPT.md only for accepted steps, so
    // this file is never written back.
    const result = deriveRemediationSteps({
      ...base, gate: "Code Review", prompt: "## File Scope\n- src/guard.ts\n",
      findings: [{ id: "bare", title: "bare guard", body: "Declared without backticks", filePath: "src/guard.ts", severity: "critical" }],
    });

    expect(result).toMatchObject({ steps: [], reason: "upstream-out-of-scope" });
    expect(result.outOfScope).toEqual([{ filePath: "src/guard.ts", detail: "Declared without backticks" }]);
  });

  it("treats classifier-excluded declarations as no scope entry on this lane (accepted exclusion delta)", () => {
    // Pre-fix both private-rule harvests kept `.fusion/**` and the exclude-context bullet, so both
    // findings below got a named fix step. The classifier refuses each: `.fusion/` paths are metadata
    // evidence, and a bullet under an exclude line is context, not a write target.
    const fusion = deriveRemediationSteps({
      ...base, gate: "Code Review", prompt: "## File Scope\n- `packages/engine/src/**`\n- `.fusion/**`\n",
      findings: [{ id: "fusion", title: "metadata write", body: "Fusion metadata is evidence", filePath: ".fusion/tasks/RUFU-960/notes.md", severity: "critical" }],
    });
    expect(fusion).toMatchObject({ steps: [], reason: "upstream-out-of-scope" });
    expect(fusion.outOfScope).toEqual([{ filePath: ".fusion/tasks/RUFU-960/notes.md", detail: "Fusion metadata is evidence" }]);

    const excludedContext = deriveRemediationSteps({
      ...base, gate: "Code Review",
      prompt: ["## File Scope", "- `packages/engine/src/guard.ts`", "", "Do not edit generated files:", "- `packages/dashboard/app/generated.ts`", ""].join("\n"),
      findings: [{ id: "gen", title: "hand edit", body: "Generated output", filePath: "packages/dashboard/app/generated.ts", severity: "critical" }],
    });
    expect(excludedContext).toMatchObject({ steps: [], reason: "upstream-out-of-scope" });
    expect(excludedContext.outOfScope).toEqual([{ filePath: "packages/dashboard/app/generated.ts", detail: "Generated output" }]);

    // The exclude line is the whole difference: the identical bullet without it declares the file.
    const withoutExcludeLine = deriveRemediationSteps({
      ...base, gate: "Code Review",
      prompt: ["## File Scope", "- `packages/engine/src/guard.ts`", "- `packages/dashboard/app/generated.ts`", ""].join("\n"),
      findings: [{ id: "gen", title: "hand edit", body: "Generated output", filePath: "packages/dashboard/app/generated.ts", severity: "critical" }],
    });
    expect(withoutExcludeLine.outOfScope).toEqual([]);
    expect(withoutExcludeLine.steps).toHaveLength(1);
  });

  it("keeps the changedFiles clause of the disjunction working beside the shared declared list", () => {
    const result = deriveRemediationSteps({
      ...base, gate: "Code Review", prompt: "## File Scope\n- `src/declared.ts`\n", changedFiles: ["src/touched.ts"],
      findings: [{ id: "touched", title: "touched file", body: "Already modified by this card", filePath: "src/touched.ts", severity: "critical" }],
    });

    expect(result.outOfScope).toEqual([]);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({ name: "Fix: touched file", remediation: { filePath: "src/touched.ts" } });
  });
});

describe("review remediation release and fallback policy", () => {
  function subject(overrides: Partial<Task> = {}): Task {
    return {
      id: "FN-217-release",
      column: "in-review",
      status: null,
      paused: false,
      prompt: "## File Scope\n- `src/**`\n",
      modifiedFiles: [],
      steps: [],
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        verdict: "REVISE",
        startedAt: "2026-09-08T02:24:00.000Z",
        completedAt: "2026-09-08T02:24:01.000Z",
      }],
      ...overrides,
    } as Task;
  }

  function storeFor(task: Task, append?: readonly TaskStep[]) {
    const logEntry = vi.fn(async () => undefined);
    return {
      logEntry,
      updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch)),
      getTask: vi.fn(async () => task),
      appendRemediationSteps: vi.fn(async (_id: string, candidates: readonly TaskStep[], options: { wave: number }) => {
        const appended = [...(append ?? candidates)];
        const placement = planRemediationPlacement(task.steps ?? [], appended);
        task.steps = placement.steps;
        return { task, appended, appendedCount: appended.length, wave: options.wave, ...placement };
      }),
      updateTaskAtomic: vi.fn(async (_id: string, callback: (current: Task) => Partial<Task> | null) => {
        const patch = callback(task);
        if (patch) Object.assign(task, patch);
        return task;
      }),
    };
  }

  async function append(task: Task, store: ReturnType<typeof storeFor>, findings: any[] = []) {
    const outcome = await appendReviewRemediationSteps(
      { store: store as never, readTaskArtifact: async () => task.prompt, sendTaskBackForFix: vi.fn(async () => undefined) },
      task,
      { stepName: "Code Review", feedback: "advisory", phase: "pre-merge", status: "failed", verdict: "REVISE", nodeId: "code-review", findings },
      {
        attemptClaim: {
          revisionKey: "code-review",
          stepName: "Code Review",
          status: "failed",
          maxRevisions: "unbounded",
        },
      },
    );
    expect(task).toMatchObject({ status: null, paused: false });
    expect(task).not.toHaveProperty("awaitingApprovalReason");
    return outcome;
  }

  it("appends a fourth remediation wave when actionable evidence remains", async () => {
    const task = subject({ worktree: "/tmp/fn-236-wave-4", steps: [{ name: "prior", status: "done", remediation: { wave: 3, gate: "Code Review", gateStepId: "code-review", detail: "prior" } }] });
    const store = storeFor(task);
    await expect(append(task, store, [{ id: "wave-4", title: "guard", body: "fix guard", filePath: "src/a.ts", severity: "critical" }]))
      .resolves.toBe("appended");
    expect(task.steps).toContainEqual(expect.objectContaining({
      status: "pending",
      remediation: expect.objectContaining({ wave: 4 }),
    }));
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("keeps wave as provenance beyond ten remediation passes", async () => {
    const task = subject({ worktree: "/tmp/fn-236-wave-11", steps: [{ name: "prior", status: "done", remediation: { wave: 10, gate: "Code Review", gateStepId: "code-review", detail: "prior" } }] });
    const store = storeFor(task);
    await expect(append(task, store, [{ id: "wave-11", title: "guard", body: "fix another guard", filePath: "src/b.ts", severity: "critical" }]))
      .resolves.toBe("appended");
    expect(task.steps).toContainEqual(expect.objectContaining({
      status: "pending",
      remediation: expect.objectContaining({ wave: 11 }),
    }));
  });

  it("turns an out-of-scope Code Review finding into a repairable fallback step", async () => {
    const task = subject({ worktree: "/tmp/fn-267-outside" });
    const store = storeFor(task);
    await expect(append(task, store, [{ id: "outside", title: "outside", body: "fix outside", filePath: "other/a.ts", severity: "critical" }]))
      .resolves.toBe("appended");
    expect(task.steps).toContainEqual(expect.objectContaining({
      status: "pending",
      remediation: expect.objectContaining({
        gate: "Code Review",
        findingId: "missing-code-review-fix-steps",
        detail: expect.stringContaining("without usable file-scoped Fix steps"),
      }),
    }));
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("turns a finding-less Code Review REVISE into a repairable fallback step", async () => {
    const task = subject({ worktree: "/tmp/fn-267-missing" });
    const store = storeFor(task);
    await expect(append(task, store)).resolves.toBe("appended");
    expect(task.steps).toContainEqual(expect.objectContaining({
      name: "Fix: Turn Code Review feedback into actionable fixes",
      status: "pending",
      remediation: expect.objectContaining({
        gate: "Code Review",
        findingId: "missing-code-review-fix-steps",
      }),
    }));
  });

  it("releases duplicate-only remediation with no pending work", async () => {
    const task = subject({
      steps: [{
        name: "Fix: fix guard",
        status: "pending",
        remediation: { wave: 1, gate: "Code Review", gateStepId: "code-review", findingId: "same", filePath: "src/a.ts", detail: "fix guard" },
      }],
    });
    const store = storeFor(task, []);
    await expect(append(task, store, [{ id: "same", title: "guard", body: "fix guard", filePath: "src/a.ts", severity: "critical" }]))
      .resolves.toBe("duplicate-no-new-work");
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("releases a workspace remediation whose checkout is missing", async () => {
    const task = subject({
      repositoryScope: { state: "confirmed", revision: 1, repositories: ["Merge"] } as never,
      workspaceWorktrees: { Merge: {} } as never,
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        verdict: "REVISE",
        repositoryScopeRevision: 1,
        repositoryReviewOutcomes: [{
          repository: "Merge",
          status: "REVIEWED",
          verdict: "REVISE",
          fingerprint: "tree-1",
          findings: [{ id: "workspace", title: "guard", body: "fix guard", filePath: "src/a.ts", severity: "critical" }],
        }],
      }] as never,
    });
    const store = storeFor(task);
    await expect(append(task, store, [{ id: "workspace", title: "guard", body: "fix guard", filePath: "src/a.ts", severity: "critical" }]))
      .resolves.toBe("released-workspace-worktree-missing");
    expect(store.logEntry).toHaveBeenCalledWith(task.id, "Review remediation released as non-blocking", "review-remediation-workspace-worktree-missing");
  });
});
