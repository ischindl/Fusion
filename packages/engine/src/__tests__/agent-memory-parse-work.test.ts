import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

/*
FNXC:CappedMemoryParseWork 2026-11-29-04:55 (RUFU-1143):
RUFU-824 hoisted `clampMemoryKeepingNewest` above branch selection so the `memoryCapChars`
bounded-index branch enumerates recent headings, and in doing so moved a whole-file
`parseMemoryFile` onto the capped chat path. Two shipped comments described that move as keeping
the work inside `MAX_MEMORY_LENGTH` "by construction", which is false: the clamp parses the WHOLE
trimmed source whenever that source exceeds the budget, and only its OUTPUT is bounded. The size
bound (#3620) and the work bound are different facts, and only the first survived the hoist.

So this file measures the WORK as behavior — the number of `parseMemoryFile` calls and the character
length of each parsed argument — across every surface that reaches the clamp. No case here asserts
comment text (AGENTS.md: tests assert behavior, never source prose); the truthfulness of the
sentences is a reviewer read of the diff, and these counts are what they must match.

Non-vacuity is part of the contract: the exact-budget / budget+1 pair proves the length guard is what
suppresses the parse, and the zero-parse cases (`inclusionMode` "off" / "index", a within-budget
source) prove the probe would have noticed work it is told is absent.

The spy delegates to the real module, so behavior is unchanged and only the call shape is recorded.
The logger is mocked with the project's established pattern (see
`agent-memory-clamp-telemetry.test.ts`) to keep the clamp's telemetry off the console.
*/
const { parsedArgs, logger } = vi.hoisted(() => ({
  parsedArgs: [] as number[],
  logger: { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../logger.js", () => ({ createLogger: vi.fn(() => logger) }));

/*
FNXC:MemoryRenderTruth 2026-12-17-23:05 (RUFU-822):
RUFU-822 Step 3 moved the order-aware clamp into `memory/memory-budget.ts`, so the parse binding the
clamp calls is now the LEAF's (`memory/memory-file-parse.ts`), which memory-budget re-exports. The
mock therefore wraps the leaf - the exact binding the clamp calls - and every measurement assertion
below (call counts and parsed-argument lengths) is unchanged: importers of memory-budget receive the
re-exported wrapper through the same module graph.
*/
vi.mock("../memory/memory-file-parse.js", async () => {
  const actual = await vi.importActual<typeof import("../memory/memory-file-parse.js")>("../memory/memory-file-parse.js");
  return {
    ...actual,
    parseMemoryFile: (content: string) => {
      parsedArgs.push(content.length);
      return actual.parseMemoryFile(content);
    },
  };
});

import {
  MAX_MEMORY_LENGTH,
  resolveAgentInstructionParts,
  resolveAgentInstructionPartsWithRatings,
  buildAgentChatPrompt,
} from "../agents/agent-instructions.js";
import type { Agent, AgentRatingSummary, AgentStore } from "@fusion/core";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-test",
    name: "test-agent",
    role: "executor",
    state: "idle",
    memory: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    metadata: {},
    ...overrides,
  } as Agent;
}

function padEntry(index: number): string {
  return String(index).padStart(3, "0");
}

/**
 * The production shape, matching `agent-instructions.test.ts`'s fixture: preamble plus distinct
 * `## ` sections of ~313 chars, newest written last. 220 sections is ~69K chars — over the clamp
 * budget while staying far below a production megabyte (FN-5048: no slow fixtures).
 */
function sectionedMemory(sectionCount: number, options: { prefix?: string } = {}): string {
  const prefix = options.prefix ?? "OLD-SENTINEL";
  const filler = "filler ".repeat(40);
  let out = "# Agent Memory\n\n<!-- durable notes below -->\n\n";
  for (let i = 1; i <= sectionCount; i += 1) {
    const sentinel = i === sectionCount ? "NEWEST-SENTINEL" : `${prefix}-${padEntry(i)}`;
    out += `## Lesson ${padEntry(i)}\n\n${sentinel} ${filler}\n`;
  }
  return out;
}

/** Whole `## `-free blob of exactly `targetChars` chars, with distinguishable head and tail markers. */
function headinglessBlob(targetChars: number): string {
  const head = "HEAD-MARKER\n";
  const tail = "TAIL-MARKER";
  const line = "prose line with no heading marker in it\n";
  let body = "";
  while (head.length + body.length + line.length + tail.length <= targetChars) body += line;
  const pad = targetChars - head.length - body.length - tail.length;
  expect(pad).toBeGreaterThanOrEqual(0);
  return `${head}${body}${"x".repeat(pad)}${tail}`;
}

/**
 * A trimmed source of EXACTLY `targetChars` characters (the guard's boundary needs both sides to be
 * honest), built from real `## ` sections so the +1 case parses a structured file.
 */
function exactlySizedMemory(targetChars: number): string {
  const filler = "filler ".repeat(40);
  const block = (n: number) => `## Lesson ${padEntry(n)}\n\nOLD-SENTINEL-${padEntry(n)} ${filler}\n`;
  let out = "# Agent Memory\n\n<!-- durable notes below -->\n\n";
  let n = 0;
  while (out.length + block(n + 1).length < targetChars - 8) {
    n += 1;
    out += block(n);
  }
  out = out.replace(/\s+$/, "");
  const pad = targetChars - out.length;
  expect(pad).toBeGreaterThanOrEqual(2);
  return `${out} ${"x".repeat(pad - 1)}`;
}

async function writeWorkspaceMemory(rootDir: string, content: string): Promise<void> {
  await mkdir(join(rootDir, ".fusion", "agent-memory", "agent-test"), { recursive: true });
  await writeFile(join(rootDir, ".fusion", "agent-memory", "agent-test", "MEMORY.md"), content, "utf-8");
}

/** Ratings-resolved store, i.e. the shape both production chat call sites pass. */
function storeWithRatings(): AgentStore {
  return {
    getRatingSummary: async (): Promise<AgentRatingSummary> =>
      ({
        agentId: "agent-test",
        totalRatings: 3,
        averageScore: 4,
        byCategory: {},
        recentRatings: [],
      }) as unknown as AgentRatingSummary,
  } as unknown as AgentStore;
}

describe("memory clamp parse work (RUFU-1143)", () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), "agent-parse-work-"));
    parsedArgs.length = 0;
    logger.warn.mockClear();
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  describe("the capped bounded-index branch pays one whole-file parse", () => {
    it("parses the WHOLE oversized workspace source, not a budget-sized slice, to build the index", async () => {
      const memory = sectionedMemory(220);
      await writeWorkspaceMemory(testDir, memory);
      const trimmedLen = memory.trim().length;
      expect(trimmedLen).toBeGreaterThan(MAX_MEMORY_LENGTH);

      const prompt = await buildAgentChatPrompt({
        agent: makeAgent({ name: "Avery", memory: "" }),
        rootDir: testDir,
        basePrompt: "You are a chat assistant.",
        memoryCapChars: 4_000,
      });

      // Prove the case really exercises the capped branch rather than the full render.
      expect(prompt).toContain("exceeds this session's 4000-char context budget");

      expect(parsedArgs).toHaveLength(1);
      // The refutation of the shipped claim: the parsed argument is the whole source, ABOVE the
      // budget the rendered output respects. Output size and work volume are different bounds.
      expect(parsedArgs[0]).toBe(trimmedLen);
      expect(parsedArgs[0]!).toBeGreaterThan(MAX_MEMORY_LENGTH);
    });

    it("pays the same single parse when the index's own byte clamp bites (cap at its floor)", async () => {
      await writeWorkspaceMemory(testDir, sectionedMemory(220));

      await buildAgentChatPrompt({
        agent: makeAgent({ name: "Avery", memory: "" }),
        rootDir: testDir,
        basePrompt: "You are a chat assistant.",
        memoryCapChars: 300,
      });

      // A smaller cap shrinks the index OUTPUT; it does not change how much text is parsed.
      expect(parsedArgs).toHaveLength(1);
      expect(parsedArgs[0]!).toBeGreaterThan(MAX_MEMORY_LENGTH);
    });
  });

  describe("every other render path pays the same price", () => {
    it("the full-render fall-through (cap set, not biting) pays it too", async () => {
      const memory = sectionedMemory(220);
      await writeWorkspaceMemory(testDir, memory);

      const prompt = await buildAgentChatPrompt({
        agent: makeAgent({ name: "Avery", memory: "" }),
        rootDir: testDir,
        basePrompt: "You are a chat assistant.",
        memoryCapChars: 60_000,
      });

      expect(prompt).not.toContain("exceeds this session's 60000-char context budget");
      expect(parsedArgs).toHaveLength(1);
      expect(parsedArgs[0]).toBe(memory.trim().length);
    });

    it("the cap-free engine lane pays it too — so the capped chat lane is at parity, not newly exposed", async () => {
      const memory = sectionedMemory(220);
      await writeWorkspaceMemory(testDir, memory);

      await resolveAgentInstructionParts(makeAgent({ memory: "" }), testDir);

      expect(parsedArgs).toHaveLength(1);
      expect(parsedArgs[0]).toBe(memory.trim().length);
    });

    it("two oversized sources cost two parses per build, one per source", async () => {
      const oversized = sectionedMemory(220);
      await writeWorkspaceMemory(testDir, oversized);
      const inline = sectionedMemory(220, { prefix: "OLD-INLINE" });

      await resolveAgentInstructionParts(makeAgent({ memory: inline }), testDir);

      expect(parsedArgs).toHaveLength(2);
      expect(parsedArgs).toEqual([inline.trim().length, oversized.trim().length]);
      for (const argLength of parsedArgs) expect(argLength).toBeGreaterThan(MAX_MEMORY_LENGTH);
    });

    it("an oversized source with no `## ` heading still parses once and keeps its tail", async () => {
      const blob = headinglessBlob(MAX_MEMORY_LENGTH + 2_000);
      expect(blob.length).toBe(MAX_MEMORY_LENGTH + 2_000);
      expect(blob).not.toContain("## ");
      expect(blob.trim().length).toBeGreaterThan(MAX_MEMORY_LENGTH);

      const parts = await resolveAgentInstructionParts(makeAgent({ memory: blob }), testDir);

      expect(parsedArgs).toHaveLength(1);
      expect(parsedArgs[0]).toBe(blob.trim().length);
      // The zero-sections branch keeps the newest characters, which is what the parse bought.
      expect(parts.memorySection).toContain("TAIL-MARKER");
      expect(parts.memorySection).not.toContain("HEAD-MARKER");
    });
  });

  describe("the length guard is what suppresses the parse (non-vacuity)", () => {
    it("parses ZERO times for a source of exactly MAX_MEMORY_LENGTH characters", async () => {
      const atBudget = exactlySizedMemory(MAX_MEMORY_LENGTH);
      expect(atBudget).toContain("## Lesson 001");
      expect(atBudget.trim().length).toBe(MAX_MEMORY_LENGTH);

      await resolveAgentInstructionParts(makeAgent({ memory: atBudget }), testDir);

      expect(parsedArgs).toHaveLength(0);
    });

    it("parses exactly ONCE for MAX_MEMORY_LENGTH + 1 characters, over the whole source", async () => {
      const overBudget = exactlySizedMemory(MAX_MEMORY_LENGTH + 1);
      expect(overBudget.trim().length).toBe(MAX_MEMORY_LENGTH + 1);

      await resolveAgentInstructionParts(makeAgent({ memory: overBudget }), testDir);

      expect(parsedArgs).toHaveLength(1);
      expect(parsedArgs[0]).toBe(MAX_MEMORY_LENGTH + 1);
    });

    it("parses ZERO times for an empty memory (the pass-through guard, not the parse)", async () => {
      const parts = await resolveAgentInstructionParts(makeAgent({ memory: "" }), testDir);

      expect(parts.memorySection).toBe("");
      expect(parsedArgs).toHaveLength(0);
    });
  });

  describe("modes that return before the clamp parse nothing", () => {
    it.each(["off", "index"] as const)("inclusionMode \"%s\" parses zero times even with an oversized source", async (mode) => {
      await writeWorkspaceMemory(testDir, sectionedMemory(220));

      await resolveAgentInstructionParts(makeAgent({ memory: sectionedMemory(220) }), testDir, undefined, mode);

      expect(parsedArgs).toHaveLength(0);
    });
  });

  describe("the per-turn multiplier is the doubled build, measured not assumed", () => {
    it("doubles the parse count only and exactly because the ratings-resolved form builds the section twice", async () => {
      const memory = sectionedMemory(220);
      await writeWorkspaceMemory(testDir, memory);
      const agent = makeAgent({ name: "Avery", memory: "" });

      const singleBuild = await resolveAgentInstructionParts(agent, testDir, undefined, "full", 4_000);
      expect(parsedArgs).toHaveLength(1);

      parsedArgs.length = 0;
      await resolveAgentInstructionPartsWithRatings(agent, testDir, storeWithRatings(), "full", 4_000);
      const withRatings = [...parsedArgs];

      parsedArgs.length = 0;
      await resolveAgentInstructionPartsWithRatings(agent, testDir, undefined, "full", 4_000);
      const withoutStore = [...parsedArgs];

      // Two whole-file parses for one oversized source, and only because the section is built twice.
      expect(withRatings).toEqual([memory.trim().length, memory.trim().length]);
      // Without a store there is no second build, so the multiplier is conditional on that shape.
      expect(withoutStore).toHaveLength(1);
      // The doubled build renders the same memory section, so the extra parse buys nothing at the
      // output — which is precisely why the price had to be measured rather than asserted away.
      expect(singleBuild.memorySection).not.toBe("");
    });
  });
});
