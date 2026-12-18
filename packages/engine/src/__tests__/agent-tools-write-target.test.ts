/**
 * RUFU-281 — per-tool proof of the cross-card write contract.
 *
 * FNXC:CrossCardWriteAuth 2026-09-23-22:56:
 * Every coordinator write tool must honour an explicit `task_id` or refuse it with a named reason and zero
 * bytes written; silently ignoring a supplied target is the defect (measured: `fn_task_log` with
 * `task_id:"RUFU-275"` reported success while writing the session-bound card). The pinned runtime forwards
 * undeclared arguments verbatim — `validateToolArguments` structured-clones the caller's object and
 * `Value.Convert` keeps unknown keys — so these tests hand `execute` the same shape the model actually
 * sends, declared target field or not. Each assertion is about bytes: which card a store write named, or
 * that no store call happened at all.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TaskStore } from "@fusion/core";

const { loadWorkspaceConfig, promoteHeldTask } = vi.hoisted(() => ({
  loadWorkspaceConfig: vi.fn(),
  promoteHeldTask: vi.fn(),
}));
import {
  createArtifactRegisterTool,
  createInstallWorktreeDependenciesTool,
  createTaskBoostTool,
  createTaskDocumentReadTool,
  createTaskDocumentWriteTool,
  createTaskFileScopeAddTool,
  createTaskLogTool,
  createTaskLogToolWithContext,
  createTaskPromoteTool,
  createTaskPromptWriteTool,
  createTaskQueueStandingTool,
  createTaskUpdateTool,
  createWorkflowSelectTool,
} from "../agent-tools.js";
import { createTaskUpdateTool as createExecutorTaskUpdateTool } from "../executor/create-task-update-tool.js";
import { createTaskDoneTool } from "../executor/create-task-done-tool.js";
import { createReviewDisputeTool } from "../executor/create-review-dispute-tool.js";
import { createRunVerificationTool } from "../execution/run-verification-tool.js";
import { createReportBuildFailureTool } from "../merger.js";
import { deriveMergeDurableWriteCallSites } from "./_merge-durable-write-callsites.js";

vi.mock("@fusion/core", async (importOriginal) => {
  const { createEngineCoreMock } = await import("../test/mockCore.js");
  return createEngineCoreMock(() => importOriginal<typeof import("@fusion/core")>(), { loadWorkspaceConfig });
});

vi.mock("../execution/hold-release.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../execution/hold-release.js")>();
  return { ...actual, promoteHeldTask };
});

const BOUND = "RUFU-269";
const OTHER = "RUFU-275";

function storeFake(overrides: Record<string, unknown> = {}) {
  return {
    logEntry: vi.fn(async () => {}),
    upsertTaskDocument: vi.fn(async () => ({ id: "doc-1", taskId: BOUND, key: "plan", content: "c", revision: 1, contentHash: `sha256:${"a".repeat(64)}`, author: "agent", createdAt: "", updatedAt: "" })),
    getTaskDocuments: vi.fn(async () => []),
    getTask: vi.fn(async (id: string) => ({ id, prompt: "## File Scope\n- `a.ts`\n" })),
    updateTask: vi.fn(async (id: string) => ({ id })),
    updateTaskUnlocked: vi.fn(async (id: string) => ({ id })),
    updateStep: vi.fn(async (id: string) => ({ id })),
    updateTaskCustomFields: vi.fn(async () => ({ ok: true })),
    updateTaskAtomic: vi.fn(async () => ({})),
    selectTaskWorkflowAndReconcile: vi.fn(async (id: string) => ({ id, enabledWorkflowSteps: [], reconciliation: { rehomedFrom: null, preserved: true, fromColumn: "hold", toColumn: "todo" } })),
    getTaskWorkflowSelection: vi.fn(async () => undefined),
    isBackendMode: vi.fn(() => false),
    ...overrides,
  } as unknown as TaskStore & Record<string, ReturnType<typeof vi.fn>>;
}

async function run(tool: { execute?: (...args: any[]) => any }, params: unknown) {
  return tool.execute!("call-1", params as never);
}

function textOf(result: { content?: Array<{ text?: string }> }) {
  return (result?.content ?? []).map((entry) => entry.text ?? "").join("\n");
}

describe("symptom: the RUFU-275 incident", () => {
  /*
  FNXC:CrossCardWriteAuth 2026-09-23-22:56:
  The reported failure, reproduced exactly: a session bound to one card called `fn_task_log` with
  `task_id:"RUFU-275"`, was reported success, and wrote the bound card's log — so the target card's history
  stayed empty while the agent believed it had written there. Both halves of the fix are asserted here: the
  named card receives the bytes, and the bound card receives none.
  */
  it("writes the card the call named and leaves the bound card's log untouched", async () => {
    const store = storeFake();
    const result = await run(createTaskLogTool(store, BOUND), { message: "incident note", task_id: OTHER });

    expect(result.isError).toBeFalsy();
    const writtenTargets = store.logEntry.mock.calls.map((call) => call[0]);
    expect(writtenTargets).toEqual([OTHER]);
    expect(writtenTargets).not.toContain(BOUND);
  });

  it("a refusing tool leaves every card's bytes untouched and says so", async () => {
    const store = storeFake();
    const result = await run(createTaskPromptWriteTool(store, BOUND), { content: "# Spec", task_id: OTHER });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`Nothing was written to ${OTHER}`);
    for (const key of ["logEntry", "updateTask", "updateTaskUnlocked", "upsertTaskDocument"] as const) {
      expect(store[key].mock.calls, `${key} must hold zero bytes after the refusal}`).toHaveLength(0);
    }
  });

  /*
  FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
  RUFU-281's reviewer found the second incident on this card by hand: the same call shape with a target made
  only of whitespace was reported SUCCESSFUL and wrote the session's own card, because the seam read a blank
  as "no target named". The original block above proves a foreign id no longer misfiles; this proves the
  other way a named target can go wrong -- a miss WITHIN the card, which no foreign-id sweep can see.
  "" is deliberately absent here: it is the documented "no target" sentinel and still writes the bound card.
  */
  it("a blank target is refused and leaves the bound card's log untouched too", async () => {
    for (const blank of ["   ", "\t", "\n"]) {
      const store = storeFake();
      const result = await run(createTaskLogTool(store, BOUND), { message: "blank-target note", task_id: blank });

      expect(result.isError, `blank target ${JSON.stringify(blank)} was accepted`).toBe(true);
      expect(result.details).toMatchObject({ writeTarget: "refused", refusalCode: "unsafe-target-id" });
      expect(store.logEntry.mock.calls, `a blank target still wrote a log entry`).toHaveLength(0);
    }
  });
});

