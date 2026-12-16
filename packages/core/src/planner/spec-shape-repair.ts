/*
FNXC:SpecShapeRepair 2026-12-16-17:20 (RUFU-752):
`inspectPromptDocument` only reports `section-duplicate` / `mission-duplicate`; nothing collapsed
them, so a card whose plan quoted an operator section heading was refused by the spec lock at
every release and at every pre-merge admission and sat `failed` forever with no owner (measured
shape: RUFU-489's `## Mission` twice, RUFU-534's `## File Scope` twice). This module is the
conservative owner-side repair: re-bind the operator region first (the copied heading becomes
region-protected bytes), then merge repeated exact lock aliases into their first occurrence, and
re-prove the result with BOTH `canonicalizePlan` and `inspectPromptDocument` before reporting a
change. When either proof fails the original text is returned untouched.

Hard rules this module encodes (the measured history they come from):
- Never reorder, reword, or delete an operator-created body line. A merge moves a repeated
  heading's body lines to the first occurrence and deletes the duplicate HEADING line only.
- A heading inside a fenced block is never a heading (the same rule the integrity projection
  uses); a document whose only duplicate sits inside a fence is a no-op, not an edit.
- A duplicate whose merged body would empty a REQUIRED lock section (Mission) is refused, never
  written: a blank Mission passes the duplicate detector and fails the lock later, so writing it
  would trade a blocked merge for a laundered one.
- The operator region is re-bound BEFORE any visible-structure scan, because the duplicate the
  scan sees may be produced by the region itself (unmarked/unresolved end marker); with a known
  body that shape is fixed by the re-bind alone and reports an empty mergedSectionNames.
- A marked, RESOLVED region is operator-protected bytes: its headings are invisible structure to
  BOTH proofs (the lock strip and the integrity mask resolve the region by its MARKERS alone, no
  operator body needed) and are never merge participants. An UNRESOLVED region (start marker
  without an acceptable end) gets no protection - its bytes are not provably the recorded region -
  and the merge stays the only path there, re-proof-gated as always.
- An empty (`""`) known body refuses the re-bind: re-binding would ERASE the stored region. The
  ladder must never be replaced by a second operator-body derivation.
- The repair seam RE-ATTACHES a present-but-unmarked/unresolved region; it never inserts a region
  into a document with no "## Original Description" heading. Insertion is the finalization
  hygiene's job, and an insert at the refusal seam would reshape a card the RUFU-534/RUFU-535
  contracts pin; with no heading there is no copied region to protect and the merge still repairs
  any authored duplicate.
*/

import { parseExplicitDuplicateMarker } from "../duplicates/explicit-duplicate-marker.js";
import { applyOriginalDescription } from "../tasks/original-description-policy.js";
import { findGeneratedOriginalDescriptionRange } from "../tasks/original-description-region.js";
import { inspectPromptDocument } from "../tasks/prompt-document-integrity.js";
import {
  canonicalizePlan,
  SPEC_LOCK_H2_HEADING_PATTERN_SOURCE,
  SPEC_LOCK_SECTION_ALIASES,
  type SpecLockSection,
} from "./spec-lock.js";

/** The lock sections whose unavailability is a duplicate class (mirrors DUPLICATE_REASONS). */
const DUPLICATE_REASONS = new Set(["mission-duplicate", "section-duplicate"]);

/** Fixed, closed reason vocabulary for a repair that changed nothing. */
export type SpecShapeRepairReason =
  | "empty-document"
  | "duplicate-redirect"
  | "not-duplicated"
  | "unavailability-not-duplicate"
  | "empty-operator-body"
  | "no-known-body"
  | "empty-required-section"
  | "no-mergeable-duplicate"
  | "repair-not-provable";

export interface SpecShapeRepairNoChange {
  changed: false;
  /** "no-op" = nothing was needed or nothing mergeable found; "refused" = a needed repair was declined. */
  outcome: "no-op" | "refused";
  reason: SpecShapeRepairReason;
  /** The input text, byte-identical. */
  text: string;
}

export interface SpecShapeRepairChanged {
  changed: true;
  text: string;
  /** The lock keys of the aliases that were merged (empty for a re-bind-only repair). */
  mergedSectionNames: SpecLockSection[];
  /** True when the operator region was re-bound (re-attached or re-inserted) as part of the repair. */
  regionRebound: boolean;
}

export type SpecShapeRepairResult = SpecShapeRepairNoChange | SpecShapeRepairChanged;

interface HeadingLine {
  index: number;
  name: string;
  key: SpecLockSection;
}

/** Resolve an H2 heading name to its lock section key, or null for a plain author heading. */
function resolveLockSection(name: string): SpecLockSection | null {
  for (const definition of SPEC_LOCK_SECTION_ALIASES) {
    if (definition.headings.includes(name)) return definition.key;
  }
  return null;
}

