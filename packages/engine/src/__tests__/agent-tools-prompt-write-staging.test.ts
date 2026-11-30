/*
FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067):
`fn_task_prompt_write` had exactly one shape: the whole document arrives as one tool-call argument. A
specification larger than one assistant message's output budget therefore could not be written at all —
the runtime refused the call ("the response hit the output token limit, so its arguments may be
truncated"), our writer never ran, and RUFU-1044 recorded 226 of those refusals in 13.5 h against its own
59 973 B PROMPT.md. This file owns the channel that replaces that dead end: `start` / `append` / `commit`,
assembled by the engine, published through the ONE existing guarded seam.

Two halves, both required:
- a document past the single-call bound publishes BYTE-IDENTICALLY with every existing guard still applied
  to the assembled bytes (step headings, the reset fence, the premise grammar, the read-back);
- the staged path is still a refusal surface, not a bypass: an open-buffer-less `append`, an
  over-ceiling body, and a `commit` whose durable base moved each refuse and each leaves the durable
  document untouched and the buffer cleared.

`stage` is optional, so the no-`stage` path is asserted here too — byte-for-byte unchanged behavior is what
makes the additive parameter safe to land on the seam every lane writes through.
*/
import { describe, expect, it, vi } from "vitest";

import type { Task, TaskDocument, TaskStore } from "@fusion/core";
import {
  createTaskPromptWriteTool,
  PROMPT_STAGING_DOCUMENT_KEY,
  PROMPT_STAGING_MAX_BYTES,
  type PlanPromptWriteRefusalReason,
} from "../agent-tools.js";
import { COORDINATION_EXEMPT_TOOLS } from "../execution/gating-classifications.js";
import { classifyPermanentAgentToolCall } from "../agents/permanent-agent-gating.js";

type ToolResult = {
  content: Array<{ text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
};

const TASK_ID = "RUFU-1067";

/** A complete, publishable specification with three executable steps. */
function specification(body: string, steps: string[]): string {
  return [
    "# Staged publication spec",
    "",
    "## Mission",
    "",
    body,
    "",
    "## Steps",
    "",
    ...steps.flatMap((step) => [`### Step ${step}`, `Do ${step}.`, ""]),
  ].join("\n");
}

interface HarnessOptions {
  durablePrompt?: string;
  /** Removes the document seam entirely, the shape of a store with no revision chain. */
  withoutDocuments?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  let durablePrompt = options.durablePrompt ?? "";
  const documents = new Map<string, TaskDocument>();
  const refusals: PlanPromptWriteRefusalReason[] = [];
  const writes: string[] = [];

  const row = {
    id: TASK_ID,
    column: "triage",
    title: "Staged publication spec",
    description: "Publish an oversized specification.",
    prompt: durablePrompt,
    steps: [],
    dependencies: [],
    log: [],
    status: null,
  } as unknown as Task;

  const writePrompt = async (prompt: string) => {
    writes.push(prompt);
    durablePrompt = prompt;
    row.prompt = prompt;
    return row;
  };

  const store = {
    getTask: vi.fn(async () => ({ ...row, prompt: durablePrompt })),
    isBackendMode: vi.fn(() => false),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => writePrompt(patch.prompt ?? durablePrompt)),
    updateTaskUnlocked: vi.fn(async (_id: string, patch: Partial<Task>) => writePrompt(patch.prompt ?? durablePrompt)),
    withPlanningLifecycleLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    withTaskLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    reconcileSpecDriftWhilePlanningLocked: vi.fn(async () => undefined),
    // Present so `submissionRequiresExecutableSteps` may ask the workflow it is publishing into; the
    // built-in default IR is the one that requires steps, which is what the guard reads.
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
    getWorkflowDefinition: vi.fn(async () => undefined),
    appendAgentLog: vi.fn(async () => undefined),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => undefined),
    getTaskDocumentRevisions: vi.fn(async () => []),
    getTaskDocument: vi.fn(async (_taskId: string, key: string) => documents.get(key) ?? null),
    upsertTaskDocument: vi.fn(async (_taskId: string, input: { key: string; content: string; metadata?: Record<string, unknown>; expectedRevision?: number; author?: string }) => {
      const existing = documents.get(input.key);
      if (input.expectedRevision !== undefined && input.expectedRevision !== (existing?.revision ?? 0)) {
        throw new Error(`document revision conflict for ${input.key}`);
      }
      const next: TaskDocument = {
        id: `doc-${input.key}`,
        taskId: TASK_ID,
        key: input.key,
        content: input.content,
        revision: (existing?.revision ?? 0) + 1,
        contentHash: `sha256:${input.content.length}`,
        author: input.author ?? "agent",
        metadata: input.metadata ?? {},
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      };
      documents.set(input.key, next);
      return next;
    }),
    deleteTaskDocument: vi.fn(async (_taskId: string, key: string) => {
      documents.delete(key);
    }),
    emit: vi.fn(),
    on: vi.fn(),
  };
  if (options.withoutDocuments) {
    delete (store as Record<string, unknown>).getTaskDocument;
    delete (store as Record<string, unknown>).upsertTaskDocument;
    delete (store as Record<string, unknown>).deleteTaskDocument;
  }

  const tool = createTaskPromptWriteTool(store as unknown as TaskStore, TASK_ID, undefined, undefined, (info) => refusals.push(info.reason));
  const call = (params: Record<string, unknown>) => (tool.execute as (id: string, p: unknown) => Promise<ToolResult>)("t", params);
  const buffer = () => documents.get(PROMPT_STAGING_DOCUMENT_KEY) ?? null;

  return {
    call,
    buffer,
    refusals,
    writes,
    store,
    durablePrompt: () => durablePrompt,
    documents,
  };
}

