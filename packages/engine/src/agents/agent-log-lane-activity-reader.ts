import { agentLogRowCreditsForLane, type AgentLogEntry, type AgentLogLane } from "@fusion/core";

/**
 * How many rows from the end of a card's log a lane-silence scan reads.
 *
 * FNXC:AbandonedPlanningClaim 2026-11-06-03:30 (RUFU-470): the abandoned-planning ceiling measured silence
 * over a 200-row tail. The number is kept exactly as it was measured; what changed (RUFU-215, below) is which
 * rows are allowed to occupy that tail.
 */
export const AGENT_LOG_LANE_ACTIVITY_WINDOW_ROWS = 200;

/**
 * The read surface a lane scan needs — a NARROWING of `TaskStore["getAgentLogs"]`, never an extension, and
 * optional because an absent reader is one of the UNPROVABLE answers below.
 *
 * FNXC:AgentLogLaneAttribution 2026-12-05-23:55 (RUFU-215): the store is taken as an object rather than as a
 * pre-bound function so that the ONLY literal card-log read for this population lives in this file, carrying
 * its own `excludeLane` argument. That is what the RUFU-215 read ratchet asks of every call site — the row set
 * must be named where the read is invoked — and it keeps a wiring site from being able to forward options
 * that quietly stop excluding the poll rows.
 */
export interface AgentLogLaneActivityStore {
  getAgentLogs?: (
    taskId: string,
    options: { limit: number; excludeLane: "heartbeat" },
  ) => Promise<Array<Pick<AgentLogEntry, "timestamp" | "agent" | "lane">> | null | undefined>;
}

/** What a lane scan may get back: rows, an explicit empty answer, or no answer at all. */
type LaneActivityRows = Array<Pick<AgentLogEntry, "timestamp" | "agent" | "lane">> | null | undefined;

/**
 * Build the reader that answers "when did THIS lane last do work on this card?".
 *
 * FNXC:AgentLogLaneAttribution 2026-12-05-23:55 (RUFU-215):
 * This is the production reader the abandoned-planning ceiling and the wedge-merge silence clock run on, and
 * it exists as a factory for one reason: the consumer leg of RUFU-215's symptom verification has to inject
 * the REAL scan over a fake store. Until now the planner's half was an inline closure at the wiring site in
 * `runtimes/in-process-runtime.ts`, so the only test of that clock used a hand-rolled role match — the exact
 * `row.agent !== "triage"` shape this card removes — and the lane rule was never exercised through the
 * consumer at all. A test that reimplements its subject cannot catch the defect it describes.
 *
 * Two properties the callers depend on, both unchanged from the closure:
 *
 * 1. `getAgentLogs` returns the tail IN FILE ORDER, so the newest row is the LAST element. Scanning forward
 *    would measure the oldest row in the window and reclaim a live session. `getAgentLogFiles` sorts newest
 *    file first and the agent-log read tool reverses per file; conflating the two orders is what RUFU-978's
 *    note warns about, and this loop walks backward.
 * 2. `excludeLane: "heartbeat"` is passed to the READ, not applied after it. A window saturated by poll rows
 *    measures silence it cannot attribute: the lane's own row can be pushed out of the window entirely, so a
 *    filter alone would read "no activity" where the truth is "activity I cannot see".
 *
 * The verdict contract is `undefined` = UNPROVABLE. An absent store method, a rejecting read, an empty
 * result, and an unparseable newest timestamp all answer `undefined`, which every caller treats as "refuse",
 * never as "silent" — the RUFU-144 / RUFU-350 rule that a probe which cannot answer must not be read as an
 * answer. A heartbeat row is skipped while walking (it credits no lane) rather than terminating the walk.
 *
 * Both clocks that had a private copy of this walk now share it, including the conservative newest-timestamp
 * rule: the wedge-merge clock previously kept scanning past an unparseable newest row and returned an OLDER
 * row's time, which inflates measured silence and pushes a reclaim the evidence does not support.
 */
export function createAgentLogLaneActivityReader(
  store: AgentLogLaneActivityStore | undefined | null,
  lane: AgentLogLane,
  windowRows: number = AGENT_LOG_LANE_ACTIVITY_WINDOW_ROWS,
): (taskId: string) => Promise<number | undefined> {
  return async (taskId: string): Promise<number | undefined> => {
    const readAgentLogs = store?.getAgentLogs;
    if (typeof readAgentLogs !== "function") return undefined;
    let rows: LaneActivityRows;
    try {
      rows = await readAgentLogs.call(store, taskId, { limit: windowRows, excludeLane: "heartbeat" });
    } catch {
      return undefined;
    }
    if (!rows || rows.length === 0) return undefined;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (!row) continue;
      if (!agentLogRowCreditsForLane(row, lane)) continue;
      const at = Date.parse(row.timestamp ?? "");
      return Number.isFinite(at) && at > 0 ? at : undefined;
    }
    return undefined;
  };
}