/** The line index just past a heading's body: the next H2 of ANY name ends it. */
function bodyEndIndex(lines: string[], headingIndex: number): number {
  let index = headingIndex + 1;
  let inFence = false;
  // The body ends at the next H2 of any name (the parser's own boundary rule), fence or not:
  // canonicalizePlan's heading scan has no fence test, and a merge must agree with the parser
  // about where a body ends or the re-proof would fail on a moved line.
  const anyHeadingPattern = new RegExp(SPEC_LOCK_H2_HEADING_PATTERN_SOURCE);
  while (index < lines.length) {
    const line = lines[index];
    if (/^\s*(?:```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && anyHeadingPattern.test(line.replace(/\r$/, ""))) return index;
    index += 1;
  }
  return lines.length;
}

function hasDuplicateClassUnavailability(text: string): boolean {
  const plan = canonicalizePlan(text);
  if (plan.status === "available") return false;
  return typeof plan.reason === "string" && DUPLICATE_REASONS.has(plan.reason);
}

/** True when the lock section keyed `key` is one a card cannot release without. */
function isRequiredLockSection(key: SpecLockSection): boolean {
  return SPEC_LOCK_SECTION_ALIASES.some((definition) => definition.key === key && definition.required);
}

/**
 * Collapse repeated exact lock aliases and (when a known operator body exists) re-bind the
 * operator region. Returns the repaired text only when BOTH proofs pass on the result;
 * otherwise the input text is returned byte-identical with a fixed reason.
 */
export function collapseDuplicateSpecSections(
  text: string,
  operatorDescription?: string,
): SpecShapeRepairResult {
  if (!text) {
    return { changed: false, outcome: "no-op", reason: "empty-document", text };
  }

  // A DUPLICATE: card is triage-resolved before planning; its text is already a redirect with no
  // body to repair (matches the RUFU-775 redirect guard at the triage admission seam).
  if (parseExplicitDuplicateMarker(text) !== null) {
    return { changed: false, outcome: "no-op", reason: "duplicate-redirect", text };
  }

  // Gate: only duplicate-class unavailability is this helper's defect. A mission-missing or
  // empty-Steps document is not repaired by merging headings, and a healthy document is never
  // rewritten (Site A runs this on EVERY finalize).
  if (!hasDuplicateClassUnavailability(text)) {
    const plan = canonicalizePlan(text);
    return {
      changed: false,
      outcome: "no-op",
      reason: plan.status === "available" ? "not-duplicated" : "unavailability-not-duplicate",
      text,
    };
  }

  let working = text;
  let regionRebound = false;

  // (1) Re-bind first: the region is re-attached to the known operator body so copied headings
  // stop being visible structure. An empty known body refuses (it would erase the region).
  // The repair seam RE-ATTACHES only: it never inserts a region into a document that has no
  // "## Original Description" heading at all. Insertion is the finalization hygiene's job, and
  // an insert at the refusal seam would change a card's spec shape in ways the RUFU-534/RUFU-535
  // contracts pin; with no heading there is also no copied region to protect, and the merge below
  // still repairs any authored duplicate.
  const region = findGeneratedOriginalDescriptionRange(working);
  const knownBody = typeof operatorDescription === "string" ? operatorDescription.trim() : "";
  const hasHeading = new RegExp("^##\\s+Original Description\\s*$", "m").test(working);
  if (region === null && hasHeading) {
    if (knownBody === "") {
      // Unmarked or unresolved region with no known body: the operator bytes cannot be identified,
      // so nothing outside the region can be told apart from operator prose. No-guess refusal.
      return {
        changed: false,
        outcome: "refused",
        reason: operatorDescription === undefined ? "no-known-body" : "empty-operator-body",
        text,
      };
    }
    const rebound = applyOriginalDescription(working, knownBody);
    if (rebound !== working) {
      working = rebound;
      regionRebound = true;
    }
  }

  /*
  FNXC:SpecShapeRepair 2026-12-16-19:10 (RUFU-752):
  The resolved region's lines are protected from the merge. Measured red-before-green: a marked,
  RESOLVED region quoting `## File Scope` plus two authored copies collapsed all THREE into the
  region's heading - the merge moved the planner bullets INTO the region and deleted the region's
  own copied heading line, overwriting the recorded operator bytes with planner content while both
  re-proofs still passed (both proofs resolve the region by its MARKERS alone, so the region's
  heading was invisible structure and nothing re-checked the region bytes). Site B never overwrites
  an existing marked resolvable region. When the re-bind just produced the region, the protection is
  recomputed against the rebound text; an UNRESOLVED region stays unprotected (no-guess rule: its
  bytes are not provably the recorded operator region).
  */
  const protectedRegion = region !== null
    ? region
    : regionRebound ? findGeneratedOriginalDescriptionRange(working) : null;
  const protectedLines = protectedRegion === null
    ? new Set<number>()
    : lineIndicesTouchedByRegion(working, protectedRegion);

  // (2) Merge repeated exact aliases into their first occurrence, keeping every body line in
  // document order and deleting only the duplicate heading lines.
  const lines = working.split("\n");
  const headings = collectHeadingLines(lines);
  const byName = new Map<string, HeadingLine[]>();
  for (const heading of headings) {
    // A heading inside the resolved operator region is never a merge participant.
    if (protectedLines.has(heading.index)) continue;
    const group = byName.get(heading.name);
    if (group) group.push(heading);
    else byName.set(heading.name, [heading]);
  }

  const deletedLines = new Set<number>();
  const insertsAfterHeading = new Map<number, string[]>();
  const mergedKeys = new Set<SpecLockSection>();
  const mergedEmptyRequired: SpecLockSection[] = [];

  for (const occurrences of byName.values()) {
    if (occurrences.length < 2) continue;
    const first = occurrences[0];
    const firstBodyEnd = bodyEndIndex(lines, first.index);
    const movedLines: string[] = [];
    for (const occurrence of occurrences.slice(1)) {
      const occurrenceBodyEnd = bodyEndIndex(lines, occurrence.index);
      for (let line = occurrence.index + 1; line < occurrenceBodyEnd; line += 1) {
        movedLines.push(lines[line]);
        deletedLines.add(line);
      }
      deletedLines.add(occurrence.index);
    }
    // A merged required section whose combined body is blank fails the lock differently (empty
    // section); refuse instead of laundering it.
    if (isRequiredLockSection(first.key)) {
      const mergedBody = [
        ...lines.slice(first.index + 1, firstBodyEnd),
        ...movedLines,
      ].join("\n").replace(/\r/g, "").trim();
      if (mergedBody === "") mergedEmptyRequired.push(first.key);
    }
    if (movedLines.length > 0) {
      insertsAfterHeading.set(first.index, [...(insertsAfterHeading.get(first.index) ?? []), ...movedLines]);
    }
    mergedKeys.add(first.key);
  }

  if (mergedEmptyRequired.length > 0) {
    return {
      changed: false,
      outcome: "refused",
      reason: "empty-required-section",
      text,
    };
  }

  if (deletedLines.size === 0 && !regionRebound) {
    // Nothing mergeable outside the region (the only duplicate may sit inside a fence) and no
    // re-bind happened: report no-op and leave the text untouched.
    return { changed: false, outcome: "no-op", reason: "no-mergeable-duplicate", text };
  }

  let candidate = working;
  if (deletedLines.size > 0) {
    const rebuilt: string[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      if (deletedLines.has(index)) continue;
      rebuilt.push(lines[index]);
      const moved = insertsAfterHeading.get(index);
      if (moved) rebuilt.push(...moved);
    }
    candidate = rebuilt.join("\n");
  }

  // (3) Re-prove with BOTH views before reporting a change.
  const repairedPlan = canonicalizePlan(candidate);
  const repairedIntegrity = inspectPromptDocument(candidate);
  if (repairedPlan.status !== "available" || !repairedIntegrity.ok) {
    return { changed: false, outcome: "no-op", reason: "repair-not-provable", text };
  }

  return {
    changed: true,
    text: candidate,
    mergedSectionNames: [...mergedKeys],
    regionRebound,
  };
}

/**
 * The 0-based line indices (inclusive) a resolved marker-bounded region touches. The range is a
 * character-offset pair over the same text the merge splits into lines; a boundary line the range
 * merely TOUCHES is protected too - over-protecting merges less, under-protecting overwrites
 * operator bytes, and only one direction is safe.
 */
function lineIndicesTouchedByRegion(text: string, range: { start: number; end: number }): Set<number> {
  const first = text.slice(0, range.start).split("\n").length - 1;
  const last = text.slice(0, range.end).split("\n").length - 1;
  const touched = new Set<number>();
  for (let index = Math.max(0, first); index <= last; index += 1) touched.add(index);
  return touched;
}

/** Collect every H2 heading outside a fenced block, in document order, that resolves to a lock alias. */
function collectHeadingLines(lines: string[]): HeadingLine[] {
  const headingPattern = new RegExp(SPEC_LOCK_H2_HEADING_PATTERN_SOURCE);
  const result: HeadingLine[] = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = headingPattern.exec(line.replace(/\r$/, ""));
    if (!match) continue;
    const name = (match[1] ?? "").trim().toLowerCase();
    if (!name) continue;
    const key = resolveLockSection(name);
    if (!key) continue;
    result.push({ index, name, key });
  }
  return result;
}