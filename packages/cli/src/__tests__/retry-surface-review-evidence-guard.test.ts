/*
FNXC:ReviewEvidenceRetry 2026-12-12-19:35 (RUFU-979, structural ratchet):

RUFU-379 measured four Retry surfaces giving one review-lane card four different answers. The repair
is one shared core classifier (`classifyReviewEvidenceRetry`) plus one ordering rule: the waiver
classifier (`findApprovalDestroyingRetry`) answers FIRST, so a card that could answer both keeps the
RUFU-599 sentence. This ratchet is the structural guard for both halves, following the
`retry-surface-clears-recovery-register.test.ts` precedent (RUFU-395/RUFU-654): comments are blanked
in place before matching, so prose can never satisfy or trip either direction, and a scan that
stripped to nothing cannot pass silently.

What each surface owes:
1. a REAL call to `classifyReviewEvidenceRetry(` (parenthesised - the shape only an invocation carries);
2. `findApprovalDestroyingRetry(` BEFORE it in the same file (the ordering contract);
3. a call to `recordReviewEvidenceRetryRefusal(` (the refusal must narrate itself on the card);
4. NO hand-copied `"review-evidence-park-held"` string literal - the fixed code is referenced through
   the exported constant, so a surface can never drift its own spelling of the refusal code.

The behavioral suites own the answers; this file owns that the four transports keep ASKING. Widen the
list the day a fifth Retry surface appears; narrowing it is legitimate only when the surface itself
leaves the product.
*/
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// packages/cli/src/__tests__ → the repo root is four levels up, and every path below is
// repo-relative so the guard keeps naming the file it scanned.
const REPO_ROOT = resolve(__dirname, "../../../..");

/**
 * Blank block and line comments while preserving line count and offsets, so an absence check can
 * never be satisfied (or tripped) by prose about a call that no longer exists. Line count is kept
 * because this file's failure message points a human at the call site it found.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

const CLASSIFY_CALL = /classifyReviewEvidenceRetry\(/;
const WAIVER_CALL = /findApprovalDestroyingRetry\(/;
const REFUSAL_NARRATOR_CALL = /recordReviewEvidenceRetryRefusal\(/;
/** The fixed code as a string literal: surfaces must reference the exported constant instead. */
const HAND_COPIED_CODE = /"review-evidence-park-held"|'review-evidence-park-held'/;

/** Every surface that answers the word "retry" for a review-lane card. */
const RETRY_SURFACES: Array<{ label: string; file: string }> = [
  { label: "fn task retry (CLI)", file: "packages/cli/src/commands/task.ts" },
  { label: "agent task retry tool (pi extension)", file: "packages/cli/src/extension.ts" },
  { label: "dashboard Retry route", file: "packages/dashboard/src/routes/register-task-workflow-routes.ts" },
  { label: "agent task retry tool (chat lane)", file: "packages/engine/src/agent-tools.ts" },
];

describe("RUFU-979 - every Retry surface asks the one evidence classifier, in order", () => {
  for (const surface of RETRY_SURFACES) {
    it(`${surface.label} calls the shared classifier after the waiver classifier`, () => {
      const source = stripComments(readFileSync(resolve(REPO_ROOT, surface.file), "utf8"));
      /*
      The scan must be provably looking at code. A read that yielded an empty or near-empty string
      would satisfy nothing and still tell nothing about the product.
      */
      expect(source.length, `${surface.file} yielded no scannable code`).toBeGreaterThan(1_000);

      const classifyIndex = source.search(CLASSIFY_CALL);
      expect(classifyIndex, `${surface.file} never calls classifyReviewEvidenceRetry`).toBeGreaterThanOrEqual(0);

      const waiverIndex = source.search(WAIVER_CALL);
      expect(waiverIndex, `${surface.file} never calls findApprovalDestroyingRetry (ordering contract)`).toBeGreaterThanOrEqual(0);
      /*
      The ordering half: the waiver classifier must come FIRST. A surface that asked the evidence
      classifier first would hand the RUFU-599 waiver shape the wrong sentence - the one defect family
      this repair exists to collapse is surfaces disagreeing about one card.
      */
      expect(waiverIndex, `${surface.file} asks the waiver classifier AFTER the evidence classifier`).toBeLessThan(classifyIndex);

      expect(source, `${surface.file} never narrates the refusal on the card`).toMatch(REFUSAL_NARRATOR_CALL);
      expect(source, `${surface.file} hand-copies the fixed refusal code instead of the exported constant`).not.toMatch(HAND_COPIED_CODE);
    });
  }
});