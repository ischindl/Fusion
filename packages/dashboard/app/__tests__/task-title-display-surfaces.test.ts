import { describe, expect, it } from "vitest";
import { readAppFile, listComponentFiles } from "../test/cssFixture";
import { getTaskTitleDisplay } from "../utils/taskTitleDisplay";

/*
FNXC:TaskTitleCreationFloor 2026-11-25-15:45 (RUFU-864):
Additions to this census, both from the 82 blank-title cards measured on the RunFusion board.

1. THE PROJECTION'S OWN FLOOR, asserted over every combination the incident produced rather than one
   representative row. The census below proves each surface CALLS the projection; it cannot prove the
   projection returns something. With `title` variously NULL / "" / "   " and the body either a 46 KB
   specification or nothing derivable, the only shapes that identify a card are its derived first
   sentence and its own id, and the matrix is what pins which combination yields which.
2. THE SEARCH-MATCHING FACT, recorded as a ratchet rather than prose (see the last block).

What is deliberately NOT here: the bound between the board feed's body clamp in `@fusion/core`
(`BOARD_DESCRIPTION_PREVIEW_CHARS`) and the label budget this projection uses. This file's environment
aliases `@fusion/core` to its browser leaf, so a core VALUE imported here is `undefined` at runtime -
the same boundary `task-title-derivation-parity.test.ts` documents. That relation is asserted there,
the one file that already stands on both sides of the split.
*/

/*
FNXC:TaskTitleDisplay 2026-09-14-17:20:
FN-391 makes `getTaskTitleDisplay` the ONE projection every task label goes through. The behavioral
tests prove each surface renders the right text today; this closed census is what stops the next
author from adding a thirteenth surface with an inline `task.title || task.description || task.id`
expression, which is exactly how the label rule ended up copied across a dozen components.

It asserts CODE CONSTRUCTS, not prose: the forbidden expression shape, and the presence of the
shared import in each surface that renders a task label. Both are mechanically checkable and both
fail loudly when the rule is bypassed.
*/

/** Source files that render or sort a task label and therefore must reach the shared projection. */
const TITLE_PROJECTION_SURFACES = [
  "components/TaskCard.tsx",
  "components/ListView.tsx",
  /*
  FNXC:TaskSearch 2026-09-17-09:41:
  `TaskSearchInput.tsx` left this census in FN-477. It no longer RENDERS a task label: its results
  are canonical `TaskCard`s, which are themselves the first entry above and therefore still carry the
  shared projection. Requiring the import here would have forced a dead import into a file with no
  label to project. The forbidden inline-fallback scan below still covers every component file.
  */
  "components/TaskForm.tsx",
  "components/QuickEntryBox.tsx",
  "components/NewTaskModal.tsx",
  "components/InlineCreateCard.tsx",
  "components/PlanningModeModal.tsx",
  "components/AgentDetailView.tsx",
  "components/MissionManager.tsx",
  "components/ResearchTaskActionModal.tsx",
  "components/DevServerView.tsx",
  "components/TaskDetailModal.tsx",
  "hooks/useFileMention.ts",
] as const;

/*
FNXC:TaskTitleDisplay 2026-09-14-17:20:
The inline precedence chain the helper replaces, in the spacing variants that actually occurred in
this repository. A match is a surface that re-derived the label rule instead of importing it.
*/
const INLINE_TITLE_FALLBACK_PATTERNS: readonly RegExp[] = [
  /\btitle\s*\|\|\s*[A-Za-z_$][\w$]*\??\.description\b/,
  /\btitle\s*\?\?\s*[A-Za-z_$][\w$]*\??\.description\b/,
  /\.title\s*\|\|\s*[A-Za-z_$][\w$]*\??\.description\b/,
];

