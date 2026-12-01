import { it, expect, describe, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import type { Task } from "../types.js";
import { setTaskCreatedHook } from "../tasks/task-creation-hooks.js";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../__test-utils__/pg-test-harness.js";
import {
  deriveCreateTaskTitleFloor,
  deriveFallbackTaskTitle,
  describeCreateTaskTitleRejection,
  FALLBACK_TASK_TITLE,
} from "../ai/ai-summarize.js";

const pgTest = pgDescribe;

/*
FNXC:TaskTitleCreationFloor 2026-11-25-14:20 (RUFU-864):
The board carried 82 of 772 rows (11 %) whose `title` was blank, and a card with no name cannot be
identified in a listing, so it cannot be dispositioned. These cases pin the three-level answer:
the create EDGE refuses an explicit blank title, the create SEAM guarantees a never-blank title,
and the deferred LLM summarizer's failure branches close the one window the seam leaves open.
The distinction every case turns on is ABSENT (name it deterministically) versus BLANK (refuse).
*/

/** A description whose only content is a fenced code block offers no derivable label line. */
const NON_DERIVABLE_DESCRIPTION = "```\n$ ls -la\ntotal 0\n```";

function observeTaskCreatedHook(): Promise<Task> {
  return new Promise((resolve) => {
    setTaskCreatedHook((task) => resolve(task));
  });
}

describe("deriveCreateTaskTitleFloor + describeCreateTaskTitleRejection (unit, no model)", () => {
  it("names the row from the first sentence of its description", () => {
    expect(deriveCreateTaskTitleFloor("Fix the lockfile drift in plugin workspaces.", "RUFU-900"))
      .toBe("Fix the lockfile drift in plugin workspaces");
  });

  it("falls back to the card id when the description offers nothing derivable", () => {
    // The generic derivation's own fallback is the identical literal on every row, so it is not an
    // identifier; the id is, and it is always available.
    expect(deriveFallbackTaskTitle(NON_DERIVABLE_DESCRIPTION)).toBe(FALLBACK_TASK_TITLE);
    expect(deriveCreateTaskTitleFloor(NON_DERIVABLE_DESCRIPTION, "RUFU-900")).toBe("RUFU-900");
    expect(deriveCreateTaskTitleFloor("   \n\t  ", "RUFU-901")).toBe("RUFU-901");
  });

  it("keeps a last-resort literal when neither a description nor an id exists", () => {
    expect(deriveCreateTaskTitleFloor("", "")).toBe(FALLBACK_TASK_TITLE);
  });

  it("treats an absent title as 'no caller opinion', never as a refusal", () => {
    expect(describeCreateTaskTitleRejection(undefined)).toBeNull();
    expect(describeCreateTaskTitleRejection(null)).toBeNull();
    expect(describeCreateTaskTitleRejection("Ship the derived label")).toBeNull();
  });

  it("refuses an explicit blank title and names the card it refuses", () => {
    const refusal = describeCreateTaskTitleRejection("   ", "RUFU-900");
    expect(refusal).toContain("RUFU-900");
    expect(refusal).toContain("without a title");
    expect(refusal).toContain("pass one line of prose");
    // The refusal says which card was rejected even when no id is minted yet (the backend seam).
    expect(describeCreateTaskTitleRejection(""))?.toContain("cannot create this task without a title");
  });
});

pgTest("create seam never mints a card without a name (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "fusion_titlefloor" });

  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(async () => {
    await h.beforeEach();
  });
  afterEach(async () => {
    setTaskCreatedHook(undefined);
    await h.afterEach();
  });

  it("stores a derived title for a titleless create instead of a blank row", async () => {
    const store = h.store();
    await store.updateSettings({ autoSummarizeTitles: false });
    const description = "Cards with a blank title cannot be dispositioned from the board listing.";

    const created = await store.createTask({ description });

    const persisted = await store.getTask(created.id);
    expect(persisted?.title?.trim()).toBeTruthy();
    expect(persisted?.title).toBe(deriveCreateTaskTitleFloor(description, created.id));
    expect(persisted?.title).toBe("Cards with a blank title cannot be dispositioned");
  });

  it("stores the card id when the description carries no derivable label", async () => {
    const store = h.store();
    await store.updateSettings({ autoSummarizeTitles: false });

    const created = await store.createTask({ description: NON_DERIVABLE_DESCRIPTION });

    expect((await store.getTask(created.id))?.title).toBe(created.id);
  });

  it("refuses an explicit blank title before reserving an id", async () => {
    const store = h.store();
    await store.updateSettings({ autoSummarizeTitles: false });

    await expect(store.createTask({ description: "A real body.", title: "   " }))
      .rejects
      .toThrow(/cannot create this task without a title/);

    const rows = await store.listTasks();
    expect(rows.filter((task) => task.description === "A real body.")).toEqual([]);
  });

  it("keeps an explicit real title byte-for-byte", async () => {
    const store = h.store();
    await store.updateSettings({ autoSummarizeTitles: false });

    const created = await store.createTask({ description: "Body text.", title: "Ship untitled ruling" });

    expect((await store.getTask(created.id))?.title).toBe("Ship untitled ruling");
  });

  it("fills the floor when the in-flight summarizer returns nothing or fails", async () => {
    const description = "The deferred summarizer runs fire-and-forget inside a short-lived process.";
    const store = h.store();
    await store.updateSettings({ autoSummarizeTitles: true });

    const nullHook = observeTaskCreatedHook();
    const nullCreated = await store.createTask(
      { description },
      { onSummarize: async () => null },
    );
    await nullHook;
    expect((await store.getTask(nullCreated.id))?.title)
      .toBe(deriveCreateTaskTitleFloor(description, nullCreated.id));

    const throwHook = observeTaskCreatedHook();
    const throwCreated = await store.createTask(
      { description },
      { onSummarize: async () => { throw new Error("controlled summarizer failure"); } },
    );
    await throwHook;
    expect((await store.getTask(throwCreated.id))?.title)
      .toBe(deriveCreateTaskTitleFloor(description, throwCreated.id));
  });

  /*
  FNXC:TaskTitleCreationFloor 2026-11-25-18:10 (RUFU-864 Code Review P0):
  `fn task create` passes `invokeTaskCreatedHook: false` on purpose, because its process exits before
  any deferred chain runs — the exact shape that shipped 82 blank rows even AFTER the floor landed:
  the old predicate asked only "is a summarizer wired?", so a suppressed-hook create inserted no
  title, and the branch that closes that window is gated on the flag the caller had just turned off.
  The injected `onSummarize` below is what makes this non-vacuous: without it the harness has no
  summarizer model, `onSummarize` is never built, and the create would take the floor for the wrong
  reason. With it, the pre-fix code left `title` NULL permanently while the CLI echo printed a
  derived label — so this case asserts both halves of the repair: the row is named, and the
  summarizer that can never be honoured is never called.
  */
  it("names a suppressed-hook create at insert time instead of waiting for a forfeited summarizer", async () => {
    const description = "A CLI create forfeits the deferred chain the moment it exits.";
    const store = h.store();
    await store.updateSettings({ autoSummarizeTitles: true });
    let summarizerCalls = 0;

    const created = await store.createTask(
      { description, source: { sourceType: "cli" } },
      {
        invokeTaskCreatedHook: false,
        onSummarize: async () => {
          summarizerCalls += 1;
          return "A title that can never land";
        },
      },
    );

    // The deferred chain is part of the hook, so a create that forfeits the hook forfeits the window.
    expect(summarizerCalls).toBe(0);
    const persisted = await store.getTask(created.id);
    expect(persisted?.title?.trim()).toBeTruthy();
    expect(persisted?.title).toBe(deriveCreateTaskTitleFloor(description, created.id));
  });

  it("keeps the live-summarizer window for a create that runs the hook", async () => {
    // The other half of the fold: the window must survive for callers that actually run the deferred
    // chain, or this repair would silently delete FN-391's generated-title lane.
    const description = "An engine-lane create keeps the model title because its hook really runs.";
    const store = h.store();
    await store.updateSettings({ autoSummarizeTitles: true });
    const hook = observeTaskCreatedHook();

    const created = await store.createTask(
      { description },
      { onSummarize: async () => "Model names this one" },
    );
    await hook;

    expect((await store.getTask(created.id))?.title).toBe("Model names this one");
  });

  it("still lets a generated title win over the floor", async () => {
    const store = h.store();
    await store.updateSettings({ autoSummarizeTitles: true });
    const hook = observeTaskCreatedHook();

    const created = await store.createTask(
      { description: "Anything at all, the model names this one." },
      { onSummarize: async () => "Model-authored title" },
    );
    await hook;

    expect((await store.getTask(created.id))?.title).toBe("Model-authored title");
  });

  it("names the refused card on the reserved-id seam", async () => {
    const store = h.store();
    await store.updateSettings({ autoSummarizeTitles: false });

    await expect(store.createTaskWithReservedId(
      { description: "Reserved-id body.", title: "" },
      { taskId: "T-FLOOR-1" },
    ))
      .rejects
      .toThrow(/cannot create task T-FLOOR-1 without a title/);

    const created = await store.createTaskWithReservedId(
      { description: "Reserved ids derive their name too." },
      { taskId: "T-FLOOR-2" },
    );

    expect(created.title).toBe("Reserved ids derive their name too");
  });
});
