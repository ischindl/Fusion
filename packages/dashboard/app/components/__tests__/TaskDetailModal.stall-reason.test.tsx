/*
FNXC:StallReason 2026-09-01-17:48 (RUFU-175):
The detail view is the one surface that must answer "why isn't this card moving?" for a PAUSED card
independent of its column — every pre-existing banner there (failure alert, ExternalBlockNotice, the
review-lane stall banners) is keyed to a specific column or state, so a paused todo-column card showed
nothing. These tests pin the new generic stall banner: it names the reason for the codes the shared
face-visibility predicate assigns to the detail, and it stays silent wherever a dedicated affordance
already owns the code (failed -> failure alert, external-block -> notice, a flowing card -> nothing).
*/
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

// Match the rendering suite: keep the shared markdown pipeline's MermaidDiagram resolvable.
vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn().mockResolvedValue({ svg: "<svg data-testid='mock-mermaid-svg'></svg>" }),
  },
}));

import {
  makeTask,
  noop,
  noopDelete,
  noopMerge,
  noopOpenDetail,
  setupTaskDetailModalHooks,
} from "./TaskDetailModal.test-helpers";
import { TaskDetailContent } from "../TaskDetailModal";
import { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON, STALE_CONTENT_APPROVAL_BLOCKER, type Task } from "@fusion/core";

setupTaskDetailModalHooks();

function renderDetail(task: Task, options: { initialTab?: "definition" } = {}) {
  return render(
    <TaskDetailContent
      embedded
      active
      task={task}
      initialTab={options.initialTab}
      onDeleteTask={noopDelete}
      onMergeTask={noopMerge}
      onOpenDetail={noopOpenDetail}
      addToast={noop}
    />,
  );
}

