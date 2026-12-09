/*
FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
A durable PROMPT.md may hold each lockable section exactly once outside the fenced verbatim
operator-request region. These tests pin the ONE detector that decides that (`inspectPromptDocument`,
a report over `canonicalizePlan`, not a second parser) and the publication gate built on it, because
the failure this replaces shipped twice: a card carrying `## Original Description`, `## What This
Delivers`, `## Steps` and `## Non-Goals` twice each, and a board still listing the previous
generation's steps (RUFU-519).

The set is deliberately wider than the reported reproduction, per the fix-the-invariant rule: the
same invariant is asserted for the alias pair (`## Non-Goals` beside `## Do NOT` is ONE section), for
line-ending variants, for quoted content that is legal inside the region but not outside it, for
fenced content, and for the successor vocabulary the planner template actually emits.
*/
import { describe, expect, it } from "vitest";
import {
  assertPromptDocumentPublishable,
  inspectPromptDocument,
  isDuplicatedPromptSectionError,
  isPromptDocumentUnpublishableError,
} from "../tasks/prompt-document-integrity.js";
import {
  ORIGINAL_DESCRIPTION_END_MARKER,
  ORIGINAL_DESCRIPTION_START_MARKER,
  applyOriginalDescription,
  isKnownPromptSectionHeading,
} from "../tasks/original-description-policy.js";
import {
  findGeneratedOriginalDescriptionRange,
  maskGeneratedOriginalDescription,
} from "../tasks/original-description-region.js";
import { parseStepHeadings } from "../tasks/step-parsers.js";

const START = ORIGINAL_DESCRIPTION_START_MARKER;
const END = ORIGINAL_DESCRIPTION_END_MARKER;

/** The generated region exactly as specification hygiene writes it. */
function generatedRegion(body: string): string {
  return `## Original Description\n\n${START}\n${body}\n${END}\n`;
}

/**
 * One clean generation of every lockable section, in the planner template's order.
 *
 * FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894): the `## Plan Premises` body is a real `- {json}` bullet,
 * not a prose note. This is the shared CLEAN fixture for the whole publication-gate suite, so a prose
 * bullet here would make every "clean document publishes" case refuse, and the shape this file exists to
 * pin would be asserted against a document the release door would itself reject.
 */
const PLAN_TAIL = `## What This Delivers\n\nOne line of operator-visible outcome.\n\n## Before -> After Transformation\n\nBefore: two generations. After: one.\n\n## Mission\n\nPublish one generation per section.\n\n## Plan Premises\n\n- {"kind":"file-exists","path":"packages/core/src/store.ts"}\n\n## File Scope\n\n- packages/core/src/store.ts\n\n## Steps\n\n### Step 0: Preflight\n\n- [ ] Read the contract\n\n### Step 1: Implementation\n\n- [ ] Ship it\n\n## Completion Criteria\n\n- [ ] Targeted tests green\n\n## Do NOT\n\n- No second detector\n\n## Non-Goals\n\n- No rewrite of the operator's request\n\n## Dependencies\n\n- None\n\n## Mission Lineage\n\n- None\n\n## Documentation & Delivery\n\n- CHANGELOG entry\n\n## Testing & Verification\n\n- Targeted vitest\n`;

const CLEAN = `# Task: one generation per section\n\n${generatedRegion("please fix the lockfile drift")}\n${PLAN_TAIL}`;

function kinds(document: string) {
  return inspectPromptDocument(document).issues.map((issue) => `${issue.kind}${issue.blocking ? ":blocking" : ":advisory"}`);
}

function gateOutcome(document: string): string {
  try {
    assertPromptDocumentPublishable("RUFU-536", document);
    return "published";
  } catch (error) {
    if (isDuplicatedPromptSectionError(error)) return `refused:${error.section ?? "original-description"}`;
    if (isPromptDocumentUnpublishableError(error)) return `refused:${error.kind}`;
    return `other:${String(error)}`;
  }
}