describe("fn_task_log — honours an explicit target", () => {
  it("writes the named card", async () => {
    const store = storeFake();
    const result = await run(createTaskLogTool(store, BOUND), { message: "cross-card note", task_id: OTHER });
    expect(store.logEntry).toHaveBeenCalledTimes(1);
    expect(store.logEntry).toHaveBeenCalledWith(OTHER, "cross-card note", undefined);
    expect(result.isError).toBeFalsy();
  });

  it("keeps writing the bound card when no target is named", async () => {
    const store = storeFake();
    await run(createTaskLogTool(store, BOUND), { message: "local note" });
    expect(store.logEntry).toHaveBeenCalledWith(BOUND, "local note", undefined);
  });

  it("refuses an id that cannot name a card and writes no log entry", async () => {
    const store = storeFake();
    const result = await run(createTaskLogTool(store, BOUND), { message: "x", task_id: `../${OTHER}` });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Nothing was written");
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("refuses a blank target on the run-context lane too, writing no entry", async () => {
    const store = storeFake();
    const tool = createTaskLogToolWithContext(store, BOUND, { runId: "run-1", nodeId: null });
    const result = await run(tool, { message: "ctx blank", task_id: "   " });
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ writeTarget: "refused", refusalCode: "unsafe-target-id" });
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("honours the target through the run-context variant too", async () => {
    const store = storeFake();
    const tool = createTaskLogToolWithContext(store, BOUND, { runId: "run-1", nodeId: null });
    await run(tool, { message: "ctx note", task_id: OTHER });
    expect(store.logEntry).toHaveBeenCalledTimes(1);
    expect(store.logEntry.mock.calls[0]![0]).toBe(OTHER);
  });
});

describe("fn_task_document_write / read — honour an explicit target", () => {
  it("writes and reads the named card", async () => {
    const store = storeFake();
    const write = await run(createTaskDocumentWriteTool(store, BOUND), { key: "notes", content: "hello", task_id: OTHER });
    expect(write.isError).toBeFalsy();
    expect(store.upsertTaskDocument.mock.calls[0]![0]).toBe(OTHER);

    await run(createTaskDocumentReadTool(store, BOUND), { task_id: OTHER });
    expect(store.getTaskDocuments.mock.calls[0]![0]).toBe(OTHER);
  });

  it("keeps the CAS preconditions on the honoured target", async () => {
    const store = storeFake();
    await run(createTaskDocumentWriteTool(store, BOUND), {
      key: "notes",
      content: "hello",
      task_id: OTHER,
      expected_revision: 4,
    });
    expect(store.upsertTaskDocument.mock.calls[0]![1]).toMatchObject({ expectedRevision: 4 });
  });

  it("refuses conflicting spellings without touching the store", async () => {
    const store = storeFake();
    const result = await run(createTaskDocumentWriteTool(store, BOUND), { key: "notes", content: "x", task_id: OTHER, id: "FN-1" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("conflicting targets");
    expect(store.upsertTaskDocument).not.toHaveBeenCalled();
  });

  /*
  FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
  The blank case of this family, and the ordering that makes it a refusal rather than a rescue: a whitespace
  `task_id` beside a perfectly honourable foreign `id` must NOT collapse into "the caller meant the other one".
  The two spellings disagree and one of them is unusable, so no reading of intent survives that picks a card.
  */
  it("refuses a blank task_id beside a valid id spelling, writing no document", async () => {
    const store = storeFake();
    const result = await run(createTaskDocumentWriteTool(store, BOUND), { key: "notes", content: "x", task_id: "   ", id: OTHER });
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ writeTarget: "refused", refusalCode: "unsafe-target-id" });
    expect(store.upsertTaskDocument).not.toHaveBeenCalled();

    const readStore = storeFake();
    const read = await run(createTaskDocumentReadTool(readStore, BOUND), { task_id: "   " });
    expect(read.isError).toBe(true);
    expect(readStore.getTaskDocuments).not.toHaveBeenCalled();
  });

  it("refuses a blank target on the write side without touching either card's documents", async () => {
    const store = storeFake();
    const result = await run(createTaskDocumentWriteTool(store, BOUND), { key: "notes", content: "x", task_id: "   " });
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ writeTarget: "refused", refusalCode: "unsafe-target-id" });
    expect(store.upsertTaskDocument).not.toHaveBeenCalled();
  });
});

