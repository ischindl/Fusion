import { describe, expect, it } from "vitest";
import {
  MAX_REMEDIATION_BODY_CHARS,
  MAX_REMEDIATION_DETAIL_CHARS,
  MAX_REMEDIATION_HEADLINE_CHARS,
  composeRemediationBody,
  composeRemediationTitle,
  containsRemediationTruncationNotice,
  remediationMarkerCount,
  remediationTruncationNotices,
  stripRemediationPrefixes,
} from "../tasks/remediation-composition.js";

/*
FNXC:RemediationGrowth 2026-11-23-03:01 (RUFU-865):
These cases encode the measured failure shape from project `stash`: a chain whose title carried eight
`Fix:` markers and whose body reached 56,257 characters. Every assertion here is about the DATA SHAPE of
generated text, because that shape — not the build — was the reported defect.
*/

describe("stripRemediationPrefixes", () => {
  it("reduces an 8-deep legacy chain to bare text and is idempotent", () => {
    const contaminated = `${"Fix: ".repeat(8)}Folder-share agent MCP access and skill discovery`;
    const stripped = stripRemediationPrefixes(contaminated);
    expect(stripped).toBe("Folder-share agent MCP access and skill discovery");
    expect(stripRemediationPrefixes(stripped)).toBe(stripped);
    expect(remediationMarkerCount(stripped)).toBe(0);
  });

  it("reduces an accumulated composed chain and is idempotent", () => {
    const contaminated = "Fix #7 of STAS-356: Fix #6 of STAS-355: Fix #5 of STAS-354: resolver error";
    const stripped = stripRemediationPrefixes(contaminated);
    expect(stripped).toBe("resolver error");
    expect(stripRemediationPrefixes(stripped)).toBe(stripped);
  });

  it("strips a terminal marker that has no text after its colon", () => {
    expect(stripRemediationPrefixes("Fix:")).toBe("");
    expect(stripRemediationPrefixes("Fix: Fix:")).toBe("");
    expect(stripRemediationPrefixes("Fix #3 of STAS-354:")).toBe("");
  });

  it("leaves an ordinary sentence alone, including one containing the word fix", () => {
    expect(stripRemediationPrefixes("Fix the lockfile drift in plugin workspaces"))
      .toBe("Fix the lockfile drift in plugin workspaces");
    expect(stripRemediationPrefixes(undefined)).toBe("");
    expect(stripRemediationPrefixes("   ")).toBe("");
  });
});

describe("composeRemediationTitle", () => {
  it("names the source by identifier and round, carrying exactly one marker", () => {
    const title = composeRemediationTitle({ sourceLabel: "STAS-356", round: 8, headline: "Folder-share agent MCP access" });
    expect(title).toBe("Fix #8 of STAS-356: Folder-share agent MCP access");
    expect(remediationMarkerCount(title)).toBe(1);
    expect((title.match(/Fix/gi) ?? []).length).toBe(1);
  });

  it("never nests, even when fed a title this function produced before", () => {
    const first = composeRemediationTitle({ sourceLabel: "STAS-352", round: 1, headline: "resolver error" });
    const reComposed = composeRemediationTitle({ sourceLabel: "STAS-354", round: 2, headline: first });
    expect(remediationMarkerCount(reComposed)).toBe(1);
    expect(reComposed).toBe("Fix #2 of STAS-354: resolver error");
    expect(reComposed).not.toContain("Fix: Fix");
  });

  it("keeps the marker count constant across rounds instead of growing it", () => {
    let headline = "Folder-share agent MCP access";
    let sourceLabel = "STAS-296";
    const counts: number[] = [];
    for (let round = 1; round <= 8; round++) {
      const title = composeRemediationTitle({ sourceLabel, round, headline });
      counts.push(remediationMarkerCount(title));
      // The next round inherits the *headline*, never the title, which is the seam that was recursive.
      headline = title;
      sourceLabel = `STAS-${300 + round}`;
    }
    expect(counts).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
  });

  it("bounds the headline at a word boundary without touching the marker", () => {
    const headline = "resolver error in mounted workspace ".repeat(20) + "tailword";
    const title = composeRemediationTitle({ sourceLabel: "STAS-356", round: 3, headline, maxChars: MAX_REMEDIATION_HEADLINE_CHARS });
    expect(title.length).toBeLessThanOrEqual(MAX_REMEDIATION_HEADLINE_CHARS);
    expect(title.startsWith("Fix #3 of STAS-356: ")).toBe(true);
    expect(title.endsWith("…")).toBe(true);
    /* The real invariant: the cut lands on a word boundary, so no displayed word is chopped in half. */
    const kept = title.slice("Fix #3 of STAS-356: ".length, -1);
    expect(headline.startsWith(kept)).toBe(true);
    expect(headline.charAt(kept.length)).toBe(" ");
  });

  it("keeps the whole headline when it already fits", () => {
    expect(composeRemediationTitle({ sourceLabel: "STAS-1", round: 1, headline: "resolver error" }))
      .toBe("Fix #1 of STAS-1: resolver error");
  });

  it("collapses whitespace and clamps a nonsensical round to the first", () => {
    expect(composeRemediationTitle({ sourceLabel: "STAS-1", round: 0, headline: "a\n  b\tc" }))
      .toBe("Fix #1 of STAS-1: a b c");
    expect(composeRemediationTitle({ sourceLabel: "STAS-1", round: Number.NaN, headline: "x" }))
      .toBe("Fix #1 of STAS-1: x");
  });

  it("labels the root by feature id when no task id exists", () => {
    const title = composeRemediationTitle({ sourceLabel: "F-MSL4FAOV-0004", round: 1, headline: "undefined case" });
    expect(title).toBe("Fix #1 of F-MSL4FAOV-0004: undefined case");
    expect(title).toMatch(/F-MSL4FAOV-0004/);
  });

  it("never emits a second marker for a headline whose own wording contains fix", () => {
    // An operator's own wording is not censored; the marker this module owns still appears exactly once.
    const title = composeRemediationTitle({ sourceLabel: "STAS-9", round: 2, headline: "Fix the flaky resolver" });
    expect(remediationMarkerCount(title)).toBe(1);
    expect(title).toBe("Fix #2 of STAS-9: Fix the flaky resolver");
  });
});

