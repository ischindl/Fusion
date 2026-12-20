/*
FNXC:AssignedAgentLaneDown 2026-11-28-13:30 (RUFU-1224):
The client half of the promise: a card whose assigned durable lane is down names that cause AT A GLANCE, in
every board mode, and never as a capacity wait.

Why a test rather than the existing visibility table's own typecheck: the chip surfaces are generic renderers
that read `stallReason.code`, so nothing in the component tree changes when a code is added — which is exactly
how a code can arrive with copy but no face, and read as a detail banner nobody opens. These assertions pin
the three client-side decisions: the copy group exists, the code earns the card face, and the chip's own label
says WHO owns the card rather than how full a column is.
*/
import { describe, expect, it } from "vitest";
import { stallReasonVisibleOnFace, resolveStallReason } from "../stallReason.js";
import type { StallSubject } from "../stallReason.js";

const translate = (_key: string, fallback: string) => fallback;
const context = { t: translate } as never;

function cardWithLaneDown(overrides: Record<string, unknown> = {}): DashboardStallSubject {
  return {
    id: "RUFU-1224",
    column: "todo",
    stallReason: {
      code: "assigned-agent-lane-down",
      reason: "Assigned agent lane is down: Automatic retries exhausted (assigned owner agent-exec-1). This is not a capacity or slot wait.",
      observedAt: "2026-11-28T10:00:00.000Z",
    },
    ...overrides,
  } as unknown as DashboardStallSubject;
}

describe("the assigned-agent-lane-down chip on the client", () => {
  it("renders a badge that names the owner's state, not a slot wait", () => {
    const stall = resolveStallReason(cardWithLaneDown(), context);
    expect(stall).toBeTruthy();
    expect(stall!.code).toBe("assigned-agent-lane-down");
    // The wording rule that makes this feature worth building: the badge never says "slot", "queue", or
    // "WIP full", because those are the words that sent operators to a column limit for days.
    expect(stall!.badgeLabel.toLowerCase()).not.toMatch(/slot|wip|queue|capacity/);
    expect(stall!.headline + stall!.description + stall!.suggestedAction).toMatch(/agent|lane/i);
  });

  it("earns the card face, so the cause is readable without opening the card", () => {
    const subject = cardWithLaneDown();
    const stall = resolveStallReason(subject, context);
    expect(stallReasonVisibleOnFace(subject, stall!)).toBe(true);
  });

  it("does not invent the cause client-side when the server stayed silent", () => {
    /*
    The one authority rule, checked from the client's side. The server withholds this stall whenever the card
    is paused, operator-held, mid-status, or its owner agrees no longer — and a client that re-derived the
    verdict from `assignedAgentId` plus a cached agent row would put the chip back on exactly those cards,
    disagreeing with the surface that owns the decision. The client renders the carried code or nothing.
    */
    const subject = {
      id: "RUFU-1224",
      column: "todo",
      stallReason: undefined,
      assignedAgentId: "agent-exec-1",
    } as unknown as DashboardStallSubject;
    expect(resolveStallReason(subject, context)).toBeUndefined();
  });

  it("yields the card face to an operator closure park, which owns the face by rule", () => {
    // RUFU-648: a card frozen for operator closure is explained by its own notice, whatever code it carries.
    const subject = cardWithLaneDown({
      externalBlock: {
        origin: "operator-closure",
        code: "OPERATOR_CLOSE_REQUIRED",
        reason: "Delivered by FN-123; closing needs a human.",
        source: "operator-tool",
        blockedAt: "2026-11-28T09:00:00.000Z",
      },
    });
    const stall = resolveStallReason(subject, context);
    expect(stallReasonVisibleOnFace(subject, stall!)).toBe(false);
  });

  it("offers a remedy that points at the human's door rather than a retry that cannot work", () => {
    const stall = resolveStallReason(cardWithLaneDown(), context);
    /*
    Retry is the dead affordance this whole card removes: on an owner whose retries are spent, Retry on the
    CARD does nothing, and the operator had been offered exactly that. The suggested action must name the
    agent, the start, or the reassignment — the three moves a person can actually make.
    */
    expect(stall!.suggestedAction.toLowerCase()).toMatch(/start|agent|reassign|person|human/);
    expect(stall!.suggestedAction.toLowerCase()).not.toMatch(/^\s*retry\b/);
  });

  it("carries every copy group the surface reads, so no slot renders blank", () => {
    const stall = resolveStallReason(cardWithLaneDown(), context);
    for (const field of ["badgeLabel", "headline", "description", "suggestedAction"] as const) {
      expect(stall![field], field).toBeTruthy();
      expect(stall![field].length, field).toBeGreaterThan(8);
    }
  });
});
