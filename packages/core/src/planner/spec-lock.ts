import { createHash } from "node:crypto";
import { stripGeneratedOriginalDescription } from "../tasks/original-description-region.js";
import type { SpecLockUnavailableVerdict } from "./spec-lock-probe.js";

export const SPEC_LOCK_PARSER_VERSION = 1;

export type SpecLockSection = "mission" | "file-scope" | "steps" | "acceptance-criteria" | "non-goals" | "dependencies" | "lineage";
export type SpecParseReason = "mission-missing" | "mission-empty" | "mission-duplicate" | "section-missing" | "section-duplicate";
export type SpecParseStatus = "available" | "unavailable";

/** Prefix for durable gate diagnostics when the spec parser cannot produce lockable evidence. */
export const PLAN_LOCK_UNAVAILABLE_DIAGNOSTIC = "Plan approved but spec lock unavailable:";

/*
FNXC:SpecLockGuard 2026-11-19-10:15 (RUFU-535):
The carried field is the probe verdict, added as an OPTIONAL fourth argument so every existing
`new UnavailablePlanLockError(reason, sections, sourceHash)` construction and pinned fixture stays
source-compatible. Type-only import: `spec-lock-probe.ts` parses through this module, so a value import
here would be a real runtime cycle. `message` stays byte-identical — three suites and two parked
`task.error` values pin it.
*/
export class UnavailablePlanLockError extends Error {
  constructor(
    public readonly reason: SpecParseReason | "unknown",
    public readonly unavailableSections: SpecLockSection[],
    public readonly sourceHash: string,
    /**
     * Why the parse refused, in operator words, with the spec path and the recovery owner. Absent for a
     * construction site that has no spec context (a diagnostic throw from a test or a replay), and every
     * consumer must keep its legacy bytes in that case.
     */
    public readonly probe?: SpecLockUnavailableVerdict,
  ) {
    super(`Cannot lock an unavailable plan: ${reason}`);
    this.name = "UnavailablePlanLockError";
  }
}

export function isUnavailablePlanLockError(value: unknown): value is UnavailablePlanLockError {
  return value instanceof UnavailablePlanLockError;
}

export interface CanonicalPlanSection {
  status: SpecParseStatus;
  reason?: SpecParseReason;
  canonical: string;
  hash?: string;
}

export interface CanonicalPlan {
  parserVersion: number;
  sections: Record<SpecLockSection, CanonicalPlanSection>;
  contentHash?: string;
  status: SpecParseStatus;
  reason?: SpecParseReason;
}

export interface CurrentPlanEvidence {
  version: number;
  sourceRevision: number;
  sourceHash: string;
  capturedAt: string;
  plan: CanonicalPlan;
}

/** Live task relations are structural plan inputs alongside the persisted PROMPT.md source. */
export interface PlanEvidenceBindings {
  dependencies?: readonly string[];
  missionId?: string;
  sliceId?: string;
  sourceParentTaskId?: string;
}

export interface SpecLock {
  version: number;
  acceptedAt: string;
  approvalFingerprint: string;
  currentPlanVersion: number;
  currentPlanHash: string;
  plan: CanonicalPlan;
  priorVersion?: number;
  diff?: SpecLockDiff;
}

export interface SpecLockDiff { changedSections: SpecLockSection[]; }

const sections: Array<{ key: SpecLockSection; headings: string[]; required: boolean }> = [
  { key: "mission", headings: ["mission"], required: true },
  { key: "file-scope", headings: ["file scope"], required: false },
  { key: "steps", headings: ["steps"], required: false },
  { key: "acceptance-criteria", headings: ["completion criteria", "acceptance criteria"], required: false },
  { key: "non-goals", headings: ["do not", "non-goals"], required: false },
  { key: "dependencies", headings: ["dependencies"], required: false },
  { key: "lineage", headings: ["mission lineage", "parent-child lineage"], required: false },
];

/*
FNXC:SpecShapeRepair 2026-12-16-17:10 (RUFU-752):
The alias table and the H2 heading pattern are exported so the spec-shape repair helper consumes
THE parser's own facts instead of copying them. A repair that guessed its own heading regex or its
own alias list is how the duplicate detector and the lock drift apart again (the RUFU-536 lesson).
`canonicalizePlan` and `diffSpecLocks` read the same exported array below, so the two views cannot
disagree by construction.
*/
export const SPEC_LOCK_H2_HEADING_PATTERN_SOURCE = "^##\\s+(.+?)\\s*$";

/** One lock section's parsing aliases: the heading names (lowercased) that resolve to `key`. */
export interface SpecLockSectionAlias {
  key: SpecLockSection;
  headings: readonly string[];
  required: boolean;
}

export const SPEC_LOCK_SECTION_ALIASES: readonly SpecLockSectionAlias[] = sections;

