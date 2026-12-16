/*
FNXC:OriginalDescriptionInPrompt 2026-07-14-23:35:
Generated PROMPT.md (AI-planned and non-AI specified) must keep the operator's original
task description near the top so executors always see the source request after planning
rewrites Mission/Steps/etc. Bootstrap stubs (buildBootstrapPrompt) stay description-only
under the title — this helper is only for real specifications.

Placement: after the `#` title heading and optional Created/Size metadata lines, before
any other structural `##` section (including Before → After Transformation and Mission).

Idempotent: if `## Original Description` already exists, replace its body with the verbatim
description so paraphrased planner copies cannot stick. Empty descriptions still get a
section so the heading is a stable contract for executors and tests.

FNXC:OriginalDescriptionInPrompt 2026-07-15-00:40:
Operator descriptions routinely contain markdown H2 lines (e.g. `## Required behavior`).
Naive "next `##` ends the section" parsing treated those as PROMPT structure and, on
description updates, replaced only a prefix while leaving the old suffix — duplicating and
corrupting PROMPT.md. Section bounds use HTML markers when present, else only known
structural PROMPT headings (Mission, File Scope, Steps, …), so embedded H2s stay inside
the Original Description body.

FNXC:SpecShapeRepair 2026-12-16-16:20 (RUFU-752): "stay inside" now means "stay inside, one
level shallower": the transfer demotes every copied H2 to H3 (see the
`demoteOriginalDescriptionHeadingLevels` note), and the region comparisons are
heading-level-insensitive on both sides, so a legacy raw body still aligns and resolves while
the stored form converges to the demoted bytes.

FNXC:OriginalDescriptionInPrompt 2026-08-27-10:22:
The product summary now sits between Original Description and Before → After Transformation.
On an unmarked, unaligned fallback it must be the highest-priority terminator, otherwise
hygiene rewrites Original Description through the summary and destroys the operator's intent check.

FNXC:OriginalDescriptionInPrompt 2026-08-01-05:18:
Custom workflow plan-node sections are first-class: hygiene must neither swallow nor reorder them.
For an unmarked section, precedence is: (1) an empty description ends at the first following H2;
(2a) full normalized positional alignment ends at the first H2 at/after the aligned body; (2b) a
non-empty matching prefix does the same only when its unmatched description suffix has no H2; (2c)
a prefix whose unmatched suffix contains an H2 is unsafe and falls through because that next document
H2 may be embedded operator prose, so terminating there would truncate the operator body; (2d) no
alignment also falls through; (3) those failure cases retain the allowlist-priority (not document-order)
tiebreak; (4) no selected heading runs to end-of-document. Heading-title evidence is not primary: a
custom heading can also appear in operator prose and title skipping would destroy that section. Empty
operator text has no embedded-H2 risk, so it bypasses the allowlist. INSERT has no body to align and
therefore changed from allowlist-preferred placement to anchoring before the first document H2.
*/

import { parseExplicitDuplicateMarker } from "../duplicates/explicit-duplicate-marker.js";

export const ORIGINAL_DESCRIPTION_HEADING = "## Original Description";

/** Markers delimit the verbatim body so embedded `##` lines cannot end the section. */
export const ORIGINAL_DESCRIPTION_START_MARKER = "<!-- fusion-original-description:start -->";
export const ORIGINAL_DESCRIPTION_END_MARKER = "<!-- fusion-original-description:end -->";
export const ORIGINAL_DESCRIPTION_ENCODING_MARKER = "<!-- fusion-original-description:encoding=escaped-v1 -->";
export const ORIGINAL_DESCRIPTION_ESCAPE_PREFIX = "<!-- fusion-original-description:esc:";

/**
 * FNXC:SpecLock 2026-09-15-02:52:
 * FN-9272 makes marker quoting decidable at the hygiene write boundary. Encoding is declared
 * in-band because conditionally escaping then guessing whether to decode loses operator text.
 * The declaration is itself reserved, so an operator cannot spoof an encoded region.
 */
const ESCAPED_MARKERS = {
  start: `${ORIGINAL_DESCRIPTION_ESCAPE_PREFIX}start -->`,
  end: `${ORIGINAL_DESCRIPTION_ESCAPE_PREFIX}end -->`,
  encoding: `${ORIGINAL_DESCRIPTION_ESCAPE_PREFIX}encoding -->`,
  escape: `${ORIGINAL_DESCRIPTION_ESCAPE_PREFIX}escape -->`,
} as const;

function normalizeOriginalDescriptionBody(body: string): string {
  return (body ?? "").trimEnd();
}

export function shouldEncodeOriginalDescriptionBody(body: string): boolean {
  return [
    ORIGINAL_DESCRIPTION_START_MARKER,
    ORIGINAL_DESCRIPTION_END_MARKER,
    ORIGINAL_DESCRIPTION_ENCODING_MARKER,
    ORIGINAL_DESCRIPTION_ESCAPE_PREFIX,
  ].some((token) => body.includes(token));
}

