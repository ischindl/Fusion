/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
Symptom verification for RUFU-1341. The reported symptom was observational — a card in the review lane
with `merge:ai-clean-room`, `merge:ai-review-verdict` and TWO `merge:ai-tip-advance-rebuild` rows
(RUFU-1104: rebuild 2 at 12:39, rebuild 3 at 13:18) rendered nothing from which a human could tell the
phase, its age, the tip the review ran against, or that in-flight work had been thrown away twice.

So every case here drives the panel from the SAME pure projection the route serves, over that exact row
family — not from a hand-typed `TaskMergeProgress` literal. A fixture the panel could only satisfy by
luck would keep passing after the projection itself broke; these cannot.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { RunAuditEvent } from "@fusion/core";
import { projectTaskMergeProgress } from "../../../src/merge/mergeProgress.js";
import { MergeProgressPanel } from "../MergeProgressPanel";
import { unavailableMergeProgress } from "../../hooks/mergeProgressStore.js";

/** The frozen wall clock every case renders against, so ages are exact rather than "now-ish". */
const CLOCK_AT = "2026-12-04T13:30:00.000Z";

/** `queryRunAuditEvents` answers `ORDER BY timestamp DESC`, so fixtures are authored newest-first. */
function row(
  overrides: Partial<RunAuditEvent> & { mutationType: RunAuditEvent["mutationType"]; timestamp: string },
): RunAuditEvent {
  return {
    id: `row-${Math.random().toString(36).slice(2)}`,
    taskId: "RUFU-1104",
    agentId: "merger",
    runId: "merge-RUFU-1104",
    domain: "git",
    target: "main",
    metadata: {},
    ...overrides,
  };
}

/**
 * RUFU-1104 as measured: approved 12:30, tip moved 12:39 (rebuild 2), approved again 12:50, tip moved
 * again 13:18 (rebuild 3). Nothing newer than 13:18, so the card stands in a merge phase against a tip
 * it never ran against — and has been there for 12 minutes.
 */
const MID_MERGE_ROWS: RunAuditEvent[] = [
  row({
    mutationType: "merge:ai-tip-advance-rebuild",
    timestamp: "2026-12-04T13:18:00.000Z",
    metadata: { taskId: "RUFU-1104", priorTipSha: "1111aaaa", liveTipSha: "2222bbbb", rebuildCount: 3, reason: "tip-advanced", outcome: "episode-carried" },
  }),
  row({
    mutationType: "merge:ai-review-verdict",
    timestamp: "2026-12-04T12:50:00.000Z",
    metadata: { taskId: "RUFU-1104", verdict: "APPROVE", squashSha: "candidate-on-1111aaaa" },
  }),
  row({
    mutationType: "merge:ai-tip-advance-rebuild",
    timestamp: "2026-12-04T12:39:00.000Z",
    metadata: { taskId: "RUFU-1104", priorTipSha: "9999cccc", liveTipSha: "1111aaaa", rebuildCount: 2, reason: "tip-advanced", outcome: "episode-carried" },
  }),
  row({
    mutationType: "merge:ai-review-verdict",
    timestamp: "2026-12-04T12:30:00.000Z",
    metadata: { taskId: "RUFU-1104", verdict: "APPROVE", squashSha: "candidate-on-9999cccc" },
  }),
  row({ mutationType: "merge:ai-local-sync", timestamp: "2026-12-04T12:20:00.000Z", metadata: { taskId: "RUFU-1104", outcome: "synced" } }),
  row({ mutationType: "merge:ai-deps-sync", timestamp: "2026-12-04T12:15:00.000Z", metadata: { taskId: "RUFU-1104", outcome: "installed" } }),
  row({ mutationType: "merge:ai-clean-room", timestamp: "2026-12-04T12:10:00.000Z", metadata: { taskId: "RUFU-1104", tipSha: "9999cccc", mergeRoot: "/tmp/x" } }),
  row({
    mutationType: "mergeQueue:enqueue",
    timestamp: "2026-12-04T12:00:00.000Z",
    domain: "database",
    metadata: { taskId: "RUFU-1104", enqueuedAt: "2026-12-04T12:00:00.000Z" },
  }),
];

