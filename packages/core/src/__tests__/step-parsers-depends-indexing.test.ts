import { describe, expect, it } from "vitest";

import {
  StepDependencyValidationError,
  StepNameValidationError,
  classifyStepName,
  isStepNamePersistable,
  matchStepHeadings,
  parseJsonSteps,
  parseStepHeadings,
  validateStepDependencies,
} from "../tasks/step-parsers.js";

/*
FNXC:StepDependencyValidation 2026-11-11-09:05 (RUFU-545):
These cases own token *classification* (negative / malformed / duplicate / out-of-range /
self-or-forward) rather than the frame the tokens live in, which
`step-parsers-heading-frame.test.ts` owns. The shared base document is contiguous from 0 and the
annotated heading is the middle one, because the annotated step must not be the last: its own label
is then a legal token (the redundant-token collapse) instead of a refusal, and the class under test
would silently disappear. The `zero` class is absent from this table by design — a `0` token is legal
in a zero-based document and only refuses inside the legacy fully-1-based frame, so it is covered
against that frame in the heading-frame file rather than here.
*/

const BASE_DOC = [
  "### Step 0: One",
  "### Step 1: Two",
  "### Step 2 (depends: TOKEN): Three",
  "### Step 3: Four",
];

function docWith(token: string): string {
  return BASE_DOC.map((line) => line.replace("TOKEN", token)).join("\n");
}

