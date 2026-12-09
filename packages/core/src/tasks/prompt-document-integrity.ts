/*
FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
A durable PROMPT.md may contain each lockable section exactly ONCE outside the fenced verbatim
operator-request region. Two different producers had been breaking that independently: a planner
publication that appended a second generation instead of replacing the first, and the specification
hygiene writer that spliced the regenerated `## Original Description` region over a document which
already carried the section, leaving the previous generation's headings stranded below it. Neither
was caught because the only code that could see it — `canonicalizePlan` — reports a duplicated
section as a *plan-approval* degradation and stays silent at the write boundary, so a spliced
document reached disk, and the card then carried two contradictory contracts at once (measured on
RUFU-519: `## Original Description`, `## What This Delivers`, `## Steps` and `## Non-Goals` each
present twice, with the board showing the previous generation's steps).

This module is the single detector for that invariant. It is a thin report over `canonicalizePlan`
rather than a second parser, on purpose: section identity, alias handling (`## Non-Goals` beside
`## Do NOT` is ONE section, not two), and duplicate detection have one owner in the spec lock, and
forking them is how the two views drift apart again. Anything that needs the verdict asks this
module, so the write path and the lock can never disagree.

Refusal policy is deliberately narrower than the report. `blocking` is set for the duplication
classes and for an unparseable `## Plan Premises` section. The duplication classes are the ones the
lock cannot recover from; the premise class is refused because the release door's refusal of the same
grammar is terminal and renewed every pass, so the writer that could still rewrite the section is the
only place the defect is fixable (RUFU-894). The other findings — a section that is merely missing, a
region whose boundary cannot be
resolved, a successor heading missing from the section vocabulary — are reported and never refused:
they have a lifecycle owner elsewhere (planning refusal recovery, hygiene repair), and refusing a
publication on a *geometry* judgment the lock itself tolerates would create a refusal with no
recovery path. See `docs/run-audit.md` / `docs/architecture.md` for the refusal-recovery contract.

The report is a pure function of the candidate string: it never rewrites, never trims, and returns
no rewritten content, so a caller cannot accidentally persist a "repaired" document.
*/

import { canonicalizePlan, type SpecLockSection, type SpecParseReason } from "../planner/spec-lock.js";
import { findPlanPremisesContractViolation, PLAN_PREMISES_BULLETS_ONLY_RULE } from "../planner/plan-premises.js";
import {
  ORIGINAL_DESCRIPTION_HEADING,
  ORIGINAL_DESCRIPTION_START_MARKER,
  isKnownPromptSectionHeading,
  resolveOriginalDescriptionEnd,
} from "./original-description-policy.js";
import { findGeneratedOriginalDescriptionRange, maskProvableOriginalDescriptionRegion } from "./original-description-region.js";

export type PromptIntegrityIssueKind =
  /** The same H2 (or one of its declared aliases) appears more than once outside the region. */
  | "section-duplicate"
  /** A lockable section is missing or empty. Reported, never refused — that is planning's call. */
  | "section-unavailable"
  /** An authored `## Original Description` heading outside the generated region (or >1 when unmarked). */
  | "original-description-heading-duplicated"
  /** A generated start marker whose end boundary cannot be resolved from the document. */
  | "original-description-region-unresolved"
  /** The heading after a generated region is not in the section vocabulary (template drift). */
  | "original-description-successor-unknown"
  /**
   * The AUTHORED `## Plan Premises` section carries a line its closed bullet grammar refuses.
   *
   * FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894): refused at the write boundary, not at release. A prose
   * line in that section is a card that can never be released and never says why: the release door refuses
   * `invalid-line` / `invalid-json` / `invalid-premise` on every pass, and the card's own `text-absent`
   * premises keep re-verifying that the defect is still unrepaired, so no repair is discoverable (measured
   * on RUFU-679, beside the RUFU-1100 prose and RUFU-1148 backtick exemplars RUFU-1151 named). The verdict
   * is `findPlanPremisesContractViolation`'s - the predicate the release door's own grammar check shares -
   * and it reads the region-masked document, so premises the operator merely quoted can never refuse a
   * publication. Absent and empty sections stay unreported here: they are vacuous releases (RUFU-246).
   */
  | "plan-premises-unparseable";

