/*
FNXC:IdentitySnapshotPerObject 2026-12-13-23:45:
RUFU-1218 regression suite for the Identity Snapshot size claims.

The pre-fix snapshot printed ONE combined number under the `instructions` label — the joined length of
instructions + memory + performance feedback — so a lane whose memory sat near MAX_MEMORY_LENGTH read an
`instructions` size above MAX_INSTRUCTIONS_TEXT_LENGTH (50,000) while every instruction object was far
under it. Measured reproduction (agent-3ac88b82, and the local fixture in this file): a 62-char
instructionsText plus a ~1.3 KB directives file rendered `- instructions: loaded (51811 chars)` because
~50 KB of memory was counted under the instructions label. Two privileged config-write escalations were
filed on that number alone.

The invariant these tests pin: every size claim an agent can read names that object, its own measured
length, and its own ceiling; a real trim is disclosed (rendered / source / overflow) on the same line;
and an unset/empty/absent/rejected/unreadable object never renders as a character count. Ceilings are
not the subject of this card — MAX_INSTRUCTIONS_TEXT_LENGTH, MAX_SOUL_LENGTH and MAX_MEMORY_LENGTH stay
byte-identical; only the reporting changed.

The memory object's own render-truth claim (rendered-vs-on-disk, omission notice) is RUFU-876's contract,
which never landed; this suite deliberately does not assert anything about the memory line's internals
beyond "it reports its own size separately", so the memory line stays byte-identical here.
*/
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentRatingSummary, AgentStore } from "@fusion/core";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_INSTRUCTIONS_TEXT_LENGTH,
  MAX_SOUL_LENGTH,
  resolveAgentInstructionPartsWithRatings,
} from "../agents/agent-instructions.js";
import { readAgentMemoryWorkspaceLongTerm } from "../agent-tools.js";
import { buildIdentitySnapshot } from "../agent-heartbeat.js";

const AGENT_ID = "agent-rufu-1218";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const now = new Date().toISOString();
  return {
    id: AGENT_ID,
    name: "Snapshot Agent",
    role: "engineer",
    state: "idle",
    createdAt: now,
    updatedAt: now,
    metadata: {},
    ...overrides,
  };
}

function padEntry(i: number): string {
  return String(i).padStart(3, "0");
}

/**
 * Mirror of the `sectionedMemory(...)` helper shape in agent-instructions.test.ts (a local copy:
 * cross-test-file imports would execute that file's suites). 160 sections ≈ 49,966 chars — a few
 * hundred chars UNDER MAX_MEMORY_LENGTH, the exact "memory near budget" symptom shape.
 */
function sectionedMemory(sectionCount: number): string {
  const filler = "filler ".repeat(40);
  let out = "# Agent Memory\n\n<!-- durable notes below -->\n\n";
  for (let i = 1; i <= sectionCount; i += 1) {
    out += `## Lesson ${padEntry(i)}\n\nNEWEST-SENTINEL ${filler}\n`;
  }
  return out;
}

function makeRatingSummary(overrides: Partial<AgentRatingSummary> = {}): AgentRatingSummary {
  return {
    agentId: AGENT_ID,
    averageScore: 4.2,
    totalRatings: 3,
    categoryAverages: { reliability: 4.2 },
    recentRatings: [
      { raterType: "user", score: 4.2, comment: "Careful and narrow.", runId: "run-1", taskId: "RUFU-1218" } as AgentRatingSummary["recentRatings"][number],
    ],
    trend: "stable",
    ...overrides,
  };
}

interface SnapshotRenderHarness {
  snapshot: string;
  joinedChars: number;
}

/**
 * Render the snapshot the way the heartbeat producer does (agent-heartbeat.ts identity producer):
 * resolve the parts once, derive the joined state, pass the producer's clamp inventory through.
 * The cast keeps this file compiling before the inventory field exists — that is exactly the red
 * state Step 1 documents.
 */
