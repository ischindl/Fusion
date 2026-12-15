/*
FNXC:StepGrammarParity 2026-12-15-10:05 (RUFU-577):
The authoring grammar the prompts teach and the grammar the parser enforces are ONE grammar, and this
file is the drift detector. RUFU-577's second finding was that the prompts and the documented contract
once taught `Depends:` forms the parser silently discarded; the launder is gone (RUFU-545 refuses
non-conforming tokens instead of rewriting them), and this test pins the two sides together so they
cannot drift apart again without failing:

  (1) Every CONCRETE heading example the planner prompt backtick-quotes (no `<placeholder>`, not a
      bare `### Step N:` prefix) must parse cleanly inside the document shape the prompt teaches -
      contiguous 0-based numbering with the example as the last heading. A future prompt edit that
      teaches a heading the parser refuses fails here, at authoring time, instead of on a live card.
  (2) The canonical prefix example `### Step 2 (depends: 1): Verify` must appear in BOTH
      agent-prompts.ts and docs/workflow-steps.md: one example, two teachers, one grammar.
  (3) The documented acceptance/refusal outcomes for each taught form are asserted against the real
      parser, including the two deliberate tolerances the docs record: the empty `(depends:)` root and
      the prefix self-token collapse. The suffix self/forward refusal is the parser's documented
      contract and stays refused.
*/
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  StepDependencyValidationError,
  parseStepHeadings,
} from "../tasks/step-parsers.js";

const PROMPTS_PATH = join(__dirname, "../agents/agent-prompts.ts");
const DOCS_PATH = join(__dirname, "../../../../docs/workflow-steps.md");

const promptsSource = readFileSync(PROMPTS_PATH, "utf-8");
const docsSource = readFileSync(DOCS_PATH, "utf-8");

/**
 * Concrete heading examples quoted in the planner prompt: backtick-quoted `### Step ...` tokens that
 * carry a real label (no `<placeholder>`) and are not a bare numbering prefix like `### Step 0:`.
 */
function concretePromptExamples(): string[] {
  const found = new Set<string>();
  for (const match of promptsSource.matchAll(/`### Step [^`]*`/g)) {
    // The prompt source is a TS template literal: quoted examples carry escaped backticks, so a match
    // can end in a stray backslash. Strip it before judging the example.
    const example = match[0].slice(1, -1).replace(/\\+$/, "");
    if (example.includes("<")) continue;                       // `### Step N: <name>` - a shape, not an example
    // A CONCRETE example carries a real digit label; `### Step N`, `### Step N-1:` and bare `### Step 0:`
    // prefixes are numbering shapes, not heading examples, and are not drift subjects.
    if (!/^### Step \d+([ (:]|$)/.test(example)) continue;
    if (/^### Step \d+:$/.test(example)) continue;              // `### Step 0:` - a numbering prefix
    found.add(example);
  }
  return [...found].sort();
}

/**
 * Builds the document shape the prompt teaches around a concrete final heading: contiguous 0-based
 * steps `0..k-1` as plain steps, then the example itself as heading `k`.
 */
function docEndingWith(example: string): string {
  const label = Number(/^### Step (\d+)/.exec(example)?.[1] ?? Number.NaN);
  const lines = ["## Steps", ""];
  for (let i = 0; i < label; i += 1) {
    lines.push(i === 0 ? "### Step 0: Preflight" : `### Step ${i}: Step ${i}`);
  }
  lines.push(example);
  return lines.join("\n");
}

describe("RUFU-577: prompt-taught grammar == parser-enforced grammar", () => {
  it("finds the concrete heading examples the prompt teaches", () => {
    // The drift detector is only meaningful while it has subjects: if the prompt ever stops quoting
    // concrete examples, this fails and forces the parity contract to be re-decided, not silently skipped.
    const examples = concretePromptExamples();
    expect(examples.length).toBeGreaterThanOrEqual(3);
    expect(examples).toContain("### Step 0: Preflight");
    expect(examples).toContain("### Step 1: Implement");
    expect(examples).toContain("### Step 2 (depends: 1): Verify");
    expect(examples).toContain("### Step 2: Verify (depends: 1)");
  });

  it.each(concretePromptExamples())("parses the prompt example %j inside the taught document shape", (example) => {
    const steps = parseStepHeadings(docEndingWith(example));
    const label = Number(/^### Step (\d+)/.exec(example)?.[1]);
    expect(steps.length).toBe(label + 1);
    if (example.includes("(depends:")) {
      // Every taught annotation names the heading label `### Step 1`, which is index 1 in the 0-based frame.
      expect(steps[label]?.dependsOn).toEqual([1]);
    }
  });

  it("teaches the canonical prefix example in BOTH the prompts and the docs", () => {
    const canonical = "### Step 2 (depends: 1): Verify";
    expect(promptsSource).toContain(canonical);
    expect(docsSource).toContain(canonical);
  });

  it("accepts the empty (depends:) as an explicit independent root", () => {
    const steps = parseStepHeadings([
      "## Steps",
      "",
      "### Step 0: Preflight",
      "### Step 1 (depends:): Independent",
    ].join("\n"));
    expect(steps[1]?.dependsOn).toEqual([]);
  });

  it("collapses a prefix self-token onto the preceding step, persisted explicitly", () => {
    /*
    The prompt says "never `(depends: 2)`" on `### Step 2` - authoring guidance. The parser's
    DOCUMENTED tolerance (RUFU-545, step-parsers.ts) collapses a prefix self-token onto the preceding
    step as an explicit edge rather than refusing real cards over an uninformative token. Guidance and
    tolerance are different surfaces; this case pins the tolerance so neither side edits it silently.
    */
    const steps = parseStepHeadings([
      "## Steps",
      "",
      "### Step 0: Preflight",
      "### Step 1: One",
      "### Step 2 (depends: 2): Two",
    ].join("\n"));
    expect(steps[2]?.dependsOn).toEqual([1]);
  });

  it("refuses the suffix self/forward form the prompt never teaches writing", () => {
    let refusal: unknown;
    try {
      parseStepHeadings([
        "## Steps",
        "",
        "### Step 0: Preflight",
        "### Step 1: One",
        "### Step 2: Two (depends: 2)",
      ].join("\n"));
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(StepDependencyValidationError);
    expect((refusal as StepDependencyValidationError).reason).toBe("self-or-forward");
  });

  it("refuses a non-conforming token instead of laundering it (RUFU-545 invariant)", () => {
    let refusal: unknown;
    try {
      parseStepHeadings([
        "## Steps",
        "",
        "### Step 0: Preflight",
        "### Step 1 (depends: nope): One",
      ].join("\n"));
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(StepDependencyValidationError);
    const dep = refusal as StepDependencyValidationError;
    expect(dep.reason).toBe("malformed");
    expect(dep.coordinate).toBe("markdown-position");
    expect(dep.line).toBe(4);
    expect(dep.heading).toBe("### Step 1 (depends: nope): One");
  });
});