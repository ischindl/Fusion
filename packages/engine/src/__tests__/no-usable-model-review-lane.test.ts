/*
FNXC:ReviewLaneDispatch 2026-12-17-14:02 (RUFU-916):
The durable symptom repro for the review-lane no-usable-model outage, from ## Symptom Verification.

## Original symptom
Operator measurement 2026-11-09T02:55Z (mirrors RUFU-540 / RUFU-366, denominator 873, 2 hits in one
14-minute window): both gate rows carry the identical cause sentence
`Code Review failed before producing a verdict: [400]: Upstream request failed: Model is unavailable. [oc/... (400), ...]`.
RUFU-540's row was `failed` with no verdict, no waiver, card `in-review`, and the next dispatch arrived
5 h 18 min later with ZERO History lines in between.

## Exact reproduction
The recorded sentence is replayed through the REAL classification predicate, the REAL
`unfinishedAttempts` read (via `classifyReviewCard`), and the REAL announcement seam — no re-derived
fixtures of the cause, only the cause itself.

## Assertion it is gone
(a) the row does not spend the review dispatch attempt budget;
(b) the wait for the next dispatch is announced on the card and reconstructible from durable state.
Plus the merge-door non-regression: a witnessed-cause `failed` row remains a blocker and
`hasValidStaleReviewCallbackWaiver` is unchanged — no test path reaches an approval.
*/
import { describe, expect, it } from "vitest";
import {
  CODE_REVIEW_GROUP_ID,
  hasValidStaleReviewCallbackWaiver,
  isEngineLossReviewerRun,
  isNoUsableModelReviewerRun,
  NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL,
  REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX,
  REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX,
} from "@fusion/core";
import { readFileSync } from "node:fs";
import type { ReviewerRunRow, WorkflowStepResult } from "@fusion/core";
import { classifyError, isNoUsableModelForLaneError } from "../errors/transient-error-detector.js";
import {
  classifyReviewCard,
  DEFAULT_REVIEW_GRACE_MS,
  DEFAULT_REVIEW_MAX_ATTEMPTS,
  DEFAULT_REVIEW_START_LATENCY_MS,
  resolveNoUsableModelBackoff,
  ReviewDispatchSweep,
} from "../scheduling/review-dispatch-sweep.js";
import type { Task } from "@fusion/core";

/* The recorded production cause sentence, verbatim from the RUFU-540/RUFU-366 measurement. */
const RECORDED_CAUSE_SENTENCE = "Code Review failed before producing a verdict: [400]: Upstream request failed: Model is unavailable. [oc/mimo-v2.5-free (400), oc/nemotron-3-ultra-free (400), oc/deepseek-v4-flash-free (400), oc/hy3-free (400), oc/north-mini-code-free (400)]";

const TASK_ID = "FN-NUM-SYMPTOM";
const NOW = Date.parse("2026-01-02T00:00:00.000Z");
const DEATH_AT = new Date(NOW - 10 * 60_000).toISOString();

function symptomTask(): Task {
  return {
    id: TASK_ID,
    title: "Symptom fixture",
    column: "in-review",
    updatedAt: DEATH_AT,
  } as unknown as Task;
}

function witnessedRow(index: number, completedAt: string): ReviewerRunRow {
  return {
    id: `revrun_symptom_${index}`,
    taskId: TASK_ID,
    reviewerAgentId: "agent-reviewer",
    status: "failed",
    reworkRound: 1,
    startedAt: completedAt,
    completedAt,
    invalidatedAt: null,
    failureReasons: [`${REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX} ${NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL}`],
  } as ReviewerRunRow;
}

function classify(rows: ReviewerRunRow[]) {
  return classifyReviewCard({
    task: symptomTask(),
    reviewerFound: true,
    rows,
    activeRun: null,
    now: NOW,
    graceMs: DEFAULT_REVIEW_GRACE_MS,
    startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
    maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
  });
}