export interface PromptIntegrityIssue {
  kind: PromptIntegrityIssueKind;
  /** Lock section key, present for the section-scoped kinds. */
  section?: SpecLockSection;
  /** `canonicalizePlan`'s own reason, carried through unchanged so the verdict stays comparable. */
  reason?: SpecParseReason;
  /** Only blocking issues refuse a publication. */
  blocking: boolean;
  /** Short actionable sentence naming the heading and the fix. Never quotes operator prose. */
  detail: string;
}

/**
 * FNXC:FileScopeOperatorQuote 2026-12-09-19:50 (RUFU-846):
 * The gate takes the card's own operator body so the duplicate detector reads the SAME masked
 * projection the File Scope locator reads: a `## File Scope` heading (or any lockable heading) the
 * operator quoted inside their verbatim Original Description is neither structure nor a duplicate.
 * Marked documents already had this protection through the generated region; the option extends it
 * to the unmarked bytes a planner actually submits, which is what makes the raw and marked verdicts
 * equal (the hygiene-parity invariant this card locks). Omitting the option keeps the marker-only
 * projection, and an unprovable unmarked region masks nothing: the detector then reports exactly
 * what it reported before, and a wrong region can never legalize an RUFU-519-style splice.
 */
export interface InspectPromptDocumentOptions {
  /** The card's stored operator body, used to PROVE an unmarked region before masking it. */
  originalDescription?: string;
}

export interface PromptDocumentIntegrityReport {
  /** True when no blocking issue was found. This is the publication gate's verdict. */
  ok: boolean;
  issues: PromptIntegrityIssue[];
  blockingIssues: PromptIntegrityIssue[];
  /** Section keys the document repeats, for callers that only need the offending identity. */
  duplicatedSections: SpecLockSection[];
}

/** Publication refusal: the candidate document would hold one section twice. */
export class DuplicatedPromptSectionError extends Error {
  readonly taskId: string;
  readonly section?: SpecLockSection;
  readonly reason: SpecParseReason | "original-description-duplicate";

  constructor(
    taskId: string,
    section: SpecLockSection | undefined,
    reason: SpecParseReason | "original-description-duplicate",
    detail: string,
  ) {
    super(
      `PROMPT.md for ${taskId} would contain ${section ? `the "${section}" section` : "a section"} twice `
      + `(${reason}). ${detail} Publish one generation: replace the earlier section in place rather `
      + "than appending a second copy below it.",
    );
    this.name = "DuplicatedPromptSectionError";
    this.taskId = taskId;
    this.section = section;
    this.reason = reason;
  }
}

export function isDuplicatedPromptSectionError(value: unknown): value is DuplicatedPromptSectionError {
  return value instanceof DuplicatedPromptSectionError;
}

/*
FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894):
A second refusal class, deliberately not a widened `DuplicatedPromptSectionError`. The older class names a
specific defect in its own name, message, and `reason` field, and its consumers report it to the planner as
`duplicated-prompt-section` (agent-tools) with the attribution that the board could not tell which
generation is current. Reporting a prose line inside `## Plan Premises` under that name would tell a
planner to fold two generations together to fix a section that has one - RUFU-651's exact complaint about a
refusal whose report misnames the cause. One class per rule keeps every existing refusal byte-identical.
*/
/** Publication refusal for a blocking integrity rule that is not a duplication. */
export class PromptDocumentUnpublishableError extends Error {
  readonly taskId: string;
  readonly kind: PromptIntegrityIssueKind;

  constructor(taskId: string, issue: PromptIntegrityIssue) {
    super(`PROMPT.md for ${taskId} cannot be published (${issue.kind}): ${issue.detail}`);
    this.name = "PromptDocumentUnpublishableError";
    this.taskId = taskId;
    this.kind = issue.kind;
  }
}

