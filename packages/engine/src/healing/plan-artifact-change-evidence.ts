/**
 * FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533):
 * One classifier decides whether the authoritative PROMPT.md changed during a planning attempt, and
 * the planning lane's "Planner did not update the authoritative PROMPT.md" verdict may only be
 * computed from it.
 *
 * Measured mechanism (task document `notes`, 2026-12-18): RUFU-519 was terminalized with that verdict
 * while PROMPT.md had been rewritten 44 s BEFORE the verdict was written. The old decision compared a
 * baseline string captured before the session against ONE disposition read taken right after it
 * closed (`planningAttempt.baseline !== written`); bytes landing after that single read were
 * structurally invisible, so the verdict contradicted the artifact it described. The worktree
 * writeback and any post-verdict fingerprint were refuted as causes: the writeback runs strictly
 * before the disposition read, and no per-attempt fingerprint existed at all.
 *
 * The inverse mis-measurement is fixed here too: the old pair read an absent baseline (`undefined`)
 * against a failed read yielding `""`, so `undefined !== ""` was true and an unreadable artifact
 * read as a change. A read failure now answers `unreadable` and never `changed`.
 *
 * Comparison uses `computeSpecFingerprint` (trailing-newline and CRLF normalized), so a
 * whitespace-only difference is NOT a change — the artifact is semantically identical to its
 * baseline and the planner genuinely left it alone.
 */
import { readFile } from "node:fs/promises";
import { computeSpecFingerprint } from "./deterministic-spec-rejection.js";

/**
 * The closed verdict vocabulary. `changed` = the artifact carries different (normalized) bytes than
 * the attempt baseline; `unchanged` = provably identical to the baseline; `unreadable` = the file
 * could not be read at classification time, which proves NOTHING either way and must never be
 * reported as a change.
 */
export type PlanArtifactChangeVerdict = "changed" | "unchanged" | "unreadable";

export interface PlanArtifactChangeEvidence {
  /** The closed three-state verdict. */
  verdict: PlanArtifactChangeVerdict;
  /**
   * The fresh bytes on disk at classification time, so every consumer downstream sees the actual
   * content rather than the stale disposition read. `null` when `unreadable`.
   */
  content: string | null;
  /** The attempt-window anchor echoed back for caller FNXC/audit context; never used for the comparison. */
  startedAtIso: string | undefined;
}

/**
 * Classify the authoritative planning artifact against the attempt baseline by RE-READING the file at
 * disposition time. This is the single decision point for "did the artifact change": no other surface
 * may compare the baseline to a stale in-memory string.
 *
 * Rules:
 * - A failed read answers `unreadable` — never `changed`. An unreadable artifact is honest evidence
 *   of nothing, so the caller must name it as unreadable instead of claiming non-update.
 * - An absent baseline (the file did not exist when the attempt started, or its baseline read failed)
 *   with present content answers `changed`: the file appeared during the window.
 * - Otherwise the normalized fingerprints decide; trailing-newline and CRLF-only differences are
 *   `unchanged` (the planner left the document alone semantically).
 */
export async function classifyPlanArtifactChange(input: {
  promptPath: string;
  baseline: string | undefined;
  startedAtIso?: string;
}): Promise<PlanArtifactChangeEvidence> {
  let content: string;
  try {
    content = await readFile(input.promptPath, "utf-8");
  } catch {
    return { verdict: "unreadable", content: null, startedAtIso: input.startedAtIso };
  }
  if (input.baseline === undefined) {
    return { verdict: "changed", content, startedAtIso: input.startedAtIso };
  }
  const verdict: PlanArtifactChangeVerdict =
    computeSpecFingerprint(input.baseline) === computeSpecFingerprint(content) ? "unchanged" : "changed";
  return { verdict, content, startedAtIso: input.startedAtIso };
}