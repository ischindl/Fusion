/*
FNXC:ReviewNothingToReview 2026-12-16-04:10 (RUFU-1263):
THE ONE DELIVERY PREDICATE FOR THE REVIEW LANE. Two shipped review-lane authorities (`classifyReviewCard` in
`scheduling/review-dispatch-sweep.ts` and `isReviewWakeCandidate` in `agents/wake-bind.ts`) ask structural
questions only - which gate rows exist, whether a waiver carrier is present, which lane the card sits in - and
a card that delivered literally nothing answers every one of them satisfactorily. Measured instance
(RUFU-1242, 2026-11-30): the card sat `in-review` with its branch at the integration tip (0 ahead / 0 behind,
zero commits ever authored - nine `reset: moving to <main tip>` reflog entries and nothing else), zero
recorded step results, and reviewer sessions were still burned on it at 01:19Z, 08:12Z and 11:19Z, each
finding no payload. This module adds the missing DELIVERY question so both seams answer it from ONE
implementation and cannot drift.

THE TWO-LEG CONJUNCTION IS THE CONTRACT, and neither leg alone is sufficient:

1. The DELIVERY leg (tri-state, git-backed) proves the branch carries zero own commits: the canonical branch
   ref exists and is CONTAINED in the integration branch with a zero outstanding-commit count, read through
   `merge/branch-presence-probe.ts` only. Delivery alone is NOT sufficient because a SQUASH-LANDED card's
   branch is also contained with zero outstanding commits - that is RUFU-396/RUFU-598's landed population,
   whose disposition is finalize, not review.
2. The EXECUTION leg (pure, zero-I/O) proves the card's row holds no non-superseded step-result rows, which
   is the discriminator that keeps the class from swallowing the landed population above (a landed card has
   gate rows) and from swallowing a card whose work simply is not visible to git yet.

`unknown` is NEVER collapsed into `proven-zero`: an absent branch, an unaskable repository, a hanging probe,
a card without a branch, and a workspace-shaped card all answer `unknown`, which keeps the card a review
candidate exactly as it was before this module existed. Collapsing unknown into the withheld class is the
over-refusal failure mode the positive controls exist to catch.

WHAT THIS MODULE IS NOT: it authors nothing, moves no lane, writes no status, pause, or stall field, decides
no merge outcome, and re-spells no shipped exclusion. It is a DELIVERY predicate, not a second verdict
authority: `packages/core/src/workflows/review-verdict-state.ts` (`hasRecordedCodeReviewVerdict`,
`hasCodeReviewWaiverCarrier`, `latestCodeReviewStepResult`) stays untouched and stays the only verdict
authority. The class names its recovery owner (execution re-entry via the operator Retry / `fn_task_retry`
surface) so the card stops being a permanent review candidate, and the sweep's narration is the one place
that sentence is written.

COST DISCIPLINE, copied from `workflows/review-gate-parity.ts`: a zero-I/O structural gate first (the
execution leg and the branch shape are answered from the row alone, so a card that ran anything never
reaches git), then a per-pass memo keyed by task id, then a wall-clock bound on the whole census -
`probeBranchContainment`'s own git timeout is 30 s and the reviewer wake awaits this call, so an unbounded
census would put a git subprocess on the wake's critical path.
*/
import { describeMergeContentShape, hasNoCommitReviewExclusion } from "@fusion/core";
import type { Settings, Task, WorkflowStepResult } from "@fusion/core";
import {
  probeBranchContainment,
  probeBranchPresence,
} from "../merge/branch-presence-probe.js";
import type { BranchContainmentVerdict } from "../merge/branch-presence-probe.js";
import { resolveIntegrationBranch } from "../merge/integration-branch.js";

/**
 * The closed classification vocabulary. `nothing-to-review` is the only withheld class; the other two are
 * non-classes that keep the card a review candidate.
 */
export const REVIEW_DELIVERY_CODES = ["nothing-to-review", "has-delivery", "unknown"] as const;
export type ReviewDeliveryCode = (typeof REVIEW_DELIVERY_CODES)[number];

/**
 * The delivery leg's tri-state answer. `proven-zero` is emitted ONLY when the git census proved the branch
 * contained with a zero outstanding-commit count AND the execution leg proved zero recorded rows; an absent
 * count is never read as `0`.
 */
export type ReviewDeliveryCensus = "proven-zero" | "has-delivery" | "unknown";

/*
FNXC:ReviewNothingToReview 2026-12-16-04:12 (RUFU-1263):
The fixed owning-lane vocabulary, mirroring `review/review-verdict-surface.ts`'s discipline: every class
names the lane that can undo it (AGENTS: "a refusal class must have an owner"). `nothing-to-review`'s owner
is EXECUTION RE-ENTRY - the operator Retry / `fn_task_retry` surface that re-admits a card whose steps never
ran - which is a reachable, already-shipped exit, so the withheld class never becomes ownerless (the
warning `review-dispatch-sweep.ts` records against a withheld class without a proven owner is answered
here). The two non-classes are owned by nobody: they change nothing.
*/
export const REVIEW_DELIVERY_OWNERS = {
  "nothing-to-review": "execution-reentry",
  "has-delivery": "nobody",
  "unknown": "nobody",
} as const;
export type ReviewDeliveryOwner = (typeof REVIEW_DELIVERY_OWNERS)[ReviewDeliveryCode];

