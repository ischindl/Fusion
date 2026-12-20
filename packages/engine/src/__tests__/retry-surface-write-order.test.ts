/**
 * FNXC:CliRetryWriteOrder 2026-12-20-10:02 (RUFU-1213, review remediation P2):
 * Cross-transport write-order ratchet for `fn task retry`.
 *
 * The invariant (measured as the RUFU-928 defect on the CLI): every retry branch that both resets
 * and moves must write in ONE canonical order — refusal checks -> fenced reset -> moveTask ->
 * logEntry. A move-first order clears branch/worktree through the move's reopen hooks, and the
 * fenced reset (`buildManualRetryResetPatchIfCurrent`) then rejects the surface's OWN reset as
 * stale, throwing "Retry was superseded by a newer task lifecycle update" over an
 * already-committed destructive move. A move failure after the committed reset must narrate the
 * partial application through the shared refusal-notice seam instead of failing silently.
 *
 * This is a code-construct guard (the repo's call-site ratchet idiom): it asserts WHERE the reset,
 * move and narration calls live relative to one another inside each transport's retry handler. It
 * never asserts a comment, an FNXC stamp, or prose: comments are blanked in place before matching
 * (the `retry-surface-review-evidence-guard.test.ts` pattern), so a legitimate comment reword can
 * never false-fail this ratchet and prose can never satisfy a marker. Each moving branch is checked
 * as its own segment so one branch's calls cannot satisfy another branch's ordering; every segment
 * boundary is a code construct (an `if` condition, a call, or a string literal), never a comment.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The test file lives at packages/engine/src/__tests__/: four levels up is the repo root.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

/**
 * Blank block and line comments while preserving line count and offsets, so an ordering check can
 * never be satisfied (or tripped) by prose about a call that no longer exists. Same implementation
 * as the sibling `retry-surface-review-evidence-guard.test.ts` ratchet.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

function readSource(relPath: string): string {
  return stripComments(readFileSync(join(REPO_ROOT, relPath), "utf8"));
}

/** Text between two markers; both must exist, the end marker after the start marker. */
function segment(source: string, start: string, end: string, label: string): string {
  const startIndex = source.indexOf(start);
  expect(startIndex, `${label}: start marker not found: ${start}`).toBeGreaterThanOrEqual(0);
  const endIndex = source.indexOf(end, startIndex + start.length);
  expect(endIndex, `${label}: end marker not found after start: ${end}`).toBeGreaterThanOrEqual(0);
  return source.slice(startIndex, endIndex);
}

/** Assert the markers appear in the given order inside the segment text. */
function expectOrder(segmentText: string, markers: string[], label: string): void {
  let cursor = -1;
  for (const marker of markers) {
    const index = segmentText.indexOf(marker, cursor + 1);
    expect(index, `${label}: marker not found after index ${cursor}: ${marker}`).toBeGreaterThan(cursor);
    cursor = index;
  }
}

function countOccurrences(text: string, marker: string): number {
  return text.split(marker).length - 1;
}

