/**
 * FNXC:PlanReviewVerdictHandoff 2026-12-07-03:15 (RUFU-1322):
 * THE PLAN REVIEW ROUND'S OWN DURABLE VERDICT HAND-OFF.
 *
 * Measured on the `stash` board 2026-12-03T10:45Z: a Plan Review wake's tool set was
 * `bash, find, grep, ls, read, fn_memory_search, fn_memory_append, fn_task_prompt_write` — the readonly
 * Plan Review surface plus the planner's pen, and NO verdict surface. The round produced real findings and
 * wrote zero `workflowStepResults` rows; STAS-511/STAS-528 then sat on `plan-review-pending` with a growing
 * `wipAdmissionStall.stallCount`, because the only channel this gate ever had for a decision was the
 * structured verdict parsed at the end of the session (`execute-workflow-step.ts`'s `parsed.malformed` /
 * `requireVerdict` arms), and that final message frequently never arrives — killed session, abort,
 * compaction past the output budget, engine restart, or a claim lease that lapses first
 * (`self-healing/expired-claim-reconciliation.ts` retires the claim honestly on `lane-leg-clean` and the
 * card keeps zero rows).
 *
 * Four constraints shape this file:
 *
 * 1. NOT A SECOND REVIEW AUTHORITY. The tool is constructed per dispatch, inside the Plan Review node's
 *    own session, for one gate id, and is reachable nowhere else. It writes no column, no status, no
 *    pause, no worktree state, and no approval it was not given: `REVISE` and `APPROVE` land exactly as
 *    the reviewer stated them.
 *
 * 2. PERSISTENCE IS THE ONE GRAPH SEAM (`persistWorkflowStepResultWithOutcome`). Attempt counting
 *    (`planReviewAttemptCount`) and RUFU-954's unchanged-artifact charge live inside
 *    `buildWorkflowStepResultPatch`; a second writer of the row would own a second copy of that billing
 *    arithmetic, which is the drift this card exists to stop.
 *
 * 3. SAME-ROUND IDENTITY IS LOAD-BEARING. The row reuses the live `pending` lease row's `startedAt`.
 *    `workflow-graph-executor.ts` fences its own terminal write with
 *    `requireAttemptStartedAt: started.result.startedAt` and computes the attempt count through
 *    `nextPlanReviewAttemptCount`, whose `sameAttempt` branch keys on that same field. Reusing it is what
 *    makes "the structured verdict of the same round arrives after the tool wrote" land on ONE row and
 *    charge the revision budget once; inventing a new `startedAt` would make the graph's own write fail its
 *    fence and bill a second attempt.
 *
 * 4. CONTENT IDENTITY IS THE PLAN ARTIFACT, never a diff. `computePlanApprovalFingerprint` is the same
 *    digest the dispatch computes for `planReviewArtifactFingerprint` and the same one RUFU-954's billing
 *    rule compares — that is what keeps a later round over an unchanged plan from being billed twice.
 *
 * Provenance for a hand-off is the durable row plus one card History line; deliberately NO new run-audit
 * event is minted here. `task:review-verdict-recorded` belongs to the heartbeat code-review lane and its
 * metadata vocabulary (`fingerprintState`, `ledgerClosed`) describes a diff probe and a reviewer-run ledger
 * this seam has neither of.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import {
  computePlanApprovalFingerprint,
  PLAN_REVIEW_GROUP_ID,
  type RunMutationContext,
  type Task,
  type TaskStore,
  type WorkflowReviewFinding,
  type WorkflowStepResult,
} from "@fusion/core";
import {
  classifyPlanReviewVerdictSurface,
  livePlanReviewRow,
} from "../review/plan-review-verdict-surface.js";
import { reviseHasConcreteObjection } from "../review/record-review-verdict.js";
import { persistWorkflowStepResultWithOutcome } from "./execute-workflow-graph.js";

/** The verdicts a Plan Review round may hand off. `RETHINK` stays graph-lane only. */
export const PLAN_REVIEW_VERDICTS = ["APPROVE", "APPROVE_WITH_NOTES", "REVISE"] as const;
export type PlanReviewVerdict = (typeof PLAN_REVIEW_VERDICTS)[number];