/** Total, injective codec: escape the escape prefix before reserved marker tokens. */
export function encodeOriginalDescriptionBody(body: string): string {
  return body
    .replaceAll(ORIGINAL_DESCRIPTION_ESCAPE_PREFIX, ESCAPED_MARKERS.escape)
    .replaceAll(ORIGINAL_DESCRIPTION_START_MARKER, ESCAPED_MARKERS.start)
    .replaceAll(ORIGINAL_DESCRIPTION_END_MARKER, ESCAPED_MARKERS.end)
    .replaceAll(ORIGINAL_DESCRIPTION_ENCODING_MARKER, ESCAPED_MARKERS.encoding);
}

/** Decode one encoded body in a single left-to-right scan so escape forms never double-decode. */
export function decodeOriginalDescriptionBody(body: string): string {
  let output = "";
  let cursor = 0;
  while (cursor < body.length) {
    const next = body.indexOf(ORIGINAL_DESCRIPTION_ESCAPE_PREFIX, cursor);
    if (next === -1) return output + body.slice(cursor);
    output += body.slice(cursor, next);
    const suffix = body.slice(next);
    const match = Object.entries(ESCAPED_MARKERS).find(([, escaped]) => suffix.startsWith(escaped));
    if (!match) {
      output += ORIGINAL_DESCRIPTION_ESCAPE_PREFIX;
      cursor = next + ORIGINAL_DESCRIPTION_ESCAPE_PREFIX.length;
      continue;
    }
    const [kind, escaped] = match;
    output += kind === "start" ? ORIGINAL_DESCRIPTION_START_MARKER
      : kind === "end" ? ORIGINAL_DESCRIPTION_END_MARKER
        : kind === "encoding" ? ORIGINAL_DESCRIPTION_ENCODING_MARKER
          : ORIGINAL_DESCRIPTION_ESCAPE_PREFIX;
    cursor = next + escaped.length;
  }
  return output;
}

function stripMarkedBodyEnvelope(body: string): string {
  return body.replace(/^\n/, "").replace(/\n$/, "");
}

/*
FNXC:SpecShapeRepair 2026-12-16-16:55 (RUFU-752):
Level-insensitive operator-body comparison. RUFU-752 demotes copied headings at the write side,
so a NEW region stores `### Mission` where the known body may still arrive as `## Mission` (a
legacy caller, a re-application with the raw description) — and a LEGACY region stores `## Mission`
where the demoted wanted body arrives as `### Mission`. Comparing one demoted side against one
undemoted side would defeat both the FN-9272 known-body repair and the unmarked alignment, so
both sides pass through the same demotion before the equality check. Symmetric by construction:
the relation never depends on which side the producer wrote.
*/
function sameOperatorBodyIgnoringHeadingLevels(stored: string, expected: string): boolean {
  if (stored === expected) return true;
  return demoteOriginalDescriptionHeadingLevels(stored)
    === demoteOriginalDescriptionHeadingLevels(expected);
}

function decodeDeclaredOriginalDescriptionBody(body: string): string {
  const enveloped = stripMarkedBodyEnvelope(body);
  if (enveloped === ORIGINAL_DESCRIPTION_ENCODING_MARKER) return "";
  if (enveloped.startsWith(`${ORIGINAL_DESCRIPTION_ENCODING_MARKER}\n`)) {
    return decodeOriginalDescriptionBody(enveloped.slice(ORIGINAL_DESCRIPTION_ENCODING_MARKER.length + 1));
  }
  return enveloped;
}

/**
 * When markers are absent (planner-written plain section), end Original Description at the
 * first *preferred following* structural heading that appears in the file — not the first
 * arbitrary `##` line. Preferred order matters: operator text may contain `## Mission` as
 * prose; we still bind to a later `## Before → After Transformation` / `## Review Level`
 * when those exist (standard/concise templates). Unknown H2s never end the section.
 */
/*
 * FNXC:SpecLock 2026-09-09-08:09:
 * FN-9272 makes this policy-owned list the shared definition for both unmarked Original
 * Description placement and marked-region validation. Keeping one definition ensures the
 * planner's required What This Delivers successor cannot drift from spec-lock parsing.
 *
 * FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
 * This list is the ONE vocabulary answering "is this H2 a real PROMPT section?", so it must stay
 * complete. A region whose immediate successor is missing here resolves to nothing, and an
 * unresolved region makes stripGeneratedOriginalDescription return the document UNCHANGED — every
 * heading quoted in the verbatim operator body then reads as authored document structure, which is
 * how a single-generation spec gets reported as a duplicated `## Steps`. Measured before this
 * change: a marked region followed by `## Plan Premises` (a heading the planner template in
 * agent-prompts.ts requires) resolved=false while the same region followed by
 * `## What This Delivers` resolved=true. Closed by adding the headings that were absent —
 * `## Plan Premises`, the lineage and non-goals aliases the spec lock owns, and the delivery and
 * testing headings hand-authored specs use — and by accepting the ASCII `->` arrow beside U+2192,
 * since both spellings ship in real specs (this card's own spec carries
 * `## Before -> After Transformation`). Order stays template order: the list is placement *priority*
 * for findPreferredSectionTerminatorOffset, not document order.
 */

