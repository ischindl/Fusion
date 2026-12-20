/*
 * FNXC:AgentLaneState 2026-11-28-06:29 (RUFU-1224):
 * THE ONE AUTHORITATIVE ANSWER TO "IS THIS EXECUTION LANE UP?".
 *
 * Why a second module sits beside `agent-pause-reasons.ts` instead of the question being asked there:
 * the pause-reason leaf answers WHAT stopped the lane (the reason code and its English words). This leaf
 * answers the question a task-side consumer asks, which is WHETHER the lane is working at all, and turns
 * that verdict into the one line every read surface prints. Splitting the two keeps the reason registry
 * the single vocabulary owner (it has no notion of a task or a card) while giving every surface one
 * predicate and one formatter, which is the whole deliverable.
 *
 * The defect that motivated it was measured on one agent identity (`agent-bfca6568`) on 2026-11-28:
 * `fn_list_agents` printed `State: paused` plus `Pause Reason: error-retry-exhausted - Automatic retries
 * exhausted` because it pushes `formatAgentDiagnosticLines`, while `fn_get_agent_config` printed the raw
 * `state` column ALONE - no pause reason, no error, no recovery line - because `createGetAgentConfigTool`
 * never called the projection. Two surfaces, one identity, two answers, and no third place in the code
 * that decided which one was true. The operator holding a card owned by that lane could not tell "this
 * card is waiting on a dead owner" from "this card is ordinary queue", and the card itself carried no
 * stall reason at all - that half is RUFU-1224's stall code; this half is the authority it and every
 * human read consult.
 *
 * DOWNNESS IS `isAgentStateStopped` AND NOTHING ELSE. A non-blank `pauseReason` carried by a RUNNING
 * agent does not make the lane down: RUFU-247's `classifyAgentStall` deliberately keeps showing a stale
 * reason because a reason the lane wrote is a fact, and the diagnostic line that shows it is decoration
 * on a live lane. If this classifier consulted `classifyAgentStall` for its boolean it would call every
 * running agent with an uncleared reason `down`, and the chip would become wallpaper. So:
 *   - `up`   = the state is not a stopped state (an UNRECOGNISED state string is up: a state this build
 *              has never heard of is not evidence that the lane stopped, and a false `down` label is the
 *              lie the fail-open read contract forbids);
 *   - `down` = `paused` or `error`, with the CODE taken from `classifyAgentStall`, which is what makes a
 *              blank reason render as `unknown` rather than as nothing (RUFU-247's blank-is-a-finding rule).
 *
 * BROWSER SAFETY IS LOAD-BEARING, exactly as for the leaf it imports: this file's only runtime import is
 * `agent-pause-reasons.js`, it reads `node:*` never, and it is re-exported through the `types.ts` leaf so
 * the dashboard resolves the SAME function the CLI calls. `core-types-browser-leaf.test.ts` walks the
 * value graph and `check-no-node-only-core-imports-in-dashboard.mjs` enforces the boundary.
 */

import {
  agentPauseReasonLabel,
  classifyAgentStall,
  isAgentStateStopped,
  isOperatorActionablePauseReason,
  type AgentPauseReasonRecord,
} from "./agent-pause-reasons.js";

/**
 * Whether this lane is working, and if it is not, why and who can fix it.
 *
 * `downCode` is the pause-reason code the recovery lane wrote, or the `unknown` sentinel when the lane
 * stopped without recording one. It is NOT a second vocabulary: it is `classifyAgentStall`'s output, so
 * the codes here are exactly the codes `PAUSE_REASON_LABELS` knows plus that one sentinel.
 */
export type AgentLaneState =
  | { up: true }
  | { up: false; downCode: string; operatorActionable: boolean };

/**
 * The lane verdict for one agent record. Never throws, never reads a field outside the pause-reason leaf.
 *
 * A null/absent record answers `up`. That is the same honest choice an unknown state string gets: this
 * classifier is asked "did this lane stop?", and an absent row proves nothing about a lane. Callers that
 * genuinely need "the owner could not be resolved" ask that question separately (the gridlock detector's
 * `unavailable-agent` verdict is that separate question) - folding the two together here would make
 * "unreadable" and "stopped" share one label, which is how a read failure gets reported as an incident.
 */
export function classifyAgentLaneState(
  record: AgentPauseReasonRecord | null | undefined,
): AgentLaneState {
  if (!record) return { up: true };
  if (!isAgentStateStopped(record.state)) return { up: true };
  // A stopped lane always classifies: RUFU-247 makes the blank reason the `unknown` sentinel.
  const downCode = classifyAgentStall(record) ?? "unknown";
  return { up: false, downCode, operatorActionable: isOperatorActionablePauseReason(downCode) };
}

/** Convenience form for the many callers that only need the boolean. */
export function isAgentLaneDown(record: AgentPauseReasonRecord | null | undefined): boolean {
  return classifyAgentLaneState(record).up !== true;
}

/** The rendered verdict prefix for an up lane. */
export const AGENT_LANE_UP_LINE = "Lane: up";

/** The rendered verdict prefix for a down lane. */
export const AGENT_LANE_DOWN_LINE_PREFIX = "Lane: down";

/**
 * The one `Lane:` line a read surface prints for one agent.
 *
 * `Lane: up` or `Lane: down - <pause-reason label> (<code>)`. The label comes before the code because a
 * human reads the label and only then greps the code, and the code stays in parentheses so an existing
 * `Pause Reason: <code>` pin still matches the same token in the same line family.
 *
 * A stopped lane with no recorded reason renders
 * `Lane: down - no pause reason recorded (inspect agent logs/runlog) (unknown)` - the long sentence is
 * RUFU-247's `AGENT_STALL_REASON_UNKNOWN_LABEL` reaching the verdict line too, so the blank case cannot
 * silently collapse into the healthy case on this surface either.
 */
export function formatAgentLaneStateLine(
  record: AgentPauseReasonRecord | null | undefined,
): string {
  const lane = classifyAgentLaneState(record);
  if (lane.up) return AGENT_LANE_UP_LINE;
  return `${AGENT_LANE_DOWN_LINE_PREFIX} - ${agentPauseReasonLabel(lane.downCode)} (${lane.downCode})`;
}