/** Fixed refusal vocabulary. Every guard arm names exactly one of these. */
export type PlanReviewVerdictRefusalCode =
  /** The card vanished mid-round. */
  | "no-live-task"
  /** The gate already passed on this artifact — there is nothing to record. */
  | "gate-satisfied"
  /** A row with an authored verdict stands; re-running it is the remediation lane's. */
  | "authored-verdict"
  /** A row carrying an operator `bypassedBy` waiver stands. */
  | "waived"
  /** FN-295's collateral archive carrier — restore or bypass it, never append over it. */
  | "archived-carrier"
  /** Every prior row was superseded; the next graph round at the new artifact owns the attempt. */
  | "all-superseded"
  /** A verdict-less row already bound to this artifact digest: FN-279's re-seed class owns it. */
  | "artifact-bound-verdictless"
  /** The human plan-approval decision is owed first; a verdict would pre-empt it. */
  | "human-approval-held"
  /** RUFU-648's terminal-until-human park: its continuation is unwanted, not lost. */
  | "operator-closure-parked"
  /** The live row carries a different authored verdict than the caller offered. */
  | "verdict-contradiction"
  /** REVISE with no open actionable finding and no hard-blocker sentence. */
  | "revise-without-finding"
  /** The plan artifact moved under the round and this session did not move it. */
  | "artifact-drift"
  /** The round could not read `PROMPT.md`, so no artifact identity can be bound to the verdict. */
  | "artifact-unreadable"
  /** The persistence writer seam is absent. */
  | "no-writer"
  /** The fence refused (including a cancellation observed mid-write). */
  | "fence-refused"
  /** The caller's abort signal was already raised before the write. */
  | "aborted"
  /** A superseded repository scope owned the write. */
  | "scope-superseded"
  /** The persistence seam threw. */
  | "persist-error";

export type PlanReviewVerdictHandoffResult =
  | {
      outcome: "recorded";
      verdict: PlanReviewVerdict;
      /** The plan artifact this verdict binds (never a diff digest). */
      planReviewArtifactFingerprint: string;
      /** The gate row this call wrote. */
      workflowStepId: string;
    }
  /** The row already carries this caller's verdict: success without a second write. */
  | {
      outcome: "already-recorded";
      verdict: PlanReviewVerdict;
      workflowStepId: string;
    }
  | {
      outcome: "refused";
      code: PlanReviewVerdictRefusalCode;
      message: string;
      /** For `verdict-contradiction`: the verdict already on disk. */
      recordedVerdict?: WorkflowStepResult["verdict"];
    };

export interface PlanReviewVerdictHandoffDeps {
  store: TaskStore;
  /**
   * Reads the DURABLE `PROMPT.md` (the same copy the dispatch reviewed). Required twice: once to measure
   * the artifact this verdict binds, and once by `persistWorkflowStepResultWithOutcome`, whose spec-lock
   * path refuses an unreadable artifact for a satisfied Plan Review.
   */
  readPrompt: (taskId: string) => Promise<string | undefined>;
  getRunContextFor?: (taskId: string) => RunMutationContext | undefined;
  /** Injectable so a test controls the `completedAt` stamp. */
  now?: () => number;
}

export interface PlanReviewVerdictHandoffInput {
  verdict: PlanReviewVerdict;
  /** One-line outcome, recorded as the row's `output` and `notes`. Never a run-audit payload. */
  summary: string;
  findings?: WorkflowReviewFinding[];
}