/** Guard for the non-duplication publication refusal (same `instanceof` discipline as the sibling guard). */
export function isPromptDocumentUnpublishableError(value: unknown): value is PromptDocumentUnpublishableError {
  return value instanceof PromptDocumentUnpublishableError;
}

const DUPLICATE_REASONS: readonly SpecParseReason[] = ["mission-duplicate", "section-duplicate"];

/**
 * Run the single-generation report over a candidate document.
 *
 * Side-effect free by contract: the candidate is never rewritten and no repaired text is returned.
 * The blocking verdict equals `canonicalizePlan`'s own for the duplication classes because it IS
 * that verdict, read from the sections table it returns.
 */
export function inspectPromptDocument(candidate: string, options?: InspectPromptDocumentOptions): PromptDocumentIntegrityReport {
  const issues: PromptIntegrityIssue[] = [];

  /*
  FNXC:FileScopeOperatorQuote 2026-12-09-19:50 (RUFU-846):
  Step 1 reads the lock's verdict through the ONE byte-length-preserving masked projection shared
  with the File Scope locator, so the two detectors can never disagree about which bytes are the
  operator's verbatim request. Steps 2-4 keep reading the ORIGINAL bytes: region geometry, the
  authored-heading census, and the premise contract are questions about the durable document, and
  masking must not quietly redefine them (the marked region's own bytes stay visible to them, as
  they always were).
  */
  const normalizedForScan = candidate.replace(/\r\n?/g, "\n");
  const scanText = maskProvableOriginalDescriptionRegion(normalizedForScan, options?.originalDescription);

  // 1) The lock's own verdict, alias rules included, on the region-masked projection.
  const plan = canonicalizePlan(scanText);
  const duplicatedSections: SpecLockSection[] = [];
  if (plan.status === "unavailable") {
    for (const [key, section] of Object.entries(plan.sections) as [SpecLockSection, (typeof plan.sections)[SpecLockSection]][]) {
      if (section.status !== "unavailable" || !section.reason) continue;
      const duplicated = DUPLICATE_REASONS.includes(section.reason);
      if (duplicated) duplicatedSections.push(key);
      issues.push({
        kind: duplicated ? "section-duplicate" : "section-unavailable",
        section: key,
        reason: section.reason,
        blocking: duplicated,
        detail: duplicated
          ? `Remove the repeated \`## ${headingLabelFor(key)}\` heading so the section appears once.`
          : `The lockable section is ${section.reason === "mission-empty" ? "empty" : "missing"}; it is reported, not refused.`,
      });
    }
  }

  // 2) Fence integrity the lock deliberately never sees.
  const normalized = candidate.replace(/\r\n?/g, "\n");
  const region = findGeneratedOriginalDescriptionRange(normalized);
  const startMarkerOffset = normalized.indexOf(ORIGINAL_DESCRIPTION_START_MARKER);

  if (startMarkerOffset !== -1 && region === null) {
    const resolution = resolveOriginalDescriptionEnd(normalized, startMarkerOffset + ORIGINAL_DESCRIPTION_START_MARKER.length);
    const successor = resolution.rejectedSuccessorHeading;
    issues.push({
      kind: successor && !isKnownPromptSectionHeading(successor)
        ? "original-description-successor-unknown"
        : "original-description-region-unresolved",
      blocking: false,
      detail: successor
        ? `The generated Original Description region is followed by \`${successor}\`, which is not a known PROMPT section, so the region cannot be bounded and its quoted headings read as document structure.`
        : "The generated Original Description region has no resolvable closing boundary.",
    });
  }

  // 3) A generated region is the ONLY legal home for `## Original Description` when it exists: its own
  //    heading sits inside the resolved range, so any counted copy is a second, authored one. A
  //    document with no markers cannot be bounded from its own text, so there a copy is only reported
  //    (the legacy shape is one unmarked heading, and a refusal the lock cannot diagnose has no
  //    recovery owner). The copy matters for more than tidiness: text outside the region is not
  //    masked, so headings the operator merely quoted read as document structure to both the spec
  //    lock and the board's step parser.
  const authoredHeadingCount = countAuthoredOriginalDescriptionHeadings(normalized, region);
  const allowedAuthoredHeadings = region === null ? 1 : 0;
  if (authoredHeadingCount > allowedAuthoredHeadings) {
    issues.push({
      kind: "original-description-heading-duplicated",
      blocking: region !== null,
      detail: region
        ? `The document carries ${authoredHeadingCount} extra \`${ORIGINAL_DESCRIPTION_HEADING}\` heading(s) outside the generated region, which already carries the operator's verbatim request. Remove the extra copy or move it inside the marked region.`
        : `The document declares \`${ORIGINAL_DESCRIPTION_HEADING}\` ${authoredHeadingCount} times and has no generated region to bound them. Keep exactly one.`,
    });
  }

  // 4) The premise contract the release door will enforce, asked of the SAME predicate the door satisfies.
  //    A section the door will refuse on every pass is refused here instead, where the author can still
  //    rewrite it. `duplicatedSections` stays untouched: this is not a duplication class.
  const premiseViolation = findPlanPremisesContractViolation(candidate);
  if (premiseViolation) {
    issues.push({
      kind: "plan-premises-unparseable",
      blocking: true,
      detail: `${premiseViolation.detail} (${premiseViolation.reason}); ${PLAN_PREMISES_BULLETS_ONLY_RULE}.`,
    });
  }

  const blockingIssues = issues.filter((issue) => issue.blocking);
  return { ok: blockingIssues.length === 0, issues, blockingIssues, duplicatedSections };
}

