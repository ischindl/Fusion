/*
FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577):
The read paths degrade to empty steps when a plan cannot be parsed, and the only trace used to be a
sentence with no task, no path, no line and no heading. RUFU-501/RUFU-545 already made the refusal
structured at the COORDINATE level (reason, token, frame, authored labels); what they did not carry is
the LOCATION a plan author can act on: the 1-based line of the offending heading in the document and
the heading text itself. These cases pin that the thrown errors carry both, that the line is the real
document line of a mid-file offender (not the first match, not an offset inside a sliced region), and
that the storage-index coordinate (validateStepDependencies / json-steps) legitimately carries no line.
*/
import { describe, expect, it } from "vitest";

import {
  StepDependencyValidationError,
  StepNameValidationError,
  parseStepHeadings,
  validateStepDependencies,
} from "../tasks/step-parsers.js";

/**
 * A document whose FIRST TWO lines are not headings, so an offending heading on line 5 proves the line
 * is computed from the real document position and not from the first match or a sliced-region offset.
 * The offender sits mid-document (ownIndex 2 of 4) so every refusal class below is reachable by a
 * single token substitution: `-1` negative, `nope` malformed, `1,1` duplicate, `3` self-or-forward
 * (label 3 resolves to index 3, which is ahead of the annotated step's own index 2).
 */
const PREAMBLED_DOC = [
  "## Steps",                              // line 1
  "",                                      // line 2
  "### Step 0: Preflight",                 // line 3
  "### Step 1: One",                       // line 4
  "### Step 2 (depends: BAD): Two",        // line 5  <- the offender
  "### Step 3: Three",                     // line 6
];

function docWith(token: string): string {
  return PREAMBLED_DOC.map((line) => line.replace("BAD", token)).join("\n");
}

function expectRefusal(content: string): StepDependencyValidationError {
  try {
    parseStepHeadings(content);
  } catch (error) {
    if (error instanceof StepDependencyValidationError) return error;
    throw error;
  }
  throw new Error("expected parseStepHeadings to refuse");
}

describe("RUFU-577: a refused step heading carries its document location", () => {
  it("names the 1-based line and the heading text of a mid-file out-of-range offender", () => {
    const error = expectRefusal(docWith("9"));
    expect(error.reason).toBe("out-of-range");
    expect(error.line).toBe(5);
    expect(error.heading).toBe("### Step 2 (depends: 9): Two");
    expect(error.message).toContain("out-of-range");
  });

  it.each([
    ["-1", "negative"],
    ["nope", "malformed"],
    ["1,1", "duplicate"],
    ["3", "self-or-forward"],
  ] as const)("names line 5 and the rule for the %s token", (token, reason) => {
    const error = expectRefusal(docWith(token));
    expect(error.reason).toBe(reason);
    expect(error.line).toBe(5);
    expect(error.heading).toBe(`### Step 2 (depends: ${token}): Two`);
  });

  it("refuses a zero token in the legacy frame WITH the heading location", () => {
    // A fully-1-based document: labels 1..3, and a `0` token names no heading in that frame.
    const content = [
      "## Steps",                       // line 1
      "",                               // line 2
      "### Step 1: First",              // line 3
      "### Step 2: Second",             // line 4
      "### Step 3 (depends: 0): Third", // line 5  <- the offender
    ].join("\n");
    const error = expectRefusal(content);
    expect(error.reason).toBe("zero");
    expect(error.line).toBe(5);
    expect(error.heading).toBe("### Step 3 (depends: 0): Third");
  });

  it("refuses ambiguous numbering with the annotated heading's location", () => {
    const content = [
      "### Step 0: First",                  // line 1
      "### Step 12: Second",                // line 2
      "### Step 99: Third",                 // line 3
      "### Step 12 (depends: 1,2): Fourth", // line 4  <- the offender
    ].join("\n");
    const error = expectRefusal(content);
    expect(error.reason).toBe("ambiguous-labels");
    expect(error.line).toBe(4);
    expect(error.heading).toBe("### Step 12 (depends: 1,2): Fourth");
  });

  it("carries the location for a refused step NAME too", () => {
    const content = [
      "## Steps",                    // line 1
      "",                            // line 2
      "### Step 0: Preflight",       // line 3
      "### Step 1: One",             // line 4
      "### Step 2: 2)",              // line 5  <- annotation-remnant name
    ].join("\n");
    try {
      parseStepHeadings(content);
      expect.unreachable("expected a StepNameValidationError");
    } catch (error) {
      expect(error).toBeInstanceOf(StepNameValidationError);
      const nameError = error as StepNameValidationError;
      expect(nameError.line).toBe(5);
      expect(nameError.heading).toBe("### Step 2: 2)");
    }
  });

  it("keeps an empty (depends:) an accepted independent root with no refusal", () => {
    const steps = parseStepHeadings([
      "## Steps",
      "",
      "### Step 0: Preflight",
      "### Step 1 (depends:): Independent",
    ].join("\n"));
    expect(steps[1]?.dependsOn).toEqual([]);
  });

  it("leaves the storage-index coordinate without a line (there is no document there)", () => {
    // validateStepDependencies judges persisted 0-based edges; a line would be a lie in that coordinate.
    try {
      validateStepDependencies([{ dependsOn: [] }, { dependsOn: [9] }]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(StepDependencyValidationError);
      const dep = error as StepDependencyValidationError;
      expect(dep.coordinate).toBe("storage-index");
      expect(dep.line).toBeUndefined();
      expect(dep.heading).toBeUndefined();
    }
  });

  it("counts lines after CRLF normalization without drifting (one heading per line)", () => {
    const crlf = docWith("9").split("\n").join("\r\n");
    const error = expectRefusal(crlf);
    expect(error.line).toBe(5);
  });
});