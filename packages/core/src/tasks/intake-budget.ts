/*
FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
The per-creator open-card budget for autonomous intake, as one exported classifier plus the pure
pieces of the fold it performs.

The defect this exists for (operator-measured 2026-11-23): 207 of the cards created in a 14-day
window came from `sourceType=agent_heartbeat` against 7 from `dashboard_ui`, and ~111 of 137 open
cards had never executed. Nothing capped the inflow, so the operator's only cleanup lever was
deleting by hand. This module answers "may this creator open another intake card, and if not, which
open card should carry the finding instead" - and nothing else. The enforcement lives in
`task-creation.ts` (`maybeFoldIntakeBudgetSurplus`); the audit event is `task:intake-budget-folded`.

Two deliberate deviations from the quoted plan's bucket list, both recorded on the card:
- `recovery` is EXEMPT (quoted plan said budgeted). A recovery create re-materialises a row whose
  id is already reserved; refusing it strands work rather than limiting intake.
- `task_refine` / `task_duplicate` are EXEMPT (quoted plan said budgeted). Those tools exist to
  RECORD that work is needed on a delivered card (`fn_task_refine` is the sanctioned path from a
  done card), so capping them converts a follow-up into a silent dead end.

`unknown` stays budgeted on purpose: a create with no `source` at all lands there, so exempting it
would make the cap trivially bypassable by omitting `source`.
*/

import type { Task, SourceType, TaskCreateInput } from "../types.js";
import { findNearDuplicates, type NearDuplicateInput } from "../duplicates/near-duplicate.js";

/**
 * The creator buckets the budget applies to. Every autonomous/machine intake path measured on the
 * board belongs here, plus `unknown` so an omitted `source` cannot bypass the cap.
 */
export const OPEN_INTAKE_SOURCE_TYPES: readonly SourceType[] = [
  "agent_heartbeat",
  "api",
  "cli",
  "automation",
  "cron",
  "workflow_step",
  "research",
  "unknown",
] as const;

/** Human and follow-up creators the budget never folds. Exported so no surface re-derives it. */
export const EXEMPT_INTAKE_SOURCE_TYPES: readonly SourceType[] = [
  "dashboard_ui",
  "quick_chat",
  "chat_session",
  "cross_project_handoff",
  "github_import",
  "gitlab_import",
  "recovery",
  "task_refine",
  "task_duplicate",
] as const;

/**
 * Is this creator subject to the budget? A missing source type reads as `unknown`, which IS
 * budgeted - the same classification the create seam applies when a caller sends no `source`.
 */
export function isBudgetedIntakeSourceType(sourceType: SourceType | undefined | null): boolean {
  return OPEN_INTAKE_SOURCE_TYPES.includes((sourceType ?? "unknown") as SourceType);
}

/**
 * The resolved budget, or `undefined` meaning "no cap". A value that is not a positive integer is
 * treated as disabled, never coerced to 1: a typo'd setting must not silently become the strictest
 * possible policy.
 */
export function resolveIntakeOpenCardBudget(settings: unknown): number | undefined {
  const raw = (settings as Record<string, unknown> | undefined | null)?.autonomousIntakeOpenCardBudget;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
    return undefined;
  }
  return raw;
}

/* ── The fold's evidence record ─────────────────────────────────────────────── */

/** Key-level `sourceMetadata` home for the bounded evidence array (merge-lane-decline discipline). */
export const INTAKE_EVIDENCE_METADATA_KEY = "intakeEvidence";

/** Newest-N cap on the evidence array, so a sustained storm cannot grow one card's blob unboundedly. */
export const INTAKE_EVIDENCE_MAX_ENTRIES = 20;

/** Excerpt cap per entry: the finding's first characters, enough to recognise it, no more. */
export const INTAKE_EVIDENCE_EXCERPT_MAX_CHARS = 240;

export interface IntakeEvidenceEntry {
  /** ISO instant the surplus finding was folded here. */
  at: string;
  /** The creator bucket whose surplus this is. */
  sourceType: SourceType;
  /** Attributed agent, when the creator carried one. */
  sourceAgentId?: string;
  /** Truncated excerpt of the incoming description. */
  excerpt: string;
  /** The configured budget at fold time. */
  budget: number;
  /** The creator's open-card count at fold time. */
  openCount: number;
  /**
   * The honest sentence: this entry is overflow intake evidence recorded on a card that was NOT
   * created for it, so an annotating line never misrepresents the target's own scope.
   */
  note: string;
}

export function buildIntakeEvidenceEntry(input: {
  at: string;
  sourceType: SourceType;
  sourceAgentId?: string;
  excerpt: string;
  budget: number;
  openCount: number;
}): IntakeEvidenceEntry {
  return {
    at: input.at,
    sourceType: input.sourceType,
    ...(input.sourceAgentId ? { sourceAgentId: input.sourceAgentId } : {}),
    excerpt: input.excerpt.length > INTAKE_EVIDENCE_EXCERPT_MAX_CHARS
      ? input.excerpt.slice(0, INTAKE_EVIDENCE_EXCERPT_MAX_CHARS)
      : input.excerpt,
    budget: input.budget,
    openCount: input.openCount,
    note: "Overflow intake evidence: surplus finding folded onto this card by the autonomous intake budget; no new card was created for it.",
  };
}

