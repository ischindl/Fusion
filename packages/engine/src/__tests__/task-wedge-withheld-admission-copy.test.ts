/*
FNXC:HoldReleaseCoverageNotCapacity 2026-12-07-13:05 (RUFU-1296 Step 3):
The wedge action line is the sentence an operator acts on, so it may not name a mechanism the episode never
measured. This line used to read "Review the release sweep's per-pass budget and the dispatcher's cadence",
which points at two capacity knobs. The population that fires this wedge carries `live_exec=0` and
`moves/30m=0` with over a thousand cards unevaluated — no slot was contended, no lane was full; the passes
reached other cards and not this one.

Asserted as an ABSENCE (a budget or a free slot must not be blamed), not as today's exact sentence, so a
better wording is allowed and a regression to the wrong mechanism is not. The other two kinds are pinned in the
same file because they wait on genuinely different doors: a copy edit aimed at the release sweep must not
leak "coverage" wording into a planner-slot or WIP-pool refusal, where a slot IS the thing being waited for.
*/
import { describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";

import { describeWithheldAdmissionWedge } from "../notification/task-wedge-notification.js";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const FIRST_AT = new Date(NOW - 3 * 60 * 60 * 1000).toISOString();
const LAST_AT = new Date(NOW - 60_000).toISOString();

function taskWith(sourceMetadata: Record<string, unknown>): Task {
  return {
    id: "RUFU-1296-WEDGE",
    title: "wedge copy",
    description: "",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: FIRST_AT,
    updatedAt: LAST_AT,
    sourceMetadata,
  } as unknown as Task;
}

function actionFor(kind: "release" | "plan"): string {
  const episode = { firstAt: FIRST_AT, lastAt: LAST_AT, stallCount: 4 };
  const sourceMetadata = kind === "release"
    ? { holdReleaseStarvation: { ...episode, code: "release-sweep-budget-starved", unevaluatedCount: 1158 } }
    : { planAdmissionStall: { ...episode, code: "plan-admission-throttled" } };
  const wedge = describeWithheldAdmissionWedge(taskWith(sourceMetadata), { enabled: true, nowMs: NOW });
  expect(wedge, `no wedge descriptor was produced for the ${kind} episode shape`).not.toBeNull();
  return wedge!.action!;
}

describe("the withheld-admission wedge names the mechanism the episode actually measured", () => {
  it("does not blame a budget, a free slot, or a full lane for a release sweep that never reached the card", () => {
    const action = actionFor("release");
    expect(action).toMatch(/reached|reaches/);
    expect(action).toContain("No boost, move, or retry was performed.");
    expect(action).not.toMatch(/per-pass budget|budget|cadence|free slot|lane is full|capacity/i);
  });

  it("still sends a planner-slot refusal to the planner slot, which really is the thing it waits on", () => {
    const action = actionFor("plan");
    expect(action).toMatch(/planner slot/);
    expect(action).not.toMatch(/reached others|walks/);
  });

  /*
  The third kind (`wip-admission`, whose action names the WIP pool) is deliberately not asserted here: this
  card changed no word of it, and its episode reader fails closed without the capacity-pool fields
  (`stallPoolId` and its holder sample), which are this file's subject in no way. If that copy is ever edited,
  the fixture is worth building — the two cases above are the ones this card put at risk.
  */
});
