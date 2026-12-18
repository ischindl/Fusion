/**
 * FNXC:AgentMemoryIdentity 2026-12-18-11:30 (RUFU-1178):
 * ONE resolver for "which durable agent is this session?" — the single identity both halves of the
 * memory contract consume:
 *
 * 1. the read half: the `## Agent Memory` section inlined into the session's prompt, and
 * 2. the write half: the `agentMemory` target `fn_memory_append` appends to.
 *
 * Before this module the two halves were unrelated by construction. The prompt half came from a role
 * pool pick (`resolveInstructionPartsForRole` returned the FIRST agent of `listAgents({ role })` that
 * carried instructions), while the write half came from the card's `identityAgent`
 * (`routedPrincipalAgent ?? columnAgentSeam?.agent ?? assignedAgent`). RUFU-705's executor session
 * measured the consequence: its prompt inlined one executor agent's durable memory while its
 * `fn_memory_append` wrote a DIFFERENT executor agent's `MEMORY.md`, and the file the session was told
 * to correct had no sanctioned writer from that session.
 *
 * The rule this module encodes:
 * - When `principalAgent` is a durable (non-ephemeral) agent, `memorySection` and `performanceFeedback`
 *   come ONLY from that agent; the role pool is never consulted for those two halves. The pool may
 *   still supply `configTime` (role configuration text, which stays pool-derived for prompt-cache
 *   stability — see the RUFU-267 note in `resolve-instructions-for-role.ts`), and the pool agent's id
 *   rides back as `poolFallbackAgentId` so a caller can warn when the two identities diverge.
 * - No durable principal means BOTH memory halves are `""` and `agentId` is `null`: a lane with no
 *   durable identity gets no agent memory in its prompt and no agent-scope write seam. This is what
 *   keeps a spawned child (a throwaway agent) from inheriting a durable agent's private memory bytes.
 */
import type { Agent, AgentRatingSummary, AgentStore, Settings } from "@fusion/core";
import { isEphemeralAgent, resolveAgentMemoryInclusionMode } from "@fusion/core";
import { resolveAgentInstructionParts, type AgentInstructionParts } from "./agent-instructions.js";

export interface SessionMemoryIdentity {
  /**
   * The durable agent whose `MEMORY.md` this session's prompt inlined and whose file it may append to.
   * `null` when the session has no durable principal — such a session gets no agent memory in its
   * prompt and no agent-scope write seam.
   */
  agentId: string | null;
  /** Caller-supplied tag naming where this identity was resolved (executor lane, workflow step, ...). */
  provenance: string;
  /** Config-time role instructions (pool-derived; unchanged by the principal). */
  configTime: string;
  /** The `## Agent Memory` section, rendered from the principal's memory only. */
  memorySection: string;
  /** The rating-summary feedback block, rendered from the principal's ratings only. */
  performanceFeedback: string;
  /**
   * The role-pool agent that supplies `configTime`. May differ from `agentId` (a persona coming from
   * an agent other than the memory identity); callers warn when the two disagree.
   */
  poolFallbackAgentId: string | null;
}

export interface ResolveSessionMemoryIdentityInput {
  rootDir: string;
  agentStore?: AgentStore | null;
  settings?: Settings;
  /** The session's durable principal: card owner, routed principal, or column agent. */
  principalAgent?: Agent | null;
  /** The role whose pool supplies `configTime` (e.g. "executor"). Omit to skip the pool entirely. */
  poolRole?: string;
  /** Caller tag recorded on the result (never parsed). */
  provenance?: string;
}

/**
 * Resolve the session's memory identity: the memory/feedback halves come from the principal alone,
 * `configTime` stays pool-derived exactly as before, and a lane with no durable principal gets no
 * agent memory at all.
 */
export async function resolveSessionMemoryIdentity(
  input: ResolveSessionMemoryIdentityInput,
): Promise<SessionMemoryIdentity> {
  const provenance = input.provenance ?? "unresolved";
  const principal =
    input.principalAgent && !isEphemeralAgent(input.principalAgent) ? input.principalAgent : null;

  // The memory halves: principal only, never the pool. An ephemeral principal has no durable id and
  // therefore no memory identity — same shape as no principal at all.
  let memorySection = "";
  let performanceFeedback = "";
  if (principal) {
    const mode = resolveAgentMemoryInclusionMode({ agent: principal, globalSettings: input.settings }).mode;
    let ratingSummary: AgentRatingSummary | undefined;
    if (input.agentStore) {
      try {
        ratingSummary = await input.agentStore.getRatingSummary(principal.id);
      } catch {
        ratingSummary = undefined;
      }
    }
    const parts = await resolveAgentInstructionParts(principal, input.rootDir, ratingSummary, mode);
    memorySection = parts.memorySection;
    performanceFeedback = parts.performanceFeedback;
  }

  // The config-time half: pool-derived, byte-for-byte the old pool pick's configTime. The pool agent's
  // memory halves are deliberately DISCARDED here — only its instruction text survives.
  let configTime = "";
  let poolFallbackAgentId: string | null = null;
  if (input.agentStore && input.poolRole) {
    try {
      const agents = await input.agentStore.listAgents({ role: input.poolRole as never });
      for (const agent of agents) {
        if (agent.instructionsText || agent.instructionsPath) {
          poolFallbackAgentId = agent.id;
          const mode = resolveAgentMemoryInclusionMode({ agent, globalSettings: input.settings }).mode;
          const poolParts: AgentInstructionParts = await resolveAgentInstructionParts(
            agent, input.rootDir, undefined, mode,
          );
          configTime = poolParts.configTime;
          break;
        }
      }
    } catch {
      // A pool that cannot be read yields no config-time text, exactly as the pre-existing resolver did.
      configTime = "";
      poolFallbackAgentId = null;
    }
  }

  return {
    agentId: principal?.id ?? null,
    provenance,
    configTime,
    memorySection,
    performanceFeedback,
    poolFallbackAgentId,
  };
}