/*
FNXC:SpecLockGuard 2026-11-19-10:15 (RUFU-535):
A lock refusal is only actionable when it names the heading the author must actually write. The
parser's own vocabulary is a lowercased alias list (`"mission"`, `"completion criteria"`), which is
correct for matching and useless in an operator sentence — nobody types `## mission` and gets an
approval. This table is the DISPLAY label for each section, keyed by `SpecLockSection` so a new
lock section is a compile error until it names its own heading, instead of an unavailable verdict
that quietly reports no heading at all.

Held beside `sections` on purpose: the alias table stays the ONLY parsing input and this table is
read by nothing in the parse path, so naming a heading here cannot widen what locks.
*/
export const SPEC_LOCK_EXPECTED_HEADINGS: Record<SpecLockSection, string> = {
  mission: "## Mission",
  "file-scope": "## File Scope",
  steps: "## Steps",
  "acceptance-criteria": "## Completion Criteria",
  "non-goals": "## Do NOT",
  dependencies: "## Dependencies",
  lineage: "## Mission Lineage",
};

const hash = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
/*
FNXC:SpecLock 2026-08-10-16:34:
Mission prose is structurally hashed, not line-layout hashed. Collapse every whitespace run so a
cosmetic paragraph reflow cannot create a deterministic plan-deviation finding.
*/
const normalizeText = (value: string): string => value.replace(/\s+/g, " ").trim();
const normalizeListItems = (value: string): string[] => value.split("\n")
  .map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, "").replace(/[ \t]+/g, " ").trim())
  .filter(Boolean);
const normalizeList = (value: string): string => [...new Set(normalizeListItems(value))].sort().join("\n");
const normalizeOrderedList = (value: string): string => normalizeListItems(value).join("\n");
const normalizedSection = (key: SpecLockSection, value: string): string => {
  /*
  FNXC:SpecLock 2026-08-09-19:01:
  File Scope is a cross-platform boundary. Canonicalize path separators before set normalization so
  equivalent Windows and POSIX declarations neither invalidate approval nor hide real scope creep.
  */
  if (key === "file-scope") return normalizeList(value.replace(/\\/g, "/"));
  if (key === "dependencies" || key === "lineage" || key === "acceptance-criteria" || key === "non-goals") return normalizeList(value);
  if (key === "steps") return normalizeOrderedList(value);
  return normalizeText(value);
};

/**
 * FNXC:SpecLock 2026-08-09-07:06:
 * FN-8845 compares only a fixed structural contract. Mission prose is normalized as text and
 * hashed, never interpreted, so whitespace is cosmetic while a narrative rewrite is observable.
 */
export function canonicalizePlan(prompt: string, bindings?: PlanEvidenceBindings): CanonicalPlan {
  /*
  FNXC:SpecLock 2026-09-07-05:09:
  Operator prose is free text and may contain structural-looking H2 headings. Scan only the
  planner-authored prompt after removing the marker-bounded description so user prose cannot make
  a plan structurally unlockable. Unmarked legacy descriptions remain intentionally unstripped,
  matching approval fingerprints; their deterministic failures are handled by lifecycle recovery.
  */
  const normalized = stripGeneratedOriginalDescription(prompt.replace(/\r\n?/g, "\n"));
  const headings = [...normalized.matchAll(new RegExp(SPEC_LOCK_H2_HEADING_PATTERN_SOURCE, "gmi"))].map((match) => ({ name: match[1].trim().toLowerCase(), start: match.index!, end: match.index! + match[0].length }));
  const result = {} as Record<SpecLockSection, CanonicalPlanSection>;
  for (const definition of sections) {
    const matches = headings.filter((heading) => definition.headings.includes(heading.name));
    const duplicatedAlias = matches.find((heading, index) => matches.some((candidate, candidateIndex) => candidateIndex < index && candidate.name === heading.name));
    if (duplicatedAlias) {
      result[definition.key] = { status: "unavailable", reason: definition.key === "mission" ? "mission-duplicate" : "section-duplicate", canonical: "" };
      continue;
    }
    if (matches.length === 0) {
      result[definition.key] = definition.required
        ? { status: "unavailable", reason: definition.key === "mission" ? "mission-missing" : "section-missing", canonical: "" }
        : { status: "available", canonical: "" };
      continue;
    }
    /*
    FNXC:SpecLock 2026-09-08-23:34:
    Planner prompts can contain both the canonical heading and a legacy alias for the same lock
    section (for example `## Non-Goals` plus `## Do NOT`). Distinct aliases describe one
    structural section, so combine their bodies instead of making the approved plan unlockable;
    repeating the exact same H2 remains a duplicate because that is still an ambiguous boundary.
    */
    const body = matches
      .sort((left, right) => left.start - right.start)
      .map((heading) => {
        const next = headings.find((candidate) => candidate.start > heading.start);
        return normalized.slice(heading.end, next?.start).replace(/^\n+|\n+$/g, "");
      })
      .filter(Boolean)
      .join("\n");
    const canonical = normalizedSection(definition.key, body);
    if (definition.required && !canonical) {
      result[definition.key] = { status: "unavailable", reason: definition.key === "mission" ? "mission-empty" : "section-missing", canonical: "" };
    } else {
      result[definition.key] = { status: "available", canonical, hash: hash(canonical) };
    }
  }
  /*
  FNXC:SpecLock 2026-08-09-21:01:
  Dependency and lineage writers can change the approved scope without rewriting PROMPT.md. Bind
  their durable task-row values into the same canonical sections, so invalidation has a comparable
  current-plan revision and cannot degrade into an inactive-but-clean lock.
  */
  applyLivePlanBindings(result, bindings);
  const unavailable = Object.values(result).find((section) => section.status === "unavailable");
  if (unavailable) return { parserVersion: SPEC_LOCK_PARSER_VERSION, sections: result, status: "unavailable", reason: unavailable.reason };
  const content = JSON.stringify(Object.fromEntries(Object.entries(result).map(([key, section]) => [key, section.hash])));
  return { parserVersion: SPEC_LOCK_PARSER_VERSION, sections: result, contentHash: hash(content), status: "available" };
}

