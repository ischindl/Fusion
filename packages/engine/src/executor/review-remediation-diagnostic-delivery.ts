/*
FNXC:ReviewRemediationDiagnosticDelivery 2026-12-18-19:05 (RUFU-902):
The two diagnostic writes of the "a declined pre-merge remediation must never be silent" class —
the producer's silent-decline witness (request-pre-merge-optional-step-fix.ts) and the graph-failure
park sentence (handle-graph-failure.ts) — used to end differently: the witness write in
`.catch(() => undefined)`, which turns a failed store write into an explanation that vanished with
no trace, and the park write unguarded, where a throwing sink aborts the failure handler itself.
One bounded delivery ladder now serves BOTH sites, per the RUFU-902 spec: one logEntry attempt, one
immediate retry, then a `task:review-remediation-decline-undiagnosed` run-audit row plus an
executorLog.error. No mailbox notice and no addTaskComment fallback: a comment is delivered to an
agent as an instruction and would wake it with an engine diagnostic.

The helper NEVER throws: a diagnostic delivery failure must not alter the decline decision, the
park disposition, or the producer's boolean return. The audit emission itself is the FN-9175
bounded seam, so an absent, throwing, rejecting, hanging, or late-settling sink is absorbed here
without a lifecycle dependency and without a real-timer wait in callers or tests.

Why a total write failure no longer leaves the class silent ON THE CARD by construction: the park
sentence carries the cause through the `status: "failed"` badge write (`updateTask`), an independent
surface from the History write. Even when this ladder ends `undiagnosed`, the card still shows the
cause-bearing sentence as its error; what the undiagnosed row records is the LOSS OF THE HISTORY
LINE, never the loss of the whole explanation.
*/
import { emitBoundedRunAudit } from "./emit-bounded-run-audit.js";
import type { RunAuditSinkHost } from "../util/emit-bounded-run-audit.js";
import type { RunMutationContext, RunAuditEventInput } from "@fusion/core";
import { generateSyntheticRunId } from "../util/run-audit.js";
import { executorLog } from "../logger.js";
import type { ReviewLaneRemediationDeclineCause } from "./handle-graph-failure.js";

/**
 * The closed delivery vocabulary of the undiagnosed row. The row is emitted only when the first
 * attempt failed: `recovered-retry` means the retry delivered the explanation after one sink
 * failure; `undiagnosed` means both attempts failed and the History line is lost (the badge write
 * still carries the sentence). A first-attempt success emits nothing — absence means delivered.
 */
export type RemediationDiagnosticDeliveryOutcome = "delivered" | "recovered-retry" | "undiagnosed";

/**
 * Minimal store surface the ladder needs; both consumers pass a full TaskStore. The logEntry shape
 * mirrors core's `TaskStore.logEntry` so the real store is structurally assignable without a cast.
 */
export interface RemediationDiagnosticStore {
  logEntry?: (id: string, action: string, outcome?: string, runContext?: RunMutationContext) => Promise<unknown>;
  recordRunAuditEvent?: (event: RunAuditEventInput) => unknown;
}

export interface RemediationDiagnosticDeliveryInput {
  taskId: string;
  /** Gate identity when the writer knows one (park row step id, producer gate); never invented. */
  workflowStepId?: string;
  /** The closed classifier union where the writer knows the cause; the producer witness does not. */
  cause?: ReviewLaneRemediationDeclineCause;
  message: string;
  remedy: string;
  runContext?: RunMutationContext;
  agentId: string;
}

async function emitUndiagnosedRow(
  store: RemediationDiagnosticStore,
  input: RemediationDiagnosticDeliveryInput,
  outcome: Exclude<RemediationDiagnosticDeliveryOutcome, "delivered">,
): Promise<void> {
  try {
    await emitBoundedRunAudit(store as RunAuditSinkHost, {
      taskId: input.taskId,
      agentId: input.agentId,
      runId: generateSyntheticRunId("review-remediation-decline-undiagnosed", input.taskId),
      domain: "database",
      mutationType: "task:review-remediation-decline-undiagnosed",
      target: input.taskId,
      metadata: {
        taskId: input.taskId,
        ...(input.workflowStepId === undefined ? {} : { workflowStepId: input.workflowStepId }),
        ...(input.cause === undefined ? {} : { cause: input.cause }),
        outcome,
      },
    });
  } catch {
    // The bounded seam is contractually absorbing; a second guard keeps the ladder total even if a
    // future seam change lets a throw escape. A failed telemetry write must not fail the delivery.
  }
}

/**
 * Deliver one review-remediation diagnostic sentence through the bounded ladder. Returns the
 * delivery outcome for callers/tests; never throws.
 */
export async function deliverRemediationDiagnostic(
  store: RemediationDiagnosticStore,
  input: RemediationDiagnosticDeliveryInput,
): Promise<RemediationDiagnosticDeliveryOutcome> {
  let firstError: unknown;
  try {
    if (typeof store?.logEntry !== "function") {
      throw new Error("review-remediation diagnostic sink absent: store.logEntry is not callable");
    }
    await store.logEntry(input.taskId, input.message, input.remedy, input.runContext);
    return "delivered";
  } catch (error) {
    firstError = error;
    executorLog.warn(
      `${input.taskId}: review-remediation diagnostic delivery attempt 1 failed: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // One immediate retry.
  try {
    if (typeof store?.logEntry !== "function") {
      throw new Error("review-remediation diagnostic sink absent: store.logEntry is not callable");
    }
    await store.logEntry(input.taskId, input.message, input.remedy, input.runContext);
    executorLog.warn(
      `${input.taskId}: review-remediation diagnostic recovered on retry after a sink failure`,
    );
    await emitUndiagnosedRow(store, input, "recovered-retry");
    return "recovered-retry";
  } catch (error) {
    executorLog.error(
      `${input.taskId}: review-remediation diagnostic delivery failed on both attempts; the History `
      + `line is lost and the loss is recorded here and in task:review-remediation-decline-undiagnosed. `
      + `First error: ${firstError instanceof Error ? firstError.message : String(firstError)}. `
      + `Retry error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  await emitUndiagnosedRow(store, input, "undiagnosed");
  return "undiagnosed";
}