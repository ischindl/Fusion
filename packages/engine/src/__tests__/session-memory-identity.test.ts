import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Agent } from "@fusion/core";
import { resolveSessionMemoryIdentity } from "../agents/session-memory-identity.js";

/*
FNXC:AgentMemoryIdentity 2026-12-18-11:40 (RUFU-1178):
Unit coverage for the single session-memory-identity resolver. The invariant it pins: the memory/feedback
halves come from the durable principal ONLY (never the role pool), `configTime` stays pool-derived, and a
lane with no durable principal gets no agent memory at all. The cross-seam end-to-end cases live in
agent-memory-identity-invariant.test.ts.
*/

const tempDirs: string[] = [];

async function tempProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-session-memory-identity-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion"), { recursive: true });
  return root;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeAgent(overrides: Partial<Agent> & { id: string; name: string }): Agent {
  return { state: "active", runtimeConfig: {}, ...overrides } as unknown as Agent;
}

function fakeStore(agents: Agent[]): {
  listAgents: (filter?: { role?: string }) => Promise<Agent[]>;
  getRatingSummary: (agentId: string) => Promise<undefined>;
} {
  return {
    listAgents: async (filter?: { role?: string }) =>
      filter?.role ? agents.filter((agent) => agent.role === filter.role) : agents,
    getRatingSummary: async () => undefined,
  };
}

async function seedMemory(root: string, agentId: string, body: string): Promise<void> {
  await mkdir(join(root, ".fusion", "agent-memory", agentId), { recursive: true });
  await writeFile(join(root, ".fusion", "agent-memory", agentId, "MEMORY.md"), `# Agent Memory\n\n${body}\n`, "utf-8");
}