/**
 * The store-boundary gate: refuse a candidate that would publish a document the board cannot read.
 *
 * Throws `DuplicatedPromptSectionError` naming the first offending section for the duplication classes, and
 * `PromptDocumentUnpublishableError` for any other blocking rule, so a refusal never reports the wrong
 * cause. Call it BEFORE the row commits so a refusal is a total no-op — nothing is written, and the caller
 * keeps the previous durable document, its approval fingerprint, and its evidence untouched.
 */
export function assertPromptDocumentPublishable(
  taskId: string,
  candidate: string,
  options?: InspectPromptDocumentOptions,
): void {
  const report = inspectPromptDocument(candidate, options);
  const first = report.blockingIssues[0];
  if (!first) return;
  if (first.kind === "section-duplicate" || first.kind === "original-description-heading-duplicated") {
    throw new DuplicatedPromptSectionError(
      taskId,
      first.section,
      first.reason ?? "original-description-duplicate",
      first.detail,
    );
  }
  throw new PromptDocumentUnpublishableError(taskId, first);
}

/** Count authored `## Original Description` H2s, skipping the generated region and fenced code blocks. */
function countAuthoredOriginalDescriptionHeadings(
  text: string,
  region: { start: number; end: number } | null,
): number {
  const heading = new RegExp(`^${ORIGINAL_DESCRIPTION_HEADING}\\s*$`, "i");
  let count = 0;
  let offset = 0;
  let insideCodeFence = false;
  for (const line of text.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    if (/^\s*(?:```|~~~)/.test(line)) {
      insideCodeFence = !insideCodeFence;
      continue;
    }
    if (insideCodeFence) continue;
    if (region && lineStart >= region.start && lineStart < region.end) continue;
    if (heading.test(line.trimEnd())) count += 1;
  }
  return count;
}

/** Human heading label for a lock key, used only in the refusal sentence. */
function headingLabelFor(section: SpecLockSection): string {
  switch (section) {
    case "mission": return "Mission";
    case "file-scope": return "File Scope";
    case "steps": return "Steps";
    case "acceptance-criteria": return "Completion Criteria";
    case "non-goals": return "Do NOT";
    case "dependencies": return "Dependencies";
    case "lineage": return "Mission Lineage";
  }
}
