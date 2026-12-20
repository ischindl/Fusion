/*
FNXC:LifecycleContainment 2026-12-19-16:25 (RUFU-1131):
Store-authority half of the move-source containment repair (sibling suite:
`move-source-containment.test.ts` holds the database-free pure-policy and construct-guard halves;
this file carries the only PostgreSQL hook, so it declares the `.pg.test.ts` suffix per the
PgTestNamingContract).

Measured on RUFU-625 (2026-11-20): a stuck-session rebound moved a card `in-progress -> todo` with
the History line reading `unattributed automatic move [source=engine]` — the resolved source said
"engine" while the in-lock validator received the RAW option (`undefined`), so the backward move
sailed through fail-open. These cases pin the real move path: an option-less automatic
`moveTask(in-progress -> todo)` is refused at the store authority, and the same call declared
`moveSource: "user"` succeeds — proving the wiring passes the RESOLVED source, not the raw option.
Self-skips without a configured database via `pgDescribe`.
*/
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../__test-utils__/pg-test-harness.js";
import { TransitionRejectionError } from "../task-store/errors.js";

pgDescribe("move-source containment — store authority (real move path)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_move_source_containment",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("refuses an option-less automatic WIP -> hold move at the store authority", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "undeclared automatic backward move" });
    await store.moveTask(task.id, "in-progress", { moveSource: "user" });

    await expect(store.moveTask(task.id, "todo")).rejects.toBeInstanceOf(TransitionRejectionError);

    // The refusal writes nothing: the card is still in its WIP lane.
    const live = await store.getTask(task.id);
    expect(live.column).toBe("in-progress");
  });

  it("refuses an options-but-no-source automatic WIP -> hold move", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "options without declared source" });
    await store.moveTask(task.id, "in-progress", { moveSource: "user" });

    await expect(
      store.moveTask(task.id, "todo", { preserveProgress: true }),
    ).rejects.toBeInstanceOf(TransitionRejectionError);
  });

  it("still allows a declared human backward move", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "declared human backward move" });
    await store.moveTask(task.id, "in-progress", { moveSource: "user" });
    await store.moveTask(task.id, "todo", { moveSource: "user" });

    const live = await store.getTask(task.id);
    expect(live.column).toBe("todo");
  });

  it("still allows an option-less forward move (legacy operator-compatible route)", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "option-less forward move" });
    await store.moveTask(task.id, "todo", { moveSource: "user" });
    await store.moveTask(task.id, "in-progress");

    const live = await store.getTask(task.id);
    expect(live.column).toBe("in-progress");
  });
});