describe("refusing tools write nothing for a foreign target", () => {
  const cases: Array<{ name: string; refusalTarget: string; build: (store: TaskStore) => { execute?: (...args: any[]) => any }; params: Record<string, unknown> }> = [
    {
      name: "fn_task_prompt_write",
      refusalTarget: "fn_task_prompt_write",
      build: (store) => createTaskPromptWriteTool(store, BOUND),
      params: { content: "# Replacement spec" },
    },
    {
      name: "fn_task_file_scope_add",
      refusalTarget: "fn_task_file_scope_add",
      build: (store) => createTaskFileScopeAddTool(store, BOUND),
      params: { files: ["packages/engine/src/x.ts"] },
    },
    {
      name: "fn_task_update (board lane)",
      refusalTarget: "fn_task_update",
      build: (store) => createTaskUpdateTool(store, BOUND),
      params: { step: 1, status: "done", summary: "did the thing" },
    },
    {
      name: "fn_install_worktree_dependencies",
      refusalTarget: "fn_install_worktree_dependencies",
      build: (store) => createInstallWorktreeDependenciesTool(store, BOUND, {
        rootDir: "/repo",
        runConfiguredCommand: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
        getSettings: async () => ({}),
      }),
      params: { decision: "install", command: "pnpm install" },
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.name} refuses a foreign task_id and performs no store call`, async () => {
      const store = storeFake();
      const result = await run(testCase.build(store), { ...testCase.params, task_id: OTHER });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(testCase.refusalTarget);
      expect(textOf(result)).toContain(`Nothing was written to ${OTHER}`);
      for (const key of ["logEntry", "upsertTaskDocument", "updateTask", "updateTaskUnlocked", "updateStep", "updateTaskCustomFields"]) {
        expect(store[key], `${key} must not run after a refused target`).not.toHaveBeenCalled();
      }
    });
  }

  it("still writes the bound card for the same calls with no target", async () => {
    const store = storeFake();
    await run(createTaskUpdateTool(store, BOUND), { step: 1, status: "done", summary: "did the thing" });
    expect(store.updateStep).toHaveBeenCalledTimes(1);
    expect(store.updateStep.mock.calls[0]![0]).toBe(BOUND);
  });

  it("names the bound card in the refusal so the caller can retry correctly", async () => {
    const store = storeFake();
    const result = await run(createTaskPromptWriteTool(store, BOUND), { content: "# Spec", task_id: OTHER });
    expect(textOf(result)).toContain(BOUND);
    expect(result.details).toMatchObject({ writeTarget: "refused", refusalCode: "cross-card-target", boundTaskId: BOUND, requestedTaskId: OTHER });
  });
});

describe("executor-lane write tools refuse a foreign target before any write", () => {
  it("fn_task_update (executor lane) leaves the step ledger untouched", async () => {
    const store = storeFake();
    const tool = createExecutorTaskUpdateTool(
      { store, resolveTaskCustomFieldDefs: async () => undefined, loopRecoveryState: new Map() },
      BOUND,
      new Map(),
      { current: null },
    );
    const result = await run(tool, { step: 1, status: "done", summary: "wrote another card's step", task_id: OTHER });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Nothing was written to OTHER".replace("OTHER", OTHER));
    expect(store.updateStep).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("fn_task_done neither completes nor parks another card", async () => {
    const store = storeFake();
    const onDone = vi.fn();
    const tool = createTaskDoneTool(
      {
        store,
        getRunContextFor: () => undefined,
        workflowLifecycleMovesInFlight: new Set(),
        persistTokenUsage: async () => {},
        getTaskCompletionBlocker: async () => undefined,
        evaluateTaskVerdictProviders: async () => ({ ok: true }),
        verifyWorktreeInvariants: async () => ({ ok: true }),
      } as never,
      BOUND,
      "/repo",
      "# spec",
      new Map(),
      onDone,
    );
    const result = await run(tool, { outcome: "completed", summary: "done over there", task_id: OTHER });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(OTHER);
    expect(onDone).not.toHaveBeenCalled();
    for (const key of ["updateTask", "updateTaskUnlocked", "updateStep", "updateTaskAtomic", "logEntry"]) {
      expect(store[key], `${key} must not run after a refused target`).not.toHaveBeenCalled();
    }
  });

  it("fn_review_dispute does not annotate another card's review", async () => {
    const store = storeFake();
    const tool = createReviewDisputeTool({ store, getRunContextFor: () => undefined }, BOUND);
    const result = await run(tool, { findingId: "f-1", rationale: "not my card's finding", task_id: OTHER });
    expect(result.isError).toBe(true);
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
  });
});

describe("lane-local write tools refuse a foreign target", () => {
  let tempDir: string | undefined;
  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("fn_run_verification refuses before executing the command", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rufu281-verify-"));
    const marker = join(tempDir, "wrote-a-file");
    const tool = createRunVerificationTool({
      worktreePath: tempDir,
      rootDir: tempDir,
      taskId: BOUND,
      recordActivity: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    const result = await run(tool, { command: `touch ${marker}`, scope: "package", task_id: OTHER });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`Nothing was written to ${OTHER}`);
    expect(existsSync(marker)).toBe(false);
  });

  it("fn_run_verification still runs for the bound card", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rufu281-verify-ok-"));
    const marker = join(tempDir, "ran");
    const tool = createRunVerificationTool({
      worktreePath: tempDir,
      rootDir: tempDir,
      taskId: BOUND,
      recordActivity: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const result = await run(tool, { command: `touch ${marker}`, scope: "package" });
    expect(result.details).toMatchObject({ success: true });
    expect(existsSync(marker)).toBe(true);
  });

  it("fn_report_build_failure refuses without flipping the merge verdict", async () => {
    const report = vi.fn();
    const tool = createReportBuildFailureTool(BOUND, report);

    const refused = await run(tool, { message: "build broke over there", task_id: OTHER });
    expect(refused.isError).toBe(true);
    expect(report).not.toHaveBeenCalled();

    const accepted = await run(tool, { message: "build broke here" });
    expect(accepted.isError).toBeFalsy();
    expect(report).toHaveBeenCalledWith("build broke here");
  });
});

/*
FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
The blank-target member of every refusing family, one table so no lane is covered by a prose claim. RUFU-281's
reviewer could only report the seam because each lane's own test asked about a foreign id; a blank is the shape
those tables never sent, and it is the shape the seam used to read as "no target named" -- so a refusing tool
could refuse a foreign card and still write its own. The assertion is the same for every row: a failed call in
the refusal namespace, and the write or command that row exists to protect did not happen at all. Asserted as
structure and disposition, never as the sentence.
*/
describe("every refusing lane refuses a blank target and performs no write", () => {
  const blankCases: Array<{ name: string; build: (store: TaskStore, dir?: string) => { execute?: (...args: any[]) => any }; params: Record<string, unknown>; observe: (store: TaskStore & Record<string, ReturnType<typeof vi.fn>>, extra: { dir?: string }) => void }> = [
    {
      name: "fn_task_prompt_write",
      build: (store) => createTaskPromptWriteTool(store, BOUND),
      params: { content: "# Replacement spec" },
      observe: (store) => {
        for (const key of ["updateTask", "updateTaskUnlocked", "logEntry"]) expect(store[key]).not.toHaveBeenCalled();
      },
    },
    {
      name: "fn_task_file_scope_add",
      build: (store) => createTaskFileScopeAddTool(store, BOUND),
      params: { files: ["packages/engine/src/x.ts"] },
      observe: (store) => expect(store.updateTask).not.toHaveBeenCalled(),
    },
    {
      name: "fn_task_update (board lane)",
      build: (store) => createTaskUpdateTool(store, BOUND),
      params: { step: 1, status: "done", summary: "did the thing" },
      observe: (store) => expect(store.updateStep).not.toHaveBeenCalled(),
    },
    {
      name: "fn_task_update (executor lane)",
      build: (store) => createExecutorTaskUpdateTool({ store, resolveTaskCustomFieldDefs: async () => undefined, loopRecoveryState: new Map() }, BOUND, new Map(), { current: null }),
      params: { step: 1, status: "done", summary: "wrote a step on a blank target" },
      observe: (store) => {
        expect(store.updateStep).not.toHaveBeenCalled();
        expect(store.updateTask).not.toHaveBeenCalled();
      },
    },
    {
      name: "fn_review_dispute",
      build: (store) => createReviewDisputeTool({ store, getRunContextFor: () => undefined }, BOUND),
      params: { findingId: "f-1", rationale: "not mine to dispute" },
      observe: (store) => expect(store.updateTaskAtomic).not.toHaveBeenCalled(),
    },
  ];

  for (const testCase of blankCases) {
    it(`${testCase.name} refuses a blank task_id and performs no store call`, async () => {
      const store = storeFake();
      const result = await run(testCase.build(store), { ...testCase.params, task_id: "   " });
      expect(result.isError, `${testCase.name} accepted a blank target`).toBe(true);
      expect(result.details).toMatchObject({ writeTarget: "refused", refusalCode: "unsafe-target-id" });
      testCase.observe(store);
    });
  }

  it("fn_task_done neither completes nor parks a card on a blank target", async () => {
    const store = storeFake();
    const onDone = vi.fn();
    const tool = createTaskDoneTool(
      {
        store,
        getRunContextFor: () => undefined,
        workflowLifecycleMovesInFlight: new Set(),
        persistTokenUsage: async () => {},
        getTaskCompletionBlocker: async () => undefined,
        evaluateTaskVerdictProviders: async () => ({ ok: true }),
        verifyWorktreeInvariants: async () => ({ ok: true }),
      } as never,
      BOUND,
      "/repo",
      "# spec",
      new Map(),
      onDone,
    );
    const result = await run(tool, { outcome: "completed", summary: "done on a blank target", task_id: "   " });
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ refusalCode: "unsafe-target-id" });
    expect(onDone).not.toHaveBeenCalled();
    for (const key of ["updateTask", "updateTaskUnlocked", "updateStep", "updateTaskAtomic", "logEntry"]) {
      expect(store[key], `${key} must not run after a blank-target refusal`).not.toHaveBeenCalled();
    }
  });

  it("fn_run_verification refuses before executing the command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rufu663-verify-"));
    try {
      const marker = join(dir, "wrote-a-file");
      const tool = createRunVerificationTool({
        worktreePath: dir,
        rootDir: dir,
        taskId: BOUND,
        recordActivity: vi.fn(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      const result = await run(tool, { command: `touch ${marker}`, scope: "package", task_id: "   " });
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({ refusalCode: "unsafe-target-id" });
      expect(existsSync(marker), "a blank target still executed the command").toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fn_report_build_failure refuses a blank target with the merge verdict untouched", async () => {
    const report = vi.fn();
    const tool = createReportBuildFailureTool(BOUND, report);
    const refused = await run(tool, { message: "build broke on a blank target", task_id: "   " });
    expect(refused.isError).toBe(true);
    expect(refused.details).toMatchObject({ refusalCode: "unsafe-target-id" });
    expect(report).not.toHaveBeenCalled();

    // The bound-card default stays intact, so the refusal did not arrive by disabling the tool.
    const accepted = await run(tool, { message: "build broke here" });
    expect(accepted.isError).toBeFalsy();
    expect(report).toHaveBeenCalledWith("build broke here");
  });

  it("fn_install_worktree_dependencies refuses a blank target and runs no command", async () => {
    const runConfiguredCommand = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    const store = storeFake();
    const tool = createInstallWorktreeDependenciesTool(store, BOUND, {
      rootDir: "/repo",
      runConfiguredCommand,
      getSettings: async () => ({}),
    });
    const result = await run(tool, { decision: "install", command: "pnpm install", task_id: "   " });
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ refusalCode: "unsafe-target-id" });
    expect(runConfiguredCommand).not.toHaveBeenCalled();
  });
});

/*
FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
RUFU-281 added `?.trim()` to these two tools but resolved the target with `params.task_id?.trim() ||
currentTaskId`, so a whitespace id fell through `||` onto the session's own card: `fn_workflow_select`
rewrote that card's `task_workflow_selection` and `fn_task_promote` RELEASED a held card into execution,
both reported as success. They are the seam-bypassing half of the write surface, so the ruling is pinned on
all three outcomes at once — the omitted default and a named foreign id must be byte-identical to their
pre-fix behaviour (the fix moved the decision onto the resolver without moving the result), and the blank
must refuse with nothing written. Structure and disposition only, never the sentence.
*/
describe("seam-bypassing lanes (workflow select / promote) resolved through the seam", () => {
  it("fn_workflow_select honours an explicit foreign id and the omitted default, but refuses a blank", async () => {
    promoteHeldTask.mockClear();

    const foreign = storeFake();
    const foreignResult = await run(createWorkflowSelectTool(foreign, BOUND), {
      workflow_id: "builtin:coding",
      task_id: OTHER,
    });
    expect(foreignResult.isError).toBeFalsy();
    expect(foreign.selectTaskWorkflowAndReconcile.mock.calls.map((call) => call[0])).toEqual([OTHER]);

    const omitted = storeFake();
    const omittedResult = await run(createWorkflowSelectTool(omitted, BOUND), { workflow_id: "builtin:coding" });
    expect(omittedResult.isError).toBeFalsy();
    expect(omitted.selectTaskWorkflowAndReconcile.mock.calls.map((call) => call[0])).toEqual([BOUND]);

    const padded = storeFake();
    const paddedResult = await run(createWorkflowSelectTool(padded, BOUND), {
      workflow_id: "builtin:coding",
      task_id: `  ${OTHER}  `,
    });
    expect(paddedResult.isError).toBeFalsy();
    expect(padded.selectTaskWorkflowAndReconcile.mock.calls.map((call) => call[0])).toEqual([OTHER]);

    const blank = storeFake();
    const blankResult = await run(createWorkflowSelectTool(blank, BOUND), {
      workflow_id: "builtin:coding",
      task_id: "   ",
    });
    expect(blankResult.isError, "a whitespace target re-homed a card").toBe(true);
    expect(blankResult.details).toMatchObject({ writeTarget: "refused", refusalCode: "unsafe-target-id", requestedTaskId: "   " });
    expect(blank.selectTaskWorkflowAndReconcile, "the refusal still wrote a workflow selection").not.toHaveBeenCalled();
  });

  it("fn_task_promote releases the default or named card, never a blank-named one", async () => {
    const omitted = storeFake();
    promoteHeldTask.mockClear();
    promoteHeldTask.mockResolvedValue({ released: true, toColumn: "todo" });
    const omittedResult = await run(createTaskPromoteTool(omitted, BOUND), {});
    expect(omittedResult.isError).toBeFalsy();
    expect(promoteHeldTask.mock.calls.map((call) => call[1])).toEqual([BOUND]);

    const foreign = storeFake();
    promoteHeldTask.mockClear();
    promoteHeldTask.mockResolvedValue({ released: true, toColumn: "todo" });
    const foreignResult = await run(createTaskPromoteTool(foreign, BOUND), { task_id: OTHER });
    expect(foreignResult.isError).toBeFalsy();
    expect(promoteHeldTask.mock.calls.map((call) => call[1])).toEqual([OTHER]);

    const blank = storeFake();
    promoteHeldTask.mockClear();
    const blankResult = await run(createTaskPromoteTool(blank, BOUND), { task_id: "   " });
    expect(blankResult.isError, "a whitespace target released a held card").toBe(true);
    expect(blankResult.details).toMatchObject({ writeTarget: "refused", refusalCode: "unsafe-target-id", requestedTaskId: "   " });
    expect(promoteHeldTask, "the refusal still released a card").not.toHaveBeenCalled();
    promoteHeldTask.mockClear();
  });

  /*
  FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
  The third seam-bypassing lane: `registerArtifactForAgent` resolved its target with
  `params.taskId ?? options?.defaultTaskId`, and `??` only short-circuits on null/undefined, so a whitespace
  string survived to `store.registerArtifact` and registered a row under an id no card owns -- reported as
  success. This lane also has a third legitimate outcome the seam has no word for (a genuinely unassociated
  artifact when the lane carries no default card), so it asks the seam's blank predicate rather than the seam
  itself. Pinned all three: named target honoured, omitted target falls to the default card, blank refuses
  with zero artifact rows and zero inbox notifications.
  */
  it("fn_artifact_register on the agent-bound lane honours a named or omitted target and refuses a blank", async () => {
    const store = storeFake();
    store.registerArtifact = vi.fn(async (input: Record<string, unknown>) => ({ id: "ART-1", ...input }));
    const blankResult = await run(
      createArtifactRegisterTool(store, "agent-1", undefined, { defaultTaskId: BOUND }),
      { type: "document", title: "t", content: "body", mimeType: "text/markdown", taskId: "   " },
    );
    expect(blankResult.isError, "a whitespace target registered an artifact").toBe(true);
    expect(blankResult.details).toMatchObject({ writeTarget: "refused", refusalCode: "unsafe-target-id", requestedTaskId: "   " });
    expect(store.registerArtifact, "the refusal still wrote an artifact row").not.toHaveBeenCalled();

    const named = storeFake();
    named.registerArtifact = vi.fn(async (input: Record<string, unknown>) => ({ id: "ART-2", ...input }));
    const namedResult = await run(
      createArtifactRegisterTool(named, "agent-1", undefined, { defaultTaskId: BOUND }),
      { type: "document", title: "t", content: "body", mimeType: "text/markdown", taskId: OTHER },
    );
    expect(namedResult.isError).toBeFalsy();
    expect((named.registerArtifact.mock.calls[0]![0] as { taskId?: string }).taskId).toBe(OTHER);

    const defaulted = storeFake();
    defaulted.registerArtifact = vi.fn(async (input: Record<string, unknown>) => ({ id: "ART-3", ...input }));
    const defaultedResult = await run(
      createArtifactRegisterTool(defaulted, "agent-1", undefined, { defaultTaskId: BOUND }),
      { type: "document", title: "t", content: "body", mimeType: "text/markdown" },
    );
    expect(defaultedResult.isError).toBeFalsy();
    expect((defaulted.registerArtifact.mock.calls[0]![0] as { taskId?: string }).taskId).toBe(BOUND);
  });
});

/*
FNXC:CrossCardWriteAuth 2026-09-30-04:09:
The disposition inventory used to be a hand-kept table, so the mission's own promise — that a future
write tool skipping the resolver fails a test instead of shipping the defect — had no test behind it,
and `createTaskRetryTool` had already slipped through that gap. The inventory is now DERIVED: every
write-tool family the durable-write call-site scan attributes to the coordinator registry must be
classified here, and an entry naming a family that no longer writes is itself a failure.

The scan is the one `merge-orphan-durable-write-inventory-drift.test.ts` pins, deliberately: its own
rule says a hand-written writer list is a blind spot, so re-declining the writer surface by hand here
would reproduce the very defect class RUFU-281 is about.

`outOfScanClosure` marks the lanes the merge-reachability scan cannot see (the executor and
lane-local tool factories are not merge-reachable); each names the behavioural test that pins it
instead, so the whole write surface stays accounted for without pretending the scan covers it.
*/
type WriteTargetDisposition =
  | "honours"
  | "refuses"
  | "target-forced"
  | "declared-id-is-data"
  | "not-card-scoped"
  | "creates-new-card"
  | "read-surface";

interface WriteToolInventoryEntry {
  disposition: WriteTargetDisposition;
  reason: string;
}

const COORDINATOR_WRITE_MODULE = "packages/engine/src/agent-tools.ts";

/** Keyed by the tool-factory family the scan derives from `enclosingSymbolPath`. */
const COORDINATOR_WRITE_TOOL_DISPOSITIONS: Record<string, WriteToolInventoryEntry> = {
  createTaskLogTool: { disposition: "honours", reason: "session-bound default; resolveWriteTarget adopts the named card" },
  createTaskLogToolWithContext: { disposition: "honours", reason: "run-context variant of fn_task_log; same seam" },
  createTaskDocumentWriteTool: { disposition: "honours", reason: "CAS preconditions are re-anchored on the honoured target" },
  createTaskRetryTool: { disposition: "honours", reason: "declared `id` is validated by resolveWriteTarget, so a foreign target cannot move another card" },
  createTaskPromptWriteTool: { disposition: "refuses", reason: "guardBoundWriteTarget: the spec body belongs to the bound card only" },
  createTaskUpdateTool: { disposition: "refuses", reason: "step ledger is bound-card-only" },
  createTaskFileScopeAddTool: { disposition: "refuses", reason: "declared scope belongs to the executing card" },
  createInstallWorktreeDependenciesTool: { disposition: "refuses", reason: "planner lane re-anchors its note from its own jobId" },
  createTaskPauseTool: { disposition: "target-forced", reason: "required `id`, no ambient session default to silently ignore" },
  createTaskUnpauseTool: { disposition: "target-forced", reason: "required `id`, no ambient session default to silently ignore" },
  /*
  FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
  `createTaskBoostTool` and `createTaskQueueStandingTool` carry NO entry here, deliberately:

  - Boost writes the queue rank through the shared core service (`applyQueueBoostAsAgent`), which is
    a module-level persistence helper, not a `store.<writer>` property call - the derived scan
    attributes it no call site in this module, so an entry here would be a GHOST the inventory test
    rejects. The same blind spot already covers `createTaskPromoteTool` (it delegates to
    `promoteHeldTask`). The lane is instead registered in OUT_OF_SCAN_CLOSURE_LANES below and pinned
    by the behavioural tests in this file. Its contract, recorded here so the classification is not
    lost: `refuses` - reordering ONE card demotes every sibling in that lane, so a bound principal
    naming a foreign card is refused by the service's principal rule (`foreign-card`, zero rank
    writes, one audit row); the seam contributes target-shape validation only, and an unbound
    coordination instance may name any eligible card.
  - Standing is read-only by construction (it resolves through the core standing resolver and calls
    no store writer), so it produces no durable-write call site either. Its read-only classification
    is pinned in gating-classifications.ts (READONLY_FN_TOOLS + COORDINATION_EXEMPT_TOOLS) and by
    the behavioural tests below.
  */
  /*
  FNXC:OperatorClosurePark 2026-11-20-22:40 (RUFU-648):
  Same shape as pause/unpause: the closure declaration names its card in a required `id` and carries no
  ambient session card to fall back to, so there is nothing for a write-target default to silently
  override. Classified `target-forced` and not `refuses` deliberately — `refuses` is for the bound-card-
  only surfaces (step ledger, prompt body, declared scope), and a fence write is not one of those.
  */
  createTaskParkForOperatorTool: { disposition: "target-forced", reason: "required `id`, no ambient session default to silently ignore" },
  /*
  FNXC:TaskDeleteCallerSlot 2026-12-12-07:53 (RUFU-951):
  The reason states the caller-vs-target rule so nobody re-introduces the RUFU-236 laundering to make
  this entry "pass": the declared `id` is the delete TARGET only, and the store's audit caller slot
  (the self-delete guard input) is written exclusively from the factory's `callerTaskId` option,
  which the chat host fills from the session's bound task. The self-delete check itself stays the
  store's; the tool never compares caller to target.
  */
  createTaskDeleteTool: {
    disposition: "target-forced",
    reason: "required `id` is the delete TARGET, never the caller: the audit caller slot is written only from the factory's callerTaskId option (the session's bound task), and the store's self-delete guard stays the store's",
  },
  /*
  FNXC:CrossCardWriteAuth 2026-12-07-17:29 (RUFU-779):
  RUFU-779 classified the archive family and `closeTaskOutsideWorkflow` as durable writers, which
  widened the derived scan's writer surface and made these three tool families visible to this census
  for the first time. Each declares a required `id` and writes only the named card — there is no
  ambient session default to silently ignore, the same shape as pause/unpause/delete/park — so all
  three are `target-forced`. `fn_task_close_external`'s authority is separate: the store re-reads the
  operator's durable row and refuses anything not bound to THIS card.
  */
  createTaskArchiveTool: { disposition: "target-forced", reason: "required `id`, no ambient session default to silently ignore" },
  createTaskUnarchiveTool: { disposition: "target-forced", reason: "required `id`, no ambient session default to silently ignore" },
  createTaskCloseExternalTool: { disposition: "target-forced", reason: "required `id`; the store re-validates the operator authorization against the named card" },
  createTaskDuplicateTool: { disposition: "target-forced", reason: "required `id`; the copy is a new card, never the bound one" },
  createChatTaskDocumentTools: { disposition: "target-forced", reason: "chat lane declares task_id as required" },
  createTaskAddDepTool: { disposition: "declared-id-is-data", reason: "`task_id` names the card depended ON; the edited card stays the bound one" },
  createWorkflowSelectTool: { disposition: "honours", reason: "declared task_id wins, session card is the fallback" },
  createWorkflowCreateTool: { disposition: "not-card-scoped", reason: "writes workflow definitions, not a card" },
  createWorkflowUpdateTool: { disposition: "not-card-scoped", reason: "writes workflow definitions, not a card" },
  createWorkflowDeleteTool: { disposition: "not-card-scoped", reason: "writes workflow definitions, not a card" },
  createWorkflowSettingsTool: { disposition: "not-card-scoped", reason: "writes workflow-scoped setting values, not a card" },
  createHistoryReadTool: { disposition: "read-surface", reason: "listPatchnodeEntries is on the writer surface but mutates no card state" },
  createAgentTask: { disposition: "creates-new-card", reason: "mints a new card; there is no pre-existing target to override" },
  registerArtifactForAgent: { disposition: "honours", reason: "artifact lane writes the card named in its required task_id" },
};

/*
FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
Behavioural pins for the boost/standing contract. The authorization rule is exercised through the
REAL core service (no mock): a bound principal naming a foreign card is refused before any store
read or write, and every attempt that reaches the service is answered by the service's own
vocabulary. The seam pins contribute target-SHAPE refusals (blank/unsafe/no-bound-card) with zero
service reach; the standing tool pins write nothing at all.
*/
describe("fn_task_boost / fn_task_queue_standing target and authorization contract", () => {
  it("fn_task_boost refuses a bound agent's foreign card through the service principal rule with zero store interaction", async () => {
    const store = storeFake();
    store.boostTask = vi.fn(async () => ({ ok: true, task: { id: OTHER }, boost: {} }));
    const result = await run(createTaskBoostTool(store, BOUND), { task_id: OTHER });
    expect(result.isError, "a bound agent boosted a foreign card").toBe(true);
    expect(textOf(result)).toContain("foreign-card");
    expect(store.boostTask, "the refusal still wrote a rank").not.toHaveBeenCalled();
    expect(store.getTask, "the refusal read the card before refusing it").not.toHaveBeenCalled();
  });

  it("fn_task_boost reaches the service for its own card, and an unbound session honours the named card", async () => {
    // The service's `not-found` vocabulary proves the tool reached it with the intended target:
    // the omitted target falls to the bound card, the unbound instance names the foreign card.
    const bound = storeFake();
    bound.getTask = vi.fn(async () => null);
    bound.boostTask = vi.fn();
    const boundResult = await run(createTaskBoostTool(bound, BOUND), {});
    expect(textOf(boundResult)).toContain("not-found");
    expect(bound.getTask).toHaveBeenCalledWith(BOUND, expect.objectContaining({ includeDeleted: true }));
    expect(bound.boostTask, "a missing card was boosted").not.toHaveBeenCalled();

    const unbound = storeFake();
    unbound.getTask = vi.fn(async () => null);
    unbound.boostTask = vi.fn();
    const unboundResult = await run(createTaskBoostTool(unbound, ""), { task_id: OTHER });
    expect(textOf(unboundResult)).toContain("not-found");
    expect(unbound.getTask).toHaveBeenCalledWith(OTHER, expect.objectContaining({ includeDeleted: true }));
    expect(unbound.boostTask, "a missing card was boosted").not.toHaveBeenCalled();
  });

  it("fn_task_boost refuses an unbound session naming no card and a whitespace target at the seam", async () => {
    const unnamed = storeFake();
    unnamed.boostTask = vi.fn();
    const unnamedResult = await run(createTaskBoostTool(unnamed, ""), {});
    expect(unnamedResult.isError).toBe(true);
    expect(unnamedResult.details).toMatchObject({ refusalCode: "no-bound-card" });
    expect(unnamed.boostTask, "an unbound session boosted nothing").not.toHaveBeenCalled();

    const blank = storeFake();
    blank.boostTask = vi.fn();
    const blankResult = await run(createTaskBoostTool(blank, BOUND), { task_id: "   " });
    expect(blankResult.isError, "a whitespace target boosted a card").toBe(true);
    expect(blankResult.details).toMatchObject({ writeTarget: "refused", refusalCode: "unsafe-target-id", requestedTaskId: "   " });
    expect(blank.boostTask, "the seam refusal still wrote a rank").not.toHaveBeenCalled();
  });

  it("the boost description carries the start-now refusal and the name-the-holder / remove-the-gate clauses", () => {
    const tool = createTaskBoostTool(storeFake(), BOUND);
    expect(tool.description).toMatch(/not permission to start/i);
    expect(tool.description).toMatch(/name the slot holder/i);
    expect(tool.description).toMatch(/remove the gate/i);
    expect(tool.description).toMatch(/never bypass the queue order/i);
    const standing = createTaskQueueStandingTool(storeFake());
    expect(standing.description).toMatch(/not permission to start/i);
    expect(standing.description).toMatch(/never bypass the queue order/i);
  });

  it("fn_task_queue_standing writes nothing and reports honest absence for every unavailable half", async () => {
    const store = storeFake();
    store.getTask = vi.fn(async (id: string) => (id === "RUFU-NOPE"
      ? null
      : { id: OTHER, column: "todo", createdAt: "2026-12-01T00:00:00.000Z" }));
    store.boostTask = vi.fn();
    store.updateTask = vi.fn();
    const result = await run(createTaskQueueStandingTool(store), { task_id: OTHER });
    expect(result.isError).toBeFalsy();
    const text = textOf(result);
    expect(text).toContain("no queue rank is recorded");
    // No async backend on the fake: the rank and lane halves must read as unmeasured, never as a guessed zero.
    expect(text).toContain("not measured");
    expect(store.boostTask, "the read tool wrote a rank").not.toHaveBeenCalled();
    expect(store.updateTask, "the read tool moved a card").not.toHaveBeenCalled();

    const missing = await run(createTaskQueueStandingTool(store), { task_id: "RUFU-NOPE" });
    expect(textOf(missing)).toContain("No card");

    const noTarget = await run(createTaskQueueStandingTool(store), {});
    expect(noTarget.isError).toBe(true);
  });
});

/** Lanes the merge-reachability scan cannot see, so scan membership is not the proof for these. */
const OUT_OF_SCAN_CLOSURE_LANES: Record<string, string> = {
  "executor/create-task-update-tool.ts": "agent-tools-write-target.test.ts",
  "executor/create-task-done-tool.ts": "agent-tools-write-target.test.ts",
  "executor/create-review-dispute-tool.ts": "agent-tools-write-target.test.ts",
  "execution/run-verification-tool.ts": "agent-tools-write-target.test.ts",
  "merger.ts::createReportBuildFailureTool": "agent-tools-write-target.test.ts",
  /*
  FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
  The boost lane lives in a scanned module but writes through the shared core service
  (`applyQueueBoostAsAgent`), which the derived scan cannot attribute to a `store.<writer>` call
  site - scan membership is not the proof for it, exactly as with the lanes above. The behavioural
  tests in this file pin it: foreign-card refusal with zero store interaction, service-reached
  target adoption for bound and unbound principals, blank/no-target refusals, and the
  name-the-holder / remove-the-gate description clauses.
  */
  "agent-tools.ts::createTaskBoostTool": "agent-tools-write-target.test.ts",
};

function derivedWriteToolFamilies(): Set<string> {
  const families = new Set<string>();
  for (const site of deriveMergeDurableWriteCallSites().callSites) {
    if (site.file !== COORDINATOR_WRITE_MODULE) continue;
    const family = site.enclosingSymbolPath.split(">")[0]?.split("::")[0] ?? "";
    if (!/^(create|register)[A-Z]/.test(family)) continue;
    families.add(family);
  }
  return families;
}

describe("coordinator write-tool inventory is derived, not hand-kept", () => {
  const families = derivedWriteToolFamilies();

  it("finds the write-tool families at all (a scan that sees none guards nothing)", () => {
    expect(families.size).toBeGreaterThan(10);
  });

  it("classifies every coordinator write tool the derived scan finds", () => {
    const unclassified = [...families]
      .filter((family) => !(family in COORDINATOR_WRITE_TOOL_DISPOSITIONS))
      .sort();
    expect(
      unclassified,
      "new card-writing tool in the coordinator registry with no declared write-target disposition: "
        + "RUFU-281 requires every one to honour a named target, refuse it by name, or state why neither applies",
    ).toEqual([]);
  });

  it("records no ghost disposition for a family that stopped writing", () => {
    const ghosts = Object.keys(COORDINATOR_WRITE_TOOL_DISPOSITIONS)
      .filter((family) => !families.has(family));
    expect(
      ghosts,
      "classified write tool no longer performs a durable card write: drop the entry, or it claims coverage that is gone",
    ).toEqual([]);
  });

  it("states a reason for every disposition so the audit can tell a carve-out from a bug", () => {
    const thin = Object.entries(COORDINATOR_WRITE_TOOL_DISPOSITIONS)
      .filter(([, entry]) => entry.reason.trim().length < 20)
      .map(([family]) => family);
    expect(thin).toEqual([]);
  });

  it("pins each out-of-closure lane with a test file that actually exists", () => {
    for (const [lane, testFile] of Object.entries(OUT_OF_SCAN_CLOSURE_LANES)) {
      const pinned = fileURLToPath(new URL(testFile, import.meta.url));
      expect(existsSync(pinned), `lane ${lane} claims coverage by ${testFile}`).toBe(true);
    }
  });
});