export function diffSpecLocks(previous: CanonicalPlan, next: CanonicalPlan): SpecLockDiff {
  return { changedSections: sections.map(({ key }) => key).filter((key) => previous.sections[key].hash !== next.sections[key].hash || previous.sections[key].status !== next.sections[key].status) };
}

/**
 * FNXC:SpecLock 2026-08-09-19:19:
 * A retained lock is only active when the task still carries the exact approval fingerprint and
 * canonical current-plan hash it accepted. Keep this predicate shared by API and evaluator so an
 * inactive lock cannot be rendered as on-plan after a prompt rewrite or approval invalidation.
 */
export function isSpecLockActive(
  lock: SpecLock | undefined,
  currentPlan: CurrentPlanEvidence | undefined,
  approvedPlanFingerprint: string | undefined,
): lock is SpecLock {
  return lock !== undefined
    && currentPlan?.plan.contentHash === lock.currentPlanHash
    && approvedPlanFingerprint?.trim() === lock.approvalFingerprint;
}

function normalizedPlanEvidenceBindings(bindings: PlanEvidenceBindings | undefined): PlanEvidenceBindings {
  const dependencies = [...new Set((bindings?.dependencies ?? []).map((value) => value.trim()).filter(Boolean))].sort();
  return {
    ...(dependencies.length > 0 ? { dependencies } : {}),
    ...(bindings?.missionId?.trim() ? { missionId: bindings.missionId.trim() } : {}),
    ...(bindings?.sliceId?.trim() ? { sliceId: bindings.sliceId.trim() } : {}),
    ...(bindings?.sourceParentTaskId?.trim() ? { sourceParentTaskId: bindings.sourceParentTaskId.trim() } : {}),
  };
}

function applyLivePlanBindings(
  sections: Record<SpecLockSection, CanonicalPlanSection>,
  bindings: PlanEvidenceBindings | undefined,
): void {
  const normalized = normalizedPlanEvidenceBindings(bindings);
  const dependencies = (normalized.dependencies ?? []).map((value) => `task-dependency:${value}`);
  const lineage = [
    normalized.missionId ? `mission:${normalized.missionId}` : undefined,
    normalized.sliceId ? `slice:${normalized.sliceId}` : undefined,
    normalized.sourceParentTaskId ? `parent-task:${normalized.sourceParentTaskId}` : undefined,
  ].filter((value): value is string => Boolean(value));
  for (const [key, values] of [["dependencies", dependencies], ["lineage", lineage]] as const) {
    if (values.length === 0 || sections[key].status !== "available") continue;
    const canonical = normalizeList([sections[key].canonical, ...values].filter(Boolean).join("\n"));
    sections[key] = { status: "available", canonical, hash: hash(canonical) };
  }
}

export function createCurrentPlanEvidence(input: Omit<CurrentPlanEvidence, "plan" | "sourceHash"> & { prompt: string; bindings?: PlanEvidenceBindings }): CurrentPlanEvidence {
  const { prompt, bindings, ...evidence } = input;
  const normalizedBindings = normalizedPlanEvidenceBindings(bindings);
  return {
    ...evidence,
    /* Bindings are part of the authoritative source identity: same prompt plus a dependency edit is a new revision. */
    sourceHash: hash(JSON.stringify({ prompt, bindings: normalizedBindings })),
    plan: canonicalizePlan(prompt, normalizedBindings),
  };
}
