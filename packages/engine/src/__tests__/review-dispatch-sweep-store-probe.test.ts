/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
`resolveReviewSlot` is where an unreadable reviewer verdict turns into a decision, and it had exactly two ways
to lie about a dropped connection:

- a missing map entry is falsy, so the lane looks FREE and the sweep starts a second reviewer session on a lane
  that is mid-review;
- recording the failed probe as "busy" keeps a card waiting behind a reviewer that is idle, and announces
  `reviewer-busy` — advice to add capacity when the store dropped a socket.

Unknown is therefore its own state. Such a lane is offered nothing, is never the evidence behind a busy verdict,
and `probeUnreadable` says when the drop (not the reviewers) is why nothing was dispatched — the caller then
leaves the card alone for one tick instead of recording a decline against it.
*/
import { describe, expect, it } from "vitest";
import type { Agent, AgentHeartbeatRun } from "@fusion/core";

import { resolveReviewSlot } from "../scheduling/review-dispatch-sweep.js";

function agent(id: string): Agent {
  return { id, name: id, role: "reviewer", state: "active" } as Agent;
}

function run(taskId: string): AgentHeartbeatRun {
  return { id: `run-${taskId}`, agentId: "reviewer-1", taskId, status: "running" } as AgentHeartbeatRun;
}

describe("resolveReviewSlot with an unreadable busy verdict (RUFU-1196)", () => {
  const pool = [agent("reviewer-1"), agent("reviewer-2")];

  it("does not offer the card to a reviewer whose verdict could not be read", () => {
    const busy = new Map<string, AgentHeartbeatRun | null>([
      // No entry was written for reviewer-1: pre-RUFU-1196 this falsy lookup was the "free" answer.
      ["reviewer-2", run("other-card")],
    ]);

    const withoutProbeFailure = resolveReviewSlot({
      pool, busyRunByReviewer: busy, allocatedThisTick: new Set(), taskId: "RUFU-1196",
    });
    const withProbeFailure = resolveReviewSlot({
      pool,
      busyRunByReviewer: busy,
      allocatedThisTick: new Set(),
      taskId: "RUFU-1196",
      unreadable: new Set(["reviewer-1"]),
    });

    expect(withoutProbeFailure.free?.id).toBe("reviewer-1");
    expect(withProbeFailure.free).toBeNull();
    // Nothing readable says busy either, so no reviewer is named at all.
    expect(withProbeFailure.chosen?.id).toBe("reviewer-2");
    expect(withProbeFailure.probeUnreadable).toBe(true);
  });

  it("keeps the readable busy verdict but refuses to call a partly-unreadable pool busy", () => {
    const busy = new Map<string, AgentHeartbeatRun | null>([
      ["reviewer-1", run("other-card")],
      ["reviewer-2", run("third-card")],
    ]);

    const slot = resolveReviewSlot({
      pool,
      busyRunByReviewer: busy,
      allocatedThisTick: new Set(),
      taskId: "RUFU-1196",
      unreadable: new Set(["reviewer-1"]),
    });

    // reviewer-2's readable verdict is still handed back as evidence, but the tick is marked unreadable: one
    // lane is provably working and the other is UNKNOWN, and "all reviewers busy" is a claim about both.
    expect(slot.chosen?.id).toBe("reviewer-2");
    expect(slot.activeRun?.taskId).toBe("third-card");
    expect(slot.probeUnreadable).toBe(true);
  });

  it("does not call a reviewer that already got work this tick the unreadable one", () => {
    const busy = new Map<string, AgentHeartbeatRun | null>([["reviewer-2", null]]);
    const slot = resolveReviewSlot({
      pool,
      busyRunByReviewer: busy,
      allocatedThisTick: new Set(),
      taskId: "RUFU-1196",
      unreadable: new Set(["reviewer-1"]),
    });
    expect(slot.free?.id).toBe("reviewer-2");
    expect(slot.probeUnreadable).toBe(false);
  });

  it("keeps a reviewer already on this card routable even when another lane's probe failed", () => {
    const busy = new Map<string, AgentHeartbeatRun | null>([
      ["reviewer-1", run("RUFU-1196")],
      ["reviewer-2", run("other-card")],
    ]);
    const slot = resolveReviewSlot({
      pool,
      busyRunByReviewer: busy,
      allocatedThisTick: new Set(),
      taskId: "RUFU-1196",
      unreadable: new Set(),
    });
    expect(slot.chosen?.id).toBe("reviewer-1");
    expect(slot.activeRun?.taskId).toBe("RUFU-1196");
  });
});