describe("resolveSessionMemoryIdentity", () => {
  it("principal-vs-pool divergence: memory halves name only the principal, configTime stays pool-derived", async () => {
    const root = await tempProject();
    await seedMemory(root, "agent-A", "A-PRIVATE-MARKER");
    await seedMemory(root, "agent-B", "B-PRIVATE-MARKER");
    const agentA = fakeAgent({ id: "agent-A", name: "A", role: "executor", instructionsText: "A instructions" });
    const agentB = fakeAgent({ id: "agent-B", name: "B", role: "executor", instructionsText: "B instructions" });

    const identity = await resolveSessionMemoryIdentity({
      rootDir: root,
      agentStore: fakeStore([agentB, agentA]) as never,
      principalAgent: agentA,
      poolRole: "executor",
      provenance: "test",
    });

    expect(identity.agentId).toBe("agent-A");
    expect(identity.memorySection).toContain("A-PRIVATE-MARKER");
    expect(identity.memorySection).not.toContain("B-PRIVATE-MARKER");
    expect(identity.poolFallbackAgentId).toBe("agent-B");
    // configTime is the POOL agent's instruction text, byte-for-byte the old pool pick's.
    expect(identity.configTime).toBe("B instructions");
  });

  it("no principal: both memory halves are empty and agentId is null", async () => {
    const root = await tempProject();
    await seedMemory(root, "agent-B", "B-PRIVATE-MARKER");
    const agentB = fakeAgent({ id: "agent-B", name: "B", role: "executor", instructionsText: "B instructions" });

    const identity = await resolveSessionMemoryIdentity({
      rootDir: root,
      agentStore: fakeStore([agentB]) as never,
      principalAgent: null,
      poolRole: "executor",
    });

    expect(identity.agentId).toBeNull();
    expect(identity.memorySection).toBe("");
    expect(identity.performanceFeedback).toBe("");
    expect(identity.configTime).toBe("B instructions");
    expect(identity.poolFallbackAgentId).toBe("agent-B");
  });

  it("ephemeral principal has no durable identity: no memory, null agentId", async () => {
    const root = await tempProject();
    await seedMemory(root, "agent-E", "EPHEMERAL-MARKER");
    const agentE = fakeAgent({
      id: "agent-E",
      name: "Spawned child",
      role: "executor",
      instructionsText: "E instructions",
      metadata: { type: "spawned", parentTaskId: "TASK-1" },
    });

    const identity = await resolveSessionMemoryIdentity({
      rootDir: root,
      agentStore: fakeStore([agentE]) as never,
      principalAgent: agentE,
      poolRole: "executor",
    });

    expect(identity.agentId).toBeNull();
    expect(identity.memorySection).toBe("");
    expect(identity.performanceFeedback).toBe("");
  });

  it("principal with no memory file at all (first-write state) renders no memory section", async () => {
    const root = await tempProject();
    const agentA = fakeAgent({ id: "agent-A", name: "A", role: "executor", instructionsText: "A instructions" });

    const identity = await resolveSessionMemoryIdentity({
      rootDir: root,
      agentStore: fakeStore([agentA]) as never,
      principalAgent: agentA,
      poolRole: "executor",
    });

    expect(identity.agentId).toBe("agent-A");
    expect(identity.memorySection).toBe("");
  });

  it("inclusion mode off suppresses the memory section even with a populated file", async () => {
    const root = await tempProject();
    await seedMemory(root, "agent-A", "A-PRIVATE-MARKER");
    const agentA = fakeAgent({
      id: "agent-A",
      name: "A",
      role: "executor",
      instructionsText: "A instructions",
      runtimeConfig: { agentMemoryInclusionMode: "off" },
    });

    const identity = await resolveSessionMemoryIdentity({
      rootDir: root,
      agentStore: fakeStore([agentA]) as never,
      principalAgent: agentA,
      poolRole: "executor",
    });

    expect(identity.agentId).toBe("agent-A");
    expect(identity.memorySection).toBe("");
  });

  it("inclusion mode index renders the index-mode section for the principal only", async () => {
    const root = await tempProject();
    await seedMemory(root, "agent-A", "A-PRIVATE-MARKER");
    await seedMemory(root, "agent-B", "B-PRIVATE-MARKER");
    const agentA = fakeAgent({
      id: "agent-A",
      name: "A",
      role: "executor",
      instructionsText: "A instructions",
      runtimeConfig: { agentMemoryInclusionMode: "index" },
    });
    const agentB = fakeAgent({ id: "agent-B", name: "B", role: "executor", instructionsText: "B instructions" });

    const identity = await resolveSessionMemoryIdentity({
      rootDir: root,
      agentStore: fakeStore([agentB, agentA]) as never,
      principalAgent: agentA,
      poolRole: "executor",
    });

    expect(identity.memorySection).toContain("Memory is provided in index mode.");
    expect(identity.memorySection).not.toContain("B-PRIVATE-MARKER");
  });

  it("full inclusion mode inlines the principal's body and display path", async () => {
    const root = await tempProject();
    await seedMemory(root, "agent-A", "A-PRIVATE-MARKER");
    const agentA = fakeAgent({ id: "agent-A", name: "A", role: "executor", instructionsText: "A instructions" });

    const identity = await resolveSessionMemoryIdentity({
      rootDir: root,
      agentStore: fakeStore([agentA]) as never,
      principalAgent: agentA,
      poolRole: "executor",
    });

    expect(identity.memorySection).toContain("A-PRIVATE-MARKER");
    expect(identity.memorySection).toContain(".fusion/agent-memory/agent-A/MEMORY.md");
  });

  it("a pool with zero instruction-bearing agents yields empty configTime and no pool fallback", async () => {
    const root = await tempProject();
    await seedMemory(root, "agent-A", "A-PRIVATE-MARKER");
    const agentA = fakeAgent({ id: "agent-A", name: "A", role: "executor" });

    const identity = await resolveSessionMemoryIdentity({
      rootDir: root,
      agentStore: fakeStore([agentA]) as never,
      principalAgent: null,
      poolRole: "executor",
    });

    expect(identity.configTime).toBe("");
    expect(identity.poolFallbackAgentId).toBeNull();
    expect(identity.agentId).toBeNull();
    expect(identity.memorySection).toBe("");
  });

  it("an absent agent store yields the empty identity without throwing", async () => {
    const root = await tempProject();
    const agentA = fakeAgent({ id: "agent-A", name: "A", role: "executor", instructionsText: "A instructions" });

    const identity = await resolveSessionMemoryIdentity({
      rootDir: root,
      agentStore: null,
      principalAgent: agentA,
      poolRole: "executor",
    });

    expect(identity.agentId).toBe("agent-A");
    expect(identity.configTime).toBe("");
    expect(identity.poolFallbackAgentId).toBeNull();
  });
});