describe("step parser dependency indexing", () => {
  it("resolves a prefix annotation by its authored label, which is not its parse position", () => {
    // The legacy shape the parser still reads: headings numbered from 1. Label `1` is the FIRST step,
    // so a token cannot be read as the number's own position — that off-by-one is what RUFU-545 removes.
    const content = ["### Step 1: First", "### Step 2: Second", "### Step 3 (depends: 1): Third"].join("\n");
    expect(matchStepHeadings(content).map((match) => match.headingNumber)).toEqual([1, 2, 3]);
    // Only an annotated heading produces a `dependsOn`; the previous-step default stays a downstream
    // projection rule, which is why an unannotated plan remains sequential without materialising edges.
    const steps = parseStepHeadings(content);
    expect(steps.map((step) => step.dependsOn)).toEqual([undefined, undefined, [0]]);
  });

  it("resolves every named label in a zero-based document, including the very first one", () => {
    const content = ["### Step 0: First", "### Step 1: Second", "### Step 2 (depends: 0,1): Third"].join("\n");
    const steps = parseStepHeadings(content);
    expect(steps.map((step) => step.dependsOn)).toEqual([undefined, undefined, [0, 1]]);
  });

  it("refuses a document whose wild heading labels are not a readable sequence", () => {
    // The matcher still reports the labels it found — only their translation is refused, and the
    // refusal names the annotated heading so the author knows which line to fix.
    const content = [
      "### Step 0: First",
      "### Step 12: Second",
      "### Step 99: Third",
      "### Step 12 (depends: 1,2): Fourth",
    ].join("\n");
    expect(matchStepHeadings(content).map((match) => match.headingNumber)).toEqual([0, 12, 99, 12]);
    try {
      parseStepHeadings(content);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(StepDependencyValidationError);
      expect(error).toMatchObject({
        reason: "ambiguous-labels",
        dependentPosition: 4,
        token: "1,2",
        coordinate: "markdown-position",
      });
      expect((error as Error).message).toContain("0, 12, 12, 99");
    }
  });

  it.each([0, 1])("accepts legacy suffix dependencies for contiguous headings starting at %s", (offset) => {
    const steps = parseStepHeadings([
      `### Step ${offset}: Preflight`,
      `### Step ${offset + 1}: Implement (depends: ${offset})`,
      `### Step ${offset + 2}: Check (depends: ${offset},${offset + 1})`,
    ].join("\n"));
    expect(steps.map(step => ({ name: step.name, dependsOn: step.dependsOn }))).toEqual([
      { name: "Preflight", dependsOn: undefined }, { name: "Implement", dependsOn: [0] }, { name: "Check", dependsOn: [0, 1] },
    ]);
  });

  it("preserves an explicit independent root in a legacy suffix", () => {
    expect(parseStepHeadings("### Step 0: First\n### Step 1: Independent (depends:)")[1])
      .toEqual({ name: "Independent", status: "pending", dependsOn: [] });
  });

  it("resolves both annotation forms in the one label coordinate, while the suffix keeps its document-order gate", () => {
    // RUFU-545 removed the second coordinate: a prefix token and a suffix token in the same document
    // name the same authored heading. What still differs is the gate each form applies — the prefix
    // form asks whether the labels can be READ, the suffix form asks whether they ASCEND in document
    // order — so the identical shape refuses with a different reason per form.
    const mixed = "### Step 0: First\n### Step 1 (depends: 1): Second\n### Step 2: Third (depends: 1)";
    expect(parseStepHeadings(mixed).map(step => step.dependsOn)).toEqual([undefined, [0], [1]]);

    const outOfOrder = "### Step 0: First\n### Step 2: Second";
    expect(() => parseStepHeadings(`${outOfOrder} (depends: 0)`)).toThrow(StepDependencyValidationError);
    try {
      parseStepHeadings(`${outOfOrder} (depends: 0)`);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ reason: "malformed", coordinate: "markdown-position" });
    }
    try {
      parseStepHeadings(`${outOfOrder}\n### Step 3 (depends: 0): Third`);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ reason: "ambiguous-labels", dependentPosition: 3 });
    }
  });

  it("preserves omitted dependencies and explicit roots", () => {
    const steps = parseStepHeadings("### Step 12: First\n### Step 42 (depends:): Independent");
    expect(steps[0]).not.toHaveProperty("dependsOn");
    expect(steps[1]?.dependsOn).toEqual([]);
  });

  it.each([
    ["-1", "negative"],
    ["no", "malformed"],
    ["1,1", "duplicate"],
    ["8", "out-of-range"],
    ["3", "self-or-forward"],
  ] as const)("rejects invalid Markdown token %s as %s", (token, reason) => {
    const content = docWith(token);
    expect(() => parseStepHeadings(content)).toThrow(StepDependencyValidationError);
    try { parseStepHeadings(content); } catch (error) {
      expect(error).toMatchObject({ dependentPosition: 3, token: token === "1,1" ? "1" : token, reason, coordinate: "markdown-position" });
    }
  });

  it.each([
    "### Step 0: First\n### Step 2: Gap (depends: 0)",
    "### Step 0: First\n### Step 0: Duplicate (depends: 0)",
    "### Step 0: First\n### Step 1: Self (depends: 1)",
    "### Step 0: First (depends: 1)\n### Step 1: Cycle (depends: 0)",
    "### Step 0: First\n### Step 1: Missing (depends: 8)",
    "### Step 0: First\n### Step 1: Invalid (depends: -1)",
    "### Step 0: First\n### Step 1: Invalid (depends: 0,0)",
    "### Step 0: First\n### Step 1: Invalid (depends: nope)",
    "### Step 0: First\n### Step 1 (depends: 1): Duplicate declaration (depends: 0)",
  ])("rejects invalid or unreadable Markdown dependency annotations: %s", (content) => {
    expect(() => parseStepHeadings(content)).toThrow(StepDependencyValidationError);
  });

  it("names the authored label range in the out-of-range diagnostic", () => {
    // The token the author wrote is a label, so the remedy has to say which labels exist. The old
    // message named 1-based positions, which pointed the author at a coordinate they never used.
    const content = Array.from({ length: 7 }, (_, index) =>
      index === 3 ? "### Step 3 (depends: 99): Four" : `### Step ${index}: Item ${index + 1}`,
    ).join("\n");
    expect(() => parseStepHeadings(content)).toThrow("step 4 depends on out-of-range step 99 (authored labels: 0-6)");
  });

  it("keeps the storage-index diagnostic in persisted positions", () => {
    expect(() => validateStepDependencies([{ dependsOn: [] }, { dependsOn: [9] }]))
      .toThrow("step 2 depends on out-of-range step 10 (valid positions: 1-2)");
  });

  it("rejects invalid persisted plugin or JSON graph edges without reinterpreting them", () => {
    expect(() => validateStepDependencies([{ dependsOn: [] }, { dependsOn: [2] }])).toThrow("out-of-range step 3");
    expect(() => validateStepDependencies([{ dependsOn: [] }, { dependsOn: [2] }, { dependsOn: [] }])).toThrow(/self-or-forward/);
    expect(() => validateStepDependencies([{ dependsOn: [1] }, { dependsOn: [0] }])).toThrow(/self-or-forward/);
    expect(() => parseJsonSteps(JSON.stringify([{ name: "First" }, { name: "Second", depends: [1] }]))).toThrow(/self-or-forward/);
    expect(() => parseJsonSteps(JSON.stringify([{ name: "First" }, { name: "Second", depends: [0, 0] }]))).toThrow(/duplicate/);
  });

  it("keeps JSON dependencies as 0-based document indices", () => {
    expect(parseJsonSteps(JSON.stringify([{ name: "First" }, { name: "Second", depends: [0] }])).steps).toEqual([
      { name: "First" },
      { name: "Second", dependsOn: [0] },
    ]);
  });

  /*
  FNXC:StepDependencyDiagnostics 2026-11-12-22:51 (RUFU-501):
  Explicit anti-regression pins for the three contracts RUFU-501 must leave exactly as they are. They are
  GREEN before the change and must stay green: this card routes and explains a refusal, it does not widen
  or narrow what is readable. They are stated here as pins rather than left scattered, because the change
  touches the same file that decides all three.
  */
  it("PIN, unchanged contract: json-steps keeps [0] as the first step and [] as none", () => {
    expect(parseJsonSteps(JSON.stringify([
      { name: "Preflight" },
      { name: "Implement", depends: [0] },
      { name: "Independent", depends: [] },
      { name: "Omitted" },
    ])).steps).toEqual([
      { name: "Preflight" },
      { name: "Implement", dependsOn: [0] },
      { name: "Independent", dependsOn: [] },
      { name: "Omitted" },
    ]);
  });

  it("PIN, unchanged contract: a trailing annotation in a zero-based contiguous plan resolves to a real dependency", () => {
    // The shipped reading RUFU-545 published: the trailing token names a heading label, and a bare 0 in a
    // plan numbered from 0 names Preflight, never "no dependency".
    const steps = parseStepHeadings([
      "### Step 0: Preflight",
      "### Step 1: Establish the decision (depends: 0)",
      "### Step 2: Fan in (depends: 0,1)",
    ].join("\n"));
    expect(steps.map((step) => step.dependsOn)).toEqual([undefined, [0], [0, 1]]);
  });

  it("PIN, unchanged contract: a prefix token naming its own label collapses onto the preceding step and stays an array", () => {
    // The persisted array matters beyond readability: merge-queue-ops.ts applies its completion guard for a
    // non-graph writer only when `dependsOn` is an array, so an absent value would delete that guard.
    const steps = parseStepHeadings("### Step 0: Preflight\n### Step 1: A\n### Step 2 (depends: 2): B");
    expect(steps[2]?.dependsOn).toEqual([1]);
    expect(Array.isArray(steps[2]?.dependsOn)).toBe(true);
  });
});

