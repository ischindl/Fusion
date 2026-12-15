/*
FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577):
The derived record a store read attaches when a card's PROMPT.md cannot be parsed into steps.

The read paths already degrade to the persisted (empty) steps on a parse failure, and RUFU-495 made the
daemon-log warning once-per-card. What neither gave the operator is a fact ON THE CARD: which file, which
line, which heading, which rule broke. This module is the single shape of that fact and the single
extractor from the parser's error classes, so the four read surfaces and the merge door quote one record
shape instead of each re-deriving one from prose.

Two contracts this file owns:
- The record is STORE-DERIVED, never persisted: it is populated by the read that failed the parse and
  dropped on the next successful one. It is the ONLY input the merge door's unparsable-plan arm keys on;
  `stallReason` is display-only and must never gate a merge (task-core.ts states that contract).
- Extraction never invents: an error the parser does not classify yields code "parse-error" with the
  message verbatim, and a storage-index refusal legitimately carries no line/heading (there is no
  document there).
*/

import {
  StepDependencyValidationError,
  StepNameValidationError,
} from "./step-parsers.js";

/**
 * A step-plan parse failure as surfaced by a store read.
 *
 * `code` is the parser's rule enum for a classified refusal (`malformed`, `zero`, `negative`,
 * `duplicate`, `out-of-range`, `self-or-forward`, `cycle`, `ambiguous-labels`, or a step-name
 * violation), or the fixed `parse-error` for anything the parser did not classify. `line` and `heading`
 * are the 1-based document line and the heading text of the offending heading, present only when the
 * refusal names a Markdown document position.
 */
export interface TaskStepSyncFailure {
  /** Rule code of the refusal, or "parse-error" for an unclassified failure. */
  code: string;
  /** The parser's operator-readable refusal sentence, verbatim. */
  message: string;
  /** The card the failing read belongs to, when the caller supplied it (the record rides the row anyway). */
  taskId?: string;
  /** Absolute path of the card's PROMPT.md the read attempted to parse. */
  promptPath?: string;
  /** 1-based line of the offending heading in the document, when the refusal names one. */
  line?: number;
  /** Text of the offending heading, when the refusal names one. */
  heading?: string;
  /** 1-based position of the dependent step in the parsed list, when known. */
  stepPosition?: number;
  /** Number of step headings the document carried, when known. */
  totalSteps?: number;
  /** ISO timestamp of the read that attached the record. */
  recordedAt: string;
}

/**
 * Build the derived record from a parse failure.
 *
 * `promptPath` is supplied by the caller because only the store knows where the card's PROMPT.md lives;
 * the parser never sees it. Extraction is exhaustive over the parser's two error classes and total for
 * everything else, so a read surface can never fail BECAUSE it is reporting a failure.
 */
export function buildStepSyncFailureRecord(
  promptPath: string,
  err: unknown,
  opts?: { taskId?: string; nowMs?: number },
): TaskStepSyncFailure {
  const message = err instanceof Error ? err.message : String(err);
  const base = {
    message,
    ...(opts?.taskId !== undefined ? { taskId: opts.taskId } : {}),
    promptPath,
    recordedAt: new Date(opts?.nowMs ?? Date.now()).toISOString(),
  };
  if (err instanceof StepDependencyValidationError) {
    return {
      ...base,
      code: err.reason,
      ...(err.line !== undefined ? { line: err.line } : {}),
      ...(err.heading !== undefined ? { heading: err.heading } : {}),
      stepPosition: err.dependentPosition,
      totalSteps: err.stepCount,
    };
  }
  if (err instanceof StepNameValidationError) {
    return {
      ...base,
      code: err.violation,
      ...(err.line !== undefined ? { line: err.line } : {}),
      ...(err.heading !== undefined ? { heading: err.heading } : {}),
      stepPosition: err.position,
    };
  }
  return { ...base, code: "parse-error" };
}