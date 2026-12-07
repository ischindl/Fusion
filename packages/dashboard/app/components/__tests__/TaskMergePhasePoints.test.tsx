/*
FNXC:MergePhasePoints 2026-12-06-00:40 (RUFU-1341 third half):
The In Review lane's phase points, asserted as rendered behavior.

Every case drives the component from the SAME pure projection the route serves (`projectTaskMergeProgress`
over transcribed `run_audit_events` rows), never from a hand-typed payload literal — a fixture the
component could satisfy by luck would keep passing after the projection broke.

The clock is a prop, so ages are exact rather than "now-ish" and no test needs a timer.
*/
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RunAuditEvent } from "@fusion/core";
import { projectTaskMergeProgress } from "../../../src/merge/mergeProgress";
import { TaskMergePhasePoints } from "../TaskMergePhasePoints";
import { loadComponentCss } from "../../test/cssFixture";

const CLOCK_AT = "2026-12-05T14:47:00.000Z";

function row(
  mutationType: RunAuditEvent["mutationType"],
  timestamp: string,
  metadata: Record<string, unknown> = {},
  domain: RunAuditEvent["domain"] = "git",
): RunAuditEvent {
  return {
    id: `${mutationType}@${timestamp}`,
    mutationType,
    taskId: "RUFU-780",
    agentId: "merger",
    runId: "ai-merge-transcription",
    domain,
    target: "main",
    timestamp,
    metadata: { taskId: "RUFU-780", phase: "merge", ...metadata },
  } as RunAuditEvent;
}

/** RUFU-780's landed pass: 8 distinct phases, review's two verdict rows 47 minutes apart. */
const RUFU_780_ROWS: RunAuditEvent[] = [
  row("merge:ai-clean-room", "2026-12-05T10:30:33.000Z", { tipSha: "eddbfe5830ebc1c5d8c944b0eeb9f0c7b53d9fc1" }),
  row("merge:ai-deps-sync", "2026-12-05T10:33:25.000Z", { tipSha: "eddbfe5830ebc1c5d8c944b0eeb9f0c7b53d9fc1" }),
  row("merge:ai-tip-advance-rebuild", "2026-12-05T11:05:59.000Z", {
    reason: "tip-advanced",
    priorTipSha: "eddbfe5830ebc1c5d8c944b0eeb9f0c7b53d9fc1",
    liveTipSha: "5d2b636e68cde76f212e9f22c7af9e24e2fc2df0",
    rebuildCount: 1,
  }),
  row("merge:ai-worktree-cleanup", "2026-12-05T11:11:46.000Z", { phase: "git-remove" }),
  row("merge:ai-clean-room", "2026-12-05T11:12:37.000Z", { tipSha: "5d2b636e68cde76f212e9f22c7af9e24e2fc2df0" }),
  row("merge:ai-deps-sync", "2026-12-05T11:19:17.000Z", { tipSha: "5d2b636e68cde76f212e9f22c7af9e24e2fc2df0" }),
  row("merge:ai-review-verdict", "2026-12-05T12:28:05.000Z", { verdict: "approve", squashSha: "54be2cb4da7711b022d8bb8a724b6816cf761f8e" }),
  row("merge:ai-review-verdict", "2026-12-05T13:15:04.000Z", { verdict: "approve", squashSha: "54be2cb4da7711b022d8bb8a724b6816cf761f8e" }),
  row("merge:integration-ref-advance", "2026-12-05T13:42:02.000Z", { fromSha: "5d2b636e68", toSha: "54be2cb4da" }),
  row("merge:ai-local-sync", "2026-12-05T13:42:02.000Z", { outcome: "refreshed-worktree" }),
  row("merge:ai-landed", "2026-12-05T13:44:00.000Z", { landedSha: "54be2cb4da7711b022d8bb8a724b6816cf761f8e" }),
];

/**
 * An unlanded card standing in AI review 47 minutes after the clean room pinned `eddbfe5`, with one
 * earlier bounce recorded. This is the shape whose answer is "do not move main right now".
 */
