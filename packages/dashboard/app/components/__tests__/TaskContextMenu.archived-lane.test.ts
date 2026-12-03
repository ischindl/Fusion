import { describe, expect, it, vi } from "vitest";
import type { Task } from "@fusion/core";
import { buildTaskActionMenuModel, type TaskContextMenuColumnFlags } from "../TaskContextMenu";

/*
FNXC:ForkedProductLine 2026-12-02-07:19 (RUFU-564):
The archived lane's affordance rule, asserted on the SHARED action model rather than on one component,
because the same model feeds the Board card menu, the List row menu, and Task Detail on both breakpoints
— one truth table, three hosts. The invariant has two halves and both are operator-visible:

  1. An archived card is INERT. Archiving hides the card from every live read, releases its checkout,
     and ends its session, so Retry, Reset, Pause and the delivery lock would all be offered against a
     card the store treats as filed. Before the archived lane existed on this line, `isMutableLiveColumn`
     only had to distinguish `complete`; a lane that is terminal-but-not-complete is the new shape, and
     without the archived arm every live-work action reappears there.
  2. The lane still has ONE door. Un-archive is present when the host can serve it and ABSENT (never
     disabled, never a note) when it cannot — the dead-affordance class RUFU-179 measured.

Both halves are keyed on the resolved `archived` TRAIT, with the legacy `archived` id used only when no
flags arrive, so a renamed board and the first-paint window agree with the store's own lane set.
*/

const t = ((key: string, fallback: string, vars?: Record<string, string>) => {
  if (!vars) return fallback;
  return fallback.replace(/{{(\w+)}}/g, (_, name: string) => vars[name] ?? "");
}) as any;

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-1",
    title: "Archive menu task",
    column: "in-progress",
    steps: [],
    dependencies: [],
    description: "",
    ...overrides,
  } as Task;
}

function actionIds(
  task: Task,
  flags?: TaskContextMenuColumnFlags,
  handlers: Partial<Parameters<typeof buildTaskActionMenuModel>[0]> = {},
): string[] {
  return buildTaskActionMenuModel({
    task,
    t,
    ...(flags ? { currentColumnFlags: flags } : {}),
    hasRetryHandler: true,
    hasResetHandler: true,
    onToggleMergeApproval: vi.fn(),
    onArchive: vi.fn(),
    onUnarchive: vi.fn(),
    ...handlers,
  }).actions.map((action) => action.id);
}

const ARCHIVED_FLAGS = { archived: true } satisfies TaskContextMenuColumnFlags;
const LIVE_FLAGS = { countsTowardWip: true } satisfies TaskContextMenuColumnFlags;
const LIVE_WORK_IDS = ["retry", "reset", "pause", "toggle-merge-approval"];

describe("archived lane action model", () => {
  it("offers Un-archive and no live-work mutation on an archived card (trait path)", () => {
    const ids = actionIds(makeTask({ column: "history" }), ARCHIVED_FLAGS);

    expect(ids).toContain("unarchive");
    for (const liveWork of LIVE_WORK_IDS) {
      expect(ids).not.toContain(liveWork);
    }
  });

  it("is equally inert when no column flags have resolved yet (degraded id path)", () => {
    const ids = actionIds(makeTask({ column: "archived" }));

    expect(ids).toContain("unarchive");
    for (const liveWork of LIVE_WORK_IDS) {
      expect(ids).not.toContain(liveWork);
    }
  });

  it("names the archived lane by trait, so a renamed board is not silently live again", () => {
    // A lane called "done" that carries the archived trait is archived, not mutable.
    expect(actionIds(makeTask({ column: "done" }), ARCHIVED_FLAGS)).toContain("unarchive");
    // And a lane merely named "archived" that declares live traits is not inert.
    const ids = actionIds(makeTask({ column: "archived" }), { archived: false, ...LIVE_FLAGS });
    expect(ids).not.toContain("unarchive");
    expect(ids).toContain("retry");
  });

  it("offers Archive on a delivered card only when the host wires it", () => {
    expect(actionIds(makeTask({ column: "done" }, { complete: true }))).toContain("archive");
    expect(
      actionIds(makeTask({ column: "done" }, { complete: true }), { onArchive: undefined }),
    ).not.toContain("archive");
  });

  it("does not offer Archive on a card that may still be executing", () => {
    // `archiveTaskBackendImpl` runs a live-execution guard, so this offer would be a refusal.
    expect(actionIds(makeTask({ column: "in-progress" }), LIVE_FLAGS)).not.toContain("archive");
  });

  it("never offers both Archive and Un-archive on the same card", () => {
    const archived = actionIds(makeTask({ column: "history" }), ARCHIVED_FLAGS);
    const delivered = actionIds(makeTask({ column: "done" }), { complete: true });

    expect(archived).toContain("unarchive");
    expect(archived).not.toContain("archive");
    expect(delivered).toContain("archive");
    expect(delivered).not.toContain("unarchive");
  });

  it("leaves an archived card with Delete alone rather than a dead Un-archive row", () => {
    const ids = actionIds(makeTask({ column: "history" }), ARCHIVED_FLAGS, { onUnarchive: undefined });

    expect(ids).not.toContain("unarchive");
    expect(ids).toContain("delete");
  });
});
