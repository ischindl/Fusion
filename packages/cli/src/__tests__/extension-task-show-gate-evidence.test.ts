/*
FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
WHY A NEW FILE: the pi extension is the tool a task-execution session actually holds, and RUFU-606's
measurement was taken on exactly this surface — `fn_task_show` answered successfully on a card whose durable
record held two gate rows and a confirmed merge, and named neither. This file pins the registered tool (not a
copy of its rendering) against the shared `@fusion/core` projection, and separately pins that the
registration's own sentence reached the GENERATED skill catalog, because an agent reads those docs before it
calls the tool and the generator extracts double-quoted literals only.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskNotFoundError, renderTaskGateEvidenceSection, type Task, type TaskStore } from "@fusion/core";
import { createMockApi, registerExtension, requireTool } from "./pg-extension-harness.js";
import { __setCachedStoreForTesting, closeCachedStores } from "../extension.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const generatedDoc = (file: string): string =>
  readFileSync(resolve(__dirname, "../../skill/fusion/references", file), "utf8");
const extensionSource = (): string => readFileSync(resolve(__dirname, "../extension.ts"), "utf8");

/** The generator normalizes whitespace when it renders a description; compare on the same footing. */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function card(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-326",
    title: "Gate and merge evidence must be readable from the lane",
    description: "Verify gate and merge evidence from an agent lane",
    column: "in-review",
    status: "in-review",
    dependencies: ["RUFU-300"],
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 1,
    log: [{ timestamp: "2026-10-08T17:00:00.000Z", action: "started" }],
    createdAt: "2026-10-08T17:00:00.000Z",
    updatedAt: "2026-10-08T17:40:00.000Z",
    // Larger than the report's 105 KiB card, and larger than the read tool's own budget.
    prompt: `# Task: RUFU-326\n${"specification body\n".repeat(4_000)}`,
    enabledWorkflowSteps: ["plan-review", "code-review", "post-merge-verification"],
    workflowStepResults: [
      {
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "passed",
        phase: "pre-merge",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        completedAt: "2026-10-08T12:00:00.000Z",
      },
      {
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        status: "passed",
        phase: "pre-merge",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        completedAt: "2026-10-08T13:00:00.000Z",
      },
    ],
    mergeDetails: {
      mergedAt: "2026-10-08T13:09:46.501Z",
      mergeConfirmed: true,
      commitSha: "2b14f9b0972a",
    },
    ...overrides,
  } as Task;
}

async function showWith(task: Task, params: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "rufu606-ext-gates-"));
  await mkdir(join(root, ".fusion"), { recursive: true });
  __setCachedStoreForTesting(root, {
    getTask: vi.fn(async (id: string) => {
      if (id !== task.id) throw new TaskNotFoundError(id);
      return task;
    }),
  } as unknown as TaskStore);

  try {
    const api = createMockApi();
    registerExtension(api);
    const show = requireTool(api, "fn_task_show");
    const result = await show.execute("call", params, undefined, undefined, { cwd: root });
    return result.content.map((part) => part.text).join("\n");
  } finally {
    await closeCachedStores();
    await rm(root, { recursive: true, force: true });
  }
}