/*
FNXC:PromptSectionVocabulary 2026-12-09-11:01 (RUFU-948):
One ordered source of truth for the heading vocabulary, with TWO explicit roles per entry:
  - Role A (membership): does this H2 name a real PROMPT section? `isKnownPromptSectionHeading`
    reads the FULL vocabulary; it answers the successor question in `resolveOriginalDescriptionEnd`
    and the duplicate report in prompt-document-integrity.ts.
  - Role B (unmarked terminator): may a match of this pattern END an *unmarked* Original
    Description section? `findPreferredSectionTerminatorOffsetIn` reads ONLY entries whose
    `terminatesUnmarkedSection` is true, in template order.
The flag has no default: a new entry must answer it. Before this split one array answered both
roles, so extending membership (role A) silently extended the replace span (role B) - RUFU-536
hit exactly that coupling when it had to add `## Plan Premises`. Deriving `PREFERRED_SECTION_TERMINATORS`
from the flagged entries keeps its exported name, order, and content byte-identical for every
current consumer while the scanner reads the flagged view, so a future role-A-only entry cannot
move an unmarked replace span unless its own flag says so.

Decided explicitly (RUFU-948, measured on the tree): the injector-owned headers
`## Review Advisory Notes`, `## Workflow Step Failure`, and `## Workflow Revision Instructions`
(written by packages/engine/src/executor/workflow-step-failure-injection.ts) are in NEITHER role.
Chosen consequence: an unmarked Original Description directly followed by one of those headers
does not terminate there; such a document needs a known successor heading or encoded markers to
resolve. They stay out because they are engine-injected sections that may legally carry foreign
reviewer prose, and admitting them to role B would let a quoted injector heading inside operator
text end the section; admitting them to role A would reclassify them as authored structure that
the duplicate report must count. If that consequence ever changes, it changes HERE, with a test.
*/
export interface PromptSectionVocabularyEntry {
  /** Matches an H2 heading line (`## ` included). Member of role A by definition. */
  readonly pattern: RegExp;
  /** Role B: may a match terminate an *unmarked* Original Description section? No default. */
  readonly terminatesUnmarkedSection: boolean;
}

