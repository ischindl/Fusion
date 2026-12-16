/*
FNXC:OriginalDescriptionInPrompt 2026-07-14-23:35:
Unit coverage for deterministic ## Original Description injection used by non-AI
generateSpecifiedPrompt and AI-planning finalize hygiene.

FNXC:OriginalDescriptionInPrompt 2026-07-15-00:40:
Also covers embedded-H2 operator text so description updates cannot duplicate or
corrupt PROMPT.md when the raw request contains lines like `## Required behavior`.
*/
import { describe, expect, it } from "vitest";
import { computePlanApprovalFingerprint } from "../planner/plan-approval.js";
import { canonicalizePlan } from "../planner/spec-lock.js";
import { isDuplicateRedirectOnlyPrompt, parseExplicitDuplicateMarker } from "../duplicates/explicit-duplicate-marker.js";
import { applyFrontendUxCriteria } from "../tasks/frontend-ux-policy.js";
import {
  ORIGINAL_DESCRIPTION_ENCODING_MARKER,
  ORIGINAL_DESCRIPTION_END_MARKER,
  ORIGINAL_DESCRIPTION_ESCAPE_PREFIX,
  ORIGINAL_DESCRIPTION_HEADING,
  ORIGINAL_DESCRIPTION_START_MARKER,
  applyOriginalDescription,
  buildOriginalDescriptionSection,
  decodeOriginalDescriptionBody,
  demoteOriginalDescriptionHeadingLevels,
  encodeOriginalDescriptionBody,
  extractOriginalDescriptionBody,
  findPreferredSectionTerminatorOffsetIn,
  isKnownPromptSectionHeading,
  isKnownPromptSectionHeadingIn,
  PREFERRED_SECTION_TERMINATORS,
  PROMPT_SECTION_VOCABULARY,
  resolveOriginalDescriptionEnd,
  type PromptSectionVocabularyEntry,
} from "../tasks/original-description-policy.js";
import { inspectPromptDocument } from "../tasks/prompt-document-integrity.js";
import { parseStepHeadings } from "../tasks/step-parsers.js";

const SAMPLE_DESC = "Fix the board blank state when autoMerge is off on mobile Android.";

function sampleSpec(opts?: { withOriginal?: boolean; originalBody?: string; marked?: boolean }): string {
  let original = "";
  if (opts?.withOriginal) {
    const body = opts.originalBody ?? "paraphrased planner text";
    if (opts.marked) {
      original =
        `${ORIGINAL_DESCRIPTION_HEADING}\n\n` +
        `${ORIGINAL_DESCRIPTION_START_MARKER}\n` +
        `${body}\n` +
        `${ORIGINAL_DESCRIPTION_END_MARKER}\n\n`;
    } else {
      original = `${ORIGINAL_DESCRIPTION_HEADING}\n\n${body}\n\n`;
    }
  }
  return `# Task: FN-1000 - Fix blank board

**Created:** 2026-07-14
**Size:** M

${original}## Before → After Transformation

- **Before:** blank board
- **After:** board shows tasks

## Mission

Implement the fix across desktop and mobile.
`;
}

