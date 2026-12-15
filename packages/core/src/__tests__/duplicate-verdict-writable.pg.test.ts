/*
FNXC:DuplicateVerdictWritable 2026-12-13-17:45 (RUFU-1129):
Store-seam half of the RUFU-1129 symptom verification, against a real TaskStore (PostgreSQL). Split out
of the combined file per the pg-test-naming standing rule: this half reaches PostgreSQL and says so in
its name; the pure predicate half (9 cases) lives in duplicate-verdict-writable.test.ts.
Case inventory: this file holds 5 cases; the plain-name half holds 9. Together the two files prove:
  (A) `updateTask({ prompt: "DUPLICATE: <ID>" })` over the engine's own bootstrap stub now lands,
      re-reads as a marker via isDuplicateRedirectOnlyPrompt, and stays idempotent;
  (B) the same write over an ACCEPTED specification still fails with PROMPT_SHRINK_REJECTED:;
  (C) `updateTask({ title: "DUPLICATE: <ID>" })` stores the full marker and re-reads as one.
The parsers in explicit-duplicate-marker.ts are untouched by this card.
*/
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildBootstrapPrompt } from "../mesh/mesh-task-replication.js";
import { isBootstrapPromptStub } from "../task-store/comments.js";
import { parseExplicitDuplicateMarker, isDuplicateRedirectOnlyPrompt } from "../duplicates/explicit-duplicate-marker.js";
import { promptByteLength, PROMPT_SHRINK_MIN_PRIOR_BYTES } from "../task-store/prompt-file.js";
import { hasTitleIdDrift } from "../tasks/task-title-id-drift.js";
import { createTaskStoreForTest, pgDescribe, type PgTestHarness } from "../__test-utils__/pg-test-harness.js";

const MARKER = "DUPLICATE: FN-946";

/** A description long enough that the intake bootstrap stub sits at/above the shrink floor. */
const FLOOR_SIZED_DESCRIPTION = "intake body ".repeat(Math.ceil((PROMPT_SHRINK_MIN_PRIOR_BYTES + 64) / "intake body ".length));

