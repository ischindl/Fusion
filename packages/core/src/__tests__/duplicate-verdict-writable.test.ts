/*
FNXC:DuplicateVerdictWritable 2026-12-13-17:45 (RUFU-1129):
Pure predicate half of the RUFU-1129 symptom verification (no PostgreSQL). Split out of the combined
duplicate-verdict-writable.pg.test.ts per the pg-test-naming standing rule: a mixed file is split so
each half declares only what it uses. The store-seam symptom verification (the actual write path)
lives in duplicate-verdict-writable.pg.test.ts; the shrink-guard store-seam cases extend
prompt-write-shrink-guard.test.ts and the mocked-fs guard branches extend prompt-write-integrity.test.ts.
The parsers in explicit-duplicate-marker.ts are untouched by this card.

Case inventory: this file holds 9 cases (5 Surface A + 4 Surface B); the .pg.test.ts half holds 5.
*/
import { describe, expect, it } from "vitest";

import { buildBootstrapPrompt } from "../mesh/mesh-task-replication.js";
import { parseExplicitDuplicateMarker } from "../duplicates/explicit-duplicate-marker.js";
import {
  isDuplicateMarkerOverBootstrapStub,
  isMaterialPromptShrink,
  promptByteLength,
} from "../task-store/prompt-file.js";
import { hasTitleIdDrift, removedTaskIdTokens, normalizeTitleForTaskId } from "../tasks/task-title-id-drift.js";

const MARKER = "DUPLICATE: FN-946";

describe("isDuplicateMarkerOverBootstrapStub (pure predicate, RUFU-1129 Surface A)", () => {
  const identity = { taskId: "FN-1127", preUpdateTitle: "Some title", preUpdateDescription: "the description" };

  it("exempts an exact marker replacing the exact engine-authored stub bytes", () => {
    const stub = buildBootstrapPrompt("FN-1127", "Some title", "the description");
    expect(isDuplicateMarkerOverBootstrapStub({ prior: stub, nextContent: `${MARKER}\n`, identity })).toBe(true);
  });

  it("exempts a marker wrapped in a code fence (the parser's tolerated layer)", () => {
    const stub = buildBootstrapPrompt("FN-1127", "Some title", "the description");
    expect(isDuplicateMarkerOverBootstrapStub({ prior: stub, nextContent: "```\nDUPLICATE: FN-946\n```\n", identity })).toBe(true);
  });

  it("refuses to exempt a marker replacing an accepted specification", () => {
    const spec = `# FN-1127: Some title\n\n## Mission\n\n${"accepted plan text ".repeat(300)}\n`;
    expect(isMaterialPromptShrink(promptByteLength(spec), promptByteLength(MARKER))).toBe(true);
    expect(isDuplicateMarkerOverBootstrapStub({ prior: spec, nextContent: `${MARKER}\n`, identity })).toBe(false);
  });

  it("refuses to exempt when the incoming content is not the exact marker grammar", () => {
    const stub = buildBootstrapPrompt("FN-1127", "Some title", "the description");
    // A stray period breaks the anchored grammar; so does a second id; so does prose around the marker.
    expect(isDuplicateMarkerOverBootstrapStub({ prior: stub, nextContent: "DUPLICATE: FN-946.\n", identity })).toBe(false);
    expect(isDuplicateMarkerOverBootstrapStub({ prior: stub, nextContent: "DUPLICATE: FN-946 FN-947\n", identity })).toBe(false);
    expect(isDuplicateMarkerOverBootstrapStub({ prior: stub, nextContent: `See ${MARKER} for details.\n`, identity })).toBe(false);
    // `DUPLICATE:` with no id is not a marker at all.
    expect(isDuplicateMarkerOverBootstrapStub({ prior: stub, nextContent: "DUPLICATE:\n", identity })).toBe(false);
  });

  it("refuses to exempt without complete identity facts (unforgable by construction)", () => {
    const stub = buildBootstrapPrompt("FN-1127", "Some title", "the description");
    expect(isDuplicateMarkerOverBootstrapStub({ prior: stub, nextContent: `${MARKER}\n` })).toBe(false);
    expect(isDuplicateMarkerOverBootstrapStub({ prior: stub, nextContent: `${MARKER}\n`, identity: { taskId: "FN-1127" } })).toBe(false);
    // Wrong row identity: the stub bytes were minted from a different title/description.
    expect(
      isDuplicateMarkerOverBootstrapStub({
        prior: stub,
        nextContent: `${MARKER}\n`,
        identity: { taskId: "FN-9999", preUpdateTitle: "Some title", preUpdateDescription: "the description" },
      }),
    ).toBe(false);
  });
});

describe("normalizeTitleForTaskId marker states (pure predicate, RUFU-1129 Surface B)", () => {
  it("keeps an exact marker title intact - no strip, no drift, no removal report", () => {
    expect(normalizeTitleForTaskId(MARKER, "RUFU-1127")).toEqual({ title: MARKER, changed: false });
    expect(hasTitleIdDrift(MARKER, "RUFU-1127")).toBe(false);
    expect(removedTaskIdTokens(MARKER, "RUFU-1127")).toEqual([]);
  });

  it("exempts a marker regardless of the row prefix (prefix provenance is the parser's job)", () => {
    expect(normalizeTitleForTaskId("DUPLICATE: RUFU-946", "RUFU-1127")).toEqual({ title: "DUPLICATE: RUFU-946", changed: false });
    expect(normalizeTitleForTaskId("DUPLICATE: FN-946", "RUFU-1127")).toEqual({ title: "DUPLICATE: FN-946", changed: false });
  });

  it("clears a marker-shaped residue to no title instead of persisting the toothless DUPLICATE look-alike", () => {
    // The pre-fix degradation: the strip ate the canonical id and stored bare `DUPLICATE`.
    // The residue guard clears it through the module's null-residue path instead.
    for (const residue of [
      "DUPLICATE: FN-946.", // stray period breaks the anchored grammar
      "DUPLICATE: FN-946 FN-947", // two ids in one title
      "DUPLICATE: FN-946 and more text", // prose after the marker
    ]) {
      const result = normalizeTitleForTaskId(residue, "RUFU-1127");
      expect(result.title, residue).not.toBe("DUPLICATE");
      expect(result.title, residue).toBeNull();
      expect(result.changed, residue).toBe(true);
      // The History line built from removedTaskIdTokens still names what was removed.
      expect(removedTaskIdTokens(residue, "RUFU-1127")).toContain("FN-946");
    }
  });

  it("leaves ordinary and non-marker titles alone (the residue guard must not fire)", () => {
    // `Duplicate (FN-1)` - the word is not followed by a colon: ordinary drift normalization applies.
    expect(normalizeTitleForTaskId("Duplicate (FN-1)", "RUFU-1127")).toEqual({ title: "Duplicate", changed: true });
    // `DUPLICATE:` with no id names no card: untouched, not cleared.
    expect(normalizeTitleForTaskId("DUPLICATE:", "RUFU-1127")).toEqual({ title: "DUPLICATE:", changed: false });
    // Empty and null titles are unchanged (pre-existing contract).
    expect(normalizeTitleForTaskId("", "RUFU-1127")).toEqual({ title: "", changed: false });
    expect(normalizeTitleForTaskId(null, "RUFU-1127")).toEqual({ title: null, changed: false });
    // An ordinary title that merely mentions another card still normalizes as before.
    expect(normalizeTitleForTaskId("Follow up on FN-4847 badge behaviour", "RUFU-1127")).toEqual({ title: "Follow up on badge behaviour", changed: true });
  });
});