describe("pi extension fn_task_show gate/merge evidence", () => {
  afterEach(async () => {
    await closeCachedStores();
  });

  it("returns the shared projection on a card far past every read budget", async () => {
    const task = card();
    const text = await showWith(task, { id: task.id });

    expect(task.prompt!.length).toBeGreaterThan(50_000);
    expect(text).toContain(renderTaskGateEvidenceSection(task));
    expect(text).toContain(
      "gate post-merge-verification: enabled, no-result (zero result rows - gate has not run)",
    );
    expect(text).toContain("gate code-review: status=passed phase=pre-merge verdict=APPROVE_WITH_NOTES");
    expect(text).toContain(
      "merge: mergedAt=2026-10-08T13:09:46.501Z mergeConfirmed=true commitSha=2b14f9b0972a",
    );
  });

  it("renders the block before the 500-character prompt preview so truncation cannot reach it", async () => {
    const task = card();
    const text = await showWith(task, { id: task.id });

    expect(text.indexOf("Gate & merge evidence")).toBeLessThan(text.indexOf("Prompt:"));
    expect(text).toContain("... (truncated)");
  });

  it("keeps the bypass tokens off a card that was never bypassed", async () => {
    const text = await showWith(card(), { id: "RUFU-326" });
    expect(text).not.toMatch(/bypassed(At|By|From)=/);
  });

  it("prints the bypass tokens for a gate an operator actually waived", async () => {
    const text = await showWith(card({
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        status: "skipped",
        phase: "pre-merge",
        bypassedAt: "2026-10-08T14:00:00.000Z",
        bypassedBy: "operator",
        bypassedFromStatus: "failed",
        bypassReason: "SECRET_OPERATOR_PROSE",
      }],
    }), { id: "RUFU-326" });

    expect(text).toContain("bypassedAt=2026-10-08T14:00:00.000Z bypassedBy=operator bypassedFrom=failed");
    expect(text).not.toContain("SECRET_OPERATOR_PROSE");
  });

  it("marks the retired planning episode as not current evidence on this surface", async () => {
    const text = await showWith(card({
      workflowStepResults: [{
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "passed",
        phase: "pre-merge",
        verdict: "APPROVE",
        verdictRequired: true,
        supersededAt: "2026-10-05T11:00:00.000Z",
        supersededReason: "respecify",
      }],
    }), { id: "RUFU-326" });
    const line = text.split("\n").find((entry) => entry.startsWith("gate plan-review: "))!;

    expect(line.indexOf("superseded (not current evidence)")).toBeLessThan(line.indexOf("status="));
    expect(text).toContain("supersededAt=2026-10-05T11:00:00.000Z supersededReason=respecify");
  });

  it("keeps comment bodies reachable after the block was added", async () => {
    const task = card({
      comments: [{ id: "c-9", text: "read the gate rows before retrying", author: "user", createdAt: "2026-10-08T18:00:00.000Z" }],
    });
    const text = await showWith(task, { id: task.id, commentIds: ["c-9"] });
    expect(text).toContain("[c-9] comment by user at");
    expect(text).toContain("read the gate rows before retrying");
  });
});

/*
The description is DOUBLY derived: the registration is what the model sees, and the tracked catalog is what
an agent reads before calling. `scripts/sync-fusion-skill-tools.mjs` extracts double-quoted literals only, so
an imported constant would regenerate the catalog with the sentence gone and no gate would notice except this
test (the RUFU-378 failure, reproduced for a new sentence).
*/
describe("RUFU-606 gate-evidence sentence reaches the pi registration and the tracked catalog", () => {
  const SENTENCE = "plus a canonical bounded block of gate and merge evidence";

  function registeredDescription(): string {
    const block = extensionSource().match(
      /name: "fn_task_show"[\s\S]*?description:([\s\S]*?),\s*\n\s*(promptSnippet|parameters):/,
    );
    expect(block, "pi registration for fn_task_show must expose a description").not.toBeNull();
    // The capture is the source literal, i.e. WITH its surrounding double quotes; the generator
    // writes the catalog WITHOUT them, so compare the unquoted body (the description carries no
    // internal double quote, so stripping the pair is exact).
    const literal = block![1].trim().replace(/^"([\s\S]*)"$/, "$1");
    return collapse(literal);
  }

  it("is a double-quoted literal in the registration, not an imported constant", () => {
    const description = registeredDescription();
    // Genuinely prove the source value is a double-quoted string literal (the catalog generator
    // extracts double-quoted literals only) - a bare identifier would slip past the token checks.
    const quoted = extensionSource().match(
      /name: "fn_task_show"[\s\S]*?description:\s*"[\s\S]*?"\s*,\s*\n\s*(promptSnippet|parameters):/,
    );
    expect(
      quoted,
      "the fn_task_show description must stay an inline double-quoted literal so it reaches the tracked catalog",
    ).not.toBeNull();
    expect(description).toContain(SENTENCE);
    expect(description).not.toMatch(/renderTaskGateEvidenceSection|fusionCore\./);
    // The bypass tokens must never appear in text that is echoed into the tracked catalog.
    expect(description).not.toMatch(/bypassed(At|By|From)/);
  });

  it.each(["extension-tools.md", "fusion-capabilities.md"])(
    "lands in the generated %s exactly once",
    (file) => {
      const doc = collapse(generatedDoc(file));
      const description = registeredDescription();
      expect(doc).toContain(description);
      const escaped = SENTENCE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(doc.match(new RegExp(escaped, "g"))).toHaveLength(1);
    },
  );
});