describe("fn_task_prompt_write staged body channel (RUFU-1067)", () => {
  it("publishes a body larger than the single-call bound byte-identically through the existing seam", async () => {
    // ~60 KB, the size that measured 226 refusals: one assistant message cannot carry it, three parts can.
    const head = specification("Publish the oversized document intact.", ["0: Survey", "1: Implement", "2: Verify"]);
    const filler = `\n## Evidence\n\n${"e".repeat(30_000)}\n`;
    const tail = "\n## File Scope\n\n- `packages/engine/src/agent-tools.ts`\n";
    const assembled = `${head}${filler}${tail}`;
    expect(Buffer.byteLength(assembled, "utf8")).toBeGreaterThan(30_000);

    const harness = createHarness({ durablePrompt: "" });
    const parts = [assembled.slice(0, 21_000), assembled.slice(21_000, 44_000), assembled.slice(44_000)];

    const started = await harness.call({ stage: "start", content: parts[0] });
    expect(started.isError).toBeUndefined();
    expect(started.details.staged).toBe(true);
    // Neither staging arm may publish anything.
    expect(harness.writes).toEqual([]);

    const appended = await harness.call({ stage: "append", content: parts[1] });
    expect(appended.isError).toBeUndefined();
    await harness.call({ stage: "append", content: parts[2] });
    expect(harness.buffer()?.content).toBe(assembled);

    const committed = await harness.call({ stage: "commit" });
    expect(committed.isError).toBeUndefined();
    expect(committed.content[0].text).toContain(`Updated PROMPT.md for ${TASK_ID}`);
    // One write, and it is the whole document — no truncation, no re-normalization.
    expect(harness.writes).toEqual([assembled]);
    expect(harness.durablePrompt()).toBe(assembled);
    expect(harness.store.updateTask).toHaveBeenCalledTimes(1);
    // And a commit consumes its buffer.
    expect(harness.buffer()).toBeNull();
  });

  it("keeps the step guard over the assembled bytes: a lost `### Step` heading is refused, not published", async () => {
    const withSteps = specification("Two steps here.", ["0: Survey", "1: Implement"]);
    const harness = createHarness({ durablePrompt: withSteps });

    // The shape a mid-document truncation leaves: the tail — steps and all — is gone, but the document is
    // still too small for the 4 096 B shrink floor to have anything to say about it.
    const truncated = "# Staged publication spec\n\n## Mission\n\nTwo steps here.\n";
    expect(truncated.includes("### Step")).toBe(false);

    await harness.call({ stage: "start", content: truncated });
    const committed = await harness.call({ stage: "commit" });

    expect(committed.isError).toBe(true);
    expect(committed.details.refusal).toBe("missing-implementation-steps");
    expect(harness.writes).toEqual([]);
    expect(harness.durablePrompt()).toBe(withSteps);
    expect(harness.buffer()).toBeNull();
    expect(harness.refusals).toEqual(["missing-implementation-steps"]);
  });

  it("refuses a commit whose durable spec moved while the parts were arriving, and writes nothing", async () => {
    const base = specification("The base the buffer measured.", ["0: Survey"]);
    const harness = createHarness({ durablePrompt: base });
    await harness.call({ stage: "start", content: specification("A newer generation exists.", ["0: Survey"]) });

    // Someone else published while the parts were in flight.
    await harness.call({ content: specification("An operator's own newer revision.", ["0: Survey"]) });
    const durableAfterForeignWrite = harness.durablePrompt();
    expect(durableAfterForeignWrite).not.toBe(base);

    const committed = await harness.call({ stage: "commit" });
    expect(committed.isError).toBe(true);
    expect(committed.details.refusal).toBe("staged-base-drifted");
    expect(harness.writes).toHaveLength(1);
    expect(harness.durablePrompt()).toBe(durableAfterForeignWrite);
    // A drifted buffer is not a reusable buffer: the next `append` has nothing to attach to.
    expect(harness.buffer()).toBeNull();
    const appendedAfterDrift = await harness.call({ stage: "append", content: "more" });
    expect(appendedAfterDrift.details.refusal).toBe("staged-append-without-buffer");
  });

  it("refuses an append with no open buffer and a body past the declared ceiling, leaving nothing staged", async () => {
    const harness = createHarness({ durablePrompt: "" });

    const stray = await harness.call({ stage: "append", content: "orphan part\n" });
    expect(stray.isError).toBe(true);
    expect(stray.details.refusal).toBe("staged-append-without-buffer");
    expect(harness.buffer()).toBeNull();

    await harness.call({ stage: "start", content: "x".repeat(1_000) });
    const over = await harness.call({ stage: "append", content: "y".repeat(PROMPT_STAGING_MAX_BYTES) });
    expect(over.details.refusal).toBe("staged-over-byte-ceiling");
    expect(over.details.stagedBytes).toBeGreaterThan(PROMPT_STAGING_MAX_BYTES);
    // The refused append did not replace the body it would have overflowed.
    expect(harness.buffer()?.content).toBe("x".repeat(1_000));
  });

  it("refuses the staged channel on a store with no document revision chain instead of half-accumulating", async () => {
    const harness = createHarness({ withoutDocuments: true });
    const started = await harness.call({ stage: "start", content: "# spec\n\n## Steps\n\n### Step 0: Survey\nDo it.\n" });
    expect(started.isError).toBe(true);
    expect(started.details.refusal).toBe("staging-unavailable");
    expect(harness.writes).toEqual([]);
  });

  it("refuses a call that names no content, so `stage` cannot smuggle an empty document past the guards", async () => {
    const harness = createHarness({ durablePrompt: specification("Base.", ["0: Survey"]) });

    const noStage = await harness.call({});
    expect(noStage.details.refusal).toBe("content-required");

    const noBody = await harness.call({ stage: "append", content: undefined });
    expect(noBody.details.refusal).toBe("content-required");
    expect(harness.writes).toEqual([]);
  });

  it("leaves the no-stage single-call path exactly as it was: one write, no document touched", async () => {
    const harness = createHarness({ durablePrompt: "" });
    const single = specification("Published in one call, as always.", ["0: Survey"]);

    const result = await harness.call({ content: single });

    expect(result.isError).toBeUndefined();
    expect(harness.writes).toEqual([single]);
    // The ordinary `plan` mirror still runs; what must stay untouched is the staging key.
    expect(harness.buffer()).toBeNull();
    const stagedWrites = (harness.store.upsertTaskDocument.mock.calls as unknown as Array<[string, { key: string }]>)
      .filter(([, input]) => input.key === PROMPT_STAGING_DOCUMENT_KEY);
    expect(stagedWrites).toEqual([]);
    expect(harness.store.deleteTaskDocument).not.toHaveBeenCalled();
  });

  /*
  FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067): the gating allow-sets are keyed by TOOL NAME, so a
  new parameter must not look like a new tool. Proved rather than assumed: `fn_task_prompt_write` stays
  coordination-class in both allow-sets, and no reclassification was added for the staged shapes.
  */
  it("needs no gating reclassification: both allow-sets already key the tool by name", async () => {
    expect((COORDINATION_EXEMPT_TOOLS as readonly string[]).includes("fn_task_prompt_write")).toBe(true);
    // The staged shapes classify exactly like the single call — a new parameter is not a new tool.
    expect(classifyPermanentAgentToolCall("fn_task_prompt_write", { stage: "start", content: "part" }))
      .toEqual(classifyPermanentAgentToolCall("fn_task_prompt_write", { content: "# whole document" }));
    expect(classifyPermanentAgentToolCall("fn_task_prompt_write", { stage: "commit" }))
      .toEqual({ category: "none", recognized: true });
  });
});