describe("task title display surface census", () => {
  it.each(TITLE_PROJECTION_SURFACES)("%s imports the shared title projection", (surface) => {
    expect(readAppFile(surface)).toContain("utils/taskTitleDisplay");
  });

  it.each(TITLE_PROJECTION_SURFACES)("%s contains no inline title-or-description fallback", (surface) => {
    const source = readAppFile(surface);
    const offending = source
      .split("\n")
      .map((line, index) => ({ line: line.trim(), number: index + 1 }))
      .filter(({ line }) =>
        !line.startsWith("*") &&
        !line.startsWith("//") &&
        INLINE_TITLE_FALLBACK_PATTERNS.some((pattern) => pattern.test(line)));

    expect(offending).toEqual([]);
  });

  it("no other dashboard component re-derives the label rule", () => {
    const known = new Set<string>(TITLE_PROJECTION_SURFACES.map((path) => path.replace(/^components\//, "")));
    const offenders = listComponentFiles()
      // Test doubles may stub a task label shape; the census governs production surfaces.
      .filter((name) => !name.includes("__tests__/") && !known.has(name))
      .flatMap((name) => {
        const source = readAppFile(`components/${name}`);
        return source
          .split("\n")
          .filter((line) => {
            const trimmed = line.trim();
            if (trimmed.startsWith("*") || trimmed.startsWith("//")) return false;
            return INLINE_TITLE_FALLBACK_PATTERNS.some((pattern) => pattern.test(trimmed));
          })
          .map((line) => `${name}: ${line.trim()}`);
      });

    expect(offenders).toEqual([]);
  });

  /*
  FNXC:TaskTitleDisplay 2026-09-14-17:20:
  The removed affordances. `#task-form-title` was the only title INPUT and `summarize-title-btn` the
  only manual Summarize action; both are gone with FN-391, and a reappearing one would re-create the
  two-writer title model this task removed. Negative construct assertions only \u2014 no prose.
  */
  it.each(["components/TaskForm.tsx", "components/TaskDetailModal.tsx"])(
    "%s renders no task title input or manual summarize affordance",
    (surface) => {
      const source = readAppFile(surface);
      expect(source).not.toContain("task-form-title");
      expect(source).not.toContain("summarize-title-btn");
    },
  );
});

/*
FNXC:TaskTitleCreationFloor 2026-11-25-15:45 (RUFU-864):
The matrix the incident actually contained. Titles arrive as NULL (rows created before the column was
written), as "" (rows the CLI stored from `--title ""`), and as "   " (rows stored from a whitespace
flag); bodies are either a full generated specification or carry nothing derivable. Six of the 82
cards measured 25-46 KB of body, so "the label is derived from the body" and "the body is enormous"
are facts about the SAME row, and a fixture that separates them tests a shape that does not occur.
*/
const TITLES: Array<{ name: string; title: string | null }> = [
  { name: "title absent (NULL)", title: null },
  { name: "title empty string", title: "" },
  { name: "title whitespace only", title: "   " },
];

const SPEC_SECTION = (index: number) =>
  `## Section ${index}\n\nRequirement ${index} describes what ListView at packages/dashboard/app/components/ListView-${index}.tsx must render, `
  + `guarded by identifier labelFloorGuard${index}.\n`;

const SPEC_SHAPED_BODY = Array.from({ length: 340 }, (_, index) => SPEC_SECTION(index)).join("\n");

const BODIES: Array<{ name: string; description: string }> = [
  { name: "46 KB spec-shaped body", description: SPEC_SHAPED_BODY },
  { name: "empty body", description: "" },
  { name: "whitespace-only body", description: "   " },
];

const COMBINATIONS = TITLES.flatMap((titleCase) =>
  BODIES.map((bodyCase) => ({
    name: `${titleCase.name} x ${bodyCase.name}`,
    title: titleCase.title,
    description: bodyCase.description,
  })),
);

describe("task title projection - the never-blank display invariant (RUFU-864)", () => {
  it("the spec-shaped fixture really is the size the incident reported", () => {
    expect(SPEC_SHAPED_BODY.length).toBeGreaterThanOrEqual(40_000);
  });

  it.each(COMBINATIONS)("%s renders a non-blank, single-line label", (combo) => {
    const display = getTaskTitleDisplay({ id: "RUFU-864", ...combo } as never);

    expect(display.text.trim(), `projection rendered a blank label for ${combo.name}`).not.toBe("");
    expect(display.text).not.toMatch(/[\r\n]/);
    expect(display.text).not.toMatch(/^#/);
  });

  it.each(COMBINATIONS.filter((combo) => combo.description.trim() === ""))("%s falls back to the card id", (combo) => {
    const display = getTaskTitleDisplay({ id: "RUFU-864", ...combo } as never);

    // Nothing derivable in the body: the id is the only remaining identifier, and it is unique per row.
    expect(display.text).toBe("RUFU-864");
    expect(display.source).toBe("id");
  });

  it("a spec-shaped body renders as its derived first sentence, not as its heading", () => {
    const display = getTaskTitleDisplay({ id: "RUFU-864", title: null, description: SPEC_SHAPED_BODY } as never);

    expect(display.text).toContain("Requirement 0 describes");
    expect(display.text).not.toContain("## Section 0");
  });

  /*
  FNXC:TaskTitleSearch 2026-11-25-15:45 (RUFU-864):
  The measured fact the operator asked to be recorded: filtering a task list has always matched on the
  BODY as well as on the id and the title, which is why a blank title never made a card unfindable -
  the cards the operator located this way were found by their body text. Asserted as a code construct
  because it is a structural property of each matcher, and it is the ratchet that stops a future
  "simplify the filter to titles only" change from making 82 cards unreachable at the exact moment the
  board cannot name them.
  */
  it.each([
    "components/ListView.tsx",
    "components/NewTaskModal.tsx",
    "components/TaskForm.tsx",
    "components/QuickEntryBox.tsx",
    "components/InlineCreateCard.tsx",
    "components/TaskDetailModal.tsx",
  ])("%s matches its task filter on the description, not only the title", (surface) => {
    const matchingOnBody = readAppFile(surface)
      .split("\n")
      .some((line) => /\.description\b.*\.includes\(/.test(line));

    expect(matchingOnBody, `${surface} no longer searches task bodies`).toBe(true);
  });
});