describe("inspectPromptDocument — one generation per section", () => {
  it("accepts a clean single-generation document", () => {
    const report = inspectPromptDocument(CLEAN);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(gateOutcome(CLEAN)).toBe("published");
  });

  it("treats a section alias as the same section instead of a duplicate", () => {
    // `## Non-Goals` is the alias of `## Do NOT`; both present is ONE section, not two. The alias
    // rules belong to the spec lock, and this is the assertion that keeps this module from forking
    // its own heading table.
    expect(CLEAN).toContain("## Do NOT");
    expect(CLEAN).toContain("## Non-Goals");
    expect(inspectPromptDocument(CLEAN).duplicatedSections).toEqual([]);
  });

  it("reports the same verdict for a CRLF document as for its LF form", () => {
    const crlf = CLEAN.replace(/\n/g, "\r\n");
    expect(kinds(crlf)).toEqual(kinds(CLEAN));
    expect(gateOutcome(crlf)).toBe(gateOutcome(CLEAN));
    expect(parseStepHeadings(crlf).map((step) => step.name)).toEqual(
      parseStepHeadings(CLEAN).map((step) => step.name),
    );
  });

  it("refuses a document that repeats a lockable section below the first one", () => {
    const spliced = `${CLEAN}\n## Steps\n\n### Step 0: Preflight\n\n- [ ] An older plan's step\n`;
    const report = inspectPromptDocument(spliced);
    expect(report.ok).toBe(false);
    expect(report.duplicatedSections).toEqual(["steps"]);
    expect(report.blockingIssues[0]?.reason).toBe("section-duplicate");
    expect(gateOutcome(spliced)).toBe("refused:steps");
  });

  it("names the offending heading and the fix in the refusal, and never rewrites the candidate", () => {
    const spliced = `${CLEAN}\n## Do NOT\n\n- An older plan's prohibition\n`;
    let message = "";
    try {
      assertPromptDocumentPublishable("RUFU-519", spliced);
      expect.unreachable("a duplicated section must refuse publication");
    } catch (error) {
      expect(isDuplicatedPromptSectionError(error)).toBe(true);
      message = (error as Error).message;
    }
    expect(message).toContain("RUFU-519");
    expect(message).toContain("Do NOT");
    expect(message).toContain("Publish one generation");
    // The candidate is never repaired: the gate returns void or throws, so no caller can persist
    // half-fixed bytes.
    expect(spliced.split("\n## Do NOT").length).toBe(3);
  });

  it("refuses an authored Original Description heading that sits outside the generated region", () => {
    // This is the hygiene splice: the regenerated region was written over a document that already
    // carried the section, stranding the previous copy. The text below an unmasked heading is read
    // as document structure by both the spec lock and the board's step parser.
    const spliced = `${CLEAN}\n## Original Description\n\nAn older request copy\n`;
    expect(kinds(spliced)).toContain("original-description-heading-duplicated:blocking");
    expect(inspectPromptDocument(spliced).ok).toBe(false);
  });

  it("does not count an Original Description heading that only appears inside a fenced code block", () => {
    const fenced = `${CLEAN}\n\`\`\`markdown\n## Original Description\n\nquoted markup, not structure\n\`\`\`\n`;
    expect(kinds(fenced)).toEqual([]);
    expect(gateOutcome(fenced)).toBe("published");
  });

  it("keeps an unmarked legacy document advisory, so the refusal always has a recovery owner", () => {
    // A document with no markers cannot be bounded from its own text. Refusing it would create a
    // refusal the detector cannot diagnose and no lane knows how to recover.
    const legacy = `# Task\n\n## Mission\n\nm\n\n## File Scope\n\n- x\n\n## Steps\n\n### Step 0: a\n\n- [ ] x\n\n## Completion Criteria\n\n- [ ] y\n\n## Do NOT\n\n- z\n\n## Dependencies\n\n- None\n\n## Original Description\n\nlegacy unmarked request\n`;
    expect(findGeneratedOriginalDescriptionRange(legacy)).toBeNull();
    expect(inspectPromptDocument(legacy).ok).toBe(true);
    expect(gateOutcome(legacy)).toBe("published");
  });

  it("reports an unresolvable region as geometry, never as a duplicate a planner cannot fix", () => {
    const unresolved = `# Task\n\n## Mission\n\nm\n\n## File Scope\n\n- x\n\n## Completion Criteria\n\n- [ ] y\n\n## Do NOT\n\n- z\n\n## Dependencies\n\n- None\n\n## Original Description\n\n${START}\nquoted plan follows\n\n## Wholly Synthetic Section\n\n### Step 0: QUOTED\n\n- [ ] q\n`;
    expect(findGeneratedOriginalDescriptionRange(unresolved)).toBeNull();
    expect(kinds(unresolved)).toContain("original-description-successor-unknown:advisory");
    expect(inspectPromptDocument(unresolved).ok).toBe(true);
  });

  it("agrees with the step parser about a quoted older generation inside the region", () => {
    // One generation, two reports: the quoted copy is legal operator text for the publication gate,
    // and it must be equally invisible to the board's step list. If the two views disagreed, the
    // card would carry a step list derived from a plan the lock says does not exist.
    const quoted = `# Task\n\n${generatedRegion("previous plan:\n\n## Steps\n\n### Step 0: QUOTED\n\n### Step 1: QUOTED AGAIN\n")}\n${PLAN_TAIL}`;
    expect(gateOutcome(quoted)).toBe("published");
    expect(parseStepHeadings(quoted).map((step) => step.name)).toEqual(["Preflight", "Implementation"]);
  });
});

