/*
FNXC:StoredTextCharset 2026-12-15-15:20 (RUFU-1098):
The store-seam refusal pinned against real PostgreSQL. The fake-store suites prove the guard's logic;
this suite proves the guard survives the REAL store: the refusal fires inside addCommentImpl before
the task lock and the comment row, the rejected write leaves the stored record byte-identical (a
rejected rewrite keeps the ORIGINAL text - the no-rewrite invariant), and the REPORT surfaces (title,
description) never refuse: a contaminated create still persists. Offenders are \u escapes only, so
this file stays inside the tracked-file gate.
*/

import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { StoredTextCharsetError } from "../../text-integrity/stored-text-charset.js";

const OFFENDER_TEXT = "cursor repaired reading cit + \u4F9D + or";

pgDescribe("Stored text charset guard (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_stored_text_charset",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("refuses a contaminated comment and persists no row", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "Clean card", description: "Clean description." });

    await expect(
      store.addComment(task.id, OFFENDER_TEXT, "agent-x"),
    ).rejects.toBeInstanceOf(StoredTextCharsetError);

    const latest = await store.getTask(task.id);
    expect(latest?.comments ?? []).toHaveLength(0);
  });

  it("refuses a contaminated steering note and leaves steeringComments untouched", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "Steer card", description: "Clean." });

    await expect(
      store.addSteeringComment(task.id, "steering with \u4F9D\u7136 contamination", "user"),
    ).rejects.toBeInstanceOf(StoredTextCharsetError);

    const latest = await store.getTask(task.id);
    expect(latest?.steeringComments ?? []).toHaveLength(0);
  });

  it("a rejected rewrite keeps the ORIGINAL stored text byte-identical", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "Rewrite card", description: "Clean." });
    const withComment = await store.addComment(task.id, "A clean original comment.", "user");
    const commentId = withComment.comments?.[0]?.id;
    expect(commentId).toBeTruthy();

    await expect(
      store.updateTaskComment(task.id, commentId!, "rewritten with \u4F9D\u7136 contamination"),
    ).rejects.toBeInstanceOf(StoredTextCharsetError);

    const latest = await store.getTask(task.id);
    const kept = latest?.comments?.find((c) => c.id === commentId);
    expect(kept?.text).toBe("A clean original comment.");
  });

  /*
  FNXC:StoredTextCharset 2026-12-18-14:20 (RUFU-1215):
  ACCEPTANCE 3 (funnel half): a GitHub review import whose body carries a foreign letter LANDS.
  External-origin text is legitimate third-party content, never a model code-switch, so the locked
  table resolves it to REPORT (external-origin-text) and the real funnel must persist the text
  byte-identical. The two variants pin both external-import arms of resolveStoredTextOrigin:
  the explicit `source: "github-review"` and the `github:` author prefix alone. Offenders stay
  \u escapes per the file convention above.
  */
  it("a GitHub review import with a contaminated body lands byte-identical through the real funnel (source arm)", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "Import card", description: "Clean." });
    const contaminated = "review body \u4F9D\u7136 inside, authored by the reviewer";

    await store.addComment(
      task.id,
      contaminated,
      "github:reviewer",
      { skipRefinement: true, source: "github-review" },
    );

    const latest = await store.getTask(task.id);
    const landed = latest?.comments ?? [];
    expect(landed).toHaveLength(1);
    // Byte-identical: a REPORT surface observes, it never rewrites or refuses.
    expect(landed[0]?.text).toBe(contaminated);
  });

  it("an author-prefix-only external import lands too (github: author arm, no source)", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "Prefix card", description: "Clean." });
    const contaminated = "import \u4F9D carried by a github: author alone";

    await store.addComment(task.id, contaminated, "github:reviewer");

    const latest = await store.getTask(task.id);
    const landed = latest?.comments ?? [];
    expect(landed).toHaveLength(1);
    expect(landed[0]?.text).toBe(contaminated);
  });

  it("REPORT surfaces never refuse: a contaminated create persists, announced not blocked", async () => {
    const store = h.store();
    // Title/description are REPORT surfaces: the row persists byte-identical, the guard only observes.
    const task = await store.createTask({
      title: "Contaminated title \u4F9D",
      description: "Contaminated description with \u7136 inside.",
    });
    expect(task.id).toBeTruthy();

    const latest = await store.getTask(task.id);
    expect(latest?.title).toBe("Contaminated title \u4F9D");
    expect(latest?.description).toBe("Contaminated description with \u7136 inside.");
  });
});