export interface ReviewDeliveryDecision {
  code: ReviewDeliveryCode;
  owner: ReviewDeliveryOwner;
}

/*
FNXC:ReviewNothingToReview 2026-12-16-04:14 (RUFU-1263):
The pure conjunction. `code: "nothing-to-review"` ONLY when the census is `proven-zero` AND every enabled
pre-merge gate carries zero non-superseded result rows. A superseded row does not count, using the same
`supersededAt == null` convention `latestCodeReviewStepResult` documents (the core barrel does not export
`isSupersededStepResult`, and its body is exactly `supersededAt != null`, so the local test is the same
predicate, not a second opinion about what a supersession is). An empty enabled-gate set is vacuously
unrecorded: a card that asked for no gates and delivered nothing is still the nothing-to-review class.
*/
function isSupersededRow(result: { supersededAt?: string | null }): boolean {
  return result.supersededAt != null;
}

export function classifyReviewDelivery(input: {
  census: ReviewDeliveryCensus;
  enabledGateIds: readonly string[];
  workflowStepResults?: readonly WorkflowStepResult[] | null;
}): ReviewDeliveryDecision {
  if (input.census !== "proven-zero") {
    return { code: input.census, owner: REVIEW_DELIVERY_OWNERS[input.census] };
  }
  const rows = input.workflowStepResults ?? [];
  const everyGateUnrecorded = input.enabledGateIds.every((gateId) =>
    !rows.some((row) => row.workflowStepId === gateId && !isSupersededRow(row)),
  );
  return everyGateUnrecorded
    ? { code: "nothing-to-review", owner: REVIEW_DELIVERY_OWNERS["nothing-to-review"] }
    : { code: "has-delivery", owner: REVIEW_DELIVERY_OWNERS["has-delivery"] };
}

/** The narrow card shape the two legs read. Every field is durable board state. */
export type ReviewDeliveryTaskInput = Pick<
  Task,
  "id" | "branch" | "noCommitsExpected" | "workflowStepResults" | "workspaceWorktrees"
>;

/** The full census result: the classification plus the evidence behind it, for the audit row. */
export interface ReviewDeliveryState extends ReviewDeliveryDecision {
  census: ReviewDeliveryCensus;
  /** Count of non-superseded step-result rows read from the card's own row. */
  stepCensus: number;
  /** Count of the resolved enabled pre-merge gate set; absent when the caller resolved no gate set. */
  gateCount?: number;
  /** The branch-presence probe answer; absent when the probe never ran. */
  branchPresence?: "present" | "absent" | "unknown";
}

/**
 * Wall-clock ceiling on the whole git census. `probeBranchContainment`'s own git timeout is 30 s and the
 * reviewer wake awaits this call, so the bound must sit below it; an expired census answers `unknown`,
 * which keeps the card a candidate rather than fabricating a refusal.
 */
export const REVIEW_DELIVERY_CENSUS_BOUND_MS = 5_000;

export interface ReviewDeliveryDeps {
  /** The MAIN checkout root the census is read at (RUFU-425: never the card's worktree leg). Empty = cannot ask. */
  workspaceRootDir: string;
  settings?: Settings;
  /**
   * The caller's already-resolved enabled pre-merge gate ids. The wake seam gets them for free from the gate
   * resolver it already ran; the dispatch sweep resolves none and pays no store read for this class, so
   * `gateCount` stays absent on that side and the classification rides the row-level proof below.
   */
  enabledGateIds?: readonly string[];
  /** Per-pass memo keyed by task id: bounds the git census to once per card per sweep tick. */
  memo?: Map<string, ReviewDeliveryState>;
  boundMs?: number;
  /** Test seams: injected probes keep the injected-state table cheap; the real-git suite leaves them out. */
  probePresence?: (repoRootDir: string, branch: string) => Promise<"present" | "absent" | "unknown">;
  probeContainment?: (
    repoRootDir: string,
    branch: string,
    integrationBranch: string | null,
  ) => Promise<BranchContainmentVerdict>;
  resolveIntegrationBranchImpl?: typeof resolveIntegrationBranch;
}

/*
FNXC:ReviewNothingToReview 2026-12-16-04:16 (RUFU-1263):
The composed resolver: zero-I/O gate, then memo, then the bounded git census, then the conjunction. The
gate ordering is the cost contract: a card that ran anything (one non-superseded row) answers `has-delivery`
from its row alone and never reaches git; a card without a branch, a `No commits expected` card, and a
workspace-shaped card answer `unknown` from the row alone too - each is another authority's question
(the E1 exclusion and the workspace lanes own them), so this seam must not double-answer.
*/
export async function resolveReviewDeliveryState(
  task: ReviewDeliveryTaskInput,
  settings: Settings | undefined,
  deps: ReviewDeliveryDeps,
): Promise<ReviewDeliveryState> {
  const memo = deps.memo;
  if (memo?.has(task.id)) return memo.get(task.id)!;
  const state = await resolveUncached(task, settings, deps);
  memo?.set(task.id, state);
  return state;
}

