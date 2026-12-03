/*
FNXC:TaskReveal 2026-12-03-20:04:
RUFU-1233 — the reveal's name-matching and its within-scroller movement, asserted as an invariant rather
than as one reproduction: EVERY way a query can relate to an id must land on the documented side, because
the failure mode of a wrong match is a highlight on the wrong card — the operator trusts the wash and
reads the wrong lane.

- exact and whole only: case-insensitive (ids render upper-case, operators type lower-case), trimmed;
- a prefix, a bare number that could be several cards, an empty field, a title fragment: no match at all,
  which is what keeps today's AI lane in charge of anything that is not an id;
- the movement helper moves the LANE and never an ancestor, which is the whole reason it is not
  `scrollIntoView` (`scrollFocusedControlWithin.ts` documents that bug).
*/
import { describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";
import {
  findExactTaskIdMatch,
  findRenderedTaskElement,
  isExactTaskIdMatch,
  scrollElementWithinScroller,
  countTaskRevealLanesForColumn,
  findTaskRevealLanes,
  taskRevealLaneSelector,
  taskRevealWorkflowId,
  waitForValue,
} from "../taskReveal";

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Title ${id}`,
    column: "todo",
    description: "",
    dependencies: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as Task;
}

describe("exact task-id matching", () => {
  it("matches the whole id whatever case the operator typed", () => {
    expect(isExactTaskIdMatch("rufu-1233", task("RUFU-1233"))).toBe(true);
    expect(isExactTaskIdMatch("  RUFU-1233  ", task("RUFU-1233"))).toBe(true);
  });

  it("refuses everything that is not the whole id, so the AI lane keeps it", () => {
    const cards = [task("RUFU-1233"), task("RUFU-1234")];
    // A numeric prefix is ambiguous by construction: it names no card.
    expect(findExactTaskIdMatch("1233", cards)).toBeNull();
    // A prefix of the id is not the id.
    expect(findExactTaskIdMatch("RUFU-123", cards)).toBeNull();
    // Title text stays a search, not a locate.
    expect(findExactTaskIdMatch("Title RUFU-1233", cards)).toBeNull();
    // An id with trailing punctuation typed by habit is still an exact id.
    expect(findExactTaskIdMatch("rufu-1233.", cards)).toBeNull();
    expect(findExactTaskIdMatch("", cards)).toBeNull();
    expect(findExactTaskIdMatch("   ", cards)).toBeNull();
  });

  it("resolves one card when the exact id is among the results", () => {
    const cards = [task("RUFU-1233"), task("RUFU-1234")];
    expect(findExactTaskIdMatch("rufu-1234", cards)?.id).toBe("RUFU-1234");
  });
});

describe("lane addressing", () => {
  it("names a lane by column AND workflow when the workflow is known, because the aggregate view has one lane per workflow", () => {
    expect(taskRevealLaneSelector("todo", "wf-a")).toBe('.column[data-column="todo"][data-workflow-id="wf-a"]');
  });

  it("addresses an unknown-workflow card by EVERY lane of that column, never by an empty workflow value", () => {
    /*
    This is the shape that broke the feature in production: the lane is
    `.column[data-column="done"][data-workflow-id="WF-001"]` and a task row from the header search carries
    no workflowId at all, so the previous `[data-workflow-id=""]` clause matched ZERO elements and every
    reveal from a search result reported `no-lane` about a card that was sitting on screen. "Unknown" is
    the normal case here, so it must widen the search rather than demand a value nothing writes.
    */
    expect(taskRevealLaneSelector("in-progress", null)).toBe('.column[data-column="in-progress"]');
  });

  it("addresses lane roots only, because a rendered card carries data-column too", () => {
    // Measured: `div.card[data-column="triage"]`. A bare `[data-column="…"]` hands back cards, and a card
    // is not the lane whose virtualiser and pages the reveal needs.
    expect(taskRevealLaneSelector("todo", null)).toMatch(/^\.column\[/);
    expect(taskRevealLaneSelector("todo", "wf-a")).toMatch(/^\.column\[/);
  });

  it("counts the lanes one column contributes across workflows", () => {
    const scope = document.createElement("div");
    for (const [column, workflowId] of [["todo", "wf-a"], ["todo", "wf-b"], ["done", "wf-a"]] as const) {
      const lane = document.createElement("div");
      lane.className = "column";
      lane.setAttribute("data-column", column);
      lane.setAttribute("data-workflow-id", workflowId);
      // A card of that lane, carrying data-column exactly as production renders it.
      const card = document.createElement("div");
      card.className = "card";
      card.setAttribute("data-column", column);
      card.setAttribute("data-id", "RUFU-1233");
      lane.appendChild(card);
      scope.appendChild(lane);
    }

    expect(countTaskRevealLanesForColumn(scope, "todo")).toBe(2);
    expect(countTaskRevealLanesForColumn(scope, "done")).toBe(1);
    expect(countTaskRevealLanesForColumn(scope, "vault")).toBe(0);
    // A card is not a lane, so it never inflates the count.
    expect(findTaskRevealLanes(scope, "todo", null)).toHaveLength(2);
  });

  it("escapes a column or workflow name that would otherwise break the selector", () => {
    const selector = taskRevealLaneSelector('we"ird', "wf\"b");
    expect(selector).toContain('\\"');
  });

  it("reads a card's workflow, treating an absent or blank one as none", () => {
    expect(taskRevealWorkflowId(task("RUFU-1", { workflowId: "wf-a" } as Partial<Task>))).toBe("wf-a");
    expect(taskRevealWorkflowId(task("RUFU-1"))).toBeNull();
    expect(taskRevealWorkflowId(task("RUFU-1", { workflowId: "  " } as Partial<Task>))).toBeNull();
  });
});

describe("finding a rendered card", () => {
  function mount() {
    const lane = document.createElement("div");
    lane.innerHTML = `
      <div class="card" data-id="RUFU-1233"></div>
      <div data-id="NOT-A-CARD"></div>
      <div class="card" data-id="RUFU-1234"></div>
    `;
    return lane;
  }

  it("finds the card carrying that id inside the lane", () => {
    const lane = mount();
    expect(findRenderedTaskElement(lane, "RUFU-1234")?.getAttribute("data-id")).toBe("RUFU-1234");
  });

  it("refuses a non-card element that merely carries the same attribute", () => {
    const lane = mount();
    // Revealing must not wash some other element that happens to carry data-id.
    expect(findRenderedTaskElement(lane, "NOT-A-CARD")).toBeNull();
  });

  it("answers null when the lane has not rendered the card", () => {
    expect(findRenderedTaskElement(mount(), "RUFU-9999")).toBeNull();
  });

  it("matches an id containing a selector metacharacter", () => {
    // Built with setAttribute rather than an innerHTML string: an attribute value containing a quote
    // cannot be written as markup at all, and a fixture that silently mis-parses would prove nothing
    // about the escaping.
    const lane = document.createElement("div");
    const card = document.createElement("div");
    card.className = "card";
    card.setAttribute("data-id", 'WEIRD"1');
    lane.appendChild(card);
    expect(findRenderedTaskElement(lane, 'WEIRD"1')).not.toBeNull();
  });
});

/** jsdom lays nothing out, so the geometry both branches read has to be supplied. */
function withRects(element: HTMLElement, rect: Partial<DOMRect>) {
  element.getBoundingClientRect = () =>
    ({ top: 0, bottom: 0, left: 0, right: 0, height: 0, width: 0, x: 0, y: 0, toJSON: () => ({}), ...rect }) as DOMRect;
}

function scroller(opts: { clientHeight?: number; scrollHeight?: number; scrollTop?: number }) {
  const el = document.createElement("div");
  Object.defineProperty(el, "clientHeight", { value: opts.clientHeight ?? 500, configurable: true });
  Object.defineProperty(el, "scrollHeight", { value: opts.scrollHeight ?? 2000, configurable: true });
  el.scrollTop = opts.scrollTop ?? 0;
  return el;
}

describe("movement inside the lane's own scroller", () => {
  it("moves by the minimum that reveals a row hanging below the lane", () => {
    const box = scroller({ scrollTop: 0 });
    withRects(box, { top: 0, bottom: 500 });
    const card = document.createElement("div");
    withRects(card, { top: 480, bottom: 800 });
    box.appendChild(card);

    expect(scrollElementWithinScroller(card, box)).toBe("scrolled");
    // Only the 300 px that hang below the fold, not a jump that re-centres the list.
    expect(box.scrollTop).toBe(300);
  });

  it("moves up for a row cut off above the lane", () => {
    const box = scroller({ scrollTop: 400 });
    withRects(box, { top: 100, bottom: 600 });
    const card = document.createElement("div");
    withRects(card, { top: 60, bottom: 260 });
    box.appendChild(card);

    expect(scrollElementWithinScroller(card, box)).toBe("scrolled");
    expect(box.scrollTop).toBe(360);
  });

  it("does nothing when the row already fits, so a reveal never yanks a visible card", () => {
    const box = scroller({ scrollTop: 120 });
    withRects(box, { top: 0, bottom: 500 });
    const card = document.createElement("div");
    withRects(card, { top: 200, bottom: 400 });
    box.appendChild(card);

    expect(scrollElementWithinScroller(card, box)).toBe("already-visible");
    expect(box.scrollTop).toBe(120);
  });

  it("clamps against the scroller's own bound instead of overshooting past its end", () => {
    const box = scroller({ clientHeight: 500, scrollHeight: 1000, scrollTop: 480 });
    withRects(box, { top: 0, bottom: 500 });
    const card = document.createElement("div");
    withRects(card, { top: 700, bottom: 1000 });
    box.appendChild(card);

    scrollElementWithinScroller(card, box);
    expect(box.scrollTop).toBeLessThanOrEqual(500);
  });
});

describe("bounded waiting", () => {
  it("gives up after its attempts instead of polling forever", async () => {
    const calls: number[] = [];
    const value = await waitForValue(() => null, {
      attempts: 4,
      intervalMs: 10,
      sleep: async (ms) => { calls.push(ms); },
    });
    expect(value).toBeNull();
    // One sleep fewer than the attempts: the last attempt is read, not followed by another wait.
    expect(calls).toHaveLength(3);
  });

  it("returns as soon as the value appears", async () => {
    let ready = false;
    let calls = 0;
    const value = await waitForValue(() => (ready ? "here" : null), {
      attempts: 5,
      intervalMs: 1,
      sleep: async () => {
        calls += 1;
        if (calls === 2) ready = true;
      },
    });
    expect(value).toBe("here");
    expect(calls).toBe(2);
  });
});
