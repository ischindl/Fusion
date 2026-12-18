import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveSessionMemoryIdentity } from "../agents/session-memory-identity.js";
import { createMemoryAppendTool } from "../agent-tools.js";
import type { Agent } from "@fusion/core";

/*
FNXC:AgentMemoryIdentity 2026-12-18-12:12 (RUFU-1178):
Code-construct ratchet for the memory identity invariant. Every production `createMemoryTools` call
site that passes an `agentMemory` write target must ALSO declare the prompt identity
(`declaredPromptAgentId`) from the shared resolver, and no lane may resolve an agent-scope memory
section by a role-pool scan. These assertions are structural (call shapes and specifiers in source),
never comments or date stamps.

The two lanes that were already correct on both sides (heartbeat, triage) are pinned here too: their
declaration must survive any later edit that reorders or rebuilds their memory tool options.
*/

const ENGINE_SRC = dirname(dirname(fileURLToPath(import.meta.url))); // packages/engine/src
const read = (rel: string): string => readFileSync(join(ENGINE_SRC, rel), "utf-8");

/** Extract the argument object of the first `createMemoryTools(` call in a source file. */
function memoryToolOptionsBlock(source: string): string {
  const start = source.indexOf("createMemoryTools(");
  expect(start, "createMemoryTools call site not found").toBeGreaterThan(-1);
  // Brace-match the options object: find the first `{` after the call and balance to its close.
  const braceStart = source.indexOf("{", start);
  expect(braceStart, "no options object at the createMemoryTools call").toBeGreaterThan(-1);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  throw new Error("unbalanced braces at the createMemoryTools call");
}

describe("agent memory identity call-site ratchet (RUFU-1178)", () => {
  it("the executor lane declares its prompt identity at the createMemoryTools seam", () => {
    const block = memoryToolOptionsBlock(read("executor/run-implementation.ts"));
    expect(block).toContain("agentMemory:");
    expect(block).toContain("declaredPromptAgentId: identityAgent.id");
    expect(block).toContain("declaredPromptProvenance");
  });

  it("the heartbeat lane declares its prompt identity at the createMemoryTools seam", () => {
    const block = memoryToolOptionsBlock(read("agent-heartbeat.ts"));
    expect(block).toContain("agentMemory:");
    expect(block).toContain("declaredPromptAgentId: heartbeatMemoryIdentity.agentId");
  });

  it("the triage lane declares its prompt identity at the createMemoryTools seam", () => {
    const block = memoryToolOptionsBlock(read("triage.ts"));
    expect(block).toContain("agentMemory:");
    expect(block).toContain("declaredPromptAgentId: triageMemoryIdentity.agentId");
  });

  it("the workflow step lane passes no agentMemory seam at all", () => {
    const block = memoryToolOptionsBlock(read("execution/step-session-executor.ts"));
    // The step session has no durable write target: its agent-scope appends refuse with the
    // standing "agent memory is not available in this session" sentence, which stays the truth.
    expect(block).not.toContain("agentMemory");
  });

  it("the role resolver delegates to the shared identity resolver and never inlines pool memory", () => {
    const source = read("executor/resolve-instructions-for-role.ts");
    expect(source).toContain("resolveSessionMemoryIdentity");
    // No lane resolves an agent-scope memory section by a role-pool scan: the pool contributes only
    // config-time text, and the memory renderer is not called from this file.
    expect(source).not.toContain("resolveAgentInstructionParts(");
    expect(source).not.toContain("formatMemorySection");
  });

  it("chat still filters fn_memory_append out, so no chat surface can produce an agent-scope write", () => {
    const chatSource = readFileSync(join(ENGINE_SRC, "..", "..", "dashboard", "src", "chat.ts"), "utf-8");
    expect(chatSource).toContain('.filter((tool) => tool.name !== "fn_memory_append")');
  });

  it("heartbeat and triage declarations equal the resolver output for their principal (read identity == write target)", async () => {
    // The declaration contract both already-correct lanes rely on: resolveSessionMemoryIdentity over
    // a durable principal returns exactly that principal's id, and the append seam accepts the pair.
    const principal = { id: "agent-H", name: "H", state: "active", runtimeConfig: {} } as unknown as Agent;
    const identity = await resolveSessionMemoryIdentity({
      rootDir: "/nonexistent-root",
      agentStore: null,
      principalAgent: principal,
      provenance: "ratchet",
    });
    expect(identity.agentId).toBe("agent-H");

    // A real temp root so the accepted write lands somewhere cleanable; the assertion is that the
    // identity refusal did NOT fire for a matching declaration.
    const root = await mkdtemp(join(tmpdir(), "fusion-identity-ratchet-"));
    try {
      const tool = createMemoryAppendTool(root, undefined, {
        agentMemory: {
          agentId: principal.id,
          agentName: principal.name,
          memory: "",
          declaredPromptAgentId: identity.agentId,
          declaredPromptProvenance: "ratchet",
        },
      });
      const result = await tool.execute("call-1", { scope: "agent", layer: "daily", content: "ratchet note" } as never);
      const text = (result.content[0] as { text: string }).text;
      expect(text).not.toContain("agent memory write refused");
      expect(text).toContain("Appended to agent daily memory.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});