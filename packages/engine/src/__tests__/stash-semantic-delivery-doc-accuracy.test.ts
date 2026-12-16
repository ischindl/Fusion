import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/*
FNXC:StashSemanticDeliveryDocAccuracy 2026-12-15-22:17:
RUFU-1337 fixed WHERE a semantic recall can reach the operator (the memory merge now reserves one page slot
for the remote lane, `mergeMemoryFileLayerHits` ending in `page[page.length - 1] = remote[0]!;`), and the
operator measured the result: 10 multi-token queries, 10 of 10 hitting the semantic endpoint, 6 of 10
delivering a `stash://` row — every one at position 4, the reserved last slot of the five-slot page — and
4 of 10 delivering nothing. The pre-fix baseline was 3 of 18 with no fixed position.

The shipped docs still narrated the pre-fix world in the present tense ("on this host today it does not
make recall find", "almost never a delivered row"), which after the fix is a false claim about shipped
behaviour and is exactly the text that makes the next measurer repeat the two paid-for mistakes (asking a
single-token query as if it were the semantic leg; reading a traffic-free `docker logs` window as a broken
instrument). This guard fails if the corrected wording regresses in either direction: a stale literal comes
back, or the post-fix markers disappear. It was authored RED against the pre-edit docs and is only green
once both docs carry the measured readout.

Markdown wraps mid-sentence, so every needle search runs on whitespace-normalized text — without that, a
wrapped literal passes a `not.toContain` for the wrong reason and the guard is silently vacuous. Presence
needles are searched on comment-stripped text: an `FNXC:` block or an HTML comment may restate the claim,
but the pinned marker must be visible markdown prose. Scope is the two named docs only — the precedent
(`worktree-doc-accuracy.test.ts`) records that a repo-wide needle census is its own failure mode, because
over-clearing legitimate pre-fix history (the 18-query table and the 3-of-18 baseline survive by design)
is not the target. No test here asserts that an `FNXC:` comment exists; code anchors are asserted as
constructs, never as comments.
*/

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

/** The decision record: carries the 18-query pre-fix table and the post-fix readout block. */
const RESEARCH_DOC = "docs/research/stash-vector-search-evaluation.md";
/** The operator guide: section 3 measured/fixed paragraphs and deferred follow-up item 3. */
const OPERATOR_GUIDE = "docs/memory-backend-integration.md";

/** Code anchors the doc prose asserts against — read-only, asserted as constructs. */
const PROJECT_MEMORY = "packages/core/src/memory/project-memory.ts";
const SETTINGS_MEMORY_ROUTES = "packages/dashboard/src/routes/register-settings-memory-routes.ts";
const STASH_BACKEND = "packages/core/src/memory/memory-backend-stash.ts";

/** Post-fix markers that must be present, visible markdown. */
const RESEARCH_PRESENCE = [
  "Measured after the fix (RUFU-1337 readout",
  "6 of 10",
  "position 4",
  "Two measurement traps",
] as const;
const OPERATOR_PRESENCE = ["landed and measured", "6 of 10"] as const;

/** Stale present-tense claims about the pre-fix delivery effect; none may survive the correction. */
const RESEARCH_ABSENCE = ["on this host today it does not make recall find"] as const;
const OPERATOR_ABSENCE = [
  "five-slot merge into which the durable-file lane scores higher",
  "almost never a delivered row",
] as const;

function read(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

/** Markdown wraps mid-sentence; normalize before any needle search so wrapping cannot mask a match. */
function normalized(text: string): string {
  return text.replace(/\s+/g, " ");
}

/** Text with HTML comments removed: the needles this guard pins must be visible markdown, not comment prose. */
function withoutHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, " ");
}

describe("stash semantic delivery docs (RUFU-1350)", () => {
  describe("post-fix readout is present in visible markdown", () => {
    it.each(RESEARCH_PRESENCE)("research doc carries %j", (needle) => {
      expect(normalized(withoutHtmlComments(read(RESEARCH_DOC)))).toContain(needle);
    });

    it.each(OPERATOR_PRESENCE)("operator guide carries %j", (needle) => {
      expect(normalized(withoutHtmlComments(read(OPERATOR_GUIDE)))).toContain(needle);
    });
  });

  describe("stale present-tense delivery claims are gone", () => {
    // Searched on the normalized FULL text (comments included): the stale literals must not survive even
    // as comment prose, because a hidden restatement is how the false claim comes back unreviewed.
    it.each(RESEARCH_ABSENCE)("research doc no longer claims %j", (needle) => {
      expect(normalized(read(RESEARCH_DOC))).not.toContain(needle);
    });

    it.each(OPERATOR_ABSENCE)("operator guide no longer claims %j", (needle) => {
      expect(normalized(read(OPERATOR_GUIDE))).not.toContain(needle);
    });
  });

  describe("the docs stay true to the code they describe", () => {
    it("the last-slot reservation the readout measured exists in the merge", () => {
      const source = read(PROJECT_MEMORY);
      expect(source).toContain("export const MEMORY_REMOTE_LAYER_RESERVED_SLOTS = 1;");
      expect(source).toContain("page[page.length - 1] = remote[0]!;");
    });

    it("the five-slot page the position-4 claim assumes is the deployed request shape", () => {
      /*
      FNXC:StashSemanticDeliveryDocAccuracy 2026-12-16-01:34:
      RUFU-1349 widened the deployed request object with an `onSearchLaneCounts` out-param, so the old
      closed literal `{ query, limit: 5 }` no longer appears verbatim; the anchor keeps what it guarded
      (the deployed page size is 5) by pinning the `{ query, limit: 5,` opening of the object instead.
      */
      expect(read(SETTINGS_MEMORY_ROUTES)).toContain("{ query, limit: 5,");
    });

    it("the single-token measurement trap is pinned by the real two-token branch guard", () => {
      /*
      FNXC:StashSemanticDeliveryDocAccuracy 2026-12-16-01:34:
      RUFU-1349 moved the gate's conjuncts into `vectorLaneReasonFor` so the recorded reason and the
      taken branch share one derivation; the two-token guard survives as the `single-token` refusal
      (`length < 2`), asserted here as the same construct.
      */
      // Re-read from the file: this line carries a regex, and the docs' warning cites it verbatim.
      expect(read(STASH_BACKEND)).toContain("rawTrimmed.split(/\\s+/).length < 2");
    });
  });

  describe("pre-fix history survived the correction", () => {
    it("the research doc still carries the pre-fix baseline and its labelled table", () => {
      const text = read(RESEARCH_DOC);
      // The 3-of-18 baseline and the 18-query table are the reference the post-fix readout is read against;
      // deleting them would make the guard green by destroying the record (the RUFU-329 lesson).
      expect(normalized(text)).toContain("3 of 18");
      expect(text).toContain("Aggregate over the 18.");
    });
  });
});