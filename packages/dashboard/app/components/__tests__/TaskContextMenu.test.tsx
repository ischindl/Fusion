import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Task } from "@fusion/core";
import { TaskContextMenu, buildTaskActionMenuModel } from "../TaskContextMenu";
import { resolveReviewBypassDeclineHint } from "../../utils/taskRetryCopy";

const t = ((key: string, fallback: string, vars?: Record<string, string>) => {
  if (!vars) return fallback;
  return fallback.replace(/{{(\w+)}}/g, (_, name: string) => vars[name] ?? "");
}) as any;
function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-7255",
    title: "Context menu task",
    column: "in-progress",
    status: undefined as any,
    steps: [],
    dependencies: [],
    description: "",
    ...overrides,
  } as Task;
}

function actionIds(task: Task, overrides: Partial<Parameters<typeof buildTaskActionMenuModel>[0]> = {}): string[] {
  return buildTaskActionMenuModel({ task, t, ...overrides }).actions.map((action) => action.id);
}

describe("TaskContextMenu shared task action model", () => {
  it("mirrors Retry, Reset, and Delete availability across lifecycle states", () => {
    const onRetry = vi.fn();
    const onTogglePause = vi.fn();
    expect(actionIds(makeTask({ column: "triage" }), { onRetry, onTogglePause })).toEqual(["retry", "pause", "delete"]);
    expect(buildTaskActionMenuModel({ task: makeTask({ column: "triage" }), t, onRetry, onTogglePause }).shouldShowActionsMenu).toBe(true);
    /* FNXC:TaskRefine 2026-09-14-22:23: FN-400 — hosts now pass a local dialog trigger here rather than a detail-open route. */
    expect(actionIds(makeTask({ column: "in-review" }), { onRetry, onReset: vi.fn(), onOpenRefine: vi.fn(), onTogglePause })).toEqual(["refine", "retry", "pause", "reset", "delete"]);
    expect(actionIds(makeTask({ column: "done" }), { onRetry, onReset: vi.fn(), onOpenRefine: vi.fn() })).toEqual(["refine", "delete"]);
  });

  /*
  FNXC:TaskFollowUp 2026-09-17-18:10:
  FN-513 — where Follow-up appears, and where it must leave NOTHING behind.

  The two facts that matter are complementarity (a review lane shows Follow-up INSTEAD OF Refine, so
  no menu ever carries two near-identical composers) and strictness of the Planning exception (only a
  CURRENT approving plan review qualifies). The descriptor is also absent — not disabled — wherever
  it does not apply, because a disabled shell is a dead affordance.
  */
  describe("FN-513 Follow-up descriptor", () => {
    const handlers = { onOpenRefine: vi.fn(), onOpenFollowUp: vi.fn() };
    const approved = [{ workflowStepId: "plan-review", workflowStepName: "Plan Review", status: "passed" as const, verdict: "APPROVE" as const }];

    const ids = (task: Partial<Task>, currentColumnFlags?: Record<string, boolean>) =>
      actionIds(makeTask(task), { ...handlers, ...(currentColumnFlags ? { currentColumnFlags: currentColumnFlags as never } : {}) });

    it("replaces Refine in implementation and review lanes, and keeps Refine on terminal ones", () => {
      expect(ids({ column: "in-progress" }, { countsTowardWip: true })).toContain("follow-up");
      expect(ids({ column: "in-progress" }, { countsTowardWip: true })).not.toContain("refine");
      expect(ids({ column: "Relecture" }, { humanReview: true })).toContain("follow-up");
      expect(ids({ column: "Relecture" }, { humanReview: true })).not.toContain("refine");
      expect(ids({ column: "Livr\u00e9" }, { complete: true })).toContain("refine");
      expect(ids({ column: "Livr\u00e9" }, { complete: true })).not.toContain("follow-up");
    });

    it("resolves renamed lanes by trait, with explicit flags beating the column id", () => {
      // A column NAMED like a review lane but explicitly declared terminal is terminal.
      expect(ids({ column: "in-review" }, { complete: true })).toContain("refine");
      expect(ids({ column: "in-review" }, { complete: true })).not.toContain("follow-up");
      // A column named "done" that really is an implementation lane offers Follow-up.
      expect(ids({ column: "done" }, { countsTowardWip: true })).toContain("follow-up");
    });

    it("applies the strict Planning exception", () => {
      expect(ids({ column: "todo" }, { hold: true })).not.toContain("follow-up");
      expect(ids({ column: "todo", workflowStepResults: approved }, { hold: true })).toContain("follow-up");
      // An approval a later round replaced does not qualify.
      expect(ids({
        column: "todo",
        workflowStepResults: [...approved, { workflowStepId: "plan-review", workflowStepName: "Plan Review", status: "failed" as const, verdict: "REVISE" as const }],
      }, { hold: true })).not.toContain("follow-up");
      // A live replan does not qualify either.
      expect(ids({ column: "todo", status: "needs-replan" as never, workflowStepResults: approved }, { hold: true })).not.toContain("follow-up");
      // Manual capture has nothing planned to follow up on.
      expect(ids({ column: "ideas", workflowStepResults: approved }, { intake: true, manualIntake: true })).not.toContain("follow-up");
    });

    it("is absent — not disabled — when the host wires no handler or the state is unsupported", () => {
      const noHandler = buildTaskActionMenuModel({ task: makeTask({ column: "in-progress" }), t, currentColumnFlags: { countsTowardWip: true } as never });
      expect(noHandler.actions.map((action) => action.id)).not.toContain("follow-up");

      const unsupported = buildTaskActionMenuModel({
        task: makeTask({ column: "parking" }),
        t,
        currentColumnFlags: { intake: false, hold: false, countsTowardWip: false, mergeBlocker: false, humanReview: false, complete: false } as never,
        ...handlers,
      });
      expect(unsupported.actions.find((action) => action.id === "follow-up")).toBeUndefined();
      expect(unsupported.actions.some((action) => action.disabled && action.id === "follow-up")).toBe(false);
    });

    it("invokes exactly the host's follow-up handler when selected", () => {
      const onOpenFollowUp = vi.fn();
      const onOpenRefine = vi.fn();
      const model = buildTaskActionMenuModel({
        task: makeTask({ column: "in-progress" }),
        t,
        currentColumnFlags: { countsTowardWip: true } as never,
        onOpenFollowUp,
        onOpenRefine,
      });
      model.actions.find((action) => action.id === "follow-up")!.onSelect!();
      expect(onOpenFollowUp).toHaveBeenCalledTimes(1);
      expect(onOpenRefine).not.toHaveBeenCalled();
    });
  });

  /*
  FNXC:CrossProjectHandoff 2026-09-09-09:02 (RUFU-203):
  "Transfer to project…" is handler-gated like Plan: a host without the transfer wiring
  (dock/plugin card embeddings) must not render a dead shell, while wired hosts get the item right
  beside Duplicate — both mint a new card — on every lifecycle column (target eligibility is the
  server's decision, not the client's).
  */
  it("gates 'Transfer to project' on the host handler and places it beside Duplicate", () => {
    const onTransferToProject = vi.fn();
    for (const column of ["triage", "in-progress", "in-review", "done"] as const) {
      expect(actionIds(makeTask({ column }), { onTransferToProject })).toContain("transfer-to-project");
    }
    expect(actionIds(makeTask(), { onDuplicate: vi.fn() })).not.toContain("transfer-to-project");
    expect(actionIds(makeTask())).not.toContain("transfer-to-project");
    /*
    FNXC:TaskDetailHeaderActions 2026-09-17-07:05 (merge sync):
    FNXC:TaskDetailHeaderActions 2026-09-11-18:16 added the `options.onTogglePause &&` wire gate to the
    pause item — this assertion predates it and still expected "pause" without the handler. Pass the
    handler so the placement contract (transfer-to-project beside Duplicate) is asserted against the
    current menu shape instead of the removed unwired-pause behavior.
    */
    expect(actionIds(makeTask(), { onDuplicate: vi.fn(), onTransferToProject, onTogglePause: vi.fn() })).toEqual([
      "duplicate",
      "transfer-to-project",
      "pause",
      "delete",
    ]);

    const item = buildTaskActionMenuModel({ task: makeTask(), t, onTransferToProject }).actions.find(
      (action) => action.id === "transfer-to-project",
    );
    item?.onSelect?.();
    expect(onTransferToProject).toHaveBeenCalledTimes(1);
  });

  /*
  FNXC:ReviewLaneBypass 2026-09-06 (merge v0.78.0-beta.3, retargeted from origin's client-predicate block):
  Upstream FN-295 grew a client-side `hasFailedPreMergeReviewStep` here so archived remediation carriers
  stayed bypass-reachable. The merged tree instead ships RUFU-179's server-derived `task.reviewBypass`
  capability: the archived-carrier eligibility rule (skipped carrier + remediationArchivedFromStatus
  failed|advisory_failure, minus bypassedBy/supersededAt) now lives in core's
  `getLatestFailedPreMergeReviewStep` (task-merge.ts) and is hydrated on every live review-lane read by
  `deriveReviewBypassTarget`. Those core rules are pinned in task-merge-bypass.test.ts and
  store-bypass-review.test.ts; this menu-level block pins the two client-side gates that survive —
  lane membership and the host handler — and the failed-gate copy, for the archived-carrier shape.
  */
  it("renders the archived-carrier capability at the menu, gated on lane and host handler", () => {
    const onBypassReview = vi.fn();
    const carrierCapability = { kind: "failed" as const, workflowStepId: "plan-review", workflowStepName: "plan-review" };
    const withBypass = (overrides: Partial<Task> = {}) => actionIds(
      makeTask({ column: "in-review", reviewBypass: carrierCapability, ...overrides }),
      { onBypassReview },
    );

    expect(withBypass()).toContain("bypass-review");
    // The store refuses off-lane cards, so the client belt must drop the shipped capability.
    expect(withBypass({ column: "in-progress" as Task["column"] })).not.toContain("bypass-review");
    // Hosts without a bypass wiring must not render a dead affordance.
    expect(actionIds(makeTask({ column: "in-review", reviewBypass: carrierCapability }))).not.toContain("bypass-review");
    // A recovered carrier's capability (already bypassed) is not shipped, and a payload without one
    // stays silent even when raw failed results are present — asserted in the server-capability block.
  });

/* FNXC:MergeRebuild0919 2026-09-20-01:05: canonical's raw-workflowStepResults bypass predicate
       block was auto-merged back in; this line derives the affordance from the server-hydrated
       `task.reviewBypass` carrier (RUFU-179), and the archived-carrier eligibility rule is pinned
       in core's task-merge-bypass/store-bypass-review suites. Duplicate removed — see the
       carrier-contract block above. */

  it("offers exactly the supported recovery actions", () => {
    const supported = buildTaskActionMenuModel({
      task: makeTask({ column: "in-progress" }),
      t,
      onRetry: vi.fn(),
      onReset: vi.fn(),
      onTogglePause: vi.fn(),
    });
    expect(supported.actions.map((action) => action.id)).toEqual(["retry", "pause", "reset", "delete"]);
  });

  it("offers Retry for every mutable live column, including pending recovery", () => {
    const onRetry = vi.fn();
    const onReset = vi.fn();
    const onTogglePause = vi.fn();
    for (const task of [makeTask(), makeTask({ status: null as any, nextRecoveryAt: new Date(Date.now() + 60_000).toISOString() })]) {
      expect(actionIds(task, { onRetry, onReset, onTogglePause })).toEqual(["retry", "pause", "reset", "delete"]);
    }
    expect(actionIds(makeTask({ column: "done" }), { onRetry, onReset })).toEqual(["delete"]);
  });

  /*
  FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4, RUFU-472 / RUFU-474):
  The server already refuses this Retry on every surface; the menu has to stop offering it. DROPPED rather than
  disabled — a greyed row is the empty shell an operator has to click to learn anything, and a `tone: "note"`
  row is the dead text RUFU-179 measured as the operator-visible failure. The waiver item stays, because the
  same payload that carries the refusal carries the offer (`task.reviewBypass`), so the menu keeps exactly one
  actionable answer. Both the desktop context menu and the mobile drawer render this one model, which is why
  asserting the model is asserting both breakpoints.
  */
  it("drops Retry but keeps the waiver on a card whose blocker only an operator waiver can clear", () => {
    const reviewFlags = { humanReview: true, mergeBlocker: true } as never;
    const handlers = { onRetry: vi.fn(), onBypassReview: vi.fn(), onTogglePause: vi.fn(), onReset: vi.fn() };
    const waiver = {
      kind: "verdictless-skipped",
      workflowStepId: "post-merge-verification",
      workflowStepName: "Post-merge Verification",
      phase: "post-merge",
    } as never;
    const refusal = {
      destroyedApproval: { workflowStepId: "code-review", workflowStepName: "Code Review" },
      waiver,
      sentence: "Retry is refused here: `Code Review` already approved this work.",
    } as never;

    const refused = actionIds(
      makeTask({ column: "in-review", reviewBypass: waiver, retryRefusal: refusal }),
      { ...handlers, currentColumnFlags: reviewFlags },
    );
    expect(refused).not.toContain("retry");
    expect(refused).toContain("bypass-review");
    /* The rest of the menu is untouched — the card is live, not dead, so pause stays available. */
    expect(refused).toContain("pause");

    /* Positive control: without the refusal the same card keeps BOTH, so the gate is the field and not the lane. */
    const retryable = actionIds(
      makeTask({ column: "in-review", reviewBypass: waiver }),
      { ...handlers, currentColumnFlags: reviewFlags },
    );
    expect(retryable).toContain("retry");
    expect(retryable).toContain("bypass-review");
  });

  /*
  FNXC:TaskContextMenu 2026-09-15-10:40:
  FN-417: the engine plans automatically, so NO column shape produces a `plan` descriptor any more.
  Replaces "exposes Plan only for pre-execution hold columns with a host callback", whose subject
  (the `plan` descriptor and its `isPreExecutionHoldColumn` gate) was deleted with the affordance.
  The previously eligible shapes are enumerated here so a re-added descriptor fails loudly, and each
  case is anchored positively so the assertion cannot pass by producing an empty menu.
  */
  it("never produces a Plan action, for any column shape", () => {
    const shapes: Array<[string, string, Record<string, boolean> | undefined]> = [
      ["legacy intake id", "triage", undefined],
      ["no resolved flags yet (first paint)", "backlog", undefined],
      ["renamed intake lane", "ideas", { intake: true }],
      ["renamed hold lane", "backlog", { hold: true }],
      ["merged planning lane", "todo", { intake: true, hold: true }],
      ["mid-flight column NAMED triage", "triage", { intake: false, hold: false, countsTowardWip: true }],
    ];

    for (const [label, column, flags] of shapes) {
      const ids = buildTaskActionMenuModel({
        task: makeTask({ column: column as never }),
        t,
        currentColumnFlags: flags as never,
        onDelete: vi.fn(),
      } as never).actions.map((action: { id: string }) => action.id);
      expect(ids, label).not.toContain("plan");
      // Positive anchor: the menu is genuinely built for this shape, not empty.
      expect(ids, label).toContain("delete");
    }
  });

  it("exposes GitHub tracking enablement only for untracked tasks with a host callback", () => {
    const onEnableGithubTracking = vi.fn();
    const untracked = buildTaskActionMenuModel({
      task: makeTask({ githubTracking: undefined }),
      t,

      onEnableGithubTracking,
    });
    const disabled = buildTaskActionMenuModel({
      task: makeTask({ githubTracking: { enabled: false } as any }),
      t,

      onEnableGithubTracking,
    });
    const enabled = buildTaskActionMenuModel({
      task: makeTask({ githubTracking: { enabled: true } as any }),
      t,

      onEnableGithubTracking,
    });
    const linked = buildTaskActionMenuModel({
      task: makeTask({ githubTracking: { enabled: true, issue: { owner: "o", repo: "r", number: 1 } } as any }),
      t,

      onEnableGithubTracking,
    });
    const noCallback = buildTaskActionMenuModel({ task: makeTask(), t });

    expect(untracked.actions.find((action) => action.id === "enable-github-tracking")?.label).toBe("Enable GitHub tracking");
    expect(untracked.actions.map((action) => action.id)).toEqual(["enable-github-tracking", "delete"]);
    expect(disabled.actions.map((action) => action.id)).toContain("enable-github-tracking");
    expect(enabled.actions.map((action) => action.id)).not.toContain("enable-github-tracking");
    expect(linked.actions.map((action) => action.id)).not.toContain("enable-github-tracking");
    expect(noCallback.actions.map((action) => action.id)).not.toContain("enable-github-tracking");

    untracked.actions.find((action) => action.id === "enable-github-tracking")?.onSelect?.();
    expect(onEnableGithubTracking).toHaveBeenCalledTimes(1);
  });

  it("exposes wired pause, unpause, and paused-by-agent note with detail labels", () => {
    const onTogglePause = vi.fn();
    const active = buildTaskActionMenuModel({ task: makeTask(), t, onTogglePause });
    expect(active.actions.map((action) => action.id)).toEqual(["pause", "delete"]);
    expect(active.actions.find((action) => action.id === "pause")?.label).toBe("Pause");

    const paused = buildTaskActionMenuModel({
      task: makeTask({ paused: true, pausedByAgentId: "agent-1" } as Partial<Task>),
      t,
      onTogglePause,
    });
    expect(paused.actions.map((action) => [action.id, action.label, action.tone])).toContainEqual([
      "unpause",
      "Unpause",
      undefined,
    ]);
    expect(paused.actions.map((action) => [action.id, action.label, action.tone])).toContainEqual([
      "paused-by-agent",
      "Paused by agent",
      "note",
    ]);
  });

  it("does not expose move transitions in lifecycle action models", () => {
    for (const column of ["in-progress", "in-review"] as const) {
      const model = buildTaskActionMenuModel({ task: makeTask({ column }), t });
      expect(model).not.toHaveProperty("moveTransitions");
      expect(model.actions.map((action) => action.id)).not.toContainEqual(expect.stringMatching(/^move-/));
    }
  });

  /*
  FNXC:TaskContextMenu 2026-09-15-10:40:
  FN-417: merge completion is OPT-IN. Without `includeMergeCompletionAction` — the shape every task
  context menu host uses — an in-review card yields no review action at all; Task Detail opts in and
  gets the unchanged footer descriptor. The PR-flow verdicts are unaffected either way.

  FNXC:TaskContextMenu 2026-11-06-02:36:
  Upstream FN-9406 (3471d08566, "remove duplicate merge actions") replaced the manual-PR merged
  verdict — `{ id: "merge", label: "Finish & Close", onSelect }` — with a DISABLED
  `check-pr-status` note, because the engine now reconciles an externally merged PR itself, so a
  manual completion command would re-command a landed delivery. That is why the two merged-PR cases
  below assert an inert note that carries no `onSelect` rather than `undefined`: the intent this
  case owns — a task context menu never offers a merge command — is now enforced by the descriptor
  having no handler at all, which is stronger than an absent descriptor. RUFU-405 caught these two
  assertions still encoding the pre-FN-9406 shape after the upstream integration landed.
  */
  it("withholds merge completion unless the host opts in", () => {
    // Auto-merge lane: "Merge & Close" is withheld.
    expect(buildTaskActionMenuModel({
      task: makeTask({ column: "in-review" }),
      t,
      onMerge: vi.fn(),
    }).reviewAction).toBeUndefined();

    // Manual-PR lane with an already-merged PR: inert "Pull request merged" note, no merge command.
    const mergedWithoutOptIn = buildTaskActionMenuModel({
      task: makeTask({ column: "in-review", prInfo: { status: "merged" } as any }),
      t,
      mergeStrategy: "pull-request",
      autoMergeEnabled: false,
      onMerge: vi.fn(),
    }).reviewAction;
    expect(mergedWithoutOptIn).toMatchObject({ id: "check-pr-status", label: "Pull request merged", disabled: true });
    expect(mergedWithoutOptIn?.id).not.toBe("merge");
    expect(mergedWithoutOptIn?.onSelect).toBeUndefined();

    expect(buildTaskActionMenuModel({
      task: makeTask({ column: "in-review" }),
      t,
      includeMergeCompletionAction: true,
    }).reviewAction).toMatchObject({ id: "merge", label: "Merge & Close" });

    // Opting into merge completion does NOT resurrect a command for a PR git reports merged.
    const mergedWithOptIn = buildTaskActionMenuModel({
      task: makeTask({ column: "in-review", prInfo: { status: "merged" } as any }),
      t,
      includeMergeCompletionAction: true,
      mergeStrategy: "pull-request",
      autoMergeEnabled: false,
    }).reviewAction;
    expect(mergedWithOptIn).toMatchObject({ id: "check-pr-status", label: "Pull request merged", disabled: true });
    expect(mergedWithOptIn?.id).not.toBe("merge");
    expect(mergedWithOptIn?.onSelect).toBeUndefined();
  });

  it("mirrors in-review manual PR status actions without opting into merge completion", () => {
    const onMerge = vi.fn();
    const onStartPrReview = vi.fn();
    const startPrReviewAction = buildTaskActionMenuModel({
      task: makeTask({ column: "in-review" }),
      t,

      mergeStrategy: "pull-request",
      autoMergeEnabled: false,
      onMerge,
      onStartPrReview,
    }).reviewAction;
    expect(startPrReviewAction).toMatchObject({ id: "start-pr-review", label: "Start PR Review" });
    startPrReviewAction?.onSelect?.();
    expect(onStartPrReview).toHaveBeenCalledTimes(1);
    expect(onMerge).not.toHaveBeenCalled();

    expect(buildTaskActionMenuModel({
      task: makeTask({ column: "in-review", prInfo: { status: "open" } as any }),
      t,

      mergeStrategy: "pull-request",
      autoMergeEnabled: false,
      isCheckingPrStatus: true,
    }).reviewAction).toMatchObject({ id: "check-pr-status", label: "Check PR Status", disabled: true });

    expect(buildTaskActionMenuModel({
      task: makeTask({ column: "in-review", status: "merging-pr" as any }),
      t,

      prAutomationLabel: "Merging PR…",
    }).reviewAction).toMatchObject({ id: "pr-automation", label: "Merging PR…", disabled: true });
  });

  it("renders descriptors and delegates selection to injected host handlers", () => {
    const onDelete = vi.fn();
    const onActionSelect = vi.fn();
    render(
      <TaskContextMenu
        actions={[{ id: "delete", label: "Delete", tone: "danger", onSelect: onDelete }]}
        onActionSelect={onActionSelect}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(onActionSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "delete" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("keeps action markup unchanged when optional test and pressed metadata is absent", () => {
    render(<TaskContextMenu actions={[{ id: "plain", label: "Plain action" }]} />);

    const action = screen.getByRole("menuitem", { name: "Plain action" });
    expect(action).not.toHaveAttribute("data-testid");
    expect(action).not.toHaveAttribute("aria-pressed");
  });

  it("forwards test ids to action and note items without making notes selectable", () => {
    const onActionSelect = vi.fn();
    const onNoteSelect = vi.fn();
    render(
      <TaskContextMenu
        actions={[
          { id: "action", label: "Action", testId: "menu-action" },
          { id: "note", label: "Section heading", tone: "note", testId: "menu-note", onSelect: onNoteSelect },
        ]}
        onActionSelect={onActionSelect}
      />,
    );

    expect(screen.getByTestId("menu-action")).toHaveRole("menuitem", { name: "Action" });
    const note = screen.getByTestId("menu-note");
    expect(note).toHaveRole("note");
    fireEvent.click(note);
    expect(onActionSelect).not.toHaveBeenCalled();
    expect(onNoteSelect).not.toHaveBeenCalled();
  });

  it("renders aria-pressed only when an action descriptor defines pressed", () => {
    render(
      <TaskContextMenu
        actions={[
          { id: "on", label: "On", pressed: true },
          { id: "off", label: "Off", pressed: false },
          { id: "unset", label: "Unset" },
        ]}
      />,
    );

    expect(screen.getByRole("menuitem", { name: "On" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("menuitem", { name: "Off" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("menuitem", { name: "Unset" })).not.toHaveAttribute("aria-pressed");
  });

  it("selects enabled touch menu items on pointer release exactly once", () => {
    const onPause = vi.fn();
    const onActionSelect = vi.fn();
    render(
      <TaskContextMenu
        actions={[
          { id: "pause", label: "Pause", onSelect: onPause },
          { id: "disabled", label: "Disabled", disabled: true, onSelect: vi.fn() },
          { id: "note", label: "Paused by agent", tone: "note", disabled: true, onSelect: vi.fn() },
        ]}
        onActionSelect={onActionSelect}
      />,
    );

    fireEvent.pointerUp(screen.getByRole("menuitem", { name: "Pause" }), { pointerType: "touch", pointerId: 1 });

    expect(onActionSelect).toHaveBeenCalledTimes(1);
    expect(onActionSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "pause" }));
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("menuitem", { name: "Disabled" })).toBeDisabled();
    expect(screen.getByText("Paused by agent")).toHaveAttribute("role", "note");
  });

  it("focuses the first enabled action and supports arrow-key roving", () => {
    render(
      <TaskContextMenu
        actions={[
          { id: "disabled", label: "Disabled", disabled: true },
          { id: "pause", label: "Pause" },
          { id: "delete", label: "Delete", tone: "danger" },
        ]}
      />,
    );

    const pause = screen.getByRole("menuitem", { name: "Pause" });
    const del = screen.getByRole("menuitem", { name: "Delete" });
    expect(pause).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(del).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(pause).toHaveFocus();
  });

  it("renders generic submenus without coupling them to task movement", () => {
    const onSelect = vi.fn();
    render(<TaskContextMenu actions={[{ id: "more", label: "More", items: [{ id: "nested", label: "Nested", onSelect }] }]} />);
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "More" }), { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Nested" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("uses one navigable Alpha menu with a native homemade Alpha submenu", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<><><TaskContextMenu actions={[{ id: "pause", label: "Pause" }, { id: "delete", label: "Delete" }, { id: "more", label: "More", items: [{ id: "nested", label: "Nested", onSelect }] }]} /></></>);
    const pause = screen.getByRole("menuitem", { name: "Pause" });
    const del = screen.getByRole("menuitem", { name: "Delete" });
    pause.focus();
    await user.keyboard("{ArrowDown}");
    expect(del).toHaveFocus();
    const more = screen.getByRole("menuitem", { name: "More" });
    more.focus();
    await user.keyboard("{ArrowRight}");
    const nested = await screen.findByRole("menuitem", { name: "Nested" });
    expect(nested.closest('[data-ui="menu"]')?.querySelector('[data-ui="menu"]')).toBeNull();
    await user.click(nested);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

/*
FNXC:WorkflowResolvedColumns 2026-07-30-10:20 (PR #2626 review — greptile P2):
The intake-only vs intake+hold distinction, covered per workflow SHAPE rather than per column id.

`shouldShowActionsMenu` follows the generated action list, so a pure intake lane remains an
operator-recoverable planning stage rather than a hidden menu special case. Cover both trait and
legacy fallbacks so first paint never withdraws the shared actions.
*/
describe("shouldShowActionsMenu by workflow shape (not by column id)", () => {
  const model = (column: string, flags: Record<string, boolean>) =>
    buildTaskActionMenuModel({
      task: makeTask({ column: column as never }),
      t,
      currentColumnFlags: flags as never,
    }).shouldShowActionsMenu;

  it("SHOWS the menu on a Coding (Ideas) capture — intake with no hold, non-legacy id", () => {
    expect(model("ideas", { intake: true })).toBe(true);
  });

  it("SHOWS the menu on a merged Planning column — intake AND hold", () => {
    // Post-U11 the default Planning column carries both traits. Cards rest here waiting for
    // capacity and do have real actions, so suppressing would remove affordances that existed
    // when this was the separate `todo` lane.
    expect(model("todo", { intake: true, hold: true })).toBe(true);
  });

  it("SHOWS the menu on a hold-only lane, as the pre-merge `todo` column did", () => {
    expect(model("todo", { hold: true })).toBe(true);
  });

  it("SHOWS on a RENAMED pure-intake lane, proving no id is consulted", () => {
    expect(model("backlog", { intake: true })).toBe(true);
  });
});


/*
FNXC:ReviewLaneBypass 2026-09-03-13:15 (RUFU-179):
The bypass item renders from the server-derived `task.reviewBypass` capability — hydrated by the
same `deriveReviewBypassTarget` the store's `bypassFailedPreMergeReviewStep` applies to itself —
not from the deleted local failed-result predicate. This pins: both kinds label by kind; the
capability's ABSENCE hides the item even when a failed result still sits in the payload (the store's
paused/lane refusals now propagate to the menu); and the client lane-belt drops a stale capability
on a card that left the review lane.

The tone is asserted as actionable because `tone: "note"` is the NON-interactive style: it renders a
`<span role="note">` and `selectAction` short-circuits, which is how FN-7720's affordance shipped
dead. A model-level tone assertion plus the render-level click below are what keep it reachable.
*/
describe("bypass-review renders from the server capability, not a local predicate", () => {
  const failedTarget = { kind: "failed", workflowStepId: "code-review", workflowStepName: "Code Review" };
  const unrunTarget = { kind: "absent", workflowStepId: "plan-review", workflowStepName: "plan-review" };

  const bypassItem = (task: Task) =>
    buildTaskActionMenuModel({ task, t, onBypassReview: vi.fn() }).actions.find((a) => a.id === "bypass-review");

  it("labels the verdict rewrite with the failed copy and stays actionable", () => {
    expect(bypassItem(makeTask({ column: "in-review", reviewBypass: failedTarget }))).toMatchObject({
      label: "Bypass failed review",
      tone: "default",
    });
  });

  it("labels the unrun-gate approval with the unrun copy and stays actionable", () => {
    expect(bypassItem(makeTask({ column: "in-review", reviewBypass: unrunTarget }))).toMatchObject({
      label: "Bypass unrun review gate",
      tone: "default",
    });
  });

  /*
  FNXC:PostMergeGateOperatorWaiver 2026-11-14-02:10 (RUFU-599 Step 7, reproductions 1 and 2 / RUFU-474):
  The waiver offer widened in Steps 2-3 with a `phase` axis and the `verdictless-skipped` kind, and the menu's own
  two-way `kind === "absent"` test would have labelled BOTH new classes "Bypass failed review" - a failed PRE-merge
  row that does not exist on the card - while the merge door's remedy sentence named a post-merge gate. The label
  is now the shared resolver's, so the class is pinned per axis: the phase decides the sentence, and the kind only
  decides whether the gate never ran or ran without reporting.
  */
  it("labels a post-merge verdict-less carrier as a waiver, never as a failed pre-merge bypass", () => {
    const postMergeCarrier = {
      kind: "verdictless-skipped",
      workflowStepId: "post-merge-verification",
      workflowStepName: "Post-merge Verification",
      phase: "post-merge",
    };
    const item = bypassItem(makeTask({ column: "in-review", reviewBypass: postMergeCarrier }));
    expect(item).toMatchObject({ label: "Waive post-merge gate that never reported", tone: "default" });
    expect(item!.label).not.toMatch(/failed|pre-merge/);
  });

  it("labels a pre-merge verdict-less carrier as a waiver that names the missing verdict", () => {
    const preMergeCarrier = {
      kind: "verdictless-skipped",
      workflowStepId: "code-review",
      workflowStepName: "Code Review",
      phase: "pre-merge",
    };
    const item = bypassItem(makeTask({ column: "in-review", reviewBypass: preMergeCarrier }));
    expect(item!.label).toContain("without a verdict");
    expect(item!.label).not.toContain("failed");
  });

  /*
  FNXC:ReviewLaneBypass 2026-09-10-23:19 (RUFU-218):
  Render-level activation, pinned from an ENGINE-PARKED row. An earlier version of this note claimed
  the render covered "every host of this shared component (board card menu, list view, detail Actions
  menu, right dock)" — that claim was false as written and is the reason a reader could go looking for
  a board-card assertion: only the detail-host family passes `onBypassReview` at all
  (`TaskDetailModal`'s modal/floating `Actions` menu and `TaskDetailContent`'s embedded mobile/popup +
  right-dock host), so `TaskCard`, `ListView`, and `WorktreeGroup` never render this item — see the
  negative-surface case below. What THIS standalone render does pin is the interactive shape for
  whatever host wires the handler: a descriptor that carries onSelect but renders as a note span is
  the dead-affordance shape RUFU-179 exists to eliminate, so the click — not just the model — is pinned.

  WHY THE ROW CARRIES A PAUSE FLAG AT ALL (RUFU-218). No existing fixture paired a pause flag with the
  capability, so if someone re-added a client-side `task.paused` check to `buildTaskActionMenuModel`
  — the intuitive-looking "hide it while paused" edit that mirrors the old store bug — every test in
  this block would still pass, because no input was ever both paused and capable. These rows are the
  pin that the CLIENT adds no pause gate of its own: the pause gate belongs to the server's operator-hold
  predicate and its verdict arrives as the presence or absence of `task.reviewBypass`.
  */
  /* The shape the server actually ships for an engine park: `serializeTaskJson` drops a falsy
     `userPaused`, so the key is simply absent on the wire. */
  const ENGINE_PARK_ROW = { paused: true } as Partial<Task>;
  /* The same park plus the defensive nullish spellings a raw or stale payload could carry. The
     server authority decides; a `null` here must not be read as a hold by the menu. */
  const PARK_ROW_SHAPES: Array<{ name: string; pause: Record<string, unknown> }> = [
    { name: "paused with userPaused absent", pause: { paused: true } },
    { name: "paused with userPaused false", pause: { paused: true, userPaused: false } },
    { name: "paused with userPaused null", pause: { paused: true, userPaused: null } },
  ];

  for (const kind of [
    { target: unrunTarget, label: "Bypass unrun review gate" },
    { target: failedTarget, label: "Bypass failed review" },
  ] as const) {
    it(`activates the rendered "${kind.label}" item for an engine-parked card, at every host that wires the handler`, () => {
      const onBypassReview = vi.fn();
      const { actions } = buildTaskActionMenuModel({
        task: makeTask({ column: "in-review", reviewBypass: kind.target, ...ENGINE_PARK_ROW }),
        t,
        onBypassReview,
      });
      render(<TaskContextMenu actions={actions} />);

      fireEvent.click(screen.getByRole("menuitem", { name: kind.label }));

      expect(onBypassReview).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("note", { name: /Bypass/ })).not.toBeInTheDocument();
    });

    it(`keeps "${kind.label}" actionable on every engine-park row shape (no client-side pause gate)`, () => {
      for (const shape of PARK_ROW_SHAPES) {
        const item = bypassItem(
          makeTask({ column: "in-review", reviewBypass: kind.target, ...(shape.pause as Partial<Task>) }),
        );
        expect(item, `${kind.label} on ${shape.name}`).toMatchObject({ tone: "default" });
      }
    });
  }

  it("hides the item when the server withheld the capability, even with a failed result in the payload", () => {
    /*
    The flipped shape: the old `some(failed)` predicate would have rendered here even for a card the
    store refuses. The server answer is the only authority, so a payload with results but no
    capability means "the store would say no".
     */
    const task = makeTask({
      column: "in-review",
      workflowStepResults: [
        { workflowStepId: "code-review", workflowStepName: "Code Review", status: "failed", phase: "pre-merge" },
      ] as Task["workflowStepResults"],
    });
    expect(bypassItem(task)).toBeUndefined();
  });

  /*
  FNXC:ReviewLaneBypass 2026-09-10-23:19 (RUFU-218):
  THE WITHHELD MIRROR of the engine-park fire above, and the other half of "no client-side pause
  gate": an engine-parked card the server refused (operator hold, or a park whose gates are all
  approved) must render NOTHING — no id, no menuitem, and above all no `role="note"` substitute. A
  disabled/informational shell is how FN-7720's affordance first shipped dead, and a note explaining
  "this card is paused" would re-introduce exactly the misleading advice RUFU-218 removes: the card
  may be parked and STILL bypassable, which only the server's answer knows.
  */
  const failedResultRow = [
    { workflowStepId: "code-review", workflowStepName: "Code Review", status: "failed", phase: "pre-merge" },
  ] as Task["workflowStepResults"];
  const approvedResultRow = [
    { workflowStepId: "code-review", workflowStepName: "Code Review", status: "passed", verdict: "APPROVE", phase: "pre-merge" },
  ] as Task["workflowStepResults"];

  for (const withheld of [
    /* A hold refuses both the offer and the acceptance, so the server ships nothing even though a
       failed carrier is still sitting in the payload. */
    { name: "operator hold", pause: { paused: true, userPaused: true }, results: failedResultRow },
    /* A park whose required gates all answered has nothing bypassable — the refusal is the gate
       rule, not the pause, and the payload shows approved results rather than a failed carrier. */
    { name: "engine park with nothing bypassable", pause: { paused: true }, results: approvedResultRow },
  ] as const) {
    it(`renders no bypass affordance of any kind on a withheld capability (${withheld.name})`, () => {
      const onBypassReview = vi.fn();
      const { actions } = buildTaskActionMenuModel({
        task: makeTask({
          column: "in-review",
          workflowStepResults: withheld.results,
          ...(withheld.pause as Partial<Task>),
        }),
        t,
        onBypassReview,
      });

      expect(actions.map((a) => a.id)).not.toContain("bypass-review");

      render(<TaskContextMenu actions={actions} />);
      expect(screen.queryByRole("menuitem", { name: /Bypass/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("note", { name: /Bypass/ })).not.toBeInTheDocument();
    });
  }

  it("drops a stale capability on a card that left the review lane (render-time lane belt)", () => {
    expect(bypassItem(makeTask({ column: "in-progress", reviewBypass: failedTarget }))).toBeUndefined();
  });

  /*
  FNXC:ReviewLaneBypass 2026-09-03-15:11 (RUFU-179 code-review remediation):
  The belt must admit EVERY lane the store's `resolveReviewBypassLanes` admits —
  `mergeOrchestration ∪ mergeBlocker ∪ humanReview` (#2718). `isReviewColumnRole` answers only the
  latter two, so on a board whose review orchestration lives on a mergeOrchestration-only lane the
  store accepted the bypass while the menu stayed silent: the "API accepts, menu silent" half of the
  dead-affordance class RUFU-179 deletes. The WIP-lane sibling is the non-vacuous control — it proves
  the widened belt still suppresses a stale capability on a card that really left review, not that the
  gate stopped suppressing anything.
  */
  it("offers the capability on a mergeOrchestration-only review lane the store admits", () => {
    const item = buildTaskActionMenuModel({
      task: makeTask({ column: "merging", reviewBypass: unrunTarget }),
      t,
      currentColumnFlags: { mergeOrchestration: true },
      onBypassReview: vi.fn(),
    }).actions.find((a) => a.id === "bypass-review");
    expect(item).toMatchObject({ label: "Bypass unrun review gate", tone: "default" });
  });

  it("still drops a stale capability on a flagged WIP lane (belt is widened, not disabled)", () => {
    expect(
      buildTaskActionMenuModel({
        task: makeTask({ column: "building", reviewBypass: failedTarget }),
        t,
        currentColumnFlags: { countsTowardWip: true },
        onBypassReview: vi.fn(),
      }).actions.find((a) => a.id === "bypass-review"),
    ).toBeUndefined();
  });

  /*
  FNXC:ReviewLaneBypass 2026-09-10-23:19 (RUFU-218):
  NEGATIVE SURFACE, AND IT IS INTENTIONAL. `TaskCard`, `ListView`, and `WorktreeGroup` deliberately
  omit `onBypassReview`, so the item has never rendered in a board or list card menu — for ANY pause
  state — and a test asserting a board card's ⋯ menu carries it would assert an impossible shape. The
  engine-parked sibling row is added here because "the parked card shows nothing on the board" is the
  observation that tempts someone to wire a second escape-hatch surface; the canonical single host is
  the task-detail `Actions` menu. If that omission ever stops being deliberate, this case is the one
  that has to change on purpose.
  */
  it("renders nothing when the host did not wire a bypass handler, engine-parked or not", () => {
    for (const pause of [{}, { paused: true, userPaused: null }] as Array<Partial<Task>>) {
      const { actions } = buildTaskActionMenuModel({
        task: makeTask({ column: "in-review", reviewBypass: failedTarget, ...pause }),
        t,
      });
      expect(actions.map((a) => a.id)).not.toContain("bypass-review");
    }
  });
});

/*
FNXC:ReviewBypassDecline 2026-11-17-18:55 (RUFU-583, folded from RUFU-243):
A REFUSAL THAT SPEAKS, ON THE SHARED MENU SURFACE, WITHOUT BECOMING AN AFFORDANCE.

Six classes decline the operator waiver and every one of them used to reach the operator as a missing menu
item - including the one an operator can least infer, `workflow-ir-unreadable`, where the board could not read
its workflow and so could not name the gate a waiver would speak for. Three properties make the new sentence a
fact rather than a second bug:

1. TOTALITY - every class the server can name produces its own line here, so no class renders as a bare
   absence. The wording is pinned in `taskRetryCopy.bypass-decline.test.ts`; what is pinned here is that the
   menu shows a line at all, and where it puts it.
2. NOT AN AFFORDANCE - RUFU-179 measured that a `tone: "note"` descriptor renders a `<span role="note">` whose
   `onSelect` can never fire, and RUFU-599 recorded that an impossible item is DROPPED rather than greyed out.
   So the sentence is a container-owned paragraph: no descriptor, no button, no disabled or empty shell, and no
   click target a keyboard user can land on and get nothing from.
3. PARITY WITH THE OFFER - the line appears exactly where the waiver would have stood and nowhere else: not
   beside an offer, not on a host that never wires one (RUFU-218's negative surface), and not on a healthy
   card, which would turn a refusal-specific explanation into ambient copy on every menu on the board.

Both `role` shapes are asserted because one component backs both breakpoints: the desktop context menu renders
`role="menu"` while the list/mobile host renders the same descriptor list as `role="list"`. A sentence that
reached only one of them would repeat the desktop-only coverage that re-opened FN-5751.
*/
describe("a declined waiver names its reason on the shared menu surface (RUFU-583)", () => {
  const DECLINE_CLASSES = [
    "operator-task-hold",
    "not-in-review-lane",
    "no-refusing-gate",
    "post-merge-review-not-owed",
    "workspace-scope-withheld",
    "workflow-ir-unreadable",
  ] as const;
  const capability = { kind: "failed", workflowStepId: "code-review", workflowStepName: "Code Review" };
  const sentenceFor = (reason: string) =>
    resolveReviewBypassDeclineHint(t, { reason: reason as never })?.sentence ?? "";

  const modelFor = (overrides: Partial<Task> = {}) =>
    buildTaskActionMenuModel({
      task: makeTask({ column: "in-review", ...overrides }),
      t,
      onBypassReview: vi.fn(),
    });

  for (const reason of DECLINE_CLASSES) {
    it(`names "${reason}" as a line and never as an action`, () => {
      const model = modelFor({ reviewBypassDecline: { reason } });
      const sentence = sentenceFor(reason);
      expect(model.bypassDeclineHint, reason).toBe(sentence);
      // A refusal must not smuggle itself back in as a clickable row.
      expect(model.actions.map((action) => action.id)).not.toContain("bypass-review");
      expect(model.actions.map((action) => action.label)).not.toContain(sentence);
    });
  }

  for (const role of ["menu", "list"] as const) {
    it(`renders the sentence as a container-owned line and no dead shell (role="${role}", the ${role === "menu" ? "desktop" : "list/mobile"} shape)`, () => {
      const sentence = sentenceFor("workflow-ir-unreadable");
      const { actions } = modelFor({ reviewBypassDecline: { reason: "workflow-ir-unreadable" } });
      render(<TaskContextMenu actions={actions} role={role} declineHint={sentence} />);

      const hint = screen.getByTestId("task-bypass-review-decline-hint");
      expect(hint).toHaveTextContent(sentence);
      // A paragraph the container owns - never a button, never an item, never a note-shaped action.
      expect(hint.tagName).toBe("P");
      expect(screen.queryAllByRole("menuitem", { name: sentence })).toHaveLength(0);
      expect(screen.queryAllByRole("button", { name: sentence })).toHaveLength(0);
      // Every rendered item stays a real action: no empty or disabled shell appeared for the sentence.
      for (const item of screen.queryAllByRole("menuitem")) {
        expect(item).not.toBe(hint);
        expect(item.hasAttribute("disabled")).toBe(false);
        expect(item.getAttribute("aria-disabled")).not.toBe("true");
      }
    });
  }

  it("stays silent when the server declined for no recorded reason", () => {
    // The absence half: a healthy card carries no decline, so no menu on the board grows ambient copy.
    const model = modelFor();
    expect(model.bypassDeclineHint).toBeUndefined();
    render(<TaskContextMenu actions={model.actions} declineHint={model.bypassDeclineHint} />);
    expect(screen.queryByTestId("task-bypass-review-decline-hint")).not.toBeInTheDocument();
  });

  it("says nothing while it is offering, and nothing on a host that never wires the waiver", () => {
    // An offer and a refusal on one card is a contradiction, and the derived decline is simply absent.
    const offered = modelFor({ reviewBypass: capability });
    expect(offered.bypassDeclineHint).toBeUndefined();
    expect(offered.actions.map((action) => action.id)).toContain("bypass-review");

    // RUFU-218's negative surface, mirrored: TaskCard and ListView wire no handler, so they never offered the
    // waiver and must not start carrying a sentence about it.
    const noHandler = buildTaskActionMenuModel({
      task: makeTask({ column: "in-review", reviewBypassDecline: { reason: "no-refusing-gate" } }),
      t,
    });
    expect(noHandler.bypassDeclineHint).toBeUndefined();
  });
});

/*
FNXC:NodeTaskRouting 2026-12-13-21:47 (RUFU-1461):
Operator directive 2026-12-13 — context-menu node routing. The builder is a pure renderer: the
host owns eligibility and the registry read, so these tests pin the SHAPE contract only — one
"Route to <node>" entry per target, "Route back to main" only when the host declares a pin to
clear, and NOTHING routing-shaped when the host passes no routeTargets (no dead menu shells).
*/
describe("FNXC NodeTaskRouting entries", () => {
  it("pushes one Route entry per target plus Route back to main when the host declares a pin", () => {
    const ids = actionIds(makeTask({ column: "todo" }), {
      routeTargets: [
        { id: "n-wh", name: "wh-01" },
        { id: "n-rufu", name: "rufu" },
      ],
      onRouteToNode: vi.fn(),
      onRouteBackToMain: vi.fn(),
    });
    expect(ids).toContain("route-to-n-wh");
    expect(ids).toContain("route-to-n-rufu");
    expect(ids).toContain("route-back-to-main");
  });

  it("omits Route back to main when the host declares no current pin", () => {
    const ids = actionIds(makeTask({ column: "todo" }), {
      routeTargets: [{ id: "n-wh", name: "wh-01" }],
      onRouteToNode: vi.fn(),
    });
    expect(ids).toContain("route-to-n-wh");
    expect(ids).not.toContain("route-back-to-main");
  });

  it("renders nothing routing-shaped when the host passes no routeTargets", () => {
    const ids = actionIds(makeTask({ column: "todo" }), {});
    expect(ids.every((id) => !id.startsWith("route-"))).toBe(true);
  });

  it("interpolates the node name into the Route label", () => {
    const model = buildTaskActionMenuModel({
      task: makeTask({ column: "todo" }),
      t,
      routeTargets: [{ id: "n-wh", name: "wh-01" }],
      onRouteToNode: vi.fn(),
    });
    expect(model.actions.find((a) => a.id === "route-to-n-wh")?.label).toBe("Route to wh-01");
  });

  it("wires onSelect to the host callback with the target id", () => {
    const onRouteToNode = vi.fn();
    const model = buildTaskActionMenuModel({
      task: makeTask({ column: "todo" }),
      t,
      routeTargets: [{ id: "n-wh", name: "wh-01" }],
      onRouteToNode,
    });
    model.actions.find((a) => a.id === "route-to-n-wh")?.onSelect?.();
    expect(onRouteToNode).toHaveBeenCalledWith("n-wh");
  });
});

/*
FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
The operator's manual WIP-admission release item. The facts pinned here are the ones the card's
acceptance rests on: the item appears EXACTLY when the row carries a server release verdict with a
non-empty release target; it is pressable (never disabled, never a note) even when the verdict
reports promoteBlocked, because the server answers a refused press with the reason-specific
sentence; its label never matches FN-198's destination-choice guard; and pressing it calls the
host callback once — no destination picker, no confirmation dialog.
*/
describe("RUFU-999 release-from-hold descriptor", () => {
  const verdict = (overrides: Record<string, unknown> = {}) => ({
    promoteBlocked: false,
    unplannedForExecution: false,
    blockedOnApproval: false,
    reason: null,
    readyAtCapacityBoundary: false,
    evaluatedAt: "2026-12-14T10:00:00.000Z",
    ...overrides,
  });

  it("appears exactly when the row carries a server verdict with a release target", () => {
    const held = makeTask({ column: "todo" as Task["column"], releaseGate: verdict({ releaseTargetColumn: "in-progress" }) as never });
    const onReleaseFromHold = vi.fn();

    expect(actionIds(held, { onReleaseFromHold })).toContain("release-from-hold");
    // No verdict, no target, empty target: the item is absent, not disabled.
    expect(actionIds(makeTask({ column: "todo" as Task["column"] }), { onReleaseFromHold })).not.toContain("release-from-hold");
    expect(actionIds(makeTask({ column: "todo" as Task["column"], releaseGate: verdict() as never }), { onReleaseFromHold })).not.toContain("release-from-hold");
    expect(actionIds(makeTask({ column: "todo" as Task["column"], releaseGate: verdict({ releaseTargetColumn: "" }) as never }), { onReleaseFromHold })).not.toContain("release-from-hold");
  });

  it("stays enabled and pressable when the verdict reports promoteBlocked", () => {
    const blocked = makeTask({
      column: "todo" as Task["column"],
      releaseGate: verdict({ promoteBlocked: true, reason: "plan-review-pending", releaseTargetColumn: "in-progress" }) as never,
    });
    const onReleaseFromHold = vi.fn();
    const item = buildTaskActionMenuModel({ task: blocked, t, onReleaseFromHold }).actions.find((a) => a.id === "release-from-hold");

    expect(item).toBeDefined();
    expect(item?.disabled).toBeUndefined();
    expect(item?.tone).not.toBe("note");
    expect(item?.onSelect).toBeTypeOf("function");
  });

  it("never matches FN-198's destination-choice guard and never prints a column destination", () => {
    const noMoveLabels = /^(Move to|Back to|Done \(no merge\)|Move All to Todo)/;
    const held = makeTask({ column: "todo" as Task["column"], releaseGate: verdict({ releaseTargetColumn: "in-progress" }) as never });
    const item = buildTaskActionMenuModel({ task: held, t, onReleaseFromHold: vi.fn() }).actions.find((a) => a.id === "release-from-hold");

    expect(item).toBeDefined();
    expect(noMoveLabels.test(item!.label)).toBe(false);
    expect(item!.label).not.toContain("in-progress");
    expect(item!.testId).toMatch(/^task-release-/);
  });

  it("calls the host callback once per press and offers no destination choice", () => {
    const held = makeTask({ column: "todo" as Task["column"], releaseGate: verdict({ releaseTargetColumn: "in-progress" }) as never });
    const onReleaseFromHold = vi.fn();
    const model = buildTaskActionMenuModel({ task: held, t, onReleaseFromHold });
    const item = model.actions.find((a) => a.id === "release-from-hold");

    item?.onSelect?.();
    expect(onReleaseFromHold).toHaveBeenCalledTimes(1);
    expect(onReleaseFromHold).toHaveBeenCalledWith();
  });

  it("is absent when the host cannot reach the endpoint", () => {
    const held = makeTask({ column: "todo" as Task["column"], releaseGate: verdict({ releaseTargetColumn: "in-progress" }) as never });
    expect(actionIds(held, {})).not.toContain("release-from-hold");
  });
});