describe("composeRemediationBody", () => {
  const rootBrief = "Folder-share must expose agent MCP access and skill discovery to a mounted workspace.";

  it("does not start with its predecessor body, which is the reported append", () => {
    const round1 = composeRemediationBody({ round: 1, sourceLabel: "STAS-356", baseDescription: rootBrief, deltaText: "inverted condition in resolver" });
    const round2 = composeRemediationBody({ round: 2, sourceLabel: "STAS-357", baseDescription: rootBrief, deltaText: "stale cache after mount", priorLabel: "STAS-356" });

    expect(round2.body.startsWith(round1.body)).toBe(false);
    expect(round2.body.indexOf(round1.body)).toBe(-1);
    // The legacy formula is the shape being repaired: predecessor text first, new cause after.
    const legacyRound2 = `${round1.body}\n\nstale cache after mount`;
    expect(legacyRound2.startsWith(round1.body)).toBe(true);
    expect(round2.body.startsWith(legacyRound2.slice(0, 150))).toBe(false);
  });

  it("points at the predecessor by identifier and says its text is not repeated", () => {
    const composed = composeRemediationBody({ round: 8, sourceLabel: "STAS-357", baseDescription: rootBrief, deltaText: "x", priorLabel: "STAS-356" });
    expect(composed.body).toContain("## Round 8 delta");
    expect(composed.body).toContain("## Previous round");
    expect(composed.body).toContain("Round 7 was STAS-356");
    expect(composed.body).toContain("deliberately not repeated");
  });

  it("labels round 1 as having no earlier round to inherit from", () => {
    const composed = composeRemediationBody({ round: 1, sourceLabel: "STAS-296", baseDescription: rootBrief, deltaText: "first failure" });
    expect(composed.body).toContain("This is remediation round 1 for STAS-296");
    expect(composed.body).not.toContain("## Previous round");
    expect(composed.body).toContain(rootBrief);
  });

  it("announces a clipped delta with its cap, its original length, and where the rest lives", () => {
    const delta = "deterministic validator failure. ".repeat(600);
    const composed = composeRemediationBody({
      round: 3, sourceLabel: "STAS-355", baseDescription: rootBrief, deltaText: delta, priorLabel: "STAS-354",
    });
    expect(composed.truncated).toBe(true);
    expect(composed.truncatedSurface).toBe("delta");
    expect(composed.capChars).toBe(MAX_REMEDIATION_DETAIL_CHARS);
    expect(composed.deltaOriginalChars).toBeGreaterThan(MAX_REMEDIATION_DETAIL_CHARS);
    expect(containsRemediationTruncationNotice(composed.body)).toBe(true);
    expect(remediationTruncationNotices(composed.body)).toEqual([
      { surface: "delta", capChars: MAX_REMEDIATION_DETAIL_CHARS, originalChars: composed.deltaOriginalChars },
    ]);
    expect(composed.body).toContain(`of ${composed.deltaOriginalChars} characters`);
    expect(composed.body).toContain("the full text lives on STAS-354");
  });

  /*
  FNXC:RemediationGrowth 2026-11-23-04:25 (RUFU-865 Step 3): the mission event and the visible notice must
  quote ONE measurement. `originalChars` used to report an assembly whose delta had already been clipped, so
  a 21,600-character delta was announced on the card and recorded as ~8,300 in the event row. A reader
  comparing the two could not tell a dropped delta from a small one.
  */
  it("reports one pair: capChars and originalChars name the same surface", () => {
    const delta = "deterministic validator failure. ".repeat(600);
    const clipped = composeRemediationBody({
      round: 3, sourceLabel: "STAS-355", baseDescription: rootBrief, deltaText: delta, priorLabel: "STAS-354",
    });
    expect(clipped.originalChars).toBe(clipped.deltaOriginalChars);
    expect(clipped.originalChars).toBeGreaterThan(clipped.capChars);
    expect(remediationTruncationNotices(clipped.body)[0]?.originalChars).toBe(clipped.originalChars);
    /* The unbounded brief is longer than the brief that shipped, whichever surface got bound. */
    expect(clipped.briefOriginalChars).toBeGreaterThan(clipped.body.length);

    const briefBound = composeRemediationBody({
      round: 2, sourceLabel: "STAS-357", baseDescription: "root context sentence. ".repeat(2000), deltaText: "resolver error", priorLabel: "STAS-356",
    });
    expect(briefBound.originalChars).toBe(briefBound.briefOriginalChars);
    expect(briefBound.originalChars).toBeGreaterThan(briefBound.capChars);
    expect(remediationTruncationNotices(briefBound.body)[0]?.originalChars).toBeLessThanOrEqual(briefBound.originalChars);
  });

  it("stays silent when the delta fits, and bounds the whole brief when it does not", () => {
    const quiet = composeRemediationBody({ round: 1, sourceLabel: "STAS-352", baseDescription: rootBrief, deltaText: "resolver error" });
    expect(quiet.truncated).toBe(false);
    expect(containsRemediationTruncationNotice(quiet.body)).toBe(false);
    expect(remediationTruncationNotices(quiet.body)).toEqual([]);

    const oversizedBrief = composeRemediationBody({
      round: 2,
      sourceLabel: "STAS-357",
      baseDescription: "root context sentence. ".repeat(2000),
      deltaText: "resolver error",
      priorLabel: "STAS-356",
    });
    expect(oversizedBrief.truncated).toBe(true);
    expect(oversizedBrief.truncatedSurface).toBe("brief");
    expect(oversizedBrief.body.length).toBeLessThanOrEqual(MAX_REMEDIATION_BODY_CHARS + 200);
    expect(remediationTruncationNotices(oversizedBrief.body)).toEqual([
      { surface: "brief", capChars: MAX_REMEDIATION_BODY_CHARS, originalChars: oversizedBrief.originalChars },
    ]);
  });

  it("holds every horizon below the measured 56,257-character failure", () => {
    expect(MAX_REMEDIATION_HEADLINE_CHARS).toBe(160);
    expect(MAX_REMEDIATION_DETAIL_CHARS).toBe(8_000);
    expect(MAX_REMEDIATION_BODY_CHARS).toBeLessThan(56_257);
  });

  it("grows by a constant per round instead of by the whole history", () => {
    const rootBriefLong = "root requirement sentence. ".repeat(200);
    let priorLabel = "STAS-296";
    const sizes: number[] = [];
    for (let round = 1; round <= 8; round++) {
      const composed = composeRemediationBody({
        round,
        sourceLabel: `STAS-${300 + round}`,
        baseDescription: rootBriefLong,
        deltaText: `round ${round} named correction for the resolver`,
        priorLabel,
      });
      sizes.push(composed.body.length);
      priorLabel = `STAS-${300 + round}`;
      expect(composed.body.length).toBeLessThanOrEqual(MAX_REMEDIATION_BODY_CHARS + 200);
    }
    // Constant-ish: the last round is not many times the first, which is what accumulation produced.
    expect(sizes[7]! / sizes[0]!).toBeLessThan(1.2);
    const legacySizes = sizes.map((_, index) => sizes.slice(0, index + 1).reduce((sum, size) => sum + size, 0));
    expect(legacySizes[7]! / legacySizes[0]!).toBeGreaterThan(8);
  });
});
