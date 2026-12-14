import { createHash } from "node:crypto";
import type { Agent } from "@fusion/core";
import { describe, expect, it } from "vitest";
import { buildIdentitySnapshot } from "../agent-heartbeat.js";
import {
  MAX_INSTRUCTIONS_TEXT_LENGTH,
  MAX_SOUL_LENGTH,
  type AgentInstructionClampInventory,
} from "../agents/agent-instructions.js";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const now = new Date().toISOString();
  return {
    id: "agent-1",
    name: "Snapshot Agent",
    role: "engineer",
    state: "idle",
    createdAt: now,
    updatedAt: now,
    metadata: {},
    ...overrides,
  };
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

describe("buildIdentitySnapshot", () => {
  /*
  FNXC:IdentitySnapshotPerObject 2026-12-13-23:58 (RUFU-1218):
  The old first case asserted the merged `- instructions: loaded (N chars)` line whose N was the joined
  instructions+memory+feedback bundle — the claim RUFU-1218 removed. It is rewritten to the new true
  claim: with a clamp inventory present, each object renders its own line (own chars, own ceiling, own
  hash) and NO instructions-labeled bundle count exists. The inventory is hand-built here because
  buildIdentitySnapshot is a pure function of its arguments; the producer-wired end-to-end version of
  this claim lives in identity-instruction-inventory.test.ts.
  */
  function loadedReport(value: string, maxChars: number) {
    return {
      state: "loaded" as const,
      sourceChars: value.length,
      renderedChars: value.length,
      clampedChars: 0,
      maxChars,
      renderedHash: shortHash(value),
    };
  }

  it("renders per-object size lines with ceilings and no merged instructions count", () => {
    const soul = "I deeply care about reliability.";
    const instructions = "Always run tests before done.";
    const clampInventory: AgentInstructionClampInventory = {
      instructionsText: loadedReport(instructions, MAX_INSTRUCTIONS_TEXT_LENGTH),
      instructionsFile: { state: "unset", maxChars: MAX_INSTRUCTIONS_TEXT_LENGTH },
      performanceFeedback: { state: "unset" },
      soul: loadedReport(soul, MAX_SOUL_LENGTH),
    };
    const snapshot = buildIdentitySnapshot({
      agent: makeAgent({ soul }),
      resolvedInstructions: { status: "loaded", value: instructions },
      workspaceMemory: { status: "unset" },
      clampInventory,
    });

    expect(snapshot).toContain(`- soul: loaded (${soul.length} chars of ${MAX_SOUL_LENGTH} max, sha256:${shortHash(soul)})`);
    expect(snapshot).toContain(`- instructionsText: loaded (${instructions.length} chars of ${MAX_INSTRUCTIONS_TEXT_LENGTH} max, sha256:${shortHash(instructions)})`);
    expect(snapshot).toContain("- instructionsFile: unset");
    expect(snapshot).toContain("- performanceFeedback: unset");
    // The merged bundle line must never come back.
    expect(snapshot).not.toContain("- instructions: loaded (");
  });

  it("renders empty soul when configured as whitespace", () => {
    const snapshot = buildIdentitySnapshot({
      agent: makeAgent({ soul: "   " }),
      resolvedInstructions: { status: "unset" },
      workspaceMemory: { status: "unset" },
    });

    expect(snapshot).toContain("- soul: empty");
  });

  it("renders unset soul when undefined", () => {
    const snapshot = buildIdentitySnapshot({
      agent: makeAgent(),
      resolvedInstructions: { status: "unset" },
      workspaceMemory: { status: "unset" },
    });

    expect(snapshot).toContain("- soul: unset");
  });

  it("renders instructions load-error distinctly", () => {
    const snapshot = buildIdentitySnapshot({
      agent: makeAgent(),
      resolvedInstructions: { status: "load-error" },
      workspaceMemory: { status: "unset" },
    });

    expect(snapshot).toContain("- instructions: load-error");
    expect(snapshot).not.toContain("- instructions: unset");
  });

  it("prefers workspace memory with source label when inline memory is absent", () => {
    const workspaceMemory = "Persist durable architecture constraints.";
    const snapshot = buildIdentitySnapshot({
      agent: makeAgent({ memory: undefined }),
      resolvedInstructions: { status: "unset" },
      workspaceMemory: { status: "loaded", value: workspaceMemory },
    });

    expect(snapshot).toContain(`- memory: loaded (${workspaceMemory.length} chars, sha256:${shortHash(workspaceMemory)}, source: workspace)`);
  });
});