const REVIEW_OPEN_ROWS: RunAuditEvent[] = [
  row("merge:ai-clean-room", "2026-12-05T13:30:00.000Z", { tipSha: "eddbfe5830ebc1c5d8c944b0eeb9f0c7b53d9fc1" }),
  row("merge:ai-deps-sync", "2026-12-05T13:33:00.000Z", { tipSha: "eddbfe5830ebc1c5d8c944b0eeb9f0c7b53d9fc1" }),
  row("merge:ai-review-verdict", "2026-12-05T14:00:00.000Z", { verdict: "approve", squashSha: "cand-on-eddbfe" }),
];

/**
 * RUFU-1104 as measured: five clean-room builds, three tip-advance rebuilds, and ELEVEN cleanup rows
 * written by four teardowns — because each teardown is three sub-steps (`pre-merge-prune` alone is one).
 */
const RUFU_1104_ROWS: RunAuditEvent[] = [
  row("merge:ai-clean-room", "2026-12-02T07:20:50.000Z", { tipSha: "061452aa08" }),
  row("merge:ai-deps-sync", "2026-12-02T07:23:06.000Z", { tipSha: "061452aa08" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T09:46:05.000Z", { phase: "pre-merge-prune" }),
  row("merge:ai-clean-room", "2026-12-02T09:46:47.000Z", { tipSha: "70f2e6895a" }),
  row("merge:ai-tip-advance-rebuild", "2026-12-02T10:01:43.000Z", { rebuildCount: 1, reason: "tip-advanced", priorTipSha: "70f2e6895a", liveTipSha: "9621c7fb64" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T10:02:16.000Z", { phase: "git-remove" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T10:02:16.000Z", { phase: "fs-rm" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T10:02:16.000Z", { phase: "git-prune" }),
  row("merge:ai-clean-room", "2026-12-02T10:02:32.000Z", { tipSha: "9621c7fb64" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T12:34:46.000Z", { phase: "pre-merge-prune" }),
  row("merge:ai-tip-advance-rebuild", "2026-12-02T12:39:50.000Z", { rebuildCount: 2, reason: "tip-advanced", priorTipSha: "9621c7fb64", liveTipSha: "47046468d7" }),
  row("merge:ai-clean-room", "2026-12-02T12:35:48.000Z", { tipSha: "47046468d7" }),
  row("merge:ai-review-verdict", "2026-12-02T13:12:30.000Z", { verdict: "approve", squashSha: "1111aaaa" }),
  row("merge:ai-tip-advance-rebuild", "2026-12-02T13:17:34.000Z", { rebuildCount: 3, reason: "tip-advanced", priorTipSha: "47046468d7", liveTipSha: "dcd86ca5e5" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T13:19:36.000Z", { phase: "git-remove" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T13:19:37.000Z", { phase: "fs-rm" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T13:19:38.000Z", { phase: "git-prune" }),
  row("merge:ai-clean-room", "2026-12-02T13:20:02.000Z", { tipSha: "dcd86ca5e5" }),
  row("merge:ai-review-verdict", "2026-12-02T14:06:29.000Z", { verdict: "approve", squashSha: "3333cccc" }),
  row("merge:integration-ref-advance", "2026-12-02T14:08:19.000Z", { fromSha: "2222bbbb", toSha: "3333cccc" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T14:08:55.000Z", { phase: "git-remove" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T14:08:55.000Z", { phase: "fs-rm" }),
  row("merge:ai-worktree-cleanup", "2026-12-02T14:08:55.000Z", { phase: "git-prune" }),
  row("merge:ai-landed", "2026-12-02T14:10:20.000Z", { landedSha: "3333cccc" }),
];

function renderProgress(rows: RunAuditEvent[], nowMs = Date.parse(CLOCK_AT)) {
  const progress = projectTaskMergeProgress(rows, { taskId: "RUFU-780" });
  return render(<TaskMergePhasePoints progress={progress} nowMs={nowMs} />);
}

function rows(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>(".merge-phase-row")];
}

function spanOf(container: HTMLElement, phaseId: string): string | undefined {
  return container.querySelector<HTMLElement>(`.merge-phase-row[data-phase-id="${phaseId}"] .merge-phase-span`)
    ?.textContent;
}

describe("merge phase points on the review-lane card", () => {
  it("counts the card's own pipeline and names one point per phase", () => {
    const { container } = renderProgress(RUFU_780_ROWS);
    const count = container.querySelector<HTMLElement>(".merge-phase-count");
    expect(count?.textContent).toBe("7/8");
    expect(count?.dataset.completed).toBe("7");
    expect(count?.dataset.pipeline).toBe("8");
    // Eight points, one per phase this merge wrote, in first-record order.
    expect(rows(container).map((node) => node.dataset.phaseId)).toEqual([
      "clean-room",
      "deps-sync",
      "tip-rebuild",
      "cleanup",
      "review",
      "ref-advance",
      "local-sync",
      "landed",
    ]);
    expect(rows(container).find((node) => node.dataset.state === "current")?.dataset.phaseId).toBe("landed");
  });

  it("prints a record span per finished phase and says so when a span is not visible", () => {
    const { container } = renderProgress(RUFU_780_ROWS);
    // `clean-room` wrote rows at 10:30:33 and 11:12:37 in this transcription: 42m 4s of records.
    expect(spanOf(container, "clean-room")).toBe("42m 4s");
    // The review phase's two verdict rows are 12:28:05 -> 13:15:04, and the shared formatter floors
    // minutes, so the operator's "47 minutes" of review renders as 46m 59s rather than being rounded up.
    expect(spanOf(container, "review")).toBe("46m 59s");
    // A single-row phase has no visible length: an em dash, never a 0 that reads as "instant".
    expect(spanOf(container, "landed")).toBe("—");
    // And the row count is never presented as a duration or as a repeat.
    expect(container.textContent).not.toMatch(/×/);
  });

  it("marks a repeated phase by its returns, not by how many rows it wrote", () => {
    const { container } = render(
      <TaskMergePhasePoints progress={projectTaskMergeProgress(RUFU_1104_ROWS, { taskId: "RUFU-1104" })} nowMs={Date.parse("2026-12-02T15:00:00.000Z")} />,
    );
    const cleanup = container.querySelector<HTMLElement>('.merge-phase-row[data-phase-id="cleanup"]');
    // Eleven cleanup rows, four teardowns, three rebuilds inside the window: the marker says 4.
    expect(cleanup?.dataset.repeatCount).toBe("3");
    expect(cleanup?.querySelector(".merge-phase-repeat")?.textContent).toBe("⟳4");
    expect(container.textContent).not.toContain("⟳11");
    // The row count stays available as rows, in the tooltip that explains the em dash.
    expect(cleanup?.querySelector(".merge-phase-span")?.getAttribute("title")).toContain("11 rows");
  });

  it("ages only the phase the card is standing in", () => {
    const { container } = renderProgress(REVIEW_OPEN_ROWS);
    const live = container.querySelector<HTMLElement>("[data-testid='merge-phase-live']");
    // Review opened 14:00 and the card is read at 14:47.
    expect(live?.textContent).toBe("47m 0s");
    expect(rows(container).filter((node) => node.querySelector(".merge-phase-live"))).toHaveLength(1);
  });

  it("shows the tip the review ran against and the live tip as two separate values", () => {
    const { container } = renderProgress(REVIEW_OPEN_ROWS);
    const shas = [...container.querySelectorAll<HTMLElement>(".merge-phase-sha")].map((node) => node.textContent);
    // The clean room recorded a tip; no rebuild row ever named a live one. Two readings, one of them absent.
    expect(shas).toEqual(["eddbfe5", "—"]);
    expect(container.querySelector(".merge-phase-tip-pair")?.textContent).not.toContain("no clean-room row");
  });

  it("names an unrecorded tip instead of guessing one", () => {
    // The old-pass shape from the spec's data-state list: a verdict row with no clean-room row behind it.
    const { container } = renderProgress([
      row("merge:ai-review-verdict", "2026-12-05T14:00:00.000Z", { verdict: "approve", squashSha: "cand-on-unknown" }),
    ]);
    const shas = [...container.querySelectorAll<HTMLElement>(".merge-phase-sha")].map((node) => node.textContent);
    expect(shas).toEqual(["—", "—"]);
    expect(container.querySelector(".merge-phase-tip-pair")?.textContent).toContain("no clean-room row recorded the tip");
  });

  /*
  FNXC:MergePhasePoints 2026-12-07-01:26 (RUFU-1341, found on RUFU-1380):
  RUFU-1380's real audit shape: ONE `merge:ai-clean-room` row, no verdict, no rebuild. The projection
  called that "no merge rows", the guard believed it, and a card standing in In Review rendered no phase
  points and no tip at all while its merge evidence sat unread. This case is the regression lock: the row
  count, the recorded tip, and the naming of the one value never recorded must all appear.
  */
  it("renders the phase points and the recorded tip for a pass that died in the clean room", () => {
    const { container } = renderProgress([
      row("merge:ai-clean-room", "2026-12-06T23:52:23.995Z", { tipSha: "14bb8f6946e6581df64f5bb76af744514fd03eca" }),
    ]);
    expect(container.querySelector(".merge-phase-tip-pair")?.getAttribute("data-tip-basis")).toBe("phase-rows-only");
    expect(rows(container)).toHaveLength(1);
    expect(container.querySelector<HTMLElement>("[data-testid='merge-phase-reviewed-tip']")?.textContent).toBe("14bb8f6");
    // The clean-room side WAS recorded, so it is not named as missing; the live-tip side never was.
    expect(container.querySelector("[data-testid='merge-phase-tip-unknown']")).toBeNull();
    expect(container.querySelector("[data-testid='merge-phase-live-tip-unknown']")).toBeTruthy();
  });

  it("states the sensitivity as a loss with a number only when a window is provable", () => {
    const { container } = renderProgress(REVIEW_OPEN_ROWS);
    const line = container.querySelector<HTMLElement>("[data-testid='merge-phase-sensitivity']");
    expect(line?.dataset.sensitivity).toBe("exposed");
    expect(line?.textContent).toContain("47m 0s");
    expect(line?.textContent).toContain("AI review");
    expect(line?.textContent).toContain("~0.8 moves");
    // The cadence the number came from is stated, so it is never an unsourced figure.
    expect(line?.getAttribute("title")).toContain("56m");
  });

  it("prints no sensitivity number and says why when nothing of yours is in flight", () => {
    const { container } = renderProgress(RUFU_780_ROWS);
    const line = container.querySelector<HTMLElement>("[data-testid='merge-phase-sensitivity']");
    expect(line?.dataset.sensitivity).toBe("settled");
    expect(line?.textContent).toBe("Landed — a later move can no longer discard this review");
    expect(line?.textContent).not.toMatch(/\d+m \d+s/);

    // A card standing in the rebuild itself also has nothing in flight, and must not look "safe".
    const rebuilding = renderProgress([
      row("merge:ai-clean-room", "2026-12-05T13:30:00.000Z", { tipSha: "eddbfe5830" }),
      row("merge:ai-review-verdict", "2026-12-05T14:00:00.000Z", { verdict: "approve", squashSha: "cand" }),
      row("merge:ai-tip-advance-rebuild", "2026-12-05T14:30:00.000Z", { rebuildCount: 1, reason: "tip-advanced", priorTipSha: "eddbfe5830", liveTipSha: "ffee1122" }),
    ]);
    const rebuildLine = rebuilding.container.querySelector<HTMLElement>("[data-testid='merge-phase-sensitivity']");
    expect(rebuildLine?.dataset.sensitivity).toBe("not-measurable");
    expect(rebuildLine?.textContent).toBe("No merge work in flight to lose");
  });

  it("collapses the points without losing the count or the sensitivity line", async () => {
    const { container } = renderProgress(RUFU_780_ROWS);
    const toggle = container.querySelector<HTMLButtonElement>(".merge-phase-toggle");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(toggle!);
    expect(rows(container)).toHaveLength(0);
    expect(container.querySelector(".merge-phase-tip-pair")).toBeNull();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".merge-phase-count")?.textContent).toBe("7/8");
    expect(container.querySelector("[data-testid='merge-phase-sensitivity']")).toBeTruthy();
  });

  it("keeps the same list nodes when the clock advances, so a tick never remounts the points", () => {
    const progress = projectTaskMergeProgress(REVIEW_OPEN_ROWS, { taskId: "RUFU-780" });
    const first = render(<TaskMergePhasePoints progress={progress} nowMs={Date.parse("2026-12-05T14:47:00.000Z")} />);
    const before = first.container.querySelectorAll(".merge-phase-row");
    const firstItem = before[2];
    const liveBefore = first.container.querySelector("[data-testid='merge-phase-live']")?.textContent;
    first.rerender(<TaskMergePhasePoints progress={progress} nowMs={Date.parse("2026-12-05T14:52:00.000Z")} />);
    const after = first.container.querySelectorAll(".merge-phase-row");
    expect(after[2]).toBe(firstItem);
    expect(first.container.querySelector("[data-testid='merge-phase-live']")?.textContent).not.toBe(liveBefore);
    expect(first.container.querySelector("[data-testid='merge-phase-live']")?.textContent).toBe("52m 0s");
  });
});

describe("a card with no merge rows renders nothing", () => {
  it("renders no element at all, so no empty shell, click target or label can dangle", () => {
    const { container } = renderProgress([]);
    expect(container.firstChild).toBeNull();
    // The strongest form of the check: nothing in the subtree can be a shell, a target or a label.
    expect(container.querySelectorAll("button, [aria-label], [aria-expanded], [title], li, code").length).toBe(0);
  });

  it("renders nothing for a card whose merge rows could not be read", () => {
    // `MergeProgressPanel` owns the "cannot read" sentence; a second frame here would be a second
    // opinion about the same store failure.
    const progress = {
      ...projectTaskMergeProgress(RUFU_780_ROWS, { taskId: "RUFU-780" }),
      availability: "audit-store-unavailable" as const,
    };
    const { container } = render(<TaskMergePhasePoints progress={progress} nowMs={Date.parse(CLOCK_AT)} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing when nothing has been read for the card", () => {
    const { container } = render(<TaskMergePhasePoints progress={null} nowMs={Date.parse(CLOCK_AT)} />);
    expect(container.firstChild).toBeNull();
  });
});

describe("the phase-points stylesheet", () => {
  it("carries no breakpoint-dependent hiding and no literal color or pixel value", () => {
    /*
    Structural, not prose: the emptiness rule must be a render-time decision, because a card that hid
    its phases behind `@media` would still be an empty shell on the other viewport. The token rule is
    the repo's own styling contract, checked the same way the other component stylesheets are checked.
    */
    const css = loadComponentCss("TaskMergePhasePoints.css").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/@media/);
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/rgba?\(/);
    expect(css).not.toMatch(/:\s*\d+px/);
  });

  it("renders no text node that is not a labelled field, so source prose cannot reach the board", () => {
    /*
    FNXC:MergeProgressUI 2026-12-06-17:58 (RUFU-1341 follow-up):
    A block comment written in JSX CHILD position is legal TSX and React renders it as visible text. That put
    a five-line JSDoc sentence about record spans onto every phase row of every merging card (measured on
    RUFU-215, six rows), while lint, typecheck, build and this file's own assertions stayed green — they read
    data attributes and element counts, and never looked at what a row says out loud.
    So the invariant is structural and general: a phase row's children are elements, or whitespace. Any future
    bare comment, stray string, or forgotten `{expression}` in this component's JSX is caught here regardless
    of which phase it lands in, and the assertion is over every row, not over the one that broke.
    */
    const { container } = renderProgress(RUFU_780_ROWS);
    const phaseRows = rows(container);
    expect(phaseRows.length).toBeGreaterThan(1);

    const strayText = phaseRows.flatMap((li) =>
      [...li.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "")
        .map((node) => (node.textContent ?? "").trim()),
    );
    expect(strayText).toEqual([]);

    // Defence in depth for the same class one level out: no comment marker or prose leaks anywhere in the panel.
    expect(container.textContent).not.toContain("*/");
    expect(container.textContent).not.toMatch(/worked for/);
  });
});
