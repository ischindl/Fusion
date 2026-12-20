import { describe, it, expect } from "vitest";

/*
FNXC:AgentLaneState 2026-11-28-06:29 (RUFU-1224):
One agent identity answered "is this lane up?" two different ways on 2026-11-28: `fn_list_agents` printed
`State: paused` with its pause reason because it pushes the shared projection, while `fn_get_agent_config`
printed the raw `state` column alone because it never called the projection. The two surfaces were not
reading two fields, they were consulting two *authorities* - one that reasoned about the state and one
that transcribed it. This file pins the classifier and the line formatter that replace both, so the
verdict is decided in exactly one place and every surface that needs it renders this same string.

The truth table's two strangest rows are the load-bearing ones:
- an UNRECOGNISED state string answers `up`, because an unknown word is not proof that a lane stopped and
  a false `down` is the lie this read family's fail-open contract forbids;
- `state: "active"` carrying a stale non-blank `pauseReason` answers `up` too. RUFU-247 deliberately keeps
  *showing* such a reason (a code the lane wrote is a fact), but a running lane is not down. Had downness
  come from `classifyAgentStall` instead of `isAgentStateStopped`, every running agent with an uncleared
  reason would be declared down and the resulting chip would be wallpaper.
*/

import {
  AGENT_LANE_DOWN_LINE_PREFIX,
  AGENT_LANE_UP_LINE,
  classifyAgentLaneState,
  formatAgentLaneStateLine,
  isAgentLaneDown,
} from "../agent-lane-state.js";
import { AGENT_STALL_REASON_UNKNOWN, AGENT_STALL_REASON_UNKNOWN_LABEL } from "../agent-pause-reasons.js";

describe("classifyAgentLaneState - the one lane verdict", () => {
  it("calls a paused lane with an exhausted retry budget down and names the code", () => {
    const lane = classifyAgentLaneState({ state: "paused", pauseReason: "error-retry-exhausted" });
    expect(lane).toEqual({ up: false, downCode: "error-retry-exhausted", operatorActionable: false });
  });

  it("marks an unrecoverable-error park operator-actionable, because a retry cannot fix it", () => {
    const lane = classifyAgentLaneState({ state: "paused", pauseReason: "error-unrecoverable" });
    expect(lane).toEqual({ up: false, downCode: "error-unrecoverable", operatorActionable: true });
  });

  it("reports an exhausted-retry pause as NOT operator-actionable, the two parks need different remedies", () => {
    // Guards against a predicate that treats every pause as a human's job: this one is a click, not a
    // credential repair, and the wording a surface picks depends on the distinction holding.
    expect(classifyAgentLaneState({ state: "paused", pauseReason: "error-retry-exhausted" })).toMatchObject({
      operatorActionable: false,
    });
  });

  it("classifies a stopped lane with a blank reason as down on the unknown sentinel", () => {
    // RUFU-247's blank-is-a-finding rule: the incident agent carried NO pauseReason, and every
    // truthiness-guarded render showed nothing, so a stopped owner looked exactly like an idle one.
    for (const pauseReason of [null, undefined, "   "]) {
      expect(classifyAgentLaneState({ state: "paused", pauseReason })).toEqual({
        up: false,
        downCode: AGENT_STALL_REASON_UNKNOWN,
        operatorActionable: false,
      });
    }
  });

  it("calls an `error` state down with no recorded reason", () => {
    expect(classifyAgentLaneState({ state: "error" })).toEqual({
      up: false,
      downCode: AGENT_STALL_REASON_UNKNOWN,
      operatorActionable: false,
    });
  });

  it("calls an active lane up and says nothing about a reason it is not asked about", () => {
    expect(classifyAgentLaneState({ state: "active", pauseReason: null })).toEqual({ up: true });
  });

  it("does NOT call a running lane down because of a stale pauseReason", () => {
    // The downness axis is the STATE, never the reason. classifyAgentStall still shows the stale reason
    // on the `Pause Reason:` line; this classifier must not promote it into a lane verdict.
    expect(classifyAgentLaneState({ state: "active", pauseReason: "error-retry-exhausted" })).toEqual({ up: true });
  });

  it("treats an unknown state string as up rather than inventing a down verdict", () => {
    // A state this build has never heard of proves nothing about whether the lane stopped. Guessing
    // `down` would put a stall chip on a lane that is working, which the fail-open read contract bans.
    expect(classifyAgentLaneState({ state: "caffeinating", pauseReason: null })).toEqual({ up: true });
    expect(classifyAgentLaneState({ state: "" })).toEqual({ up: true });
  });

  it("answers up for a null or absent record, because an unreadable row is not a stopped lane", () => {
    // A caller needing "the owner could not be resolved" asks that separately (gridlock's
    // `unavailable-agent` does). Merging the two makes a store read failure report as an incident.
    expect(classifyAgentLaneState(null)).toEqual({ up: true });
    expect(classifyAgentLaneState(undefined)).toEqual({ up: true });
  });

  it("agrees with isAgentLaneDown on every row of the table", () => {
    const rows = [
      { state: "paused", pauseReason: "error-retry-exhausted" },
      { state: "paused", pauseReason: null },
      { state: "error", pauseReason: null },
      { state: "active", pauseReason: "manual" },
      { state: "unknown-state", pauseReason: null },
      null,
    ];
    for (const row of rows) {
      expect(isAgentLaneDown(row)).toBe(classifyAgentLaneState(row).up !== true);
    }
  });
});

describe("formatAgentLaneStateLine - the one rendered verdict", () => {
  it("renders the measured defect's line, label before code", () => {
    expect(formatAgentLaneStateLine({ state: "paused", pauseReason: "error-retry-exhausted" })).toBe(
      `${AGENT_LANE_DOWN_LINE_PREFIX} - Automatic retries exhausted (error-retry-exhausted)`,
    );
  });

  it("renders the blank-reason case as the explicit no-reason sentence, never as nothing", () => {
    expect(formatAgentLaneStateLine({ state: "paused" })).toBe(
      `${AGENT_LANE_DOWN_LINE_PREFIX} - ${AGENT_STALL_REASON_UNKNOWN_LABEL} (${AGENT_STALL_REASON_UNKNOWN})`,
    );
  });

  it("renders an up lane on a single stable line", () => {
    expect(formatAgentLaneStateLine({ state: "active" })).toBe(AGENT_LANE_UP_LINE);
    expect(formatAgentLaneStateLine(null)).toBe(AGENT_LANE_UP_LINE);
  });

  it("renders an unenumerated code as its raw string rather than blank", () => {
    // A code a sibling card added (or an older build spelled) must still name itself.
    expect(formatAgentLaneStateLine({ state: "paused", pauseReason: "throttle-cooldown" })).toBe(
      `${AGENT_LANE_DOWN_LINE_PREFIX} - throttle-cooldown (throttle-cooldown)`,
    );
  });

  it("keeps the down verdict distinguishable from the up verdict by prefix alone", () => {
    // A surface greps the prefix to branch; the two must never share a prefix.
    expect(AGENT_LANE_UP_LINE.startsWith(AGENT_LANE_DOWN_LINE_PREFIX)).toBe(false);
  });
});