/*
FNXC:StepNameIntegrity 2026-11-18-14:23 (RUFU-625):
These cases own the NAME a heading resolves to, which no test owned before. Two board defects came from
names rather than coordinates: step rows stored as the bare tail of a `(depends: ...)` annotation, and the
archive round-trip re-materializing them. The shapes below are the literal headings the reporter measured,
not invented fixtures - RUFU-216's step 5 and RUFU-281's step 3 both collapsed in production, and the
control cases are what makes the producer provable rather than plausible: the removed fallback branched on
where the FIRST closing paren sat, so a heading carrying an inner parenthesis pair before its annotation
collapsed to the annotation tail while a bare heading kept its full text.
*/

/** The literal heading the reporter measured on RUFU-216 step 5, which stored as `2,3,4)`. */
const RUFU_216_HEADING = "### Step 5: Cross-lane completeness check (read-only, no drive-by fixes) (depends: 2,3,4)";

describe("RUFU-625: a resolved step name never carries an annotation remnant", () => {
  it("returns the full title for a suffix heading whose inner parenthesis pair sits before the annotation", () => {
    const doc = [
      "### Step 0: Preflight",
      "### Step 1: One",
      "### Step 2: Two",
      "### Step 3: Three",
      "### Step 4: Four",
      RUFU_216_HEADING,
    ].join("\n");

    const steps = parseStepHeadings(doc);

    expect(steps).toHaveLength(6);
    expect(steps[5]?.name).toBe("Cross-lane completeness check (read-only, no drive-by fixes)");
    expect(steps[5]?.name).not.toMatch(/^\d+(,\d+)*\)$/);
    // The annotation is consumed by the parse, never carried into the name.
    expect(steps[5]?.name).not.toContain("(depends:");
    expect(steps[5]?.dependsOn).toEqual([2, 3, 4]);
    expect(steps.every((step) => isStepNamePersistable(step.name))).toBe(true);
  });

  it("returns the title for every prefix annotated heading that has one", () => {
    const steps = parseStepHeadings([
      "### Step 0: Preflight",
      "### Step 1: Establish the seam",
      "### Step 2 (depends: 1): Wire the honours set",
      "### Step 3 (depends: 1): Wire the refuses set",
    ].join("\n"));

    expect(steps.map((step) => step.name)).toEqual([
      "Preflight",
      "Establish the seam",
      "Wire the honours set",
      "Wire the refuses set",
    ]);
  });

  it("fails closed on a title-less annotated heading and never yields the annotation tail", () => {
    const doc = ["### Step 0: Preflight", "### Step 1: One", "### Step 2 (depends: 1)"].join("\n");

    // The shared matcher still sees the line as a heading, and its capture is exactly the remnant the
    // board stored - which is why the refusal has to live in the parser and the write guard, not the matcher.
    const heading = matchStepHeadings(doc).at(-1);
    expect(heading?.match).toContain("(depends:");

    let produced: ReturnType<typeof parseStepHeadings> | undefined;
    let thrown: unknown;
    try {
      produced = parseStepHeadings(doc);
    } catch (error) {
      thrown = error;
    }
    expect(thrown ?? produced).toBeInstanceOf(Error);
    expect((produced ?? []).map((step) => step.name)).not.toContain("1)");
  });

  it("refuses a heading whose title is literally an annotation tail", () => {
    const doc = ["### Step 0: Preflight", "### Step 1: One", "### Step 2: 2)"].join("\n");

    expect(() => parseStepHeadings(doc)).toThrow(StepNameValidationError);
    expect(() => parseStepHeadings(doc)).toThrow(/only the tail of a/);
  });

  it("does not let a heading without its own colon swallow the following step headings", () => {
    const doc = [
      "### Step 0 Preflight",
      "guard checklist with no colon",
      "### Step 1: One",
      "### Step 2: Two",
    ].join("\n");

    const matches = matchStepHeadings(doc);

    // The unbounded `[^:]*` class used to run from `### Step 0` across the body line to the first colon
    // anywhere later, naming step 0 after step 1 and erasing step 1 from the list.
    expect(matches.map((match) => match.headingNumber)).toEqual([1, 2]);
    expect(matches.every((match) => !match.match.includes("\n"))).toBe(true);

    expect(parseStepHeadings(doc).map((step) => step.name)).toEqual(["One", "Two"]);
  });
});