export async function recordPlanReviewVerdict(
  deps: PlanReviewVerdictHandoffDeps,
  args: {
    taskId: string;
    /** The gate id this dispatch owns — the optional-group id, not a guessed constant. */
    gateId?: string;
    input: PlanReviewVerdictHandoffInput;
    /**
     * The artifact digest the round was dispatched against, when the dispatch computed one. Drift is only
     * knowable against that value; without it the hand-off still binds the digest it measures.
     */
    dispatchArtifactFingerprint?: string;
    /** True when THIS session wrote `PROMPT.md` during the round (Plan Review's own sanctioned pen). */
    artifactRewrittenByThisRound?: () => boolean;
    signal?: AbortSignal;
  },
): Promise<PlanReviewVerdictHandoffResult> {
  const store = deps.store;
  const now = deps.now?.() ?? Date.now();
  const stamp = new Date(now).toISOString();
  const gateId = args.gateId ?? PLAN_REVIEW_GROUP_ID;
  const { input } = args;

  const refuse = (code: PlanReviewVerdictRefusalCode, message: string, recordedVerdict?: WorkflowStepResult["verdict"]): PlanReviewVerdictHandoffResult =>
    ({ outcome: "refused", code, message, ...(recordedVerdict !== undefined ? { recordedVerdict } : {}) });

  const live = await store.getTask(args.taskId);
  if (!live) return refuse("no-live-task", `Task ${args.taskId} no longer exists; nothing was recorded.`);

  const liveRow = livePlanReviewRow(live, gateId);
  const surface = classifyPlanReviewVerdictSurface({
    task: live,
    gateId,
    artifactFingerprint: args.dispatchArtifactFingerprint,
  });

  /*
  A STRUCTURAL withhold names its own class first: a passed gate, an operator waiver, FN-295's archive
  carrier, a superseded episode, an approval hold, and RUFU-648's park each own a distinct remedy, and a
  caller that offered a matching verdict must still learn which rule stands rather than "already done".
  */
  if (!surface.writable && surface.code !== "authored-verdict") {
    const codeBySurface: Partial<Record<typeof surface.code, PlanReviewVerdictRefusalCode>> = {
      "plan-review-satisfied": "gate-satisfied",
      waived: "waived",
      "archived-carrier": "archived-carrier",
      "all-superseded": "all-superseded",
      "artifact-bound-verdictless": "artifact-bound-verdictless",
      "human-approval-held": "human-approval-held",
      "operator-closure-parked": "operator-closure-parked",
    };
    const code = codeBySurface[surface.code] ?? "artifact-bound-verdictless";
    return refuse(
      code,
      `This card's Plan Review gate is not awaiting a verdict from this round (${surface.code}; owned by ${surface.owner}). Nothing was recorded.`,
      liveRow?.verdict,
    );
  }

  /*
  Then the two answers a caller must never guess, for the one withhold that is about a verdict rather than
  about a lane. The row THIS round wrote carries the caller's own verdict, so reporting it back without a
  second write is what keeps a retried call from duplicating the row or charging the revision budget twice
  (RUFU-954's unchanged-artifact rule is the backstop). Any OTHER authored verdict is another pass's
  decision: refusing names it instead of overwriting it.
  */
  if (!surface.writable && liveRow?.verdict != null) {
    if (liveRow.verdict === input.verdict) {
      return { outcome: "already-recorded", verdict: input.verdict, workflowStepId: liveRow.workflowStepId };
    }
    return refuse(
      "verdict-contradiction",
      `The live Plan Review row already carries verdict ${liveRow.verdict}; refusing to overwrite another pass's decision. Nothing was recorded.`,
      liveRow.verdict,
    );
  }

  if (liveRow && liveRow.verdict != null && liveRow.verdict !== input.verdict) {
    /*
    Reachable only while the row is writable — a verdict-less row cannot contradict. Kept as its own arm so
    a future widening of the surface cannot let an overwrite slip through unrefused.
    */
    return refuse(
      "verdict-contradiction",
      `The live Plan Review row already carries verdict ${liveRow.verdict}; refusing to overwrite another pass's decision. Nothing was recorded.`,
      liveRow.verdict,
    );
  }

  const promptText = await deps.readPrompt(live.id).catch(() => undefined);
  if (!promptText?.trim()) {
    return refuse(
      "artifact-unreadable",
      `Could not read the durable PROMPT.md for ${live.id}, so this verdict could bind no plan artifact. A verdict with no artifact identity cannot be recorded; nothing was written.`,
    );
  }
  const planReviewArtifactFingerprint = computePlanApprovalFingerprint(promptText);
  /*
  FNXC:PlanReviewVerdictHandoff 2026-12-07-03:15 (RUFU-1322):
  Drift is refused only when SOMEONE OTHER THAN THIS SESSION moved the artifact. Plan Review is designed to
  revise the plan it reviews (`fn_task_prompt_write` is on purpose), so a rewrite this round performed is
  the review's own work — refusing it would make "fix the plan, then approve" impossible while the verdict
  honestly describes the bytes the reviewer wrote. A rewrite this session did not perform means the card
  was re-specified under the round, and the owed outcome is a fresh review at a fresh digest.
  */
  if (
    args.dispatchArtifactFingerprint !== undefined
    && planReviewArtifactFingerprint !== args.dispatchArtifactFingerprint
    && args.artifactRewrittenByThisRound?.() !== true
  ) {
    return refuse(
      "artifact-drift",
      "PROMPT.md changed after this round was dispatched and this session did not rewrite it, so the plan you reviewed is not the plan on disk. Nothing was recorded; the owed outcome is a fresh Plan Review at the new artifact.",
    );
  }

  const findings = (input.findings ?? []).map((finding, index) => ({
    ...finding,
    id: finding.id || `plan-review-${now}-${index + 1}`,
    resolution: finding.resolution ?? ("open" as const),
  }));
  if (input.verdict === "REVISE" && !reviseHasConcreteObjection({ summary: input.summary, findings })) {
    return refuse(
      "revise-without-finding",
      "A REVISE needs at least one open actionable finding, or a summary naming a hard blocker (missing credential, unreproducible environment, cannot-be-reviewed condition). Neither was supplied, so no approval was fabricated and nothing was recorded.",
    );
  }

  const approving = input.verdict !== "REVISE";
  const resultRow: WorkflowStepResult = {
    workflowStepId: liveRow?.workflowStepId ?? gateId,
    workflowStepName: liveRow?.workflowStepName ?? "Plan Review",
    phase: liveRow?.phase ?? "pre-merge",
    source: "node",
    status: approving ? "passed" : "failed",
    verdict: input.verdict,
    verdictRequired: true,
    reviewKind: "plan",
    output: input.summary,
    notes: input.summary,
    ...(findings.length ? { findings } : {}),
    planReviewArtifactFingerprint,
    // RUFU-954's reuse contract reads the mirrored field; a plan row without an input key never reuses.
    reviewInputFingerprint: planReviewArtifactFingerprint,
    startedAt: liveRow?.startedAt ?? stamp,
    completedAt: stamp,
    ...(liveRow?.leaseOwner !== undefined ? { leaseOwner: liveRow.leaseOwner } : {}),
  };

  const receipt = await persistWorkflowStepResultWithOutcome(
    {
      store,
      getRunContextFor: (taskId: string) => deps.getRunContextFor?.(taskId),
      readTaskArtifact: async (taskId: string, key: string) =>
        key === "PROMPT.md" ? await deps.readPrompt(taskId) : undefined,
    },
    live.id,
    resultRow,
    { signal: args.signal },
  );

  if (!receipt.persisted) {
    const disposition = receipt.disposition;
    const code: PlanReviewVerdictRefusalCode =
      disposition === "no-writer"
        ? "no-writer"
        : disposition === "scope-superseded"
          ? "scope-superseded"
          : disposition === "aborted"
            ? "aborted"
            : disposition === "fence-refused"
              ? "fence-refused"
              : "persist-error";
    return refuse(
      code,
      `The Plan Review row was not persisted (disposition "${disposition}"). No verdict was delivered and nothing was approved.`,
    );
  }

  try {
    await store.logEntry?.(
      live.id,
      `Plan Review verdict recorded by the review round itself: ${input.verdict}.`,
    );
  } catch {
    // A History write must never turn a durable verdict into a failure.
  }

  return {
    outcome: "recorded",
    verdict: input.verdict,
    planReviewArtifactFingerprint,
    workflowStepId: resultRow.workflowStepId,
  };
}

