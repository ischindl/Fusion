/*
FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151):
RUFU-1100 and RUFU-1148 published planner-authored specs whose `## Plan Premises` bullet could not be
parsed by the regex the release door reads (`^- (\{.*\})$`) — a prose sentence after the heading, and
bullets wrapped in backticks. Both cards sat ready in `todo` with `status` null and no `error`, and the
only record of the cause was one History line `checkPlanPremises` wrote when it refused to RELEASE them.
Plan time is where a sentence ("`Plan Premises line 116`", "`line 90`") is worth a re-ask instead of a
re-ask hours later, so `TriageProcessor.validateGeneratedPrompt` refuses here.

Asserted through the real validator on a real `TriageProcessor` because the honest question is what the
planning loop receives: the parser's reason, the offending line, byte-stability for the RUFU-485
deterministic-rejection identity, and — the half that is easy to get wrong — that the two VACUOUS shapes
absent and empty still resolve null. Refusing those would withhold every premises-free plan, and the
dangling-reference fixtures that exercise this same validator today are premises-free.
*/
import { describe, it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TaskStore, TaskDetail } from "@fusion/core";
import { TriageProcessor } from "../triage.js";

vi.mock("@fusion/core", async (importOriginal) => {
  const { createEngineCoreMock } = await import("../test/mockCore.js");
  return createEngineCoreMock(() => importOriginal<typeof import("@fusion/core")>(), {
    resolveAgentPrompt: vi.fn().mockReturnValue(null),
  });
});

function createMockStore(overrides: Partial<TaskStore> = {}): TaskStore {
  return {
    getTask: vi.fn(),
    listTasks: vi.fn().mockResolvedValue([]),
    createTask: vi.fn(),
    moveTask: vi.fn(),
    updateTask: vi.fn().mockResolvedValue(undefined),
    deleteTask: vi.fn(),
    mergeTask: vi.fn(),
    getSettings: vi.fn().mockResolvedValue({
      maxConcurrent: 2,
      maxWorktrees: 4,
      pollIntervalMs: 10000,
      groupOverlappingFiles: false,
      autoMerge: true,
    } as never),
    updateSettings: vi.fn(),
    logEntry: vi.fn().mockResolvedValue(undefined),
    appendAgentLog: vi.fn().mockResolvedValue(undefined),
    getAgentLogs: vi.fn().mockResolvedValue([]),
    addSteeringComment: vi.fn(),
    parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    parseStepsFromPrompt: vi.fn().mockResolvedValue([]),
    parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]),
    on: vi.fn(),
    emit: vi.fn(),
    ...overrides,
  } as unknown as TaskStore;
}

const TASK_ID = "RUFU-1151";
const mockTaskDetail: TaskDetail = {
  id: TASK_ID,
  description: "Test task",
  column: "triage",
  dependencies: [],
  steps: [],
  currentStep: 0,
  log: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  prompt: "# Task\n",
  attachments: [],
  comments: [],
};

const PREMISE = '{"kind":"text-present","path":"packages/engine/src/triage.ts","literal":"validateGeneratedPrompt"}';
const STEPS = "\n## Steps\n\n### Step 0: Preflight\n\n- [ ] Read the contract\n";

/** Shape (a) — RUFU-1100: a prose sentence between the heading and the first bullet. */
const PROSE_INTRO = `# Task\n\n## Mission\n\nEnforce the premise grammar.\n\n## Plan Premises\n\nThese facts were verified against the repository before planning.\n- ${PREMISE}\n${STEPS}`;
/** Shape (b) — RUFU-1148: every premise wrapped in backticks. */
const BACKTICKED = `# Task\n\n## Mission\n\nEnforce the premise grammar.\n\n## Plan Premises\n\n- \`{"kind":"file-exists","path":"packages/engine/src/triage.ts"}\`\n- \`{"kind":"text-present","path":"packages/engine/src/triage.ts","literal":"validateGeneratedPrompt"}\`\n${STEPS}`;
/** Shape (c) — an HTML comment inside the section, beside a valid bullet. */
const HTML_COMMENT = `# Task\n\n## Mission\n\nEnforce the premise grammar.\n\n## Plan Premises\n\n<!-- verified with grep -->\n- ${PREMISE}\n${STEPS}`;
/** The shape the contract asks for: one bare JSON object per bullet. */
const WELL_FORMED = `# Task\n\n## Mission\n\nEnforce the premise grammar.\n\n## Plan Premises\n\n- ${PREMISE}\n${STEPS}`;
/** The two vacuous shapes the release door passes through (RUFU-246) and this validator must too. */
const PREMISES_FREE = `# Task\n\n## Mission\n\nNo facts stated.\n${STEPS}`;
const EMPTY_SECTION = `# Task\n\n## Mission\n\nNothing stated.\n\n## Plan Premises\n\n${STEPS}`;

async function withProcessor<T>(fn: (processor: TriageProcessor, store: TaskStore) => Promise<T>): Promise<T> {
  const rootDir = await mkdtemp(join(tmpdir(), "fusion-premise-grammar-"));
  try {
    const store = createMockStore({ getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, id: TASK_ID }) });
    return await fn(new TriageProcessor(store, rootDir), store);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