describe("RUFU-625: the shared step name-shape guard", () => {
  it("accepts real step titles", () => {
    for (const name of [
      "Preflight",
      "Cross-lane completeness check (read-only, no drive-by fixes)",
      "Documentation & Delivery",
      "Add memory_focus column (renumbered 0059) + schema-applier registration",
    ]) {
      expect(classifyStepName(name)).toBeUndefined();
      expect(isStepNamePersistable(name)).toBe(true);
    }
  });

  it("rejects every annotation-remnant shape the board stored", () => {
    for (const name of ["1)", "2)", "3)", "2,3,4)"]) {
      expect(classifyStepName(name)).toBe("annotation-remnant");
      expect(isStepNamePersistable(name)).toBe(false);
    }
  });

  it("classifies a name that cannot round-trip as a markdown heading", () => {
    expect(classifyStepName("Wire the seam (depends: 2)")).toBe("not-round-trippable");
    expect(classifyStepName("Line one\nLine two")).toBe("not-round-trippable");
    expect(classifyStepName("### Step 9: Impostor")).toBe("not-round-trippable");
  });

  it("treats a blank name as persistable so an empty list stays an empty list", () => {
    // The guard guards shape, not presence. "No steps yet" is a different contract, owned by the
    // empty-array-means-unparsed hybrid rule in task-update.ts.
    expect(classifyStepName("")).toBeUndefined();
    expect(classifyStepName(undefined)).toBeUndefined();
  });
});