pgDescribe("Duplicate verdict writability at the authoritative store seam (RUFU-1129)", () => {
  let harness: PgTestHarness | null = null;

  async function fresh(): Promise<PgTestHarness> {
    harness = await createTaskStoreForTest({ prefix: "fusion_dup_verdict" });
    return harness;
  }

  async function teardown(): Promise<void> {
    if (harness) {
      await harness.teardown();
      harness = null;
    }
  }

  async function promptContent(h: PgTestHarness, taskId: string): Promise<string> {
    return readFile(join(h.store.taskDir(taskId), "PROMPT.md"), "utf-8");
  }

  it("Symptom verification: the one-line marker write lands over a floor-sized bootstrap stub and re-reads as a marker", async () => {
    const h = await fresh();
    try {
      // Step 1 of the OD reproduction: intake with a description whose stub sits at/above the floor.
      const task = await h.store.createTask({ description: FLOOR_SIZED_DESCRIPTION });
      const stub = await promptContent(h, task.id);
      expect(stub).toBe(buildBootstrapPrompt(task.id, task.title, task.description));
      expect(promptByteLength(stub)).toBeGreaterThanOrEqual(PROMPT_SHRINK_MIN_PRIOR_BYTES);
      expect(isBootstrapPromptStub(stub, task.id, task.title, task.description)).toBe(true);

      // Step 2 of the reproduction: the parser reads the verdict content as a marker.
      expect(parseExplicitDuplicateMarker(MARKER)).toEqual({ canonicalId: "FN-946" });

      // Step 3 (pre-fix refusal) now lands: the whole file becomes the marker.
      await h.store.updateTask(task.id, { prompt: `${MARKER}\n` });
      const landed = await promptContent(h, task.id);
      expect(landed.trim()).toBe(MARKER);
      expect(isDuplicateRedirectOnlyPrompt(landed, task.title)).toBe(true);

      // A second marker write stays idempotent (the landed file is below the floor anyway, but prove it).
      await h.store.updateTask(task.id, { prompt: `${MARKER}\n` });
      expect((await promptContent(h, task.id)).trim()).toBe(MARKER);
    } finally {
      await teardown();
    }
  });

  it("Symptom verification: a marker replacing an ACCEPTED specification still fails with PROMPT_SHRINK_REJECTED", async () => {
    const h = await fresh();
    try {
      const task = await h.store.createTask({ description: "card with a real accepted plan" });
      const spec = `# ${task.id}: accepted\n\n## Mission\n\n${"real specification body ".repeat(400)}\n`;
      await h.store.updateTask(task.id, { prompt: spec });
      const acceptedBytes = (await promptContent(h, task.id)).length;

      let thrown: unknown;
      try {
        await h.store.updateTask(task.id, { prompt: `${MARKER}\n` });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message.startsWith("PROMPT_SHRINK_REJECTED:")).toBe(true);
      // The refusal is a total no-op: the accepted spec is byte-unchanged.
      expect((await promptContent(h, task.id)).length).toBe(acceptedBytes);
    } finally {
      await teardown();
    }
  });

  it("Symptom verification: a title write stores the full marker and re-reads as one", async () => {
    const h = await fresh();
    try {
      const task = await h.store.createTask({ description: "card whose verdict travels in its title" });
      await h.store.updateTask(task.id, { title: MARKER });
      const reRead = await h.store.getTask(task.id);
      expect(reRead?.title).toBe(MARKER);
      // Every downstream reader resolves the stored title as a marker (they take prompt + title).
      expect(isDuplicateRedirectOnlyPrompt(null, reRead?.title ?? null)).toBe(true);
      // And the normalizer reports no drift on the stored value (the strip cannot re-mangle it).
      expect(hasTitleIdDrift(reRead?.title ?? "", task.id)).toBe(false);
    } finally {
      await teardown();
    }
  });

  /*
  FNXC:DuplicateVerdictWritable 2026-12-13-16:52 (RUFU-1129):
  P10 measurement: triage's evaluatePlanningPromptShrink reads the largest durable `plan` mirror revision
  and only parks PLANNING_FAILED_SPEC_PROMPT_SHRUNK when isMaterialPromptShrink(largest, live) holds.
  For a card whose first accepted write is the marker, the store prompt-write seam creates NO plan mirror
  revision, so the evaluator's input is an empty chain (its `unmeasurable` arm) and the shrink park can
  never fire against a marker-first card. Measured here rather than assumed.
  */
  it("P10: a marker-first card holds no plan mirror revision, so triage's shrink park cannot fire", async () => {
    const h = await fresh();
    try {
      const description = "intake body ".repeat(Math.ceil((PROMPT_SHRINK_MIN_PRIOR_BYTES + 64) / "intake body ".length));
      const task = await h.store.createTask({ description });
      await h.store.updateTask(task.id, { prompt: `${MARKER}\n` });
      const revisions = await h.store.getTaskDocumentRevisions?.(task.id, "plan", { limit: 50 });
      expect(revisions?.length ?? 0).toBe(0);
    } finally {
      await teardown();
    }
  });

  /*
  FNXC:DuplicateVerdictWritable 2026-12-13-16:52 (RUFU-1129):
  RUFU-775 hygiene interaction measurement: a marker-only PROMPT.md survives a subsequent
  updateTask({ description }) on the shipped tree - the description-sync path reaches
  applyOriginalDescription, whose unconditional duplicate-marker guard (original-description-policy.ts)
  never rewrites a marker-only document. This card adds no NEW destruction on that path (its prompt-write
  seam applies no hygiene); the surviving-verdict guarantee remains RUFU-775's until it lands.
  */
  it("RUFU-775: a marker-only PROMPT.md survives a later description edit", async () => {
    const h = await fresh();
    try {
      const description = "intake body ".repeat(Math.ceil((PROMPT_SHRINK_MIN_PRIOR_BYTES + 64) / "intake body ".length));
      const task = await h.store.createTask({ description });
      await h.store.updateTask(task.id, { prompt: `${MARKER}\n` });
      await h.store.updateTask(task.id, { description: "an operator edits the description after the verdict" });
      const landed = await promptContent(h, task.id);
      expect(parseExplicitDuplicateMarker(landed)).toEqual({ canonicalId: "FN-946" });
    } finally {
      await teardown();
    }
  });
});