/**
 * Append one entry to the existing evidence array, capped at the newest `INTAKE_EVIDENCE_MAX_ENTRIES`.
 * A malformed existing value (not an array) is replaced, never merged - the shape is owned here.
 */
export function appendIntakeEvidenceEntry(
  existing: unknown,
  entry: IntakeEvidenceEntry,
): IntakeEvidenceEntry[] {
  const prior = Array.isArray(existing) ? existing.filter((item): item is IntakeEvidenceEntry => {
    return typeof item === "object" && item !== null && typeof (item as { at?: unknown }).at === "string";
  }) : [];
  return [...prior, entry].slice(-INTAKE_EVIDENCE_MAX_ENTRIES);
}

/* ── Fold-target selection ──────────────────────────────────────────────────── */

/**
 * A card may COUNT toward the budget while still being ineligible to CARRY a fold: a paused,
 * externally blocked, or operator-closure-parked card must not receive annotations the operator
 * never asked for. Soft-deleted rows never reach this predicate (list reads exclude them).
 */
export function isIntakeFoldEligibleTarget(
  task: Pick<Task, "userPaused" | "paused" | "status" | "externalBlock">,
): boolean {
  if (task.userPaused === true || task.paused === true) return false;
  if (task.externalBlock !== undefined) return false;
  return true;
}

/** The intent window is deliberately unbounded: a fold may land on a weeks-old backlog card. */
const INTENT_MATCH_WINDOW_MS = Number.MAX_SAFE_INTEGER;

/**
 * Choose the fold target for a surplus create, deterministically:
 * 1. an open card of the same creator whose intent signature matches the incoming description
 *    (reusing `findNearDuplicates` rather than forking a second signature function), highest
 *    score first, ties broken by createdAt then id;
 * 2. else the oldest eligible open card by createdAt, tie-broken by id.
 *
 * Returns `undefined` when no eligible candidate exists - the caller then creates the card rather
 * than dropping a finding it cannot annotate (the budget is a soft ceiling, and a dropped finding
 * is the one outcome this mechanism forbids).
 *
 * The CALLER narrows the candidate list to the incoming creator's own cards before selecting:
 * the budget is per-creator, so folding onto another creator's card would misreport whose surplus
 * this is (RUFU-313 code review, 2026-12-08).
 */
export function selectIntakeFoldTarget(
  candidates: readonly Pick<Task, "id" | "title" | "description" | "createdAt" | "userPaused" | "paused" | "status" | "externalBlock">[],
  incoming: NearDuplicateInput,
): Task | undefined {
  const eligible = candidates.filter(isIntakeFoldEligibleTarget);
  if (eligible.length === 0) return undefined;

  const matches = findNearDuplicates(incoming, eligible.map((task) => ({
    id: task.id,
    title: task.title ?? "",
    description: task.description ?? "",
    column: "triage" as const,
    createdAt: task.createdAt ? Date.parse(task.createdAt) : undefined,
  })), {
    /*
    FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
    A create without a title must not fail the fold because its title similarity to every candidate
    is structurally 0; the intent signal then rides on description tokens (file paths, identifiers).
    A create WITH a title keeps the default title gate so prose-only intents cannot fold by accident.
    */
    ...(incoming.title ? {} : { titleThreshold: 0 }),
    windowMs: INTENT_MATCH_WINDOW_MS,
    limit: eligible.length,
  });

  if (matches.length > 0) {
    const byId = new Map(eligible.map((task) => [task.id, task]));
    const best = [...matches].sort((a, b) => (
      b.score - a.score
      || (Date.parse(byId.get(a.id)?.createdAt ?? "") ?? 0) - (Date.parse(byId.get(b.id)?.createdAt ?? "") ?? 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    ))[0];
    const target = best ? byId.get(best.id) : undefined;
    if (target) return target as Task;
  }

  /* Deterministic oldest-first fallback: createdAt, then id. */
  return [...eligible].sort((a, b) => (
    (Date.parse(a.createdAt ?? "") ?? Number.MAX_SAFE_INTEGER) - (Date.parse(b.createdAt ?? "") ?? Number.MAX_SAFE_INTEGER)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  ))[0] as Task | undefined;
}

/* ── Exemptions the create seam must honour before any of this ──────────────── */

/**
 * The creator bucket this create lands in. A create with no `source` is `unknown`, which is
 * budgeted - the classification the create seam persists.
 */
export function resolveIntakeSourceType(input: TaskCreateInput): SourceType {
  return input.source?.sourceType ?? "unknown";
}

/**
 * A delegation or split of already-counted work is not new intake: when the create names a lineage
 * id or a source parent that resolves to a live card, the budget does not apply. The caller
 * owns the liveness read (a missing store read degrades to NOT exempt, so the cap still applies).
 */
export function isLineageContinuation(input: TaskCreateInput): boolean {
  return Boolean(input.lineageId || input.source?.sourceParentTaskId);
}