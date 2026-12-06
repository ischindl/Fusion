/**
 * FNXC:CodeOrganization 2026-08-03-13:55:
 * hasTrailingConsecutiveToolFailures peeled from TaskExecutor (U4).
 *
 * FNXC:ExecutorToolFailureRetry 2026-07-17-06:30:
 * Optional log APIs on minimal/test stores: missing getAgentLogCount/getAgentLogs cannot prove a trailing failure streak.
 */
import type { TaskStore } from "@fusion/core";
import { agentLogRowCreditsTaskLane } from "@fusion/core";

export type HasTrailingConsecutiveToolFailuresDeps = {
  store: TaskStore;
};

export async function hasTrailingConsecutiveToolFailures(
  deps: HasTrailingConsecutiveToolFailuresDeps,
  taskId: string,
  cursor: number | null | undefined,
  threshold: number,
): Promise<boolean> {
  if (cursor == null) return false;
  /*
  FNXC:ExecutorToolFailureRetry 2026-07-17-06:30:
  Optional log APIs on minimal/test stores: missing getAgentLogCount/getAgentLogs cannot
  prove a trailing failure streak, so return false rather than throw mid-failure handling.
  */
  if (typeof deps.store.getAgentLogCount !== "function" || typeof deps.store.getAgentLogs !== "function") {
    return false;
  }
  /*
  FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
  A cursor plus a window over the log, so BOTH halves exclude the heartbeat: the count that defines the delta
  and the page that answers it. The cursor itself was seeded the same way at graph entry
  (`executor/execute-workflow-graph.ts`), which is what keeps `currentCount - cursor` a difference of one row
  set. Without the exclusion a heartbeat tick between two reads advances the count, the page comes back full of
  polls, and a real `tool_error` streak sitting before the poll is never seen — the streak counter resets and
  the executor's failure-retry budget is never charged.

  The per-row lane test composes with the read option rather than duplicating it: a store adapter that cannot
  honour `excludeLane` (the minimal/test stores this function already tolerates) still cannot count a poll as a
  completion or a failure. An UNATTRIBUTED row stays counted — clause 3 of the predicate — so a legacy log's
  streak arithmetic is unchanged.
  */
  const currentCount = await deps.store.getAgentLogCount(taskId, { excludeLane: "heartbeat" }).catch(() => cursor);
  if (currentCount <= cursor) return false;
  const entries = await deps.store.getAgentLogs(taskId, { limit: currentCount - cursor, excludeLane: "heartbeat" }).catch(() => []);
  let failures = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (!agentLogRowCreditsTaskLane(entry)) continue;
    const type = entry.type;
    if (type === "tool_result") return false;
    if (type === "tool_error") {
      failures += 1;
      if (failures >= threshold) return true;
    }
    // Invocation markers and non-completion entries intentionally do not reset the run.
  }
  return false;
}
