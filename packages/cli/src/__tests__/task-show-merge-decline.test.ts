/*
FNXC:MergeLaneDecline 2026-11-25-15:25 (RUFU-604 Step 5):
The line `fn task show` prints for a card a merge lane refused, asserted on the pure renderer
`formatMergeLaneDeclineLine` — the same pattern `task-reconcile-approval-carrier.test.ts` uses, for the same
reason: what the operator reads IS the deliverable, and booting a store, a repository and a worktree to read
one line of stdout tests everything except the line.

The requirement this pins is RUFU-604's measured one: RUFU-558 and RUFU-760 sat `in-review` while the merge
door refused them on every pass, and every read surface — the board, the census, `fn task show` — agreed
nothing was wrong, because the refusal reached only the lane's log. So the assertions here are that the
refusal NAMED itself (code, gate, instant, remedy) on the card, and that the record does not outlive its own
premise: a gate that has since been re-reviewed must not keep printing a refusal nobody owes an answer to.

The decline is built through `declineFromGateRelease`, the writer's own mapping, so a change to the shipped
episode shape breaks this rather than being silently re-implemented here.
*/
import { describe, expect, it } from "vitest";
import { declineFromGateRelease, type Task } from "@fusion/core";
import { formatMergeLaneDeclineLine } from "../commands/task.js";

const REFUSED_AT = "2026-11-21T23:48:08.000Z";
const ROW_STARTED_AT = "2026-11-20T10:00:00.000Z";

function declinedTask(opts: {
  code?: "stale-content" | "history-diverged" | "reroute-declined";
  gate?: string;
  /** A NEWER row than the refusal's, i.e. the gate has been re-reviewed since. */
  newerRow?: boolean;
  /** No record at all — the healthy card that must print nothing. */
  noRecord?: boolean;
} = {}): Task {
  const record = opts.noRecord
    ? undefined
    : declineFromGateRelease(
        {
          workflowStepId: opts.gate ?? "code-review",
          releases: false,
          state: opts.code === "history-diverged" ? "unprovable-content" : "stale-content",
          reasonCode: opts.code === "history-diverged" ? "content-mismatch-history-diverged" : "content-mismatch-tip-advanced",
        },
        {
          taskId: "RUFU-558",
          at: REFUSED_AT,
          row: { startedAt: ROW_STARTED_AT, status: "passed" },
          lastVerdict: "APPROVE_WITH_NOTES",
          ...(opts.code === "reroute-declined" ? { code: "reroute-declined" as const } : {}),
        },
      );
  return {
    id: "RUFU-558",
    column: "in-review",
    sourceMetadata: record ? { mergeLaneDecline: record } : {},
    workflowStepResults: [
      {
        workflowStepId: opts.gate ?? "code-review",
        status: "passed",
        verdict: "APPROVE_WITH_NOTES",
        startedAt: opts.newerRow ? "2026-11-22T06:00:00.000Z" : ROW_STARTED_AT,
        completedAt: opts.newerRow ? "2026-11-22T06:30:00.000Z" : ROW_STARTED_AT,
      },
    ],
  } as unknown as Task;
}

describe("formatMergeLaneDeclineLine", () => {
  it("names the code, the gate, the refusal instant and the remedy on the refused card", () => {
    const line = formatMergeLaneDeclineLine(declinedTask());

    expect(line).not.toBeNull();
    expect(line).toContain("stale-content");
    expect(line).toContain("`code-review`");
    expect(line).toContain("2026-11-21 23:48:08 UTC");
    expect(line).toContain("re-review the current content to re-earn the approval");
  });

  it("names the two git topologies apart, because the operator remedy differs", () => {
    const advanced = formatMergeLaneDeclineLine(declinedTask({ code: "stale-content" }));
    const diverged = formatMergeLaneDeclineLine(declinedTask({ code: "history-diverged" }));

    expect(advanced).toContain("stale-content");
    expect(diverged).toContain("history-diverged");
    expect(diverged).toContain("reconcile the branch");
    expect(advanced).not.toBe(diverged);
  });

  it("says the lane refused the card when the refusal named no gate, without inventing one", () => {
    const line = formatMergeLaneDeclineLine(declinedTask({ code: "reroute-declined", gate: "" }));

    expect(line).toContain("reroute-declined");
    expect(line).toContain("this card");
    expect(line).not.toContain("``");
  });

  it("prints nothing once the gate has been re-reviewed — the record is history, not today's refusal", () => {
    expect(formatMergeLaneDeclineLine(declinedTask({ newerRow: true }))).toBeNull();
  });

  it("prints nothing for a card no lane refused", () => {
    expect(formatMergeLaneDeclineLine(declinedTask({ noRecord: true }))).toBeNull();
  });
});