describe("maskGeneratedOriginalDescription — offsets stay addressable", () => {
  it("hides the region without changing the document's byte length", () => {
    const document = `# Task\n\n${generatedRegion("### Step 0: QUOTED\n\n## Steps")}\n${PLAN_TAIL}`;
    const masked = maskGeneratedOriginalDescription(document);
    expect(masked.length).toBe(document.length);
    expect(masked).not.toContain("QUOTED");
    // Everything outside the region addresses the same byte, which is why the step matcher may hand
    // its callers indices from the masked text and let them slice the raw prompt.
    expect(masked.slice(masked.indexOf("## What This Delivers"))).toBe(document.slice(document.indexOf("## What This Delivers")));
  });

  it("returns the document unchanged when there is no generated region to mask", () => {
    const legacy = `# Task\n\n## Original Description\n\nunmarked\n`;
    expect(maskGeneratedOriginalDescription(legacy)).toBe(legacy);
  });
});

/*
FNXC:FileScopeOperatorQuote 2026-12-09-20:15 (RUFU-846):
The one-generation gate must read the SAME masked projection the File Scope locator reads: a
`## File Scope` heading the operator quoted inside their verbatim Original Description is neither
a second generation nor a duplicate. The hygiene-parity assertions are the invariant this card
locks: the raw (marker-free) bytes a planner submits and the marked bytes hygiene writes must get
the SAME verdict, and an unprovable region must never legalize a genuine splice.
*/
describe("RUFU-846 — an operator-quoted `## File Scope` is not a second generation", () => {
  const OPERATOR_BODY = [
    "Fix the contamination base ref resolution.",
    "The earlier plan mirrored below declared these entries and the write was refused:",
    "",
    "## File Scope",
    "",
    "- `origin/main`",
    "- `main`",
    "- `resolveContaminationBaseRef`",
  ].join("\n");

  const RAW = `# Task: RUFU-846 fixture\n\n## Original Description\n\n${OPERATOR_BODY}\n\n## What This Delivers\n\nPlans publish normally.\n\n## Mission\n\nClose the quote-blind File Scope gap.\n\n## File Scope\n\n- packages/core/src/tasks/file-scope-classification.ts\n\n## Steps\n\n### Step 0: Preflight\n\n- [ ] Read this file\n`;

  const gateOutcomeWithProof = (document: string, originalDescription?: string): string => {
    try {
      assertPromptDocumentPublishable("RUFU-846", document, originalDescription === undefined ? undefined : { originalDescription });
      return "published";
    } catch (error) {
      if (isDuplicatedPromptSectionError(error)) return `refused:${error.section ?? "original-description"}`;
      if (isPromptDocumentUnpublishableError(error)) return `refused:${error.kind}`;
      return `other:${String(error)}`;
    }
  };

  it("refuses the raw bytes without proof, and publishes them with the known operator body", () => {
    // Without the body the report keeps its pre-RUFU-846 verdict: the quoted heading reads as a
    // second File Scope and the gate refuses. This is the measured RUFU-342 failure, pinned.
    expect(inspectPromptDocument(RAW).ok).toBe(false);
    expect(inspectPromptDocument(RAW).duplicatedSections).toEqual(["file-scope"]);
    expect(gateOutcomeWithProof(RAW)).toBe("refused:file-scope");

    expect(inspectPromptDocument(RAW, { originalDescription: OPERATOR_BODY }).ok).toBe(true);
    expect(inspectPromptDocument(RAW, { originalDescription: OPERATOR_BODY }).issues).toEqual([]);
    expect(gateOutcomeWithProof(RAW, OPERATOR_BODY)).toBe("published");
  });

  it("keeps hygiene parity: raw bytes with proof and marked bytes get the same verdict", () => {
    const marked = applyOriginalDescription(RAW, OPERATOR_BODY);
    const rawKinds = inspectPromptDocument(RAW, { originalDescription: OPERATOR_BODY }).issues
      .map((issue) => `${issue.kind}${issue.blocking ? ":blocking" : ":advisory"}`);
    const markedKinds = inspectPromptDocument(marked).issues
      .map((issue) => `${issue.kind}${issue.blocking ? ":blocking" : ":advisory"}`);
    expect(rawKinds).toEqual(markedKinds);
    expect(gateOutcomeWithProof(RAW, OPERATOR_BODY)).toBe(gateOutcome(marked));
    expect(gateOutcome(marked)).toBe("published");
  });

  it("never guesses: an unprovable body keeps the refusal and masks nothing", () => {
    expect(inspectPromptDocument(RAW, { originalDescription: "a completely different request" }).ok).toBe(false);
    expect(gateOutcomeWithProof(RAW, "a completely different request")).toBe("refused:file-scope");
  });

  it("never legalizes a genuine duplicate spliced below the real section, even with proof", () => {
    // The no-guess rule cuts both ways: proof protects the operator's verbatim region, it never
    // licenses a planner splice outside it (the RUFU-519 shape stays a blocking refusal).
    const spliced = `${RAW}\n## File Scope\n\n- packages/engine/src/triage.ts\n`;
    const report = inspectPromptDocument(spliced, { originalDescription: OPERATOR_BODY });
    expect(report.ok).toBe(false);
    expect(report.duplicatedSections).toEqual(["file-scope"]);
    expect(gateOutcomeWithProof(spliced, OPERATOR_BODY)).toBe("refused:file-scope");
  });
});