function validate(processor: TriageProcessor, prompt: string): Promise<string | null> {
  return (processor as unknown as { validateGeneratedPrompt: (id: string, prompt: string) => Promise<string | null> })
    .validateGeneratedPrompt(TASK_ID, prompt);
}

describe("planning validation refuses an unparseable ## Plan Premises section", () => {
  it.each([
    ["a prose sentence after the heading (RUFU-1100)", PROSE_INTRO, "invalid-line"],
    ["backtick-wrapped premises (RUFU-1148)", BACKTICKED, "invalid-line"],
    ["an HTML comment inside the section", HTML_COMMENT, "invalid-line"],
  ] as const)("withholds the release for %s, naming the reason and the line", async (_label, prompt, reason) => {
    await withProcessor(async (processor, store) => {
      const failure = await validate(processor, prompt);

      expect(failure).not.toBeNull();
      expect(failure).toContain("## Plan Premises");
      expect(failure).toContain(reason);
      expect(failure).toMatch(/line \d+/);
      // The rewrite instruction is shape-only: it names the bullets-only contract and the shapes the
      // parser refuses, and it never tells the planner to edit the file behind the tool.
      expect(failure).toContain("Fix the SHAPE, not the facts");
      expect(failure).toContain("backticks");
      expect(failure).toContain("HTML comment");
      expect(failure).toContain("Re-emit the complete PROMPT.md");
      // The plan body is never quoted back.
      expect(failure).not.toContain("These facts were verified against the repository before planning.");
      // Reported as an ordinary deterministic spec failure so the existing planning-refusal recovery owns it.
      const logged = (store.logEntry as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c[1] as string);
      expect(logged.some((line) => line.startsWith("Generated plan validation failed: unparseable ## Plan Premises"))).toBe(true);
    });
  });

  it("returns a byte-identical diagnostic for the same malformed artifact, which is the RUFU-485 rejection identity", async () => {
    await withProcessor(async (processor) => {
      const first = await validate(processor, BACKTICKED);
      const second = await validate(processor, BACKTICKED);
      // The episode's identity is a digest of this string; a diagnostic that drifted per pass would
      // reset the counter and buy another planner session forever.
      expect(second).toBe(first);
      expect(typeof first).toBe("string");
    });
  });

  it("relays every grammar reason the parser can report, not only the two measured ones", async () => {
    const shapes: ReadonlyArray<readonly [string, string]> = [
      ["invalid-json", `# Task\n\n## Mission\n\nEnforce the premise grammar.\n\n## Plan Premises\n\n- {kind:file-exists}\n${STEPS}`],
      ["invalid-premise", `# Task\n\n## Mission\n\nEnforce the premise grammar.\n\n## Plan Premises\n\n- {"kind":"shell","path":"packages/engine/src/triage.ts"}\n${STEPS}`],
      ["invalid-line", `# Task\n\n## Mission\n\nEnforce the premise grammar.\n\n## Plan Premises\n\nVerified before planning.\n${STEPS}`],
    ];
    for (const [reason, prompt] of shapes) {
      await withProcessor(async (processor) => {
        const failure = await validate(processor, prompt);
        expect(failure, reason).toContain(`(${reason})`);
        expect(failure, reason).toMatch(/line \d+/);
      });
    }
  });

  it.each([
    ["a well-formed premise section", WELL_FORMED],
    ["no `## Plan Premises` section at all", PREMISES_FREE],
    ["an empty `## Plan Premises` section", EMPTY_SECTION],
  ] as const)("resolves null for %s — the vacuous pass is not a withholding", async (_label, prompt) => {
    await withProcessor(async (processor) => {
      expect(await validate(processor, prompt)).toBeNull();
    });
  });

  it("keeps reporting the dangling-reference diagnostic for a premises-free spec — this gate did not swallow it", async () => {
    await withProcessor(async (processor) => {
      // The same fixture the dangling-refs file owns: premises-free, referencing an undeclared sibling.
      const prompt = `# Task\n\n## Mission\n\nRead a note.\n${STEPS.replace("- [ ] Read the contract", "- Read .fusion/tasks/RUFU-1152/notes.md")}`;
      const failure = await validate(processor, prompt);
      expect(failure).toContain("notes.md");
      expect(failure).not.toContain("Plan Premises");
    });
  });

  it("reports the premise diagnostic when a document breaks both gates, and stays byte-stable doing it", async () => {
    await withProcessor(async (processor) => {
      const both = `# Task\n\n## Mission\n\nRead a note.\n\n## Plan Premises\n\n<!-- verified -->\n- ${PREMISE}\n${STEPS.replace("- [ ] Read the contract", "- Read .fusion/tasks/RUFU-1152/notes.md")}`;
      const first = await validate(processor, both);
      expect(first).toContain("Plan Premises line");
      expect(first).not.toContain("notes.md");
      expect(await validate(processor, both)).toBe(first);
    });
  });
});