describe("TaskDetailModal generic stall banner", () => {
  it("names a paused card's reason with no column dependency (symptom b/d)", () => {
    renderDetail(
      makeTask({ id: "FN-PAUSE", column: "todo", status: "paused", paused: true, pausedReason: "heartbeat-unresponsive" }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-PAUSE");
    expect(banner).toHaveTextContent("Heartbeat unresponsive");
    expect(banner.getAttribute("data-stall-code")).toBe("engine-paused");
  });

  it("explains a dependency block on the detail face (headline + action)", () => {
    renderDetail(
      makeTask({ id: "FN-DEP", column: "in-progress", status: "queued", blockedBy: "FN-BLOCK" }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-DEP");
    expect(banner).toHaveTextContent("Waiting on dependency FN-BLOCK");
    expect(banner.getAttribute("data-stall-code")).toBe("dependency-block");
  });

  it("stays silent for a plain resting card (undefined stall)", () => {
    renderDetail(makeTask({ id: "FN-FLOW", column: "todo", status: "pending" }));
    expect(screen.queryByTestId("task-detail-stall-reason-FN-FLOW")).toBeNull();
  });

  /*
  FNXC:StaleContentParkCopy 2026-12-13-13:33 (RUFU-1066, rescued from RUFU-342):
  The detail half of RUFU-301's card. Its `status: "failed"` makes the generic stall banner defer to the
  failure alert, so the review-lane section is the only place the detail explains the pause. Before this
  change that section read "Paused in review beyond threshold" with "unpause, retry, archive" — a
  disposition list for a card whose condition is a content comparison another lane re-reads.
  */
  it("explains the engine's stale-content stall park in the review-lane section", () => {
    renderDetail(
      makeTask({
        id: "RUFU-301",
        column: "in-review",
        status: "failed",
        paused: true,
        pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
        error: `In-review stall deadlock: merge-blocker repeated 3x without progress. ${STALE_CONTENT_APPROVAL_BLOCKER}`,
        stalePausedReview: {
          code: "stale-paused-review",
          reason: "Task has remained paused in review beyond threshold",
          observedAt: "2026-05-14T00:00:00.000Z",
          ageMs: 86_400_000,
          thresholdMs: 86_400_000,
        },
      }),
    );

    const section = document.querySelector(".detail-in-review-stall--stale-paused-review");
    // The review-lane stall sections live behind the Pull Request tab, like their siblings.
    expect(section).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Pull Request" }));

    const reviewSection = document.querySelector(".detail-in-review-stall--stale-paused-review");
    expect(reviewSection).not.toBeNull();
    expect(reviewSection?.textContent).toContain("Waiting for a review of the current content");
    expect(reviewSection?.textContent).toContain("Review re-check");
    expect(reviewSection?.textContent).not.toContain("unpause, retry, archive");
  });

  it("defers to the failure alert for a failed card instead of stacking a generic banner", () => {
    // See the notice test below: the dedicated affordances live on the Plan tab since FN-442.
    renderDetail(
      makeTask({ id: "FN-FAIL", column: "in-progress", status: "failed", error: "compile failed" }),
      { initialTab: "definition" },
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByTestId("task-detail-stall-reason-FN-FAIL")).toBeNull();
  });

  it("defers to the ExternalBlockNotice for an externally blocked card", () => {
    const task = makeTask({
      id: "FN-BLK",
      column: "in-progress",
      status: "blocked",
      paused: true,
      pausedReason: "external-block",
      externalBlock: {
        origin: "credentials",
        code: "AUTH_REQUIRED",
        message: "credentials expired",
        source: "session-failure",
        blockedAt: "2026-08-28T00:00:00.000Z",
        resume: { column: "in-progress", currentStep: 0 },
      },
    }) as Task;
    /*
    FNXC:OperatorClosurePark 2026-11-20-23:20 (RUFU-648):
    Stated premise, not a weakened assertion. FN-442 replaced the boolean chat-first opt-in with the
    three-value `taskDetailDefaultTab` project setting, and the default landing tab stopped being
    `definition` — while `ExternalBlockNotice` and the failure alert stayed gated on that tab. So a
    render with no explicit tab can no longer observe the affordance these two tests exist to prove the
    deferral of. Asking for the tab that hosts them makes the premise true again; both assertions are
    exactly as they were and still fail if the notice or the alert stops rendering.
    */
    renderDetail(task, { initialTab: "definition" });
    // The shared notice owns this code; the generic banner must not coexist with it.
    expect(screen.getByTestId("external-block-detail-FN-BLK")).toBeInTheDocument();
    expect(screen.queryByTestId("task-detail-stall-reason-FN-BLK")).toBeNull();
  });

  /*
  FNXC:StallReason 2026-09-02-18:21 (RUFU-175 review):
  Same complete-lane suppression the card and list rows already apply: landing proof ignores `paused`,
  so a done card can be opened still carrying a stale park, an unresolved dependency edge, or an active
  wedge. The detail view must not advertise a stall with a "resume" suggestion on a completed card, so
  the generic banner follows `isDoneColumn`. Each case keeps a matching non-complete control below to
  prove the gate is what suppresses the banner, not that the field never produces one.
  */
  it.each([
    ["a stale pause", { status: "paused", paused: true, pausedReason: "budget-exhausted" }],
    ["an unresolved dependency edge", { status: "queued", blockedBy: "FN-BLOCK" }],
    ["an active wedge", { status: "in-progress", wedgeNotification: { reasonKey: "pending-wedge", episodeId: "e1", status: "active", transitionedAt: "2026-09-01T00:00:00.000Z" } }],
  ] as const)("suppresses the generic banner on a landed card carrying %s", (_label, staleField) => {
    renderDetail(makeTask({ id: "FN-LANDED", column: "done", ...staleField }));
    expect(screen.queryByTestId("task-detail-stall-reason-FN-LANDED")).toBeNull();
  });

  it.each([
    ["a paused card", { status: "paused", paused: true, pausedReason: "budget-exhausted" }, "Output budget exhausted"],
    ["a dependency wait", { status: "queued", blockedBy: "FN-BLOCK" }, "Waiting on dependency FN-BLOCK"],
    ["a wedge hold", { status: "in-progress", wedgeNotification: { reasonKey: "pending-wedge", episodeId: "e1", status: "active", transitionedAt: "2026-09-01T00:00:00.000Z" } }, null],
  ] as const)("still names the reason for %s in a non-complete lane", (_label, staleField, text) => {
    renderDetail(makeTask({ id: "FN-LIVE", column: "todo", ...staleField }));
    const banner = screen.getByTestId("task-detail-stall-reason-FN-LIVE");
    if (text) expect(banner).toHaveTextContent(text);
  });
});

/*
FNXC:StallReason 2026-09-02-22:53 (RUFU-177):
The server-derived stallReason reaches the detail banner: a server merge-blocker rides its own
sentence in the description row (badge/headline/suggestedAction stay localized catalog copy), while
held-human-review -- an ordinary human-hold wait -- is visible only here (detail-only code) and must
never claim "merge is blocked". pre-merge-gate-pending legitimately shares the merge-blocker copy:
an unrun gate does block the merge.
*/
describe("TaskDetailModal server-backed stallReason", () => {
  const observedAt = "2026-09-02T00:00:00.000Z";

  it("names the server's merge-blocker and rides the server sentence as description", () => {
    renderDetail(
      makeTask({
        id: "FN-SMRG",
        column: "in-review",
        status: "in-progress",
        stallReason: { code: "merge-blocker", reason: "verification refused: pnpm test", observedAt },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-SMRG");
    expect(banner.getAttribute("data-stall-code")).toBe("merge-blocker");
    expect(banner).toHaveTextContent("Merge is blocked");
    expect(banner.querySelector(".task-stall-reason-description")?.textContent).toBe("verification refused: pnpm test");
  });

  /*
  FNXC:MergeLaneDecline 2026-11-24-21:04 (RUFU-604 Step 5):
  The refused card, read by a human. Before this, a card the merge lane had refused for stale content
  rendered the generic pointer here -- an instruction to open a Review tab whose gates all read `passed`
  -- while the refusal itself existed only in the lane's log. The refusal's own remedy must be what the
  action row says, naming the gate the lane named, and the pointer that sent the operator in circles must
  be gone while the refusal stands.
  */
  it("states the merge lane's own refusal, naming the gate, instead of pointing at the Review tab", () => {
    renderDetail(
      makeTask({
        id: "FN-SDECL",
        column: "in-review",
        status: "failed",
        stallReason: {
          code: "merge-blocker",
          reason: "task has a pre-merge approval recorded against different content",
          observedAt,
          mergeLaneDecline: {
            code: "stale-content",
            gate: "code-review",
            at: "2026-11-21T23:48:08.000Z",
            remedy: "re-review the current content to re-earn the approval",
          },
        },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-SDECL");
    const action = banner.querySelector(".task-stall-reason-action")?.textContent ?? "";

    expect(action).toContain("code-review");
    expect(action).toContain("re-review the current content to re-earn the approval");
    expect(banner.textContent).not.toMatch(/open the review tab/i);
    // The code is unchanged: the refusal is the reason an existing code was reached.
    expect(banner.getAttribute("data-stall-code")).toBe("merge-blocker");
  });

  it("names held-human-review as a person wait, never as merge blocked", () => {
    renderDetail(
      makeTask({
        id: "FN-SHELD",
        column: "awaiting-user-review",
        status: "in-progress",
        stallReason: { code: "held-human-review", reason: "waiting for operator approval", observedAt },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-SHELD");
    expect(banner.getAttribute("data-stall-code")).toBe("held-human-review");
    expect(banner).toHaveTextContent("Waiting on a person");
    expect(banner.textContent).not.toMatch(/merge (is )?blocked/i);
  });

  it("surfaces pre-merge-gate-pending in detail, sharing the merge-blocker copy", () => {
    renderDetail(
      makeTask({
        id: "FN-SGATE",
        column: "in-review",
        status: "in-progress",
        stallReason: { code: "pre-merge-gate-pending", reason: "code-review has not run", observedAt },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-SGATE");
    expect(banner.getAttribute("data-stall-code")).toBe("pre-merge-gate-pending");
    expect(banner).toHaveTextContent("Merge is blocked");
    expect(banner.querySelector(".task-stall-reason-description")?.textContent).toBe("code-review has not run");
  });

  /*
  FNXC:ReviewRevisionWait 2026-09-30-07:19 (RUFU-280 code-review remediation, P2):
  A badge suppression is not a visibility suppression: `awaiting-review-revision` is quiet on the board
  face because a revision in flight is not abnormal, but the detail banner still owns the sentence, and
  it must say "applying review corrections" rather than reuse the merge-blocker copy. That mislabel was
  the original RUFU-280 symptom - the card told the operator the merge was refused while the engine was
  executing its own remediation - so the negative assertion here is the one that matters.
  */
  it("names awaiting-review-revision as work in progress, never as a refused merge", () => {
    renderDetail(
      makeTask({
        id: "FN-SREV",
        column: "in-review",
        status: "in-progress",
        stallReason: { code: "awaiting-review-revision", reason: "Working through review corrections: unfinished remediation steps", observedAt },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-SREV");
    expect(banner.getAttribute("data-stall-code")).toBe("awaiting-review-revision");
    expect(banner).toHaveTextContent("Applying review corrections");
    // Unlike `merge-blocker`, this code rides its OWN catalog copy rather than the server sentence:
    // the server words name a gate, while the operator needs to know whose work it is. Pinning the
    // shipped catalog sentence is what proves the resolver reached this code's copy group.
    expect(banner.querySelector(".task-stall-reason-description")?.textContent).toContain("The latest review asked for changes");
    expect(banner.textContent).not.toMatch(/merge (is )?blocked/i);
  });
});

/*
FNXC:PlanningAdmissionStall 2026-09-25-21:17 (RUFU-273):
The detail banner is where an aged planning card finally answers "why isn't this card being planned?".
Each of the seven planning codes must render ITS OWN copy group — headline, description, and a concrete
next step — and must keep the server's code verbatim, because seven codes collapsing into one sentence is
the exact symptom this feature removes. Unlike `merge-blocker`, a planning code's description row is the
catalog description, not the server's sentence: every planning code has complete localized copy, so
nothing untranslatable reaches the screen. `recoverable-work` is the one code whose subject is branch
work, so it is allowed branch wording while still never reading as a delivery failure. A landed card
shows none of them, matching the card and list surfaces.

The no-failure-language guard is scoped to the headline, not the whole banner: `plan-recovery-backoff`'s
description honestly reports that planning failed earlier, which is the reason for the scheduled retry —
naming that in prose is information, while headlining it would mislabel a wait as a fault.
*/
describe("TaskDetailModal planning-admission stallReason", () => {
  const observedAt = "2026-09-25T00:00:00.000Z";

  it.each([
    ["plan-admission-throttled", "Waiting for a planner slot"],
    ["plan-lane-ineligible", "This lane does not plan cards automatically"],
    ["plan-premise-held", "Planning is held by a rejected plan"],
    ["plan-spec-unreadable", "The written plan cannot be read"],
    ["plan-recovery-backoff", "Waiting out a scheduled retry"],
    ["plan-no-admission", "Planning has not started, and no gate refuses it"],
    ["recoverable-work", "This card's branch holds commits that are not merged"],
  ] as const)("names planning stall %s with its own headline, description, and next step", (code, headline) => {
    const id = `FN-PLAN-${code.toUpperCase()}`;
    renderDetail(
      makeTask({
        id,
        column: "hold",
        status: "pending",
        stallReason: { code, reason: `engine sentence for ${code}`, observedAt },
      }),
    );
    const banner = screen.getByTestId(`task-detail-stall-reason-${id}`);
    expect(banner.getAttribute("data-stall-code")).toBe(code);
    expect(banner).toHaveTextContent(headline);
    const description = banner.querySelector(".task-stall-reason-description")?.textContent ?? "";
    expect(description.trim().length).toBeGreaterThan(0);
    expect(description).not.toContain(`engine sentence for ${code}`);
    // A planning stall always leaves the operator a concrete next step, never a bare fault.
    expect(banner.querySelector(".task-stall-reason-action")?.textContent?.trim().length).toBeGreaterThan(0);
    /*
    The no-failure-language guard binds the HEADLINE — the glance surface — not the description, which
    legitimately says "planning failed earlier" for `plan-recovery-backoff`. A planning stall is a wait
    with a next step, so it must never be headlined as a failure.
    */
    expect(banner.querySelector(".task-stall-reason-headline")?.textContent).not.toMatch(/\bfail(ed)?\b/i);
  });

  it("names unmerged branch work without reading as a delivery failure", () => {
    renderDetail(
      makeTask({
        id: "FN-PLANWORK",
        column: "hold",
        status: "pending",
        stallReason: { code: "recoverable-work", reason: "2 unique commits on fusion/RUFU-000", observedAt },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-PLANWORK");
    expect(banner).toHaveTextContent("This card's branch holds commits that are not merged");
    expect(banner.textContent).not.toMatch(/\bblocked\b/i);
  });

  it("shows no planning stall banner on a landed card", () => {
    renderDetail(
      makeTask({
        id: "FN-PLANDONE",
        column: "done",
        status: "done",
        stallReason: { code: "plan-no-admission", reason: "stale episode on a landed row", observedAt },
      }),
    );
    expect(screen.queryByTestId("task-detail-stall-reason-FN-PLANDONE")).toBeNull();
  });
});

/*
FNXC:WipAdmissionPark 2026-11-02-08:39 (RUFU-393):
The detail banner is where a card refused at its hold->WIP crossing has to explain itself. Measured on the
board this task fixes, one card was refused 16 536 times over 2 d 19 h and its detail view said nothing,
because the refusal changed no observable field. Like the planning family, the copy carries the ELAPSED
WAIT (the number core measures from the episode's own `firstAt`), states that a gate is withholding a
crossing rather than that something failed, and leaves the operator a concrete lever — the column's limit
or its occupants. With no age on the row it headlines the wait without inventing one.
*/
describe("TaskDetailModal wip-admission stallReason", () => {
  it("names a withheld hold->WIP crossing with its elapsed wait, description, and next step", () => {
    const waitedMs = (2 * 24 * 60 + 19 * 60) * 60 * 1000; // 2 d 19 h, the measured RUFU-393 wait
    renderDetail(
      makeTask({
        id: "FN-WIPDETAIL",
        column: "todo",
        status: "pending",
        stallReason: {
          code: "wip-admission-throttled",
          reason: "engine sentence for wip-admission-throttled",
          observedAt: "2026-11-02T00:00:00.000Z",
          waitedMs,
        },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-WIPDETAIL");
    expect(banner.getAttribute("data-stall-code")).toBe("wip-admission-throttled");
    expect(banner).toHaveTextContent("Waiting for a work-in-progress slot (2 d 19 h)");
    const description = banner.querySelector(".task-stall-reason-description")?.textContent ?? "";
    expect(description.trim().length).toBeGreaterThan(0);
    // Localized catalog copy, not the engine's sentence — the same rule the planning family follows.
    expect(description).not.toContain("engine sentence for");
    expect(banner.querySelector(".task-stall-reason-action")?.textContent?.trim().length).toBeGreaterThan(0);
    expect(banner.querySelector(".task-stall-reason-headline")?.textContent).not.toMatch(/\bfail(ed)?\b/i);
  });

  it("headlines the wait without an invented age when the server carries none", () => {
    renderDetail(
      makeTask({
        id: "FN-WIPNOAGE",
        column: "todo",
        status: "pending",
        stallReason: {
          code: "wip-admission-throttled",
          reason: "engine sentence for wip-admission-throttled",
          observedAt: "2026-11-02T00:00:00.000Z",
        },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-WIPNOAGE");
    expect(banner).toHaveTextContent("Waiting for a work-in-progress slot");
    expect(banner.querySelector(".task-stall-reason-headline")?.textContent).not.toMatch(/\(\s*\)/);
  });

  it("shows no WIP-admission banner on a landed card", () => {
    renderDetail(
      makeTask({
        id: "FN-WIPDONE",
        column: "done",
        status: "done",
        stallReason: {
          code: "wip-admission-throttled",
          reason: "stale episode on a landed row",
          observedAt: "2026-11-02T00:00:00.000Z",
        },
      }),
    );
    expect(screen.queryByTestId("task-detail-stall-reason-FN-WIPDONE")).toBeNull();
  });
});

/*
FNXC:HoldReleaseArmedPriority 2026-11-21-09:50 (RUFU-807 Step 5):
The detail banner is where an operator goes after the chip, and for RUFU-805 both surfaces were silent for
five hours while every release surface repeated the same false "will run". The banner therefore has to do
three things the refusal never did: state the mechanism, carry the measured wait, and name the next actor
without sending the operator to a gate they could waive or a failure lane where nothing failed.

It also proves the copy is the localized catalog's: passing the engine's English sentence straight through
would make the banner untranslatable and re-word it every time the authority is reworded — the rule the
planning and WIP families already hold.
*/
describe("TaskDetailModal release-sweep starvation stallReason", () => {
  it("names a release sweep that keeps truncating past this card, with its wait and next step", () => {
    const waitedMs = 5 * 60 * 60 * 1000; // 5 h, the measured RUFU-805 wait
    renderDetail(
      makeTask({
        id: "FN-STARVED",
        column: "todo",
        status: "pending",
        stallReason: {
          code: "release-sweep-budget-starved",
          reason: "engine sentence for release-sweep-budget-starved",
          observedAt: "2026-11-21T00:00:00.000Z",
          waitedMs,
        },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-STARVED");
    expect(banner.getAttribute("data-stall-code")).toBe("release-sweep-budget-starved");
    expect(banner).toHaveTextContent("release pass has not reached this card yet (5 h 0 m)");
    const description = banner.querySelector(".task-stall-reason-description")?.textContent ?? "";
    expect(description.trim().length).toBeGreaterThan(0);
    // FNXC:HoldReleaseCoverageNotCapacity 2026-12-07-12:55 (RUFU-1296 Step 3): the banner names coverage, and
    // may not send the operator to a capacity knob that was never the cause (measured: live_exec=0, 1 158
    // cards unevaluated). Asserted as an absence so a rewording survives and a regression to budget-blame does not.
    expect(description).not.toMatch(/per-pass budget|out of budget|free slot|lane is full|capacity/i);
    // Localized catalog copy, not the engine's sentence.
    expect(description).not.toContain("engine sentence for");
    expect(banner.querySelector(".task-stall-reason-action")?.textContent?.trim().length).toBeGreaterThan(0);
  });

  it("promises no run and names no gate the operator could waive", () => {
    const waitedMs = 3 * 60 * 60 * 1000;
    renderDetail(
      makeTask({
        id: "FN-STARVPROMISE",
        column: "todo",
        status: "pending",
        stallReason: {
          code: "release-sweep-budget-starved",
          reason: "engine sentence for release-sweep-budget-starved",
          observedAt: "2026-11-21T00:00:00.000Z",
          waitedMs,
        },
      }),
    );
    const text = screen.getByTestId("task-detail-stall-reason-FN-STARVPROMISE").textContent ?? "";
    // The exact sentence this task removes from the refusal path must not return on the board.
    expect(text).not.toMatch(/will run|releases itself/i);
    expect(text).not.toMatch(/\bfail(ed|ure)?\b/i);
    expect(text).not.toMatch(/approve|waive|bypass/i);
  });

  it("headlines the wait without an invented age when the server carries none", () => {
    renderDetail(
      makeTask({
        id: "FN-STARVNOAGE",
        column: "todo",
        status: "pending",
        stallReason: {
          code: "release-sweep-budget-starved",
          reason: "engine sentence for release-sweep-budget-starved",
          observedAt: "2026-11-21T00:00:00.000Z",
        },
      }),
    );
    const banner = screen.getByTestId("task-detail-stall-reason-FN-STARVNOAGE");
    expect(banner).toHaveTextContent("release pass has not reached this card yet");
    expect(banner.querySelector(".task-stall-reason-headline")?.textContent).not.toMatch(/\(\s*\)/);
  });

  it("shows no starvation banner on a landed card", () => {
    renderDetail(
      makeTask({
        id: "FN-STARVDONE",
        column: "done",
        status: "done",
        stallReason: {
          code: "release-sweep-budget-starved",
          reason: "stale episode on a landed row",
          observedAt: "2026-11-21T00:00:00.000Z",
        },
      }),
    );
    expect(screen.queryByTestId("task-detail-stall-reason-FN-STARVDONE")).toBeNull();
  });
});

/*
FNXC:OperatorClosurePark 2026-11-20-23:20 (RUFU-648):
The eight measured cards spent 63 to 2,038 agent-log rows each carrying their disposition as TITLE
PROSE — and every surface the operator opened answered nothing, because no engine state existed to
render. The observable half of the fix is that the detail face says, on one screen, what the card is
waiting for and which action ends it.

The RUFU-292 shape is the one that used to be invisible in here: `in-review` with `status: "failed"`,
where the generic banner stays quiet by contract and the notice was gated on a `status === "blocked"`
conjunction the status mirror had already left behind.
*/
function closureParkedTask(overrides: Partial<Task> = {}): Task {
  return makeTask({
    id: "RUFU-292",
    title: "Uzavriet ako dodanu - OPERATOR-ONLY, NERESTARTOVAT",
    column: "in-review" as Task["column"],
    status: "failed",
    error: "BLOCKED: OPERATOR_CLOSE_REQUIRED: already delivered - operator close required",
    paused: true,
    pausedReason: "external-block",
    externalBlock: {
      origin: "operator-closure",
      code: "OPERATOR_CLOSE_REQUIRED",
      message: "Already delivered/withdrawn - operator action required: Retry on the Blocked panel re-admits this card; otherwise close it.",
      source: "agent-declaration",
      blockedAt: "2026-10-12T00:00:00.000Z",
      resume: { column: "in-review", nodeId: "code-review", currentStep: 1 },
    },
    ...overrides,
  }) as Task;
}

describe("TaskDetailModal operator-closure park", () => {
  it("names the disposition and its clearing action on a terminal-mirror card (the RUFU-292 shape)", () => {
    renderDetail(closureParkedTask(), { initialTab: "definition" });

    const notice = screen.getByTestId("external-block-detail-RUFU-292");
    // The grep-able token the History line and the audit row share, so the three surfaces reconcile.
    expect(notice).toHaveTextContent("OPERATOR_CLOSE_REQUIRED");
    expect(notice).toHaveTextContent("Retry on the Blocked panel re-admits this card");
    // Pause vocabulary would be a lie: this is not a pause, and Retry is not Unpause.
    expect(notice.textContent).not.toMatch(/paused/i);
    // The dedicated notice owns the code, so the generic banner must not coexist with it.
    expect(screen.queryByTestId("task-detail-stall-reason-RUFU-292")).toBeNull();
  });

  it("offers the operator door from the detail face, not only from the board card", () => {
    const onRetryTask = vi.fn().mockResolvedValue(undefined);
    render(
      <TaskDetailContent
        embedded
        active
        task={closureParkedTask()}
        initialTab="definition"
        onRetryTask={onRetryTask}
        onDeleteTask={noopDelete}
        onMergeTask={noopMerge}
        onOpenDetail={noopOpenDetail}
        addToast={noop}
      />,
    );

    /*
    Scoped to the notice on purpose. The detail header carries its own Retry for a failed row, so an
    unscoped query would pass on the header's button and never prove the notice offers the door — the
    thing AC4 asks for is that the notice itself is actionable, not that some Retry exists somewhere.
    */
    const notice = screen.getByTestId("external-block-detail-RUFU-292");
    fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
    expect(onRetryTask).toHaveBeenCalledWith("RUFU-292");
  });

  it("advertises no resumable stall on a landed card whose park was never cleared", () => {
    /*
    The complete-lane rule the whole stall family shares (RUFU-177): landing proof outranks a stale
    park, so a `done` card must not be told to resume. The shared notice's own complete-lane behavior is
    FN-209's and this task deliberately leaves it as it found it — what is asserted here is that adding
    the closure origin to the presence predicate did not widen a stall advertisement onto landed cards.
    */
    renderDetail(closureParkedTask({ column: "done" as Task["column"], status: "done" }), { initialTab: "definition" });

    expect(screen.queryByTestId("task-detail-stall-reason-RUFU-292")).toBeNull();
  });
});