export const planReviewVerdictParams = Type.Object({
  verdict: Type.Union(
    PLAN_REVIEW_VERDICTS.map((value) => Type.Literal(value)),
    { description: "The decision this Plan Review round actually reached." },
  ),
  summary: Type.String({ description: "One-line outcome of the review. Required." }),
  findings: Type.Optional(Type.Array(Type.Object({
    title: Type.String({ description: "Short objection headline." }),
    body: Type.String({ description: "What is wrong and what would satisfy the plan review." }),
    severity: Type.Optional(Type.Union(
      [Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("critical")],
      { description: "Advisory weight of the objection." },
    )),
    filePath: Type.Optional(Type.String({ description: "Section or file the objection points at, when known." })),
  }, { description: "Concrete plan-review objection. Carried verbatim to the planner's next revision." }))),
});

/**
 * The per-dispatch verdict tool. Built ONLY for a Plan Review prompt node's own session, bound to that
 * task and that gate id, so no other lane can reach it and no card other than the reviewed one can be
 * written. There is deliberately no fingerprint, sha, taskId, or gate parameter: the engine binds all of
 * them, and a reviewer that could state its own artifact digest could approve bytes it never read.
 */
export function createPlanReviewVerdictTool(deps: {
  store: TaskStore;
  taskId: string;
  gateId: string;
  dispatchArtifactFingerprint?: string;
  artifactRewrittenByThisRound?: () => boolean;
  readPrompt: (taskId: string) => Promise<string | undefined>;
  getRunContextFor?: (taskId: string) => RunMutationContext | undefined;
}): ToolDefinition {
  const { store, taskId, gateId } = deps;
  return {
    name: "fn_record_plan_review_verdict",
    label: "Record Plan Review Verdict",
    description:
      "Record THIS Plan Review round's verdict for this card's plan-review gate, durably. Call it once "
      + "when you have finished reviewing, with the verdict you actually reached: APPROVE or "
      + "APPROVE_WITH_NOTES when the plan is good enough to build, REVISE when it is not. A REVISE must "
      + "name at least one concrete finding. The engine binds the plan artifact itself — there is no "
      + "fingerprint to fill in. If it refuses, the verdict genuinely cannot be recorded (a verdict or "
      + "waiver already stands, the plan changed under you, or the write was refused): say so in your final "
      + "message instead of inventing a verdict to satisfy the tool.",
    parameters: planReviewVerdictParams,
    execute: async (_id: string, params: Record<string, unknown>, signal?: AbortSignal) => {
      const suppliedIdentityKeys = ["planReviewArtifactFingerprint", "reviewInputFingerprint", "fingerprint", "taskId", "workflowStepId"]
        .filter((key) => params[key] !== undefined);
      if (suppliedIdentityKeys.length > 0) {
        return {
          content: [{ type: "text" as const, text: `ERROR: The plan artifact and gate identity are bound by the engine, never supplied by a reviewer. Remove ${suppliedIdentityKeys.join(", ")} and call again with just verdict, summary, and findings.` }],
          details: { taskId, code: "caller-supplied-identity" },
          isError: true as const,
        };
      }
      const verdict = params.verdict;
      if (!(PLAN_REVIEW_VERDICTS as readonly string[]).includes(String(verdict))) {
        return {
          content: [{ type: "text" as const, text: `ERROR: A verdict is required and must be one of ${PLAN_REVIEW_VERDICTS.join(", ")}; nothing was recorded and no verdict was assumed.` }],
          details: { taskId, code: "verdict-missing" },
          isError: true as const,
        };
      }
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      if (!summary) {
        return {
          content: [{ type: "text" as const, text: "ERROR: A one-line review summary is required; nothing was recorded." }],
          details: { taskId, code: "summary-missing" },
          isError: true as const,
        };
      }
      const findings: WorkflowReviewFinding[] = Array.isArray(params.findings)
        ? (params.findings as Array<Record<string, unknown>>).map((finding, index) => ({
          id: `plan-review-${index + 1}`,
          title: typeof finding.title === "string" ? finding.title : `Plan review finding ${index + 1}`,
          body: typeof finding.body === "string" ? finding.body : (typeof finding.title === "string" ? finding.title : ""),
          severity: finding.severity as WorkflowReviewFinding["severity"],
          ...(typeof finding.filePath === "string" ? { filePath: finding.filePath } : {}),
        }))
        : [];

      const result = await recordPlanReviewVerdict(
        {
          store,
          readPrompt: deps.readPrompt,
          ...(deps.getRunContextFor ? { getRunContextFor: deps.getRunContextFor } : {}),
        },
        {
          taskId,
          gateId,
          ...(deps.dispatchArtifactFingerprint !== undefined ? { dispatchArtifactFingerprint: deps.dispatchArtifactFingerprint } : {}),
          ...(deps.artifactRewrittenByThisRound ? { artifactRewrittenByThisRound: deps.artifactRewrittenByThisRound } : {}),
          input: { verdict: verdict as PlanReviewVerdict, summary, ...(findings.length ? { findings } : {}) },
          ...(signal ? { signal } : {}),
        },
      );

      if (result.outcome === "recorded") {
        return {
          content: [{ type: "text" as const, text: `Recorded ${result.verdict} for the plan-review gate. Nothing else is needed from you about the verdict.` }],
          details: { taskId, outcome: "recorded", verdict: result.verdict },
        };
      }
      if (result.outcome === "already-recorded") {
        return {
          content: [{ type: "text" as const, text: `This round already recorded ${result.verdict}; the durable row stands and nothing was written twice.` }],
          details: { taskId, outcome: "already-recorded", verdict: result.verdict },
        };
      }
      return {
        content: [{ type: "text" as const, text: `ERROR: ${result.message}` }],
        details: { taskId, code: result.code },
        isError: true as const,
      };
    },
  };
}