describe("original description policy", () => {
  it("builds a marked section with a single trailing newline", () => {
    const section = buildOriginalDescriptionSection(SAMPLE_DESC);
    expect(section).toContain(ORIGINAL_DESCRIPTION_START_MARKER);
    expect(section).toContain(ORIGINAL_DESCRIPTION_END_MARKER);
    expect(section).toContain(SAMPLE_DESC);
    expect(section.startsWith(`${ORIGINAL_DESCRIPTION_HEADING}\n\n`)).toBe(true);
    expect(section.endsWith("\n")).toBe(true);
    expect(section.endsWith("\n\n")).toBe(false);
  });

  it("inserts ## Original Description after title/metadata and before other ## sections", () => {
    const injected = applyOriginalDescription(sampleSpec(), SAMPLE_DESC);

    const titleIdx = injected.indexOf("# Task: FN-1000");
    const originalIdx = injected.indexOf(ORIGINAL_DESCRIPTION_HEADING);
    const transformIdx = injected.indexOf("## Before → After Transformation");
    const missionIdx = injected.indexOf("## Mission");

    expect(titleIdx).toBeGreaterThan(-1);
    expect(originalIdx).toBeGreaterThan(titleIdx);
    expect(transformIdx).toBeGreaterThan(originalIdx);
    expect(missionIdx).toBeGreaterThan(transformIdx);
    expect(injected).toContain(SAMPLE_DESC);
    expect(injected.match(/## Original Description/g)).toHaveLength(1);
    expect(extractOriginalDescriptionBody(injected)).toBe(SAMPLE_DESC);
  });

  it("preserves the operator description verbatim including multi-line and markdown-like text", () => {
    const multi = [
      "Please fix ## Mission drift.",
      "",
      "Also handle:",
      "- empty state",
      "- **Created:** in body text",
    ].join("\n");

    const injected = applyOriginalDescription(sampleSpec(), multi);
    expect(extractOriginalDescriptionBody(injected)).toBe(multi);
    // Verbatim body must not strip operator markdown-looking lines
    expect(injected).toContain("Please fix ## Mission drift.");
    expect(injected).toContain("- **Created:** in body text");
  });

  it("replaces a paraphrased Original Description with the verbatim task description", () => {
    const withParaphrase = sampleSpec({ withOriginal: true, originalBody: "planner rewrote this" });
    const injected = applyOriginalDescription(withParaphrase, SAMPLE_DESC);

    expect(extractOriginalDescriptionBody(injected)).toBe(SAMPLE_DESC);
    expect(injected).not.toContain("planner rewrote this");
    expect(injected.match(/## Original Description/g)).toHaveLength(1);
  });

  it("is idempotent when the section already matches with markers", () => {
    const once = applyOriginalDescription(sampleSpec(), SAMPLE_DESC);
    const twice = applyOriginalDescription(once, SAMPLE_DESC);
    expect(twice).toBe(once);
  });

  it("appends the section when the prompt has no ## headings", () => {
    const bare = "# FN-1: Title\n\nSome body without sections.\n";
    const injected = applyOriginalDescription(bare, SAMPLE_DESC);
    expect(injected).toContain(ORIGINAL_DESCRIPTION_HEADING);
    expect(extractOriginalDescriptionBody(injected)).toBe(SAMPLE_DESC);
    expect(injected.indexOf(ORIGINAL_DESCRIPTION_HEADING)).toBeGreaterThan(injected.indexOf("# FN-1"));
  });

  it("returns empty input unchanged", () => {
    expect(applyOriginalDescription("", SAMPLE_DESC)).toBe("");
  });

  /*
  FNXC:OriginalDescriptionInPrompt 2026-07-15-00:40:
  Greptile P1: embedded H2 in the operator description must not end the section.
  A description update must replace the full body without leaving a duplicated suffix.

  FNXC:SpecShapeRepair 2026-12-16-16:40 (RUFU-752):
  This test used to assert the RAW description verbatim inside the region and TWO structural
  `## Mission` headings (one copied into the region, one authored). RUFU-752 removed that contract:
  the transfer now demotes every copied level-2 heading one level, so the region carries `### `
  copies and exactly one structural `## Mission` remains. Every operator-prose assertion below is
  kept — demotion changes heading levels, never words.
  */
  it("does not corrupt PROMPT.md when the description contains embedded ## headings", () => {
    const withEmbeddedH2 = [
      "Please keep this request intact.",
      "",
      "## Required behavior",
      "",
      "- blank board stays fixed",
      "- mobile Android included",
      "",
      "## Mission",
      "",
      "Note: this H2 is operator prose, not the PROMPT Mission section.",
    ].join("\n");

    // Planner-written section without markers, body already contains embedded H2s.
    const plannerWritten = sampleSpec({
      withOriginal: true,
      originalBody: withEmbeddedH2,
      marked: false,
    });

    // First apply pins markers and the DEMOTED body (embedded H2s become H3 inside the region).
    const once = applyOriginalDescription(plannerWritten, withEmbeddedH2);
    const demotedBody = [
      "Please keep this request intact.",
      "",
      "### Required behavior",
      "",
      "- blank board stays fixed",
      "- mobile Android included",
      "",
      "### Mission",
      "",
      "Note: this H2 is operator prose, not the PROMPT Mission section.",
    ].join("\n");
    expect(extractOriginalDescriptionBody(once)).toBe(demotedBody);
    expect(once).toContain(ORIGINAL_DESCRIPTION_START_MARKER);
    expect(once.match(/## Original Description/g)).toHaveLength(1);
    // The copied Mission is demoted inside the region; only the structural one remains at H2.
    expect(once.match(/^## Mission\s*$/gm)?.length).toBe(1);
    expect(once).toContain("### Mission");
    expect(once).toContain("## Before → After Transformation");
    // Structural Mission is outside the markers.
    const endMarkerIdx = once.indexOf(ORIGINAL_DESCRIPTION_END_MARKER);
    expect(once.indexOf("Implement the fix across desktop and mobile", endMarkerIdx)).toBeGreaterThan(
      endMarkerIdx,
    );

    // Description update (greptile corruption path): new text with more H2s.
    const updated = [
      withEmbeddedH2,
      "",
      "## Extra section from operator",
      "more text",
    ].join("\n");
    const twice = applyOriginalDescription(once, updated);
    expect(extractOriginalDescriptionBody(twice)).toBe(demoteOriginalDescriptionHeadingLevels(updated));
    expect(twice.match(/## Original Description/g)).toHaveLength(1);
    expect(twice.match(/^## Mission\s*$/gm)?.length).toBe(1);
    // No duplicated leftover suffix from the previous body; the operator prose survives at H3.
    expect(twice.split("### Required behavior").length - 1).toBe(1);
    expect(twice.split("Note: this H2 is operator prose").length - 1).toBe(1);
    expect(twice.split("### Extra section from operator").length - 1).toBe(1);
  });

  it("uses the first H2 for an unmarked section when operator text is unavailable", () => {
    const bodyWithUnknownH2 = "Intro\n\n## Required behavior\n\n- do the thing";
    const unmarked = sampleSpec({ withOriginal: true, originalBody: bodyWithUnknownH2, marked: false });
    expect(extractOriginalDescriptionBody(unmarked)).toBe("Intro");
  });

  it("preserves a custom section after an unmarked non-empty description", () => {
    const prompt = `# Task: FN-8659\n\n## Original Description\n\n${SAMPLE_DESC}\n\n## Product Overview\n\nCustom planner context.\n\n## Before → After Transformation\n\n- before\n`;
    const once = applyOriginalDescription(prompt, SAMPLE_DESC);

    expect(once).toContain("## Product Overview\n\nCustom planner context.");
    expect(applyOriginalDescription(once, SAMPLE_DESC)).toBe(once);
  });

  it("preserves a custom section after an unmarked empty description", () => {
    const prompt = "# Task: FN-8659\n\n## Original Description\n\n\n## Product Overview\n\nCustom planner context.\n\n## Mission\n\nShip it.\n";
    const once = applyOriginalDescription(prompt, "   ");

    expect(once).toContain("## Product Overview\n\nCustom planner context.");
    expect(applyOriginalDescription(once, "   ")).toBe(once);
  });

  it("preserves a custom section whose title collides with operator prose", () => {
    const description = "Operator context:\n## Product Overview\nKeep this as prose.";
    const prompt = `# Task: FN-8659\n\n## Original Description\n\n${description}\n\n## Product Overview\n\nCustom planner context.\n\n## Mission\n\nShip it.\n`;
    const once = applyOriginalDescription(prompt, description);

    /*
    FNXC:SpecShapeRepair 2026-12-16-17:00 (RUFU-752): the stored body is the DEMOTED one — the
    copied `## Product Overview` becomes `### Product Overview` inside the region, which is exactly
    what keeps it from colliding with the structural section below. Alignment and preservation are
    unchanged.
    */
    expect(once).toContain(`${ORIGINAL_DESCRIPTION_START_MARKER}\n${demoteOriginalDescriptionHeadingLevels(description)}\n${ORIGINAL_DESCRIPTION_END_MARKER}`);
    expect(once).toContain("## Product Overview\n\nCustom planner context.");
    expect(applyOriginalDescription(once, description)).toBe(once);
  });

  it("inserts Original Description above a leading custom section", () => {
    const prompt = "# Task: FN-8659\n\n## Product Overview\n\nCustom planner context.\n\n## Mission\n\nShip it.\n";
    const once = applyOriginalDescription(prompt, SAMPLE_DESC);

    expect(once.indexOf(ORIGINAL_DESCRIPTION_HEADING)).toBeLessThan(once.indexOf("## Product Overview"));
    expect(once).toContain("## Product Overview\n\nCustom planner context.");
    expect(applyOriginalDescription(once, SAMPLE_DESC)).toBe(once);
  });

  it("keeps marker-bounded sections unchanged", () => {
    const marked = sampleSpec({ withOriginal: true, originalBody: SAMPLE_DESC, marked: true });
    expect(applyOriginalDescription(marked, SAMPLE_DESC)).toBe(marked);
  });

  it("preserves What This Delivers when an unmarked description cannot align", () => {
    const summary = "Operators can confirm the planned outcome before reading technical details.";
    const prompt = `# Task: FN-195\n\n## Original Description\n\nPlanner paraphrase that does not align.\n\n## What This Delivers\n\n${summary}\n\n## Before → After Transformation\n\n- **Before:** intent is buried\n`;
    const rewritten = applyOriginalDescription(prompt, SAMPLE_DESC);

    expect(extractOriginalDescriptionBody(rewritten)).toBe(SAMPLE_DESC);
    expect(rewritten).toContain(`## What This Delivers\n\n${summary}`);
    expect(rewritten).toContain("## Before → After Transformation");
  });

  it("preserves a marker-bounded product summary byte-identically", () => {
    const summary = "Operators see the expected outcome at a glance.\n\n- No technical jargon";
    const prompt = `# Task: FN-195\n\n${buildOriginalDescriptionSection("planner paraphrase")}\n## What This Delivers\n\n${summary}\n\n## Mission\n\nImplement it.\n`;
    const rewritten = applyOriginalDescription(prompt, SAMPLE_DESC);

    expect(rewritten).toContain(`## What This Delivers\n\n${summary}`);
  });

  it("inserts Original Description above a leading What This Delivers section", () => {
    const prompt = "# Task: FN-195\n\n## What This Delivers\n\nOperators can confirm the outcome.\n\n## Mission\n\nImplement it.\n";
    const rewritten = applyOriginalDescription(prompt, SAMPLE_DESC);

    expect(rewritten.indexOf(ORIGINAL_DESCRIPTION_HEADING)).toBeLessThan(
      rewritten.indexOf("## What This Delivers"),
    );
    expect(rewritten).toContain("## What This Delivers\n\nOperators can confirm the outcome.");
  });

  it("uses the allowlist-priority tiebreak after alignment failure", () => {
    const prompt = "# Task: FN-8659\n\n## Original Description\n\nPlanner rewrite has no matching opening line.\n\n## Mission\n\nEarlier lower-priority heading.\n\n## Before → After Transformation\n\nChosen by allowlist priority.\n";
    const once = applyOriginalDescription(prompt, "Operator opening line.");

    // FNXC:OriginalDescriptionInPrompt 2026-08-01-05:18: Historical priority selects the later
    // Before heading, so the earlier Mission remains in the unmarked body being replaced.
    expect(once).not.toContain("Earlier lower-priority heading.");
    expect(once).toContain("## Before → After Transformation\n\nChosen by allowlist priority.");
    expect(once.indexOf(ORIGINAL_DESCRIPTION_END_MARKER)).toBeLessThan(
      once.indexOf("## Before → After Transformation"),
    );
    expect(applyOriginalDescription(once, "Operator opening line.")).toBe(once);
  });

  it("does not trust unsafe partial alignment before an embedded operator H2", () => {
    const description = "Opening line.\n\n## Mission\n\nThis is operator prose.";
    const prompt = "# Task: FN-8659\n\n## Original Description\n\nOpening line.\n\nPlanner changed this line.\n\n## Mission\n\nThis is operator prose.\n\n## Product Overview\n\nCustom planner context.\n\n## Before → After Transformation\n\nStructural boundary.\n";
    const once = applyOriginalDescription(prompt, description);

    // The unmatched description still has an H2, so the legacy tiebreak—not Mission—sets the bound.
    expect(once.indexOf(ORIGINAL_DESCRIPTION_END_MARKER)).toBeLessThan(
      once.indexOf("## Before → After Transformation"),
    );
    expect(once).not.toContain("Planner changed this line.");
    expect(applyOriginalDescription(once, description)).toBe(once);
  });

  it("uses safe partial alignment after every embedded operator H2 was consumed", () => {
    const description = "Opening line.\n\n## Mission\n\nOperator prose after the H2.";
    const prompt = "# Task: FN-8659\n\n## Original Description\n\nOpening line.\n\n## Mission\n\nPlanner divergence after the embedded H2.\n\n## Product Overview\n\nCustom planner context.\n\n## Before → After Transformation\n\nStructural boundary.\n";
    const once = applyOriginalDescription(prompt, description);

    expect(once).toContain("## Product Overview\n\nCustom planner context.");
    expect(once.indexOf(ORIGINAL_DESCRIPTION_END_MARKER)).toBeLessThan(
      once.indexOf("## Product Overview"),
    );
    expect(applyOriginalDescription(once, description)).toBe(once);
  });

  it("keeps an embedded operator H2 inside the aligned body before a custom section", () => {
    const description = "Opening line.\n\n## Mission\n\nThis is operator prose.";
    const prompt = `# Task: FN-8659\n\n## Original Description\n\n${description}\n\n## Product Overview\n\nCustom planner context.\n\n## Before → After Transformation\n\nStructural boundary.\n`;
    const once = applyOriginalDescription(prompt, description);

    /*
    FNXC:SpecShapeRepair 2026-12-16-17:00 (RUFU-752): the stored body is now the DEMOTED one —
    the copied `## Mission` becomes `### Mission` inside the region. The alignment contract this
    test owns (the embedded H2 stays inside the section, the custom section survives) is unchanged.
    */
    expect(extractOriginalDescriptionBody(once, description)).toBe(demoteOriginalDescriptionHeadingLevels(description));
    expect(once).toContain("## Product Overview\n\nCustom planner context.");
    expect(applyOriginalDescription(once, description)).toBe(once);
  });

  it("anchors insertion above a colliding leading custom heading", () => {
    const description = "Operator context:\n## Product Overview\nKeep this as prose.";
    const prompt = "# Task: FN-8659\n\n## Product Overview\n\nCustom planner context.\n\n## Mission\n\nShip it.\n";
    const once = applyOriginalDescription(prompt, description);

    expect(once.indexOf(ORIGINAL_DESCRIPTION_HEADING)).toBeLessThan(once.indexOf("## Product Overview"));
    expect(once).toContain("## Product Overview\n\nCustom planner context.");
    expect(applyOriginalDescription(once, description)).toBe(once);
  });

  it("declares marker encoding and repairs quoted end markers without duplicating operator prose", () => {
    const description = [
      "Operator context.",
      ORIGINAL_DESCRIPTION_END_MARKER,
      "",
      "## Do NOT",
      "operator-owned sentinel",
    ].join("\n");
    const prompt = sampleSpec();
    const once = applyOriginalDescription(prompt, description);
    const start = once.indexOf(ORIGINAL_DESCRIPTION_START_MARKER);
    const resolution = resolveOriginalDescriptionEnd(
      once,
      start + ORIGINAL_DESCRIPTION_START_MARKER.length,
    );

    expect(once).toContain(`${ORIGINAL_DESCRIPTION_START_MARKER}\n${ORIGINAL_DESCRIPTION_ENCODING_MARKER}`);
    expect(resolution.resolved).toBe(true);
    expect(once.slice(start + ORIGINAL_DESCRIPTION_START_MARKER.length, resolution.end))
      .not.toContain(ORIGINAL_DESCRIPTION_END_MARKER);
    /*
    FNXC:SpecShapeRepair 2026-12-16-17:00 (RUFU-752): the stored body is the DEMOTED one — the
    copied `## Do NOT` becomes `### Do NOT`. The encoding/quote-repair contract this test owns is
    unchanged; `operator-owned sentinel` below still counts the raw sentinel line, which demotion
    never touches.
    */
    expect(extractOriginalDescriptionBody(once)).toBe(demoteOriginalDescriptionHeadingLevels(description));
    expect(once.split("operator-owned sentinel")).toHaveLength(2);
    expect(applyOriginalDescription(once, description)).toBe(once);
  });

  it("repairs a corrupted P3-a region before later description updates preserve planner marker quotes", () => {
    const oldSuffix = "legacy operator suffix sentinel";
    const trueDescription = [
      "legacy operator prefix",
      ORIGINAL_DESCRIPTION_END_MARKER,
      "",
      "## What This Delivers",
      "",
      oldSuffix,
      "",
      "## Do NOT",
      "old operator restriction",
    ].join("\n");
    const corrupted = [
      "# Task: FN-9272",
      "",
      ORIGINAL_DESCRIPTION_HEADING,
      "",
      ORIGINAL_DESCRIPTION_START_MARKER,
      "legacy operator prefix",
      ORIGINAL_DESCRIPTION_END_MARKER,
      "",
      "## What This Delivers",
      "",
      oldSuffix,
      "",
      "## Do NOT",
      "old operator restriction",
      ORIGINAL_DESCRIPTION_END_MARKER,
      "",
      "## What This Delivers",
      "",
      "Planner summary.",
      "",
      "Planner prose quoting a marker:",
      ORIGINAL_DESCRIPTION_END_MARKER,
      "",
      "## Mission",
      "",
      "Repair the boundary.",
      "",
      "## Do NOT",
      "",
      "Planner restriction.",
    ].join("\n");

    const repaired = applyOriginalDescription(corrupted, trueDescription);
    const updatedDescription = "A replacement operator description.";
    const updated = applyOriginalDescription(repaired, updatedDescription);

    /*
    FNXC:SpecShapeRepair 2026-12-16-17:00 (RUFU-752): the repaired region stores the DEMOTED
    body; the known-body repair itself (level-insensitive comparison) still resolves the corrupted
    region at the SAME end marker, and every other contract below is unchanged.
    */
    expect(extractOriginalDescriptionBody(repaired, trueDescription)).toBe(demoteOriginalDescriptionHeadingLevels(trueDescription));
    expect(repaired.split(oldSuffix)).toHaveLength(2);
    expect(extractOriginalDescriptionBody(updated, updatedDescription)).toBe(updatedDescription);
    expect(updated).toContain("Planner prose quoting a marker:");
    expect(updated).toContain(`${ORIGINAL_DESCRIPTION_END_MARKER}\n\n## Mission`);
    expect(updated).toContain("Planner restriction.");
    expect(canonicalizePlan(updated).status).toBe("available");
  });

  it("round-trips reserved tokens and escape-prefix text through the declared codec", () => {
    const bodies = [
      "plain prose",
      ORIGINAL_DESCRIPTION_START_MARKER,
      ORIGINAL_DESCRIPTION_END_MARKER,
      ORIGINAL_DESCRIPTION_ENCODING_MARKER,
      ORIGINAL_DESCRIPTION_ESCAPE_PREFIX,
      `${ORIGINAL_DESCRIPTION_ESCAPE_PREFIX}end -->`,
      "prefix fusion-original-description:en",
      " leading\r\ntrailing  \n",
      "   ",
      "",
    ];
    for (const body of bodies) {
      expect(decodeOriginalDescriptionBody(encodeOriginalDescriptionBody(body))).toBe(body);
    }
  });

  it("keeps hygiene-before-fingerprint stable across a second pass", () => {
    const planner = `# Task: FN-8659\n\n## Original Description\n\n${SAMPLE_DESC}\n\n## Product Overview\n\nCustom planner context.\n\n## Mission\n\nShip it.\n`;
    const once = applyOriginalDescription(planner, SAMPLE_DESC);
    const twice = applyOriginalDescription(once, SAMPLE_DESC);

    expect(computePlanApprovalFingerprint(twice)).toBe(computePlanApprovalFingerprint(once));
    expect(twice).toBe(once);
  });
});

/*
FNXC:OriginalDescriptionInPrompt 2026-11-20-23:55 (RUFU-775):
Two invariants that a single description edit used to destroy, asserted at the policy seam.

1. A duplicate-redirect-only PROMPT.md is the verdict itself. `parseExplicitDuplicateMarker` recognizes
   it only when the whole document is one non-blank line, so any spliced section un-parks the card and
   the engine reads a parked duplicate as a plan (the FN-8600 re-plan loop that module documents).
   Observed on RUFU-774: a 20 B marker survived the prompt write and was re-injected by the next
   description write. The guard is asserted for BOTH write modes because it is unconditional by design.

2. A recorded Original Description is a record, and only `authoritative` may republish it.
   `preserve-recorded` is the mode for cosmetic sync paths that hold a newer row value but not the
   operator's intent.

Assertions go through the parser and the returned bytes, never through source comments.
*/
describe("original description policy: duplicate-marker and write-mode authority (RUFU-775)", () => {
  const MARKER_ID = "FN-5211";
  const OPERATOR_TEXT = "Operator's verbatim intake request.";
  const PLANNER_TEXT = "Planner's later summary of the same card.";

  /** Every shape the parser accepts as a redirect-only document, including its whitespace wrappers. */
  const markerOnlyDocuments: Array<[label: string, content: string]> = [
    ["canonical with trailing newline", `DUPLICATE: ${MARKER_ID}\n`],
    ["no trailing newline", `DUPLICATE: ${MARKER_ID}`],
    ["lowercase id", "duplicate: fn-5211"],
    ["surrounding spaces and blank lines", `   DUPLICATE: ${MARKER_ID}  \n\n  `],
    ["backtick-wrapped", "`DUPLICATE: FN-5211`\n"],
    ["bold-wrapped", "**DUPLICATE: FN-5211**\n"],
    ["fenced plain", "```\nDUPLICATE: FN-5211\n```\n"],
    ["fenced with language", "```text\nDUPLICATE: FN-5211\n```"],
  ];

  it.each(markerOnlyDocuments)(
    "returns the marker-only document byte-for-byte: %s",
    (_label, content) => {
      expect(parseExplicitDuplicateMarker(content)?.canonicalId).toBe(MARKER_ID);

      for (const result of [
        applyOriginalDescription(content, PLANNER_TEXT),
        applyOriginalDescription(content, PLANNER_TEXT, "authoritative"),
        applyOriginalDescription(content, PLANNER_TEXT, "preserve-recorded"),
        applyOriginalDescription(content, ""),
      ]) {
        expect(result).toBe(content);
        expect(parseExplicitDuplicateMarker(result)?.canonicalId).toBe(MARKER_ID);
        expect(isDuplicateRedirectOnlyPrompt(result)).toBe(true);
      }
    },
  );

  it("still runs hygiene when the marker line shares the document with real headings", () => {
    // The guard is about document SHAPE, not the word: two non-blank lines is no longer a verdict.
    const mixed = `DUPLICATE: ${MARKER_ID}\n\n# Task: FN-1001 - Real spec\n\n## Mission\n\nWork.\n`;
    expect(parseExplicitDuplicateMarker(mixed)).toBeNull();

    const injected = applyOriginalDescription(mixed, OPERATOR_TEXT);
    expect(injected).not.toBe(mixed);
    expect(extractOriginalDescriptionBody(injected)).toBe(OPERATOR_TEXT);
  });

  it("preserve-recorded leaves an already-recorded body untouched under a different description", () => {
    const recorded = sampleSpec({ withOriginal: true, marked: true, originalBody: OPERATOR_TEXT });

    const preserved = applyOriginalDescription(recorded, PLANNER_TEXT, "preserve-recorded");

    expect(preserved).toBe(recorded);
    expect(extractOriginalDescriptionBody(preserved)).toBe(OPERATOR_TEXT);
    expect(preserved).not.toContain(PLANNER_TEXT);
    expect(preserved.match(/## Original Description/g)).toHaveLength(1);
  });

  it("preserve-recorded preserves an unmarked planner-written body too", () => {
    const recorded = sampleSpec({ withOriginal: true, originalBody: OPERATOR_TEXT });

    expect(applyOriginalDescription(recorded, PLANNER_TEXT, "preserve-recorded")).toBe(recorded);
  });

  it("preserve-recorded still inserts the section when the spec has none", () => {
    const bare = sampleSpec();
    expect(extractOriginalDescriptionBody(bare)).toBeNull();

    const injected = applyOriginalDescription(bare, OPERATOR_TEXT, "preserve-recorded");

    expect(extractOriginalDescriptionBody(injected)).toBe(OPERATOR_TEXT);
    expect(injected.match(/## Original Description/g)).toHaveLength(1);
    // A second preserve-recorded pass now sees a recorded region and refuses its own work.
    expect(applyOriginalDescription(injected, PLANNER_TEXT, "preserve-recorded")).toBe(injected);
  });

  it("authoritative still republishes the verbatim operator text over a paraphrase", () => {
    const recorded = sampleSpec({ withOriginal: true, marked: true, originalBody: OPERATOR_TEXT });

    // Same input, opposite authority: this contrast is the mode split, pinned from both directions.
    expect(applyOriginalDescription(recorded, PLANNER_TEXT, "preserve-recorded")).toBe(recorded);

    const republished = applyOriginalDescription(recorded, PLANNER_TEXT, "authoritative");
    expect(republished).not.toBe(recorded);
    expect(extractOriginalDescriptionBody(republished)).toBe(PLANNER_TEXT);
    // The pre-existing 2-argument call shape defaults to authoritative.
    expect(applyOriginalDescription(recorded, PLANNER_TEXT)).toBe(republished);
  });

  it("leaves a marker-only document unchanged through the Frontend UX hygiene tail", () => {
    const marker = `DUPLICATE: ${MARKER_ID}\n`;
    // By construction: a marker-only file has no `## File Scope`, so the same finalisation tail that
    // runs applyFrontendUxCriteria after the Original Description injection parses an empty scope and
    // returns its input untouched. Asserted rather than assumed (RUFU-775 Step 3).
    expect(applyFrontendUxCriteria(marker)).toBe(marker);
  });
});

/*
FNXC:PromptSectionVocabulary 2026-12-09-11:01 (RUFU-948):
RUFU-536's review finding `bypass-writer-classification-missing` named a second, real coupling:
PREFERRED_SECTION_TERMINATORS answered BOTH "is this H2 a real section?" (role A) and "where does
an unmarked section end?" (role B), so one vocabulary edit could silently move a replace span.
These tests pin the split: the derived terminator list equals the flagged vocabulary view, a
role-A-only entry cannot move the role B scan, and the injector-owned headers are deliberately
in neither role. Per AGENTS.md these assert the resolved spans and membership outcomes, never a
comment or a source sentence.
*/
describe("prompt section vocabulary: two roles, one ordered source (RUFU-948)", () => {
  it("derives PREFERRED_SECTION_TERMINATORS from the flagged vocabulary in template order", () => {
    // Every entry must answer the role B flag explicitly - no default exists.
    for (const entry of PROMPT_SECTION_VOCABULARY) {
      expect(typeof entry.terminatesUnmarkedSection).toBe("boolean");
    }
    // Today every entry is an unmarked terminator, so the derived list equals the full vocabulary
    // pattern list, byte-identical to the pre-split array for every consumer.
    const expected = PROMPT_SECTION_VOCABULARY
      .filter((entry) => entry.terminatesUnmarkedSection)
      .map((entry) => entry.pattern);
    expect(PREFERRED_SECTION_TERMINATORS).toEqual(expected);
    expect(PREFERRED_SECTION_TERMINATORS).toHaveLength(PROMPT_SECTION_VOCABULARY.length);
  });

  it("role A accepts a heading a role-A-only entry describes while the role B scan keeps its span", () => {
    const synthetic: readonly PromptSectionVocabularyEntry[] = [
      { pattern: /^##\s+Real Section\s*$/im, terminatesUnmarkedSection: true },
      { pattern: /^##\s+Membership Only\s*$/im, terminatesUnmarkedSection: false },
    ];
    // Role A: the non-terminator entry is still a known section.
    expect(isKnownPromptSectionHeadingIn("## Membership Only", synthetic)).toBe(true);
    expect(isKnownPromptSectionHeadingIn("## Real Section", synthetic)).toBe(true);
    // Role B: the same entry cannot terminate an unmarked span. A text whose ONLY heading is the
    // role-A-only one resolves to no terminator (-1) - the span does not move.
    const onlyMembership = "body text\n\n## Membership Only\n\nprose\n";
    expect(findPreferredSectionTerminatorOffsetIn(onlyMembership, synthetic)).toBe(-1);
    // Priority stays template order even when the non-terminator heading appears FIRST in the text.
    const both = "body\n\n## Membership Only\n\nprose\n\n## Real Section\n\nmore\n";
    const offset = findPreferredSectionTerminatorOffsetIn(both, synthetic);
    expect(both.slice(offset).startsWith("## Real Section")).toBe(true);
    expect(both.slice(offset).startsWith("## Membership Only")).toBe(false);
  });

  it("keeps the injector-owned headers out of both roles, with the stated consequence", () => {
    // Measured decision (RUFU-948): these engine-injected headers are in NEITHER role. Consequence
    // asserted here: they are not known sections, and an unmarked span does not terminate at them.
    for (const heading of ["## Review Advisory Notes", "## Workflow Step Failure", "## Workflow Revision Instructions"]) {
      expect(isKnownPromptSectionHeading(heading)).toBe(false);
      expect(findPreferredSectionTerminatorOffsetIn(`${heading}\nbody\n`, PROMPT_SECTION_VOCABULARY)).toBe(-1);
    }
    // The vocabulary they ride in does contain real sections; membership is unchanged for them.
    expect(isKnownPromptSectionHeading("## Plan Premises")).toBe(true);
    expect(isKnownPromptSectionHeading("## Wholly Synthetic Section")).toBe(false);
  });

  it("resolves a marked region followed by ## Plan Premises (the RUFU-536 vocabulary entry)", () => {
    const marked =
      `# Task\n\n## Original Description\n\n${ORIGINAL_DESCRIPTION_START_MARKER}\nOperator body\n${ORIGINAL_DESCRIPTION_END_MARKER}\n\n` +
      "## Plan Premises\n\nPremise one.\n";
    expect(extractOriginalDescriptionBody(marked)).toBe("Operator body");
  });

  it("an aligned unmarked span ends at the first following H2, keeping unlisted custom sections intact", () => {
    const doc =
      "# Task\n\n## Original Description\n\nBody one\nBody two\n\n" +
      "## Plan Premises\n\nPremise text.\n\n" +
      "## Custom Unlisted Section\n\nCustom prose.\n";
    const result = applyOriginalDescription(doc, "Body one\nBody two");
    // The region resolved to the FIRST following H2 (document order, alignment proved the boundary),
    // not to whichever template-order pattern happens to sort first.
    expect(result).toContain("## Plan Premises");
    expect(result).toContain("## Custom Unlisted Section");
    expect(result.indexOf("## Plan Premises")).toBeLessThan(result.indexOf("## Custom Unlisted Section"));
    expect(extractOriginalDescriptionBody(result)).toBe("Body one\nBody two");
    expect(result.match(/## Original Description/g)).toHaveLength(1);
  });

  it("an unaligned unmarked span falls to template-order priority, skipping unlisted headings", () => {
    // The paraphrased body defeats alignment (matched=0, no safe fallthrough), so role B decides:
    // the scan walks template order and skips the unlisted custom heading entirely.
    const doc =
      "# Task\n\n## Original Description\n\nParaphrased text\n\n" +
      "## Custom Unlisted Section\n\nDetails.\n\n" +
      "## Mission\n\nMission prose.\n";
    // Extract with the recorded operator body proves the span: the paraphrased document does not
    // align, so role B decides and the body runs THROUGH the unlisted heading up to ## Mission.
    expect(extractOriginalDescriptionBody(doc, "Body one\nBody two")).toBe(
      "Paraphrased text\n\n## Custom Unlisted Section\n\nDetails.",
    );
  });
});

/*
FNXC:SpecShapeRepair 2026-12-16-16:45 (RUFU-752):
Symptom Verification (A) at the core seam. The operator's instruction: a heading brought in with
the description is demoted one level at the transfer, so the duplicate-section class is never
produced again. These assertions pin the demotion, its idempotency, the lock/approval neutrality,
the fence and CRLF preservation, and the Step-shape exception that keeps `parseStepHeadings` from
manufacturing a phantom step.
*/
describe("RUFU-752 demotion of copied headings (Symptom Verification A)", () => {
  it("demotes a copied ## File Scope inside the region and keeps every operator word", () => {
    const description = [
      "Operator context.",
      "",
      "## File Scope",
      "",
      "- packages/core/src/tasks/original-description-policy.ts",
      "- packages/engine/src/triage.ts",
    ].join("\n");
    const applied = applyOriginalDescription(sampleSpec(), description);

    const regionStart = applied.indexOf(ORIGINAL_DESCRIPTION_START_MARKER);
    const regionEnd = applied.indexOf(ORIGINAL_DESCRIPTION_END_MARKER);
    expect(regionStart).toBeGreaterThan(-1);
    const region = applied.slice(regionStart, regionEnd);
    // The copied heading is structure-free inside the region...
    expect(region).toContain("### File Scope");
    expect(region).not.toMatch(/^## File Scope\s*$/m);
    // ...and the operator's words survive verbatim.
    expect(region).toContain("Operator context.");
    expect(region).toContain("- packages/core/src/tasks/original-description-policy.ts");
    expect(region).toContain("- packages/engine/src/triage.ts");

    // Applying twice is byte-identical (the idempotency early return sees the demoted body).
    expect(applyOriginalDescription(applied, description)).toBe(applied);

    // The demoted region is publishable and the lock reads the same verdict as the control.
    expect(inspectPromptDocument(applied).ok).toBe(true);
    expect(canonicalizePlan(applied).contentHash).toBe(canonicalizePlan(sampleSpec()).contentHash);
  });

  it("leaves the approval fingerprint unchanged for a demoted region", () => {
    const description = "Context.\n\n## Mission\n\nOperator note.\n\n## Steps\n\n- one\n";
    const applied = applyOriginalDescription(sampleSpec(), description);
    expect(computePlanApprovalFingerprint(applied)).toBe(computePlanApprovalFingerprint(sampleSpec()));
  });

  it("keeps a quoted ## Original Description from reading as a second authored heading", () => {
    const description = "Wrapper text.\n\n## Original Description\n\ninner quote.\n";
    const applied = applyOriginalDescription(sampleSpec(), description);
    const report = inspectPromptDocument(applied, { originalDescription: description });
    expect(report.ok).toBe(true);
    expect(report.issues.some((issue) => issue.kind === "original-description-heading-duplicated")).toBe(false);
  });

  it("never demotes a Step-shaped level-2 heading, and no step is parsed in either region shape", () => {
    // The hazard: `parseStepHeadings` reads `### Step N` through a source that masks only a
    // RESOLVABLE region, so demoting a copied `## Step 1: ...` could manufacture a phantom step.
    const description = "Context.\n\n## Step 1: do it\n\nmore.\n";

    const marked = applyOriginalDescription(sampleSpec(), description);
    const regionStart = marked.indexOf(ORIGINAL_DESCRIPTION_START_MARKER);
    const regionEnd = marked.indexOf(ORIGINAL_DESCRIPTION_END_MARKER);
    expect(marked.slice(regionStart, regionEnd)).toContain("## Step 1: do it");
    expect(parseStepHeadings(marked)).toEqual([]);

    // Unmarked shape: the region cannot be masked, so the H2 stays visible — and an H2 `## Step 1`
    // is neither a step heading (that reads `### Step N`) nor a lock alias, so nothing is parsed.
    const unmarked =
      "# Task: FN-1\n\n## Original Description\n\n## Step 1: do it\n\nmore.\n\n## Mission\n\nShip.\n";
    expect(unmarked).toContain("## Step 1: do it");
    expect(parseStepHeadings(unmarked)).toEqual([]);
    // And the demotion helper itself leaves the Step shape alone.
    expect(demoteOriginalDescriptionHeadingLevels("## Step 1: do it")).toBe("## Step 1: do it");
    expect(demoteOriginalDescriptionHeadingLevels("## Step 12: do it")).toBe("## Step 12: do it");
  });

  it("preserves fenced code blocks byte-for-byte and a CRLF body loses no bytes", () => {
    const description = [
      "Context.",
      "",
      "```md",
      "## Not a heading inside the fence",
      "```",
    ].join("\n");
    const applied = applyOriginalDescription(sampleSpec(), description);
    expect(applied).toContain("## Not a heading inside the fence");

    const crlf = "a\r\n\r\n## Mission\r\n\r\nbody\r\n";
    const crlfApplied = applyOriginalDescription(sampleSpec(), crlf);
    expect(crlfApplied).toContain("### Mission\r\n");
    expect(crlfApplied).toContain("a\r\n");
  });

  it("never touches H1, H3+, or non-heading text", () => {
    const body = "# Title\n\n### Already three\n\n#### Four\n\n##Two no space\n\nplain ## inline\n";
    expect(demoteOriginalDescriptionHeadingLevels(body)).toBe(body);
    expect(demoteOriginalDescriptionHeadingLevels("## Two\n")).toBe("### Two\n");
  });
});