describe("retry surface write-order ratchet (RUFU-1213)", () => {
  it("CLI runTaskRetry: every move goes through the reset-first helper, which narrates partial application", () => {
    const source = readSource("packages/cli/src/commands/task.ts");
    const region = segment(
      source,
      "export async function runTaskRetry",
      "function classifyDeleteReferenceRefusal",
      "cli runTaskRetry",
    );
    // Exactly one direct moveTask call may remain in the handler: the one inside the helper.
    expect(countOccurrences(region, "context.store.moveTask(")).toBe(1);
    expect(region.indexOf("context.store.moveTask(")).toBeGreaterThan(region.indexOf("const moveWithPartialApplicationReport"));
    // Three moving branches (missing-worktree, execution-in-review, generic fallthrough).
    expect(countOccurrences(region, "moveWithPartialApplicationReport(")).toBe(3);
    // The helper narrates the partial application through the shared refusal-notice seam.
    expect(region).toContain("recordRetryRefusalNotice");

    expectOrder(
      segment(region, "if (isMissingWorktreeSessionRetry) {", "if (isExecutionFailureInReview || isDeadlockAutoPauseRecovery) {", "cli missing-worktree"),
      ["applyRetryReset(", "moveWithPartialApplicationReport(", "context.store.logEntry("],
      "cli missing-worktree branch",
    );
    expectOrder(
      segment(region, "if (isExecutionFailureInReview || isDeadlockAutoPauseRecovery) {", "in-review merge retry, mergeRetries reset", "cli execution"),
      ["applyRetryReset(", "moveWithPartialApplicationReport(", "context.store.logEntry("],
      "cli execution-in-review branch",
    );
    // The generic fallthrough begins where the merge-retry narration string literal sits: the
    // segment spans the merge-retry branch tail plus the generic branch, and the order assertion
    // still has teeth - a move-first generic branch would place its move before its reset.
    expectOrder(
      segment(region, "in-review merge retry, mergeRetries reset", "Retry requested from CLI (cleared deadlock auto-pause)", "cli generic"),
      ["applyRetryReset(", "moveWithPartialApplicationReport(", "context.store.logEntry("],
      "cli generic fallthrough branch",
    );
  });

  it("extension tool: every move goes through the reset-first helper, which narrates partial application", () => {
    const source = readSource("packages/cli/src/extension.ts");
    const region = segment(source, 'name: "fn_task_retry"', 'name: "fn_task_bypass_review"', "extension fn_task_retry");
    expect(countOccurrences(region, "store.moveTask(")).toBe(1);
    expect(region.indexOf("store.moveTask(")).toBeGreaterThan(region.indexOf("const moveWithPartialApplicationReport"));
    expect(countOccurrences(region, "moveWithPartialApplicationReport(")).toBe(3);
    expect(region).toContain("recordRetryRefusalNotice");

    expectOrder(
      segment(region, "if (isMissingWorktreeSessionRetry) {", "if (isExecutionFailureInReview) {", "extension missing-worktree"),
      ["applyRetryReset(", "moveWithPartialApplicationReport(", "store.logEntry("],
      "extension missing-worktree branch",
    );
    // The execution branch ends at its own return's `newColumn: 'todo'` literal (the
    // missing-worktree branch's identical literal sits before the branch start marker).
    expectOrder(
      segment(region, "if (isExecutionFailureInReview) {", "newColumn: 'todo'", "extension execution"),
      ["applyRetryReset(", "moveWithPartialApplicationReport(", "store.logEntry("],
      "extension execution-in-review branch",
    );
    // The generic fallthrough begins at the merge-retry branch's return text; the segment spans
    // that return plus the generic branch, and the order assertion still has teeth.
    expectOrder(
      segment(region, "merge retry state cleared", "details: { taskId: params.id, newColumn: retryTarget },", "extension generic"),
      ["applyRetryReset(", "moveWithPartialApplicationReport(", "store.logEntry("],
      "extension generic fallthrough branch",
    );
  });

  it("dashboard route: every move goes through the reset-first helper, which narrates partial application", () => {
    const source = readSource("packages/dashboard/src/routes/register-task-workflow-routes.ts");
    const region = segment(
      source,
      'router.post("/tasks/:id/retry"',
      'router.post("/tasks/:id/ai-merge-review-findings/:findingId/dismiss"',
      "dashboard retry route",
    );
    expect(countOccurrences(region, "scopedStore.moveTask(")).toBe(1);
    expect(region.indexOf("scopedStore.moveTask(")).toBeGreaterThan(region.indexOf("const moveWithPartialApplicationReport"));
    expect(countOccurrences(region, "moveWithPartialApplicationReport(")).toBe(3);
    expect(region).toContain("recordRetryRefusalNotice");

    expectOrder(
      segment(region, "if (isMissingWorktreeSessionRetry) {", "if (isInReviewRetry) {", "dashboard missing-worktree"),
      ["applyRetryReset(", "moveWithPartialApplicationReport(", "scopedStore.logEntry("],
      "dashboard missing-worktree branch",
    );
    expectOrder(
      segment(region, "if (isExecutionFailureInReview) {", "buildManualRetryResetPatch({ resetMergeRetries: true", "dashboard execution"),
      ["applyRetryReset(", "moveWithPartialApplicationReport(", "scopedStore.logEntry("],
      "dashboard execution-in-review branch",
    );
    expectOrder(
      segment(region, 'await applyRetryReset({\n        status: retrySpecification ? "needs-replan" : null,', "} catch (err: unknown) {", "dashboard generic"),
      ["applyRetryReset(", "moveWithPartialApplicationReport(", '"Retry requested from dashboard (stuck kill budget reset)"'],
      "dashboard generic fallthrough branch",
    );
  });

  it("chat tool: the reset precedes the move and a move failure narrates the partial application", () => {
    const source = readSource("packages/engine/src/agent-tools.ts");
    const region = segment(source, 'name: "fn_task_retry"', "export function createTaskPauseTool", "chat fn_task_retry");
    // The chat tool's only moving branch is the generic tail; its reset is a deliberate plain
    // write (RUFU-562 pause-lift parity), safe because it runs first.
    expect(countOccurrences(region, "store.moveTask(")).toBe(1);
    expectOrder(
      segment(region, "await store.updateTask(params.id, {\n          status: null,", "} catch (err: unknown) {", "chat generic tail"),
      [
        "store.updateTask(params.id, {",
        "store.moveTask(params.id, retryTarget",
        "recordRetryRefusalNotice",
        'store.logEntry(params.id, "Retry requested via chat tool"',
      ],
      "chat generic tail branch",
    );
  });
});