/** The same card after it landed: the phases that follow review, in landing order. */
const LANDED_ROWS: RunAuditEvent[] = [
  row({ mutationType: "merge:ai-worktree-cleanup", timestamp: "2026-12-04T13:30:00.000Z", metadata: { taskId: "RUFU-1104", phase: "fs-rm", success: true } }),
  row({ mutationType: "merge:ai-landed", timestamp: "2026-12-04T13:25:00.000Z", metadata: { taskId: "RUFU-1104", landedSha: "cafe1234abcd", empty: false } }),
  row({ mutationType: "merge:integration-ref-advance", timestamp: "2026-12-04T13:20:00.000Z", metadata: { taskId: "RUFU-1104", integrationBranch: "main", toSha: "deadbeef1111" } }),
  ...MID_MERGE_ROWS,
];

function phaseOrder(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>(".merge-progress-phase")].map((node) => node.dataset.phaseId ?? "");
}

function phaseDuration(container: HTMLElement, phaseId: string): string | undefined {
  return container.querySelector<HTMLElement>(`.merge-progress-phase[data-phase-id="${phaseId}"] .merge-progress-phase-duration`)
    ?.textContent;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(CLOCK_AT));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("MergeProgressPanel", () => {
  it("renders every recorded phase in order, each with its own frozen span", () => {
    const { container } = render(
      <MergeProgressPanel progress={projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104" })} />,
    );

    expect(phaseOrder(container)).toEqual([
      "queued",
      "clean-room",
      "deps-sync",
      "local-sync",
      "review",
      "tip-rebuild",
    ]);
    // Each closed phase's span is the gap to the phase that actually followed it.
    expect(phaseDuration(container, "queued")).toBe("10m 0s");
    expect(phaseDuration(container, "clean-room")).toBe("5m 0s");
    expect(phaseDuration(container, "deps-sync")).toBe("5m 0s");
    expect(phaseDuration(container, "local-sync")).toBe("10m 0s");
    // Both verdicts are ONE review phase, counted rather than rendered twice.
    expect(container.querySelector('.merge-progress-phase[data-phase-id="review"] .merge-progress-phase-count')?.textContent?.trim())
      .toBe("×2");
  });

  it("ages the open phase against the shared live clock instead of freezing a number", () => {
    const { container } = render(
      <MergeProgressPanel progress={projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104" })} />,
    );

    expect(container.querySelector('.merge-progress-phase[data-phase-id="review"]')).toHaveAttribute("data-running", "true");
    // A phase ages from its EARLIEST row, so `review` is 12:30 -> 13:30 and `tip-rebuild` spans both
    // of its rows (12:39, 13:18) from 12:39 -> 13:30. The individual rebuild times are the loss
    // list's job; the phase span is this row's.
    expect(phaseDuration(container, "review")).toBe("60m 0s");
    expect(phaseDuration(container, "tip-rebuild")).toBe("51m 0s");

    // The page-wide ticker's cadence; the panel owns no interval of its own.
    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(phaseDuration(container, "review")).toBe("60m 30s");
    expect(phaseDuration(container, "tip-rebuild")).toBe("51m 30s");
    // A finished phase must never drift backwards or start growing.
    expect(phaseDuration(container, "queued")).toBe("10m 0s");
  });

  it("shows both tip values and names the drift when the review ran against a moved tip", () => {
    const { container } = render(
      <MergeProgressPanel progress={projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104" })} />,
    );

    const tip = container.querySelector<HTMLElement>(".merge-progress-tip");
    const shas = [...(tip?.querySelectorAll<HTMLElement>(".merge-progress-sha") ?? [])].map((node) => node.textContent);
    // Two separate displayed values, in the order the operator reads them.
    expect(shas).toEqual(["9999ccc", "2222bbb"]);
    expect(screen.getByText("Review ran against")).toBeTruthy();
    expect(screen.getByText("Current tip")).toBeTruthy();

    expect(tip).toHaveAttribute("data-tip-drifted", "true");
    expect(screen.getByTestId("merge-progress-tip-drift").textContent)
      .toBe("The tip moved after the review ran — this approval is against a different tip.");
  });

  it("renders a tip rebuild as discarded work with a count and one timed row per loss", () => {
    const { container } = render(
      <MergeProgressPanel progress={projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104" })} />,
    );

    expect(screen.getByTestId("merge-progress-rebuilds").textContent)
      .toContain("Review discarded ×2");
    const losses = [...container.querySelectorAll<HTMLElement>(".merge-progress-loss")];
    expect(losses).toHaveLength(2);
    // Each loss names the tip it threw away and the tip it had to rebuild onto.
    expect(losses[0]?.querySelector(".merge-progress-loss-tip")?.textContent).toBe("9999ccc → 1111aaa");
    expect(losses[1]?.querySelector(".merge-progress-loss-tip")?.textContent).toBe("1111aaa → 2222bbb");
    // RUFU-1104's two distinct times: asserted as two different clock strings rather than one literal,
    // because the localised time format belongs to the runtime and the 39/18-minute gap does not.
    const times = losses.map((loss) => loss.querySelector(".merge-progress-loss-text")?.textContent?.match(/\d{1,2}:\d{2}/)?.[0]);
    expect(times[0]).toMatch(/\d{1,2}:\d{2}/);
    expect(times[1]).toMatch(/\d{1,2}:\d{2}/);
    expect(times[0]).not.toBe(times[1]);
  });

  it("lists a review invalidation as an aged-out approval, not as another phase", () => {
    const projected = projectTaskMergeProgress(
      [
        ...MID_MERGE_ROWS,
        row({
          mutationType: "task:merge-stale-content-review-rerouted",
          timestamp: "2026-12-04T13:00:00.000Z",
          domain: "database",
          metadata: { taskId: "RUFU-1104", reason: "stale-content", workflowStepId: "code-review" },
        }),
      ],
      { taskId: "RUFU-1104" },
    );

    const { container } = render(<MergeProgressPanel progress={projected} />);

    expect(screen.getByTestId("merge-progress-invalidations").textContent)
      .toContain("Approval aged out against newer content");
    expect(container.querySelector(".merge-progress-invalidation-gate")?.textContent).toBe("code-review");
    // The invalidation is its own category: it must not have become a phase row.
    expect(phaseOrder(container)).toEqual(["queued", "clean-room", "deps-sync", "local-sync", "review", "tip-rebuild"]);
  });

  it("says drift is unmeasured rather than denying it when no verdict row exists", () => {
    const projected = projectTaskMergeProgress([
      row({ mutationType: "merge:ai-clean-room", timestamp: "2026-12-04T10:00:00.000Z", metadata: { tipSha: "ran-against-me" } }),
      row({ mutationType: "merge:ai-tip-advance-rebuild", timestamp: "2026-12-04T10:30:00.000Z", metadata: { priorTipSha: "ran-against-me", liveTipSha: "live-tip-now", rebuildCount: 1 } }),
    ], { taskId: "RUFU-1104" });
    expect(projected.tip.basis).toBe("no-verdict-row");

    const { container } = render(<MergeProgressPanel progress={projected} />);

    expect(screen.getByText("No review verdict recorded yet, so tip drift is not measured.")).toBeTruthy();
    expect(container.querySelector(".merge-progress-tip")?.hasAttribute("data-tip-drifted")).toBe(false);
    expect(screen.queryByTestId("merge-progress-tip-drift")).toBeNull();
  });

  it("admits the window may be trimmed instead of presenting a cut record as complete", () => {
    const projected = projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104", phaseRowsTruncated: true });
    expect(projected.windowBasis).toBe("row-limit");

    render(<MergeProgressPanel progress={projected} />);

    expect(screen.getByText(/start of this merge may be trimmed/)).toBeTruthy();
  });

  it("reports an unreadable audit store as unreadable, never as no activity", () => {
    const { container } = render(<MergeProgressPanel progress={unavailableMergeProgress("RUFU-1104")} />);

    expect(screen.getByRole("status").textContent)
      .toBe("Merge activity cannot be read right now — this is not a report that nothing is happening.");
    expect(container.querySelector(".merge-progress-phases")).toBeNull();
    expect(container.textContent).not.toMatch(/no merge activity/i);
  });

  it("renders no frame at all for a card that has never been merged", () => {
    const { container } = render(
      <MergeProgressPanel progress={projectTaskMergeProgress([], { taskId: "RUFU-9999" })} />,
    );

    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("merge-progress-panel")).toBeNull();
  });

  it("leaves the landed record to MergeDetails instead of repeating it", () => {
    const projected = projectTaskMergeProgress(LANDED_ROWS, { taskId: "RUFU-1104" });
    expect(projected.landed?.landedSha).toBe("cafe1234abcd");

    const { container } = render(<MergeProgressPanel progress={projected} />);

    // The panel may show the `landed` phase; it must not re-render the landing facts `MergeDetails` owns.
    expect(phaseOrder(container)).toContain("landed");
    expect(container.textContent).not.toContain("cafe1234");
    expect(container.textContent).not.toContain("deadbeef");
  });
});