export const PROMPT_SECTION_VOCABULARY: readonly PromptSectionVocabularyEntry[] = [
  { pattern: /^##\s+What This Delivers\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Before\s*(?:→|->)\s*After Transformation\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Review Level(?:\s*:.*)?\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Mission\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Plan Premises\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Surface Enumeration\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Symptom Verification\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Dependencies\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Context to Read First\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+File Scope\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Steps\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Mission Lineage\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Parent-Child Lineage\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Documentation Requirements\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Testing (?:&|and) Verification\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Documentation (?:&|and) Delivery\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Completion Criteria\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Git Commit Convention\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Do NOT\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Non-Goals\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Changeset Requirements\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Frontend UX Criteria\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Acceptance Criteria\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+Notifications\s*$/im, terminatesUnmarkedSection: true },
  { pattern: /^##\s+External Integration Evidence\s*$/im, terminatesUnmarkedSection: true },
];

/**
 * Role B derivation. Exported name, order, and content stay byte-identical to the pre-RUFU-948
 * array for every current consumer (every entry is an unmarked terminator today), while a future
 * role-A-only entry is provably excluded from this list.
 */
export const PREFERRED_SECTION_TERMINATORS: readonly RegExp[] = PROMPT_SECTION_VOCABULARY
  .filter((entry) => entry.terminatesUnmarkedSection)
  .map((entry) => entry.pattern);

/**
 * Pure role A membership over an explicit vocabulary, so the two-role separation is testable
 * without mutating module state. The module-level predicate below delegates here.
 */
export function isKnownPromptSectionHeadingIn(
  headingLine: string,
  vocabulary: readonly PromptSectionVocabularyEntry[],
): boolean {
  return vocabulary.some((entry) => new RegExp(entry.pattern.source, entry.pattern.flags).test(headingLine));
}

/**
 * Pure role B scan over an explicit vocabulary: the first unmarked-terminator pattern (in
 * template order) that matches anywhere in `text`; its match index is the terminator offset,
 * or -1 when none matches. Priority is template order, never document order.
 */
export function findPreferredSectionTerminatorOffsetIn(
  text: string,
  vocabulary: readonly PromptSectionVocabularyEntry[],
): number {
  for (const entry of vocabulary) {
    if (!entry.terminatesUnmarkedSection) continue;
    // Fresh regex instance so global/sticky flags never retain lastIndex.
    const match = new RegExp(entry.pattern.source, entry.pattern.flags).exec(text);
    if (match) {
      return match.index;
    }
  }
  return -1;
}

/*
FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
Single membership predicate over the vocabulary, so the region resolver and the
publication-time integrity report can never disagree about what an "unknown successor" is. The
RUFU-536 defect WAS two vocabularies disagreeing: the region needed a known successor heading to
resolve, while nothing checked that the vocabulary covered the headings the template actually
emits. Do not re-derive this test at a call site.

FNXC:PromptSectionVocabulary 2026-12-09-11:01 (RUFU-948):
Role A now reads the FULL `PROMPT_SECTION_VOCABULARY` (not the derived terminator list), so a
future role-A-only entry is a known section without being an unmarked terminator. Behavior for
every current heading is unchanged: the derived list and the full vocabulary hold the same
patterns today.
*/
/** True when `headingLine` (an H2 line, `## ` included) names a real PROMPT section. */
export function isKnownPromptSectionHeading(headingLine: string): boolean {
  return isKnownPromptSectionHeadingIn(headingLine, PROMPT_SECTION_VOCABULARY);
}

/*
FNXC:SpecShapeRepair 2026-12-16-16:20 (RUFU-752):
The operator's mandatory instruction: a heading brought in WITH the description is written one
level shallower at the single transfer point, so it can never be mistaken for a section the
planner template also writes. The defect this prevents was measured on RUFU-489: the specification
transfer copied an operator `## File Scope` into the document at its own level; when the region did
not resolve, every copied heading read as authored structure and the spec lock refused the plan
forever with `PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE: section-duplicate (file-scope)` — a refusal
with no recovery owner. Demotion closes the producer side: the duplicate is never created, so no
card written tomorrow can get this defect.

Three edges are deliberate:
- A level-2 heading whose text matches `/^Step\s+\d+\b/i` is NOT demoted. `parseStepHeadings`
  (`step-parsers.ts`) reads `### Step N` through a source that masks only a RESOLVABLE region, so
  demoting a copied `## Step 1: ...` inside an unresolved region would manufacture a phantom step
  or throw `StepDependencyValidationError` — a defect this card does not own. At H2 such a heading
  is neither a lock alias nor a step heading, so leaving it is the safe side of both hazards.
- Fenced code blocks are preserved byte-for-byte (the same fence-flip test
  `countAuthoredOriginalDescriptionHeadings` uses in `prompt-document-integrity.ts`): an operator's
  code sample must not be edited.
- A trailing CR is preserved per line so a CRLF body loses no bytes.

No marker token is added, so `shouldEncodeOriginalDescriptionBody` keeps its verdict. Restoring H2
at the transfer reopens the duplicate-section class; the demotion applies ONLY to text spliced into
`## Original Description` — `task.description` is never modified.
*/
export function demoteOriginalDescriptionHeadingLevels(body: string): string {
  const lines = (body ?? "").split("\n");
  let insideCodeFence = false;
  return lines
    .map((line) => {
      const carriageReturn = line.endsWith("\r") ? "\r" : "";
      const bare = carriageReturn ? line.slice(0, -1) : line;
      if (/^\s*(?:```|~~~)/.test(bare)) {
        insideCodeFence = !insideCodeFence;
        return line;
      }
      if (insideCodeFence) return line;
      // Exactly level 2 (`## ` + text), never `###`+; same heading shape `canonicalizePlan` scans.
      const heading = /^##(?!#)\s+(.+?)\s*$/.exec(bare);
      if (!heading) return line;
      if (/^Step\s+\d+\b/i.test(heading[1])) return line;
      return `###${bare.slice(2)}${carriageReturn}`;
    })
    .join("\n");
}

/**
 * Build the `## Original Description` section body (heading + marked verbatim text).
 * Ends with exactly one trailing newline so insertion is predictable.
 *
 * FNXC:SpecShapeRepair 2026-12-16-16:20 (RUFU-752): the body is demoted one heading level here,
 * at the single transfer point, before the encoding decision. See the module-level note above
 * `demoteOriginalDescriptionHeadingLevels` for the why and the three deliberate edges.
 */
export function buildOriginalDescriptionSection(originalDescription: string): string {
  const body = demoteOriginalDescriptionHeadingLevels(normalizeOriginalDescriptionBody(originalDescription));
  const storedBody = shouldEncodeOriginalDescriptionBody(body)
    ? `${ORIGINAL_DESCRIPTION_ENCODING_MARKER}\n${encodeOriginalDescriptionBody(body)}`
    : body;
  return (
    `${ORIGINAL_DESCRIPTION_HEADING}\n\n` +
    `${ORIGINAL_DESCRIPTION_START_MARKER}\n` +
    `${storedBody}\n` +
    `${ORIGINAL_DESCRIPTION_END_MARKER}\n`
  );
}

/*
FNXC:OriginalDescriptionInPrompt 2026-11-20-23:55 (RUFU-775):
Two invariants now bound this function, and both had been violated by one call site.

1. A duplicate-redirect-only document is NEVER rewritten. `parseExplicitDuplicateMarker`
   (`../duplicates/explicit-duplicate-marker.ts`) recognizes the parked-duplicate verdict only when the
   whole document has exactly one non-blank line, so appending any section silently un-parks the card:
   the engine reads the verdict from PROMPT.md's contents alone, and the FN-8600 note in that module
   records the exact consequence (a planner that produced no plan, re-planned in a loop). Observed twice
   on RUFU-774: a 20 B `DUPLICATE: RUFU-665` file survived `fn_task_prompt_write` and was then re-injected
   into marker + multi-line block by the next description edit. The guard is therefore unconditional -
   both write modes, every caller - and it deliberately does NOT widen the parser: the one-non-blank-line
   contract stays, because "the word anywhere" scanning is unsafe (see that module's FNXC note).

2. A recorded Original Description is a RECORD, not a mirror, and only an authoritative writer may
   republish it. `OriginalDescriptionWriteMode` states the caller's authority. `authoritative` (the
   default, so every pre-existing 2-argument call keeps its behaviour) republishes the operator text over
   a paraphrased body - the RUFU-762 decision, unchanged. `preserve-recorded` is for cosmetic sync paths
   that hold a newer `task.description` but not the operator's intent: it inserts the section when the
   document has none and refuses to touch one that already carries it. Without the split, a planner
   editing a card's description overwrote the operator's verbatim intake text with its own prose, with no
   worktree-side copy to recover from (recorded independently on RUFU-762).
*/

/** Caller authority for `applyOriginalDescription`. See the RUFU-775 invariant block above. */
export type OriginalDescriptionWriteMode = "authoritative" | "preserve-recorded";

/**
 * Ensure `promptMarkdown` includes a top-of-spec `## Original Description` section with the
 * operator text verbatim. Safe to call repeatedly; never inspects bootstrap-stub equality.
 *
 * Load-bearing precondition, restated for RUFU-775: callers only apply this to planned/specified
 * prompts, and the duplicate-marker guard below is what makes that safe when a card is a parked
 * redirect rather than a spec. A document that parses as a duplicate redirect is returned byte-for-byte
 * regardless of `mode`; a document carrying a recorded region is rewritten only in `authoritative` mode.
 */
export function applyOriginalDescription(
  promptMarkdown: string,
  originalDescription: string,
  mode: OriginalDescriptionWriteMode = "authoritative",
): string {
  if (!promptMarkdown) {
    return promptMarkdown;
  }

  // Invariant 1: a duplicate redirect is the whole document, so any splice destroys the verdict.
  if (parseExplicitDuplicateMarker(promptMarkdown) !== null) {
    return promptMarkdown;
  }

  /*
  FNXC:SpecShapeRepair 2026-12-16-16:30 (RUFU-752):
  The demoted body is derived ONCE here and forwarded to every comparison and every write below —
  `extractOriginalDescriptionBody` (which resolves the region against the known body), the
  idempotency check, `buildOriginalDescriptionSection`, and `replaceOriginalDescriptionSection`.
  Demoting at only the write side would leave the idempotency early return comparing an undemoted
  stored body against a demoted wanted body, so every hygiene pass would rewrite and re-validate a
  region that already carries the demoted bytes. A stored region holding the undemoted body is
  replaced by that producer's next write — convergence by production, not a sweep, and that write
  is the producer's own durable record.
  */
  const demotedDescription = demoteOriginalDescriptionHeadingLevels(originalDescription);
  const wantedBody = normalizeOriginalDescriptionBody(demotedDescription);
  const existingBody = extractOriginalDescriptionBody(promptMarkdown, demotedDescription);

  // Invariant 2, read-side: a recorded region is refused to a non-authoritative writer. This is the
  // same `existingBody !== null || hasOriginalDescriptionHeading(...)` disjunction the replace/insert
  // branch below uses, so `preserve-recorded` acts on exactly the documents that would INSERT and
  // never on one that would REPLACE - which is also why it cannot emit a second heading.
  if (mode === "preserve-recorded" && (existingBody !== null || hasOriginalDescriptionHeading(promptMarkdown))) {
    return promptMarkdown;
  }

  const needsEncoding = shouldEncodeOriginalDescriptionBody(wantedBody);
  // Idempotent only when the stored form also satisfies the declared encoding protocol.
  if (existingBody !== null && existingBody.trimEnd() === wantedBody) {
    const hasDeclaration = promptMarkdown.includes(
      `${ORIGINAL_DESCRIPTION_START_MARKER}\n${ORIGINAL_DESCRIPTION_ENCODING_MARKER}`,
    );
    if (hasOriginalDescriptionMarkers(promptMarkdown) && hasDeclaration === needsEncoding) {
      return promptMarkdown;
    }
  }

  const section = buildOriginalDescriptionSection(demotedDescription);
  if (existingBody !== null || hasOriginalDescriptionHeading(promptMarkdown)) {
    return replaceOriginalDescriptionSection(promptMarkdown, section, demotedDescription);
  }
  return insertOriginalDescriptionNearTop(promptMarkdown, section);
}

/** Returns the body under `## Original Description`, or null when the section is absent. */
export function extractOriginalDescriptionBody(
  content: string,
  originalDescription?: string,
): string | null {
  const range = findOriginalDescriptionRange(content, originalDescription);
  if (!range) {
    return null;
  }
  return decodeDeclaredOriginalDescriptionBody(range.body).trimEnd();
}

function hasOriginalDescriptionHeading(content: string): boolean {
  return /^##\s+Original Description\s*$/m.test(content);
}

function hasOriginalDescriptionMarkers(content: string): boolean {
  return (
    content.includes(ORIGINAL_DESCRIPTION_START_MARKER) &&
    content.includes(ORIGINAL_DESCRIPTION_END_MARKER)
  );
}

/**
 * FNXC:SpecLock 2026-09-15-02:52:
 * Writer and reader use this one resolver, but only hygiene supplies the known operator body:
 * that makes the write boundary decidable and repairs truncated legacy artifacts. Readers stay
 * pure prompt functions because their results feed persisted approval/spec-lock hashes.
 *
 * The invariant is region-scoped: hygiene encodes marker literals so P1 leaves no raw end marker
 * inside a written region and P2 selects its first end marker. Plans may quote markers after the
 * region, so file-wide uniqueness and fence tracking are both invalid. The known-heading guard
 * remains for best-effort legacy reads; only the read path turns skipped/unresolved results into
 * one warning, while matching hygiene is deliberately silent.
 *
 * FNXC:SpecShapeRepair 2026-12-16-16:55 (RUFU-752): the known-body comparison is now
 * heading-level-insensitive on BOTH sides (`sameOperatorBodyIgnoringHeadingLevels`), because the
 * write side demotes copied headings while legacy callers and stored bodies may carry either form.
 * The resolution geometry itself is unchanged.
 */
export function resolveOriginalDescriptionEnd(
  promptText: string,
  startAfterMarker: number,
  expectedBody?: string,
): { resolved: boolean; end: number; skippedCandidateCount: number; rejectedSuccessorHeading?: string } {
  let searchFrom = startAfterMarker;
  let skippedCandidateCount = 0;
  let rejectedSuccessorHeading: string | undefined;
  const expected = expectedBody === undefined ? undefined : normalizeOriginalDescriptionBody(expectedBody);

  while (searchFrom < promptText.length) {
    const end = promptText.indexOf(ORIGINAL_DESCRIPTION_END_MARKER, searchFrom);
    if (end === -1) break;
    const rawBody = promptText.slice(startAfterMarker, end);
    if (expected !== undefined) {
      if (sameOperatorBodyIgnoringHeadingLevels(
        normalizeOriginalDescriptionBody(decodeDeclaredOriginalDescriptionBody(rawBody)),
        expected,
      )) {
        return { resolved: true, end, skippedCandidateCount };
      }
    } else {
      const after = promptText.slice(end + ORIGINAL_DESCRIPTION_END_MARKER.length);
      const successor = /^\n{1,2}(##[^\r\n]*)(?:\r?\n|$)/.exec(after)?.[1];
      const isKnownSuccessor = successor !== undefined && isKnownPromptSectionHeading(successor);
      if (!after.trim() || isKnownSuccessor) {
        return { resolved: true, end, skippedCandidateCount };
      }
      rejectedSuccessorHeading ??= /^##[^\r\n]*$/m.exec(after)?.[0]?.trim().slice(0, 160);
    }
    skippedCandidateCount += 1;
    searchFrom = end + ORIGINAL_DESCRIPTION_END_MARKER.length;
  }
  rejectedSuccessorHeading ??= /^##[^\r\n]*$/m.exec(promptText.slice(startAfterMarker))?.[0]?.trim().slice(0, 160);
  return { resolved: false, end: -1, skippedCandidateCount, rejectedSuccessorHeading };
}

/**
 * Absolute [start, end) range of the Original Description section and its body text.
 * Prefer HTML markers; otherwise align the known operator body before using legacy structure.
 */
function findOriginalDescriptionRange(
  content: string,
  originalDescription?: string,
): { sectionStart: number; sectionEnd: number; body: string } | null {
  const match = content.match(/^##\s+Original Description\s*$/m);
  if (!match || match.index === undefined) {
    return null;
  }

  const sectionStart = match.index;
  const headerEnd = match.index + match[0].length;
  const afterHeader = content.slice(headerEnd);

  // Marker-bounded body (preferred — safe for any embedded markdown).
  const startMarkerIdx = afterHeader.indexOf(ORIGINAL_DESCRIPTION_START_MARKER);
  if (startMarkerIdx !== -1) {
    const bodyStart = headerEnd + startMarkerIdx + ORIGINAL_DESCRIPTION_START_MARKER.length;
    /*
    FNXC:SpecLock 2026-09-15-03:12:
    FN-9272 uses the known body to repair an ambiguous legacy region before later description
    updates. If that body no longer matches, fall back to the first valid boundary only: scanning
    past it could mistake a marker quote in planner prose for the region end and delete that prose.
    The writer remains silent because matching and conservative replacement are not read ambiguity.
    */
    const expectedResolution = resolveOriginalDescriptionEnd(content, bodyStart, originalDescription);
    const resolution = expectedResolution.resolved
      ? expectedResolution
      : resolveOriginalDescriptionEnd(content, bodyStart);
    if (!resolution.resolved) return null;
    const body = content.slice(bodyStart, resolution.end);
    const sectionEnd = resolution.end + ORIGINAL_DESCRIPTION_END_MARKER.length;
    // Consume a single trailing newline after the end marker when present.
    const absoluteEnd = content[sectionEnd] === "\n" ? sectionEnd + 1 : sectionEnd;
    return { sectionStart, sectionEnd: absoluteEnd, body };
  }

  // Unmarked planner output: preserve arbitrary custom H2 sections after the aligned body.
  const terminatorOffset = findUnmarkedSectionTerminatorOffset(afterHeader, originalDescription);
  const sectionEnd =
    terminatorOffset === -1 ? content.length : headerEnd + terminatorOffset;
  const body = afterHeader
    .slice(0, terminatorOffset === -1 ? undefined : terminatorOffset)
    .replace(/^\n+/, "")
    .trimEnd();
  return { sectionStart, sectionEnd, body };
}

/*
FNXC:FileScopeOperatorQuote 2026-12-09-19:20 (RUFU-846):
The ONE proven-region primitive. Consumers that must ignore the operator's verbatim request (the
File Scope locator, the duplicate-section detector, the task tools' scope extender) need a region
answer they can TRUST, and trust has exactly two sources here:
  1. the region is marker-bounded, so its bytes are operator text by construction; or
  2. the region is unmarked, but its body provably decodes to the known operator body under the
     same trimEnd() comparison this module's readers already use.
Anything else answers null and adds NO skip: an unprovable region is never guessed, so a wrong
region can never shrink a real File Scope or legalize an RUFU-519-style splice. The marker branch
reuses `resolveOriginalDescriptionEnd`, the sanctioned resolver, and the unmarked branch reuses
`findOriginalDescriptionRange` plus `decodeDeclaredOriginalDescriptionBody`, so no consumer can
derive a third opinion about where the region ends. `findGeneratedOriginalDescriptionRange`
(markers only, loud on ambiguity) stays the read-path geometry answer; this primitive is the
proof-gated projection consumers mask through, and the parity test pins their agreement on
marked documents.
*/
export function findProvablyVerbatimOperatorRange(
  content: string,
  originalDescription?: string,
): { start: number; end: number } | null {
  const heading = content.match(/^##\s+Original Description\s*$/m);
  if (!heading || heading.index === undefined) return null;

  const headerEnd = heading.index + heading[0].length;
  const startMarkerIdx = content.slice(headerEnd).indexOf(ORIGINAL_DESCRIPTION_START_MARKER);

  if (startMarkerIdx !== -1) {
    // Marker-bounded: provable from its own bytes, no body alignment needed. Prefer the known
    // body for ambiguity, then fall back to the boundary-only resolution, exactly like
    // `findOriginalDescriptionRange`'s marker branch (FN-9272 repair-then-bound order).
    const bodyStart = headerEnd + startMarkerIdx + ORIGINAL_DESCRIPTION_START_MARKER.length;
    const expectedResolution = resolveOriginalDescriptionEnd(content, bodyStart, originalDescription);
    const resolution = expectedResolution.resolved
      ? expectedResolution
      : resolveOriginalDescriptionEnd(content, bodyStart);
    if (!resolution.resolved) return null;
    // End exactly where the loud read-path resolver ends (marker length, no trailing-newline
    // consumption), so the parity test can prove the two agree byte-for-byte on marked documents.
    return { start: heading.index, end: resolution.end + ORIGINAL_DESCRIPTION_END_MARKER.length };
  }

  // Unmarked: provable ONLY against the known operator body. Without it there is nothing to
  // prove the body against, so the answer is null (no-guess rule).
  if (originalDescription === undefined) return null;
  const range = findOriginalDescriptionRange(content, originalDescription);
  if (!range) return null;
  const decoded = decodeDeclaredOriginalDescriptionBody(range.body).trimEnd();
  if (decoded !== normalizeOriginalDescriptionBody(originalDescription)) return null;
  return { start: range.sectionStart, end: range.sectionEnd };
}

/**
 * Offset of the preferred section terminator within `text`, or -1.
 * Walks the role B (unmarked-terminator) view in template order and returns the first that
 * exists (even if a lower-priority structural heading like Mission appears earlier in the body).
 */
function findPreferredSectionTerminatorOffset(text: string): number {
  return findPreferredSectionTerminatorOffsetIn(text, PROMPT_SECTION_VOCABULARY);
}

type NormalizedLine = { value: string; endOffset: number };

/**
 * Normalize markdown lines for body alignment while retaining each normalized line's source end.
 * Blank runs coalesce so harmless planner formatting does not defeat alignment.
 */
function normalizeLines(content: string): NormalizedLine[] {
  const lines: NormalizedLine[] = [];
  let offset = 0;
  let pendingBlank: NormalizedLine | undefined;

  while (offset < content.length) {
    const newline = content.indexOf("\n", offset);
    const lineEnd = newline === -1 ? content.length : newline;
    const rawLine = content.slice(offset, lineEnd).replace(/\r$/, "");
    const nextOffset = newline === -1 ? content.length : newline + 1;
    const line = { value: rawLine.trim(), endOffset: nextOffset };

    if (!line.value) {
      // Leading/trailing blanks are discarded; interior runs become one blank line.
      if (lines.length > 0) pendingBlank = line;
    } else {
      if (pendingBlank) lines.push(pendingBlank);
      pendingBlank = undefined;
      lines.push(line);
    }
    offset = nextOffset;
  }

  return lines;
}

function isH2Heading(line: string): boolean {
  return /^##\s+\S.*$/.test(line);
}

function findFirstH2AtOrAfter(text: string, offset: number): number {
  const candidates = /^##\s+\S.*$/gm;
  for (const match of text.matchAll(candidates)) {
    if (match.index !== undefined && match.index >= offset) return match.index;
  }
  return -1;
}

/**
 * Find an unmarked section boundary using the operator body before legacy heading tiebreaks.
 */
function findUnmarkedSectionTerminatorOffset(
  text: string,
  originalDescription?: string,
): number {
  const descriptionLines = normalizeLines(originalDescription ?? "");
  if (descriptionLines.length === 0) {
    return findFirstH2AtOrAfter(text, 0);
  }

  const documentLines = normalizeLines(text);
  let matched = 0;
  while (
    matched < descriptionLines.length &&
    matched < documentLines.length &&
    /*
    FNXC:SpecShapeRepair 2026-12-16-16:55 (RUFU-752):
    Symmetric heading-level comparison: a legacy document stores the copied heading at H2 while
    the known body arrives demoted (or vice versa), so both sides pass through the same demotion
    before the positional equality check. Without it, alignment stops at the first copied heading
    and the replace path strands the rest of the operator body as document structure — the exact
    duplicate-section shape RUFU-752 removes.
    */
    demoteOriginalDescriptionHeadingLevels(descriptionLines[matched].value)
      === demoteOriginalDescriptionHeadingLevels(documentLines[matched].value)
  ) {
    matched += 1;
  }

  const unmatchedDescriptionHasH2 = descriptionLines
    .slice(matched)
    .some((line) => isH2Heading(line.value));
  const alignmentIsSafe = matched === descriptionLines.length ||
    (matched > 0 && !unmatchedDescriptionHasH2);
  if (alignmentIsSafe) {
    const alignEnd = documentLines[matched - 1].endOffset;
    return findFirstH2AtOrAfter(text, alignEnd);
  }

  // Preserve historical allowlist-priority behavior only when alignment cannot prove a boundary.
  const preferredOffset = findPreferredSectionTerminatorOffset(text);
  return preferredOffset !== -1 ? preferredOffset : findFirstH2AtOrAfter(text, 0);
}

function replaceOriginalDescriptionSection(
  content: string,
  section: string,
  originalDescription?: string,
): string {
  const range = findOriginalDescriptionRange(content, originalDescription);
  if (!range) {
    return content;
  }

  const before = content.slice(0, range.sectionStart).trimEnd();
  let after = content.slice(range.sectionEnd);
  // Drop a leading blank line on after so we don't triple-space before the next section.
  after = after.replace(/^\n*/, "\n\n");
  if (!after.trim()) {
    return `${before}\n\n${section.trimEnd()}\n`;
  }
  return `${before}\n\n${section.trimEnd()}${after}`;
}

/**
 * Insert before the first structural H2 so custom sections retain their document order.
 * There is no existing body here, so range alignment deliberately does not apply.
 */
function insertOriginalDescriptionNearTop(content: string, section: string): string {
  const firstH2 = content.search(/^##\s+/m);
  if (firstH2 !== -1) {
    const before = content.slice(0, firstH2).trimEnd();
    const after = content.slice(firstH2);
    return `${before}\n\n${section.trimEnd()}\n\n${after}`;
  }
  return `${content.trimEnd()}\n\n${section.trimEnd()}\n`;
}