async function resolveUncached(
  task: ReviewDeliveryTaskInput,
  settings: Settings | undefined,
  deps: ReviewDeliveryDeps,
): Promise<ReviewDeliveryState> {
  const rows = task.workflowStepResults ?? [];
  const stepCensus = rows.filter((row) => !isSupersededRow(row)).length;

  /*
  EXECUTION-LEG GATE (zero I/O). One non-superseded row proves the card executed something, which is the
  discriminator between this class and RUFU-396/RUFU-598's squash-landed population (a landed card HAS gate
  rows and its disposition is finalize). The census is honestly `unknown` here: git was never asked, and an
  unasked census must not read as a proven fact in either direction.
  */
  if (stepCensus > 0) {
    return {
      code: "has-delivery",
      owner: REVIEW_DELIVERY_OWNERS["has-delivery"],
      census: "unknown",
      stepCensus,
      gateCount: deps.enabledGateIds?.length,
    };
  }

  /*
  STRUCTURAL GATES (zero I/O, each another authority's question). No branch: the landed/absent-ref
  population belongs to FN-9304 / RUFU-598 / RUFU-711, not here. `No commits expected`: the E1 exclusion
  already owns the answer (`excluded-review-level` / the wake's own fact). Non-singular shape: the workspace
  lanes own per-repository review. Every one answers `unknown`, never the withheld class.
  */
  if (!task.branch) return unknownState(stepCensus, deps);
  if (hasNoCommitReviewExclusion(task)) return unknownState(stepCensus, deps);
  if (describeMergeContentShape(task) !== "singular") return unknownState(stepCensus, deps);

  /*
  The bounded git census. The bound is the whole reason this is a race and not a plain await: the wake
  awaits this call and the probe's own timeout is 30 s, so an unanswerable repository must cost the wake at
  most `boundMs`, never a hung subprocess on its critical path. An expired or failing census is `unknown`.
  */
  const boundMs = deps.boundMs ?? REVIEW_DELIVERY_CENSUS_BOUND_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const census = await Promise.race([
      probeCensus(task, settings, deps),
      new Promise<{ census: ReviewDeliveryCensus; branchPresence?: "present" | "absent" | "unknown" }>((resolve) => {
        timer = setTimeout(() => resolve({ census: "unknown" }), boundMs);
        timer.unref?.();
      }),
    ]);
    const decision = classifyReviewDelivery({
      census: census.census,
      enabledGateIds: deps.enabledGateIds ?? [],
      workflowStepResults: rows,
    });
    return {
      ...decision,
      census: census.census,
      stepCensus,
      gateCount: deps.enabledGateIds?.length,
      branchPresence: census.branchPresence,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The git census proper: presence first, then containment about a ref it has already seen. No second git spelling. */
async function probeCensus(
  task: ReviewDeliveryTaskInput,
  settings: Settings | undefined,
  deps: ReviewDeliveryDeps,
): Promise<{ census: ReviewDeliveryCensus; branchPresence?: "present" | "absent" | "unknown" }> {
  // An empty root cannot ask anything; that is `unknown`, never absence and never a refusal.
  if (!deps.workspaceRootDir) return { census: "unknown" };
  const branch = task.branch!;
  const presence = await (deps.probePresence ?? probeBranchPresence)(deps.workspaceRootDir, branch);
  if (presence !== "present") {
    // An absent branch is FN-9304/RUFU-598's population and an unknown presence is a read that failed;
    // neither is a delivery proof, so neither may feed the withheld class.
    return { census: "unknown", branchPresence: presence };
  }
  const integrationBranch = await (deps.resolveIntegrationBranchImpl ?? resolveIntegrationBranch)(
    deps.workspaceRootDir,
    settings ?? undefined,
  ).catch(() => "");
  if (!integrationBranch) return { census: "unknown", branchPresence: presence };
  const containment = await (deps.probeContainment ?? probeBranchContainment)(
    deps.workspaceRootDir,
    branch,
    integrationBranch,
  );
  if (containment.verdict === "contained" && containment.uniqueCommitCount === 0) {
    return { census: "proven-zero", branchPresence: presence };
  }
  if (containment.verdict === "divergent" && (containment.uniqueCommitCount ?? 0) >= 1) {
    return { census: "has-delivery", branchPresence: presence };
  }
  // `unknown`, or a contained verdict carrying a positive count (unrepresentable, defended anyway).
  return { census: "unknown", branchPresence: presence };
}

function unknownState(stepCensus: number, deps: ReviewDeliveryDeps): ReviewDeliveryState {
  return {
    code: "unknown",
    owner: REVIEW_DELIVERY_OWNERS["unknown"],
    census: "unknown",
    stepCensus,
    gateCount: deps.enabledGateIds?.length,
  };
}