async function renderSnapshot(
  agent: Agent,
  rootDir: string,
  store?: AgentStore,
): Promise<SnapshotRenderHarness> {
  const parts = await resolveAgentInstructionPartsWithRatings(agent, rootDir, store, "full");
  const joined = [parts.configTime, parts.memorySection, parts.performanceFeedback]
    .filter((part) => part?.trim())
    .join("\n\n")
    .trim();
  const inventory = (parts as { clampInventory?: unknown }).clampInventory;
  // Mirror the producer's separate workspace-memory read (agent-heartbeat.ts identity producer).
  let workspaceMemory: { status: "loaded" | "empty" | "load-error"; value?: string } = { status: "unset" };
  try {
    const raw = await readAgentMemoryWorkspaceLongTerm(rootDir, agent.id);
    const trimmed = raw.trim();
    workspaceMemory = trimmed ? { status: "loaded", value: trimmed } : { status: "empty" };
  } catch {
    workspaceMemory = { status: "load-error" };
  }
  const args = {
    agent,
    resolvedInstructions: joined ? { status: "loaded", value: joined } : { status: "empty" },
    workspaceMemory,
    clampInventory: inventory,
  } as Parameters<typeof buildIdentitySnapshot>[0];
  return { snapshot: buildIdentitySnapshot(args), joinedChars: joined.length };
}

/** Every `N chars` figure printed on snapshot lines whose label contains `instructions`. */
function instructionsLabelCharCounts(snapshot: string): number[] {
  const counts: number[] = [];
  for (const line of snapshot.split("\n")) {
    if (!line.startsWith("- instructions")) continue;
    for (const match of line.matchAll(/(\d+) chars/g)) {
      counts.push(Number(match[1]));
    }
  }
  return counts;
}

function writeFixtureFiles(rootDir: string, options: {
  directives?: string;
  memory?: string;
} = {}): void {
  mkdirSync(join(rootDir, ".fusion", "agents", AGENT_ID), { recursive: true });
  if (options.directives !== undefined) {
    writeFileSync(
      join(rootDir, ".fusion", "agents", AGENT_ID, "DIRECTIVES.md"),
      options.directives,
    );
  }
  if (options.memory !== undefined) {
    mkdirSync(join(rootDir, ".fusion", "agent-memory", AGENT_ID), { recursive: true });
    writeFileSync(join(rootDir, ".fusion", "agent-memory", AGENT_ID, "MEMORY.md"), options.memory);
  }
}