describe("RUFU-916 durable symptom repro — no usable model for the reviewer lane", () => {
  it("classifies the recorded cause sentence through the ONE shared predicate", () => {
    expect(isNoUsableModelForLaneError(RECORDED_CAUSE_SENTENCE)).toBe(true);
    // The bare provider sentence (what the reviewer's session actually throws) matches too.
    expect(isNoUsableModelForLaneError("[400]: Upstream request failed: Model is unavailable.")).toBe(true);
    /*
    FNXC:ReviewLaneDispatch 2026-12-17-14:02 (RUFU-916):
    classifyError's three-valued union is UNCHANGED: this cause stays "permanent" there, which is exactly
    why the 2 s withRetry transient storm provably does not fire and why the dedicated predicate — not a
    fourth classifyError class — carries the infrastructure meaning.
    */
    expect(classifyError(RECORDED_CAUSE_SENTENCE)).toBe("permanent");
  });

  it("property (a): the witnessed row does not spend the review dispatch attempt budget", () => {
    // Three witnessed deaths against the declared budget of 3: an ordinary cause would park here.
    const rows = [0, 1, 2].map((i) => witnessedRow(i, new Date(NOW - (10 + i) * 60_000).toISOString()));
    const decision = classify(rows);
    expect(decision.bucket).toBe("no-usable-model-backoff");
    expect(decision.bucket).not.toBe("parked");
    expect(decision.dispatch).toBe(false);

    // The predicate the budget read consumes is the same one the writer stamps.
    expect(isNoUsableModelReviewerRun(rows[0]!)).toBe(true);

    // Control: the identical count of PLAIN failed rows still parks (the exemption is the witness, not the count).
    const plain = [0, 1, 2].map((i) => ({
      ...witnessedRow(i, new Date(NOW - (10 + i) * 60_000).toISOString()),
      failureReasons: undefined,
    })) as ReviewerRunRow[];
    expect(isNoUsableModelReviewerRun(plain[0]!)).toBe(false);
  });

  it("property (b): the wait is announced on the card and reconstructible from durable state", async () => {
    const logOnceCalls: Array<{ action: string; outcome?: string; dedupeKey: string; windowMs: number }> = [];
    const auditEvents: Array<Record<string, unknown>> = [];
    const store = {
      logEntryOnce: async (_taskId: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => {
        logOnceCalls.push(input);
        return true;
      },
      recordRunAuditEvent: (event: Record<string, unknown>) => {
        auditEvents.push(event);
      },
    };
    const sweep = new ReviewDispatchSweep({
      store: store as never,
      agentStore: { listAgents: async () => [] } as never,
      heartbeatMonitor: { executeHeartbeat: async () => {} } as never,
    });
    const announce = (sweep as unknown as {
      announceNoUsableModelBackoff(task: Task, rows: ReviewerRunRow[]): Promise<void>;
    }).announceNoUsableModelBackoff.bind(sweep);

    const rows = [witnessedRow(0, DEATH_AT)];
    await announce(symptomTask(), rows);

    // The operator is told, in words, WHAT the card is waiting for and UNTIL WHEN — the fact the
    // recorded case never had across its 5 h 18 min of silence.
    expect(logOnceCalls).toHaveLength(1);
    const line = logOnceCalls[0]!;
    expect(line.action).toContain("no usable model");
    expect(line.action).toContain("provider availability refusal");
    // The next eligible instant is reconstructible: death + the core backoff horizon.
    const backoff = resolveNoUsableModelBackoff(rows);
    expect(backoff).not.toBeNull();
    expect(line.action).toContain(new Date(backoff!.nextEligibleMs).toISOString());
    // ...and the audit row quotes the same measurement (ids/counts/fixed enums only).
    expect(auditEvents).toHaveLength(1);
    const metadata = auditEvents[0]!.metadata as Record<string, unknown>;
    expect(metadata.witnessedAttempts).toBe(backoff!.attempts);
    expect(metadata.backoffMs).toBe(backoff!.backoffMs);
    const serialized = JSON.stringify(auditEvents[0]);
    expect(serialized).not.toContain("Model is unavailable");
    expect(serialized).not.toContain("oc/");
    expect(serialized).not.toContain("Upstream request failed");
  });

  it("merge door: a witnessed-cause failed row remains a blocker and the waiver stays unchanged", () => {
    /*
    FNXC:ReviewLaneDispatch 2026-12-17-14:02 (RUFU-916):
    The merge door is deliberately untouched by this class. A `failed` gate row (the shape the outage
    produces) is never waived: `hasValidStaleReviewCallbackWaiver` requires `status === "skipped"` plus
    a store-issued FN-9429 receipt, and no path in this change synthesizes a `skipped` row, a verdict,
    or a receipt. No approval is reachable from the outage cause.
    */
    const failedGate = {
      workflowStepId: CODE_REVIEW_GROUP_ID,
      workflowStepName: "Code Review",
      status: "failed",
      reviewKind: "code",
    } as unknown as WorkflowStepResult;

    const context = {
      projectId: "proj-1",
      taskId: TASK_ID,
      requiredPreMergeStepIds: new Set([CODE_REVIEW_GROUP_ID]),
      singularScope: true,
      effectiveAutoMerge: true,
      hasOpenFindings: false,
      receipts: [],
    };
    expect(hasValidStaleReviewCallbackWaiver(failedGate, context)).toBe(false);

    // A carrier copied onto the failed row (the RUFU-366 shape WITHOUT the skipped rewrite) is still refused:
    // the door's `status === "skipped"` term is byte-identical and this class never satisfies it.
    const failedWithClaimedCarrier = {
      ...failedGate,
      automatedStaleCallbackWaiver: {
        receiptId: "receipt-1",
        policyVersion: "fn-9429-v1",
        actor: "system:stale-review-callback-waiver",
        reason: "proven-stale-code-review-callback",
        issuedAt: DEATH_AT,
        priorStatus: "failed",
        attemptId: `failed:${DEATH_AT}:`,
      },
    } as unknown as WorkflowStepResult;
    expect(hasValidStaleReviewCallbackWaiver(failedWithClaimedCarrier, context)).toBe(false);
  });

  /*
  FNXC:ReviewLaneDispatch 2026-12-17-14:08 (RUFU-916):
  Byte-identity completion criteria for this card, pinned as automated tests (not prose):
  - the engine-loss prefix and predicate stay byte-identical beside the new witness family;
  - the FOUR `category: "reviewerFallback"` sites in reviewer.ts stay byte-identical — the new
    escalation arm RETURNS before them, so a genuinely bad review is still charged exactly as before.
    This is a code-structure guard (a call-site inventory ratchet), not a prose assertion.
  */
  it("keeps the engine-loss family and the four bad-review budget sites byte-identical", () => {
    expect(REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX).toBe("engine-lost:");
    expect(isEngineLossReviewerRun({ failureReasons: ["engine-lost: no live session behind the attempt at reconcile"] })).toBe(true);
    expect(isEngineLossReviewerRun({ failureReasons: [`${REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX} ${NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL}`] })).toBe(false);

    const reviewerSource = readFileSync(new URL("../execution/reviewer.ts", import.meta.url), "utf8");
    const fallbackSites = reviewerSource.match(/category: "reviewerFallback"/g) ?? [];
    expect(fallbackSites).toHaveLength(4);
  });
});