describe("prompt section vocabulary", () => {
  /*
  FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
  The region boundary is resolved by the heading that follows it, so a heading the planner template
  emits but the vocabulary does not list silently unbounds the region — and an unbounded region
  promotes every heading the operator quoted into document structure. RUFU-536's own spec carried an
  ASCII `->` arrow heading and `## Documentation & Delivery`, neither of which was listed.
  */
  const templateSuccessors = [
    "## What This Delivers",
    "## Before -> After Transformation",
    "## Before \u2192 After Transformation",
    "## Mission",
    "## Plan Premises",
    "## Surface Enumeration",
    "## Symptom Verification",
    "## File Scope",
    "## Steps",
    "## Completion Criteria",
    "## Do NOT",
    "## Non-Goals",
    "## Dependencies",
    "## Mission Lineage",
    "## Parent-Child Lineage",
    "## Documentation & Delivery",
    "## Documentation and Delivery",
    "## Testing & Verification",
    "## Testing and Verification",
  ];

  it.each(templateSuccessors)("resolves a region followed by %s", (heading) => {
    expect(isKnownPromptSectionHeading(heading)).toBe(true);
    // The body is a valid premise bullet rather than the word "content": this vocabulary loop runs over
    // `## Plan Premises` too, and a prose body there is a genuine publication refusal (RUFU-894), not a
    // region-geometry finding. A bullet is inert content for every other heading in the loop.
    const document = `${generatedRegion("quoted operator request")}\n${heading}\n\n- {"kind":"file-exists","path":"src/a.ts"}\n`;
    expect(findGeneratedOriginalDescriptionRange(document)).not.toBeNull();
    expect(inspectPromptDocument(document).ok).toBe(true);
  });

  it("does not treat an arbitrary heading as a region boundary", () => {
    expect(isKnownPromptSectionHeading("## Wholly Synthetic Section")).toBe(false);
  });
});

/*
FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894):
The release door refused a `## Plan Premises` section whose body was a sentence (`invalid-line`) on every
pass, while the writer that could still rewrite that section was never told. RUFU-679 sat in `todo` with
`status` null and no `error`, its premise lines sitting verbatim inside the fenced region the planner had to
quote the operator's request in; the RUFU-1100 prose and RUFU-1148 backtick exemplars RUFU-1151 named are the
same shape. The publication gate now asks the release door's OWN grammar predicate, so the refusal lands where
the author can act on it - and because it reads the region-masked document, premises the operator merely
quoted can never refuse a publication. Absent and empty sections stay vacuous releases (RUFU-246).
*/
describe("inspectPromptDocument — the premise contract is enforced where it can be repaired", () => {
  const PREMISE_LINE = '- {"kind":"file-exists","path":"packages/core/src/store.ts"}';
  /*
  Swap the authored section's body rather than appending a second `## Plan Premises`: an appended section is
  a duplication, and a duplication would be the refusal under test instead of the premise grammar.
  */
  const withPremises = (body: string) => CLEAN.replace(PREMISE_LINE, body);

  it("refuses a prose bullet inside the authored section, and says which line and which shape", () => {
    const document = withPremises("- Assumed the lockfile drift reproduces on a clean checkout.");
    const report = inspectPromptDocument(document);
    const issue = report.blockingIssues.find((candidate) => candidate.kind === "plan-premises-unparseable");
    expect(issue?.blocking).toBe(true);
    expect(issue?.detail).toContain("must be one JSON object bullet");
    expect(issue?.detail).toContain("invalid-line");
    /* The repair sentence names the rule, not only the symptom. */
    expect(issue?.detail).toContain("the section body holds nothing but");
    expect(gateOutcome(document)).toBe("refused:plan-premises-unparseable");
  });

  it("refuses a premise wrapped in backticks, the shape that shipped as RUFU-1148", () => {
    const document = withPremises('- `{"kind":"file-exists","path":"packages/core/src/store.ts"}`');
    expect(inspectPromptDocument(document).blockingIssues.map((issue) => issue.kind)).toContain(
      "plan-premises-unparseable",
    );
  });

  it("never refuses on premises the operator merely quoted, even prose-shaped ones", () => {
    const shadow = ["- premise: repo builds with pnpm", '- premise: the suite is green on main', "  confidence: high"].join("\n");
    const document = `# Task: quoted premises\n\n${generatedRegion(shadow)}\n${PLAN_TAIL}`;
    const report = inspectPromptDocument(document);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(gateOutcome(document)).toBe("published");
  });

  it("publishes a document with no premises and one whose premises all hold", () => {
    const withoutPremises = CLEAN.replace(`## Plan Premises\n\n${PREMISE_LINE}\n\n`, "");
    expect(withoutPremises).not.toContain("## Plan Premises");
    expect(inspectPromptDocument(withoutPremises).ok).toBe(true);
    expect(gateOutcome(withoutPremises)).toBe("published");
    expect(gateOutcome(CLEAN)).toBe("published");
  });

  it("reports the premise class as a refusal that is not a duplication, leaving duplicatedSections empty", () => {
    const document = withPremises("- Prose instead of a bullet.");
    const report = inspectPromptDocument(document);
    /*
    `duplicatedSections` feeds the step-preservation path. A premise refusal must never populate it, or the
    board would try to recover a previous generation of sections that were never duplicated.
    */
    expect(report.duplicatedSections).toEqual([]);
    let message = "";
    let kind = "";
    try {
      assertPromptDocumentPublishable("RUFU-679", document);
      expect.unreachable("an unparseable authored premise section must refuse publication");
    } catch (error) {
      expect(isDuplicatedPromptSectionError(error)).toBe(false);
      expect(isPromptDocumentUnpublishableError(error)).toBe(true);
      kind = (error as { kind: string }).kind;
      message = (error as Error).message;
    }
    expect(kind).toBe("plan-premises-unparseable");
    /* The message names the real cause, never the duplication story that would send a planner to fold two
    generations together over one malformed bullet. */
    expect(message).toContain("RUFU-679");
    expect(message).toContain("plan-premises-unparseable");
    expect(message).not.toContain("twice");
  });
});