describe("RUFU-1218 identity snapshot per-object sizes", () => {
  it("symptom fixture: no instructions-labeled count above the ceiling, and no merged instructions line", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-1218-symptom-"));
    try {
      const directives = "# Directives\n\nAlways run the targeted tests before done.\n".repeat(20);
      writeFixtureFiles(rootDir, {
        directives,
        memory: sectionedMemory(160),
      });
      const agent = makeAgent({
        instructionsText: "SENTINEL-INSTRUCTIONS: keep changes small and verify narrowly.",
        instructionsPath: `.fusion/agents/${AGENT_ID}/DIRECTIVES.md`,
      });

      const { snapshot, joinedChars } = await renderSnapshot(agent, rootDir);

      // The pre-fix claim must be gone: the joined string still exists (memory is big), but it is
      // never printed as an `instructions` size.
      expect(joinedChars).toBeGreaterThan(MAX_INSTRUCTIONS_TEXT_LENGTH);
      expect(snapshot).not.toContain("- instructions: loaded (");
      for (const count of instructionsLabelCharCounts(snapshot)) {
        expect(count).toBeLessThanOrEqual(MAX_INSTRUCTIONS_TEXT_LENGTH);
      }
      // (a) each instruction object prints its own length beside its own ceiling ...
      expect(snapshot).toMatch(
        new RegExp(`- instructionsText: loaded \\(62 chars of ${MAX_INSTRUCTIONS_TEXT_LENGTH} max, sha256:[0-9a-f]{8}\\)`),
      );
      expect(snapshot).toMatch(
        new RegExp(`- instructionsFile: loaded \\(${directives.trim().length} chars of ${MAX_INSTRUCTIONS_TEXT_LENGTH} max, sha256:[0-9a-f]{8}\\)`),
      );
      // ... and memory is separately visible near its own budget, never merged into an instructions number.
      expect(snapshot).toMatch(/- memory: loaded \((\d+) chars, sha256:[0-9a-f]{8}, source: workspace\)/);
      const memoryCount = Number(snapshot.match(/- memory: loaded \((\d+) chars/)?.[1]);
      expect(memoryCount).toBeGreaterThan(40_000);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("(b) a real trim discloses rendered, source and overflow on the same line", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-1218-trim-"));
    try {
      writeFixtureFiles(rootDir);
      // The measured production figure: agent-3ac88b82 claimed 53,818 chars.
      const oversized = "x".repeat(53_818);
      const agent = makeAgent({ instructionsText: oversized });

      const { snapshot } = await renderSnapshot(agent, rootDir);

      const overflow = oversized.length - MAX_INSTRUCTIONS_TEXT_LENGTH;
      expect(snapshot).toContain(`- instructionsText: clamped (rendered ${MAX_INSTRUCTIONS_TEXT_LENGTH} of ${oversized.length} source chars, ${overflow} over the ${MAX_INSTRUCTIONS_TEXT_LENGTH} max, sha256:`);
      // The disclosure must not depend on engine stderr: the line itself carries the numbers.
      expect(snapshot).not.toContain("- instructions: loaded (");
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("(c) instruction-file states never render as a character count", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-1218-states-"));
    try {
      writeFixtureFiles(rootDir);

      // unset: no instructionsPath configured
      const unsetAgent = makeAgent({ instructionsText: "Small inline block." });
      const unset = await renderSnapshot(unsetAgent, rootDir);
      expect(unset.snapshot).toContain("- instructionsFile: unset");
      expect(unset.snapshot).not.toMatch(/- instructionsFile: .*chars/);

      // absent: path configured, file missing (ENOENT)
      const absentAgent = makeAgent({
        instructionsText: "Small inline block.",
        instructionsPath: `.fusion/agents/${AGENT_ID}/MISSING.md`,
      });
      const absent = await renderSnapshot(absentAgent, rootDir);
      expect(absent.snapshot).toContain("- instructionsFile: absent");
      expect(absent.snapshot).not.toMatch(/- instructionsFile: .*chars/);
      expect(absent.snapshot).not.toContain("0 chars");

      // unreadable: path validates (relative, .md) but resolves to a directory (EISDIR)
      mkdirSync(join(rootDir, "blocked.md"), { recursive: true });
      const unreadableAgent = makeAgent({
        instructionsText: "Small inline block.",
        instructionsPath: "blocked.md",
      });
      const unreadable = await renderSnapshot(unreadableAgent, rootDir);
      expect(unreadable.snapshot).toContain("- instructionsFile: unreadable");
      expect(unreadable.snapshot).not.toMatch(/- instructionsFile: .*chars/);

      // rejected: path fails validation (absolute)
      const rejectedAgent = makeAgent({
        instructionsText: "Small inline block.",
        instructionsPath: "/etc/passwd.md",
      });
      const rejected = await renderSnapshot(rejectedAgent, rootDir);
      expect(rejected.snapshot).toContain("- instructionsFile: rejected");
      expect(rejected.snapshot).not.toMatch(/- instructionsFile: .*chars/);

      // empty: file exists but is whitespace-only
      writeFileSync(join(rootDir, ".fusion", "agents", AGENT_ID, "EMPTY.md"), "   \n\n");
      const emptyAgent = makeAgent({
        instructionsText: "Small inline block.",
        instructionsPath: `.fusion/agents/${AGENT_ID}/EMPTY.md`,
      });
      const empty = await renderSnapshot(emptyAgent, rootDir);
      expect(empty.snapshot).toContain("- instructionsFile: empty");
      expect(empty.snapshot).not.toMatch(/- instructionsFile: .*chars/);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("(d) performance feedback prints on its own line and never joins an instructions number", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-1218-feedback-"));
    try {
      writeFixtureFiles(rootDir);
      const store = {
        getRatingSummary: vi.fn().mockResolvedValue(makeRatingSummary()),
      } as unknown as AgentStore;
      const agent = makeAgent({ instructionsText: "Small inline block." });

      const withoutRatings = await renderSnapshot(agent, rootDir);
      const withRatings = await renderSnapshot(agent, rootDir, store);

      expect(withoutRatings.snapshot).toContain("- performanceFeedback: unset");
      expect(withRatings.snapshot).toMatch(/- performanceFeedback: loaded \(\d+ chars, sha256:[0-9a-f]{8}\)/);
      const feedbackCount = Number(withRatings.snapshot.match(/- performanceFeedback: loaded \((\d+) chars/)?.[1]);
      expect(feedbackCount).toBeGreaterThan(0);
      // The feedback size must not leak into any instructions-labeled figure.
      for (const count of instructionsLabelCharCounts(withRatings.snapshot)) {
        expect(count).toBe(19); // "Small inline block." trimmed length — the inline object alone.
      }
      expect(withRatings.snapshot).not.toContain("- instructions: loaded (");
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("soul reports against MAX_SOUL_LENGTH and discloses a real soul trim", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-1218-soul-"));
    try {
      writeFixtureFiles(rootDir);
      const soul = "I deeply care about reliability.";
      const small = await renderSnapshot(makeAgent({ soul }), rootDir);
      expect(small.snapshot).toMatch(
        new RegExp(`- soul: loaded \\(${soul.length} chars of ${MAX_SOUL_LENGTH} max, sha256:[0-9a-f]{8}\\)`),
      );

      const oversizedSoul = "y".repeat(12_000);
      const clamped = await renderSnapshot(makeAgent({ soul: oversizedSoul }), rootDir);
      expect(clamped.snapshot).toContain(
        `- soul: clamped (rendered ${MAX_SOUL_LENGTH} of ${oversizedSoul.length} source chars, ${oversizedSoul.length - MAX_SOUL_LENGTH} over the ${MAX_SOUL_LENGTH} max, sha256:`,
      );
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("structural invariant: the merged instructions line never exists in any state", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-1218-merged-"));
    try {
      writeFixtureFiles(rootDir, {
        directives: "# Directives\n\nNarrow changes only.\n",
        memory: sectionedMemory(160),
      });
      const cases: Array<[string, Agent]> = [
        ["full", makeAgent({
          instructionsText: "Inline guidance.",
          instructionsPath: `.fusion/agents/${AGENT_ID}/DIRECTIVES.md`,
          soul: "Careful.",
        })],
        ["bare", makeAgent()],
      ];
      for (const [, agent] of cases) {
        const { snapshot } = await renderSnapshot(agent, rootDir);
        expect(snapshot).not.toContain("- instructions: loaded (");
        expect(snapshot).not.toMatch(/- instructions: \(\d+ chars/);
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("data-state matrix: every state renders its own honest line", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-1218-matrix-"));
    try {
      writeFixtureFiles(rootDir);

      // instructionsText whitespace-only -> empty, never a count
      const whitespace = await renderSnapshot(makeAgent({ instructionsText: "   \n " }), rootDir);
      expect(whitespace.snapshot).toContain("- instructionsText: empty");
      expect(whitespace.snapshot).not.toMatch(/- instructionsText: .*chars/);

      // instructionsText exactly at the ceiling -> loaded, no clamp disclosure
      const atCeiling = "z".repeat(MAX_INSTRUCTIONS_TEXT_LENGTH);
      const ceiling = await renderSnapshot(makeAgent({ instructionsText: atCeiling }), rootDir);
      expect(ceiling.snapshot).toContain(
        `- instructionsText: loaded (${MAX_INSTRUCTIONS_TEXT_LENGTH} chars of ${MAX_INSTRUCTIONS_TEXT_LENGTH} max, sha256:`,
      );
      expect(ceiling.snapshot).not.toContain("- instructionsText: clamped");

      // instructionsFile over its ceiling -> clamped line discloses the trim in the snapshot text
      const oversizedFile = "f".repeat(53_818);
      writeFileSync(join(rootDir, ".fusion", "agents", AGENT_ID, "BIG.md"), oversizedFile);
      const bigFile = await renderSnapshot(
        makeAgent({ instructionsPath: `.fusion/agents/${AGENT_ID}/BIG.md` }),
        rootDir,
      );
      expect(bigFile.snapshot).toContain(
        `- instructionsFile: clamped (rendered ${MAX_INSTRUCTIONS_TEXT_LENGTH} of ${oversizedFile.length} source chars, ${oversizedFile.length - MAX_INSTRUCTIONS_TEXT_LENGTH} over the ${MAX_INSTRUCTIONS_TEXT_LENGTH} max, sha256:`,
      );

      // soul unset / whitespace-only
      const noSoul = await renderSnapshot(makeAgent(), rootDir);
      expect(noSoul.snapshot).toContain("- soul: unset");
      const blankSoul = await renderSnapshot(makeAgent({ soul: "  " }), rootDir);
      expect(blankSoul.snapshot).toContain("- soul: empty");

      // Structural invariant across the whole matrix: no line claims a character count for an
      // object in a non-measured state.
      for (const { snapshot } of [whitespace, ceiling, bigFile, noSoul, blankSoul]) {
        for (const line of snapshot.split("\n")) {
          if (!/^- (instructionsText|instructionsFile|soul|performanceFeedback):/.test(line)) continue;
          const state = line.split(": ")[1]?.split(" ")[0];
          if (state === "unset" || state === "empty" || state === "absent" || state === "rejected" || state === "unreadable") {
            expect(line).not.toMatch(/\d+ chars/);
          }
        }
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});