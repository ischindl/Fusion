/**
 * FNXC:CodeOrganization 2026-08-03-10:15:
 * resolveInstructionsForRole peeled from TaskExecutor (U4).
 * Looks up agents by role and resolves their instruction text/path for prompt assembly.
 */
import type { Agent, AgentStore, Settings } from "@fusion/core";
import { resolveSessionMemoryIdentity } from "../agents/session-memory-identity.js";
import type { AgentInstructionParts } from "../agents/agent-instructions.js";

export type ResolveInstructionsForRoleDeps = {
  rootDir: string;
  agentStore?: AgentStore | null;
};

/*
FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
The collapsed role instructions mix config-time text (the agent's instruction file/soul, which is role
configuration) with runtime-mutable text (the agent's memory bodies and the rating-summary block), so
a caller that put the collapsed string in a system prompt invalidated the provider prefix cache every
time memory or ratings changed. The parts resolver is the same lookup with the two halves separated:
executors keep `configTime` in the cached system prompt and send `memorySection` /
`performanceFeedback` with the request. `resolveInstructionsForRole` stays byte-identical for callers
that have no system-prompt/cache concern (spawned children, custom-node steps).
*/

/*
FNXC:AgentMemoryIdentity 2026-12-18-11:35 (RUFU-1178):
This resolver used to return the FIRST pool agent's memory bodies and rating summary for every caller,
whatever session identity the lane held (RUFU-705 measured the misfire: prompt half inlined one executor
agent's memory while fn_memory_append wrote another's). It now delegates to resolveSessionMemoryIdentity:
the memory/feedback halves come from `principalAgent` alone, `configTime` stays pool-derived (the
RUFU-267 cache-stability contract), and a lane with no durable principal gets no agent memory at all.
The `principalAgent` parameter is OPTIONAL and LAST so existing call shapes (and the zero-arg test stubs
of the deps bag) keep compiling; callers that name a principal get their own memory, callers that do not
get none - never a stranger's.
*/

/** Resolve one role's agent instructions split into cached and per-request halves. */
export async function resolveInstructionPartsForRole(
  deps: ResolveInstructionsForRoleDeps,
  role: string,
  settings?: Settings,
  principalAgent?: Agent | null,
): Promise<AgentInstructionParts & { poolFallbackAgentId: string | null }> {
  const identity = await resolveSessionMemoryIdentity({
    rootDir: deps.rootDir,
    agentStore: deps.agentStore ?? null,
    settings,
    principalAgent: principalAgent ?? null,
    poolRole: role,
    provenance: `resolveInstructionPartsForRole:${role}`,
  });
  return {
    configTime: identity.configTime,
    memorySection: identity.memorySection,
    performanceFeedback: identity.performanceFeedback,
    poolFallbackAgentId: identity.poolFallbackAgentId,
  };
}

export async function resolveInstructionsForRole(
  deps: ResolveInstructionsForRoleDeps,
  role: string,
  settings?: Settings,
): Promise<string> {
  const parts = await resolveInstructionPartsForRole(deps, role, settings);
  return [parts.configTime, parts.memorySection, parts.performanceFeedback]
    .filter((part) => part?.trim())
    .join("\n\n");
}
