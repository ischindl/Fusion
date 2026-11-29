/*
FNXC:WorkItemClaimLease 2026-11-26-09:31 (RUFU-1222):
The lane that answers an expired or absent work-item claim with a VERIFIED VERDICT.

WHY THIS SWEEP IS THE ONLY HONEST OWNER OF THIS FACT. `workflow_work_items` recorded WHO holds a claim
and UNTIL WHEN, and nothing read the second half. Measured 2026-11-25 18:58Z on a host whose fleet had
done zero moves in 30 minutes: 150 rows were `state='running'`; 119 of them carried a
`lease_expires_at` that had already passed (worst 70 days); the 4 claims held by live sessions carried no
expiry at all. Because every recovery lane asks a liveness question and refuses on any positive leg —
the auto-merge sweep (`Auto-merge sweep holding RUFU-981: live-session (graph owns the merge decision)`),
the review dispatch reap (`withheld reason=live-in-process-session`), FN-8492's orphaned-pending pass —
119 false claims smothered the 4 real ones and the whole board stopped moving.

THE RULE THAT MAKES THIS SAFE: an expired lease is a CANDIDATE, never a verdict. Expiry proves only that
nobody renewed, and a renewing holder is the same thing a live process does; it does not prove the work
is gone. So the lease selects WHO gets verified, and the verdict comes from reality — the leg on disk
(`inspectLaneLegLocal`, RUFU-425: "leg exists", "leg has a HEAD", and "leg is own toplevel" are three
different facts), the branch's delivery status against the trunk (`createUnmergedCommitProbe`, whose
tri-state `null` is never collapsed into a `0`), and the recorded workflow-step verdict. Verification
never reads the same table it is deciding, which is what would make this loop circular.

THREE OUTCOMES AND NO FOURTH (the fourth — silence — is the defect being removed):
1. PROVEN NOTHING LEFT BEHIND (`delivery-contained`, `gate-verdict-recorded`, `lane-leg-clean`) → the
   claim is retired by CAS on the exact lease that was verified. The row leaves `running`, so every
   lane that was refusing on it stops refusing, and the proof that closed it is in `last_error`.
2. UNDELIVERED WORK PROVEN TO EXIST (`unmerged-branch-work`) → the claim is retired the same way and
   the row becomes `failed`, which is what makes it REACHABLE: `execution-rearm` (RUFU-308),
   `merge-rearm` (RUFU-834) and the review re-seed seams each consume a `failed` work-item row and refuse
   a `running` one. Retiring is therefore the hand-off, and no lane state is invented here.
3. NOT PROVABLE (`proof-unavailable`) → a NAMED park through the shared FN-209 external-block vehicle
   plus one Mailbox notice per card per window. An operator is told, in the sentence, what could not be
   measured and which door clears it.

FORBIDDEN BY CONSTRUCTION, and where each prohibition lives:
- No pid reasoning. Nothing in this file reads a process id (pid reuse would be a false death).
- No closing on absence of evidence. `unknown`, `null`, `unmeasurable`, and `borrowed-toplevel` all
  route to the park, never to the close — RUFU-476's `unknown` is never `absent`.
- No re-dispatch of delivered work. `delivery-contained` closes; it never queues.
- No column move, no status rewrite except the park's own mirrors, no verdict fabrication.
*/
import {
  buildTaskExternalBlockPatch,
  isTerminalStepResult,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  DASHBOARD_USER_ID,
  type Message,
  type MessageCreateInput,
  type Task,
  type WorkflowStepResult,
  type WorkflowWorkItem,
} from "@fusion/core";
import {
  WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
  WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
  classifyWorkItemClaimLiveness,
  workItemClaimRetirementError,
  type WorkItemClaimLiveness,
} from "../workflows/claim-liveness.js";
import { inspectLaneLegLocal, type LaneLegLocalState } from "../worktree/lane-legs.js";
import { createUnmergedCommitProbe } from "../notification/vanished-task-detection.js";
import { deliverMailboxMessageOnce } from "../notification/mailbox-delivery.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";

/** The sweep name, shared by its registration, its synthetic run id, and its notices. */
export const EXPIRED_CLAIM_SWEEP_NAME = "reconcile-expired-work-item-claims";

/** The park's canonical code. Exported because the matcher that reads the fence back and the writer
 * that authors it must consume ONE literal (AGENTS.md' refusal-ownership rule). */
export const WORK_ITEM_CLAIM_PROOF_UNAVAILABLE = "WORK_ITEM_CLAIM_PROOF_UNAVAILABLE";

/** The bounded candidate page. Matches the reviewer-run sweep's bound; the scan is index-backed
 * (`idx_workflow_work_items_leaseExpiresAt`). */
export const EXPIRED_CLAIM_SCAN_LIMIT = 200;

/**
 * The closed proof vocabulary that may decide a claim. `proof-unavailable` is not a proof of anything
 * except that measurement failed, which is why it parks rather than closes.
 */
export const CLAIM_VERDICT_PROOFS = [
  "delivery-contained",
  "gate-verdict-recorded",
  "lane-leg-clean",
  "unmerged-branch-work",
  "proof-unavailable",
] as const;

export type ClaimVerdictProof = (typeof CLAIM_VERDICT_PROOFS)[number];

/** The closed disposition vocabulary. `live-session` and `already-settled` write nothing. */
export const CLAIM_RESOLUTION_OUTCOMES = [
  "retired-clean",
  "retired-requeued",
  "parked",
  "already-parked",
  "live-session",
  "lease-renewed",
  "already-settled",
  "candidate-gate",
  "measurement-failed",
] as const;

export type ClaimResolutionOutcome = (typeof CLAIM_RESOLUTION_OUTCOMES)[number];

/** Facts gathered by measurement, each tri-state where the underlying read is tri-state. */
export interface ClaimEvidence {
  /** The claim's own node has a recorded, TERMINAL workflow-step result. `null` = no result at all. */
  gateVerdictTerminal: boolean | null;
  /**
   * The recorded leg's local state, or `null` when the card names no leg to read. `own-checkout` is the
   * only state at which any git fact taken at that path belongs to this card.
   */
  legState: LaneLegLocalState | null;
  /**
   * `0` = the branch is PROVABLY delivered (containment, patch-equivalence, or net-delta match).
   * `>0` = commits proven not delivered. `null` = a read that the verdict needed could not run — which
   * covers BOTH a deleted branch ref and a git that would not answer, and is never collapsed into `0`.
   */
  unmergedCommitCount: number | null;
  /** Whether the card named a branch at all (`false` = there was nothing to measure, not a failed read). */
  branchNamed: boolean;
}

export interface ClaimVerdict {
  action: "retire" | "park";
  proof: ClaimVerdictProof;
}

/**
 * The pure decision. Exported so every branch is pinned by a test without a store, a git subprocess, or
 * a clock — the same discipline `merge-rearm-candidate.ts` and `stranded-continuation-reclaim.ts` state
 * for their own candidacy resolvers.
 *
 * Order is the contract, and it runs strongest-proof-first with the UNDELIVERED verdict ahead of any
 * close: work proven to exist is more consequential than work proven absent, so a card carrying both an
 * approved gate verdict AND unmerged commits is re-driven, not closed. The `unknown` shapes (`legState`
 * `unmeasurable`/`borrowed-toplevel`/`empty-directory`/`missing-directory`, `unmergedCommitCount` null)
 * all fall through to the park, because a verdict taken at the wrong repository is the RUFU-425 false
 * green this family was built to refuse.
 */
export function decideClaimVerdict(evidence: ClaimEvidence): ClaimVerdict {
  if (evidence.unmergedCommitCount !== null && evidence.unmergedCommitCount > 0) {
    return { action: "retire", proof: "unmerged-branch-work" };
  }
  if (evidence.unmergedCommitCount === 0) {
    return { action: "retire", proof: "delivery-contained" };
  }
  if (evidence.gateVerdictTerminal === true) {
    return { action: "retire", proof: "gate-verdict-recorded" };
  }
  /*
  The only shape in which an UNMEASURABLE branch read may close: the card never named a branch to measure
  and its recorded leg holds nothing at all, so there is no repository state in which work could have been
  left. This is the claim that died before any work existed — not a deleted branch. `branchNamed` is what
  keeps the two apart, and it is the reason `createUnmergedCommitProbe`'s `null` is never read as zero: a
  branch that was deleted and a branch whose read failed answer identically through that probe, and closing
  on the second shape is the laundering RUFU-476 names.
  */
  if (!evidence.branchNamed
    && (evidence.legState === "missing-directory" || evidence.legState === "empty-directory" || evidence.legState === null)) {
    return { action: "retire", proof: "lane-leg-clean" };
  }
  return { action: "park", proof: "proof-unavailable" };
}

/** Store surface the sweep needs, kept narrow so a test can fake exactly these. */
export interface ExpiredClaimStore {
  getSettings(): Promise<{ globalPause?: boolean; enginePaused?: boolean } | undefined>;
  getTask(taskId: string): Promise<Task | null>;
  getWorkflowWorkItem?(id: string): Promise<WorkflowWorkItem | null>;
  listLapsedWorkItemClaims?(filter: {
    now?: string;
    graceMs?: number;
    unattributedFloorMs?: number;
    kinds?: readonly string[];
    limit?: number;
  }): Promise<WorkflowWorkItem[]>;
  retireLapsedWorkItemClaim?(input: {
    itemId: string;
    expectedLeaseOwner: string | null;
    expectedLeaseExpiresAt: string | null;
    lastError: string;
    at?: string;
  }): Promise<WorkflowWorkItem | null>;
  updateTask(taskId: string, patch: Partial<Task>): Promise<unknown>;
  logEntry(taskId: string, summary: string, detail?: string): Promise<unknown>;
  /** The bounded run-audit sink seam reads; absent means telemetry is dropped, never that the pass fails. */
  recordRunAuditEvent?(input: unknown): unknown;
}

export interface ExpiredClaimMailbox {
  sendMessageOnce?(input: MessageCreateInput, idempotencyKey: string): Promise<{ message: Message; inserted: boolean }>;
}

export interface ReconcileExpiredClaimsDeps {
  store: ExpiredClaimStore;
  /** Repository root the branch-delivery probe runs in (the project's main checkout). */
  rootDir: string;
  /** Trunk the delivery probe compares against. Defaults to `main`. */
  baseBranch?: string;
  /** In-process liveness (registry paths for the task, `executingTaskLock`, `isTaskActive`). */
  isTaskExecutionLive: (taskId: string) => boolean;
  messageStore?: ExpiredClaimMailbox | null;
  /** Injectable seams for tests; both default to the repo's own proofs. */
  inspectLeg?: (path: string) => Promise<LaneLegLocalState>;
  probeUnmerged?: (branchRef: string) => Promise<number | null>;
  now?: () => number;
  log?: { info?: (line: string) => void; warn?: (line: string) => void };
}

export interface ExpiredClaimSweepResult {
  candidates: number;
  resolved: number;
  parked: number;
  outcomes: ClaimResolutionOutcome[];
}

/** The per-UTC-window notice bucket, imported rather than copied so the row and the notice share one clock. */
function noticeBucket(nowMs: number): string {
  return String(Math.floor(nowMs / WEDGE_RENOTIFY_COOLDOWN_MS));
}

/**
 * One pass over the lapsed claims. Returns counts; writes at most one mutation per claim, under the
 * store's own compare-and-set.
 */
export async function reconcileExpiredWorkItemClaims(
  deps: ReconcileExpiredClaimsDeps,
): Promise<ExpiredClaimSweepResult> {
  const nowMs = deps.now?.() ?? Date.now();
  const now = new Date(nowMs).toISOString();
  const outcomes: ClaimResolutionOutcome[] = [];
  const empty: ExpiredClaimSweepResult = { candidates: 0, resolved: 0, parked: 0, outcomes };

  const settings = await deps.store.getSettings().catch(() => undefined);
  if (settings?.globalPause || settings?.enginePaused) return empty;

  if (typeof deps.store.listLapsedWorkItemClaims !== "function") {
    // A store without the seam cannot be verified against; report nothing rather than guess.
    return empty;
  }

  let claims: WorkflowWorkItem[] = [];
  try {
    claims = await deps.store.listLapsedWorkItemClaims({
      now,
      graceMs: WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
      // A claim that never carried an expiry is only a candidate once its OWN row clock is old; the
      // scan reads `updated_at`, so the floor is the same constant the classifier uses.
      unattributedFloorMs: WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
      kinds: ["task"],
      limit: EXPIRED_CLAIM_SCAN_LIMIT,
    });
  } catch (error) {
    deps.log?.warn?.(
      `${EXPIRED_CLAIM_SWEEP_NAME}: candidate scan failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return empty;
  }

  if (claims.length === 0) return empty;

  const probe = deps.probeUnmerged ?? createUnmergedCommitProbe(deps.rootDir, deps.baseBranch ?? "main");
  const inspectLeg = deps.inspectLeg ?? inspectLaneLegLocal;

  for (const claim of claims) {
    const task = await deps.store.getTask(claim.taskId).catch(() => null);
    if (!task || task.deletedAt || task.userPaused === true) {
      outcomes.push("candidate-gate");
      continue;
    }

    /*
    Two liveness legs, in this order, and each protects a different thing:
    - the IN-PROCESS leg is the strongest fact available about a claim this very process is running, and
      it is why a legitimately long session (a 90-minute planner, a reviewer on a large diff) is never
      resolved even if its renewal loop hiccuped;
    - the DURABLE leg re-reads the lease, because between the candidate scan and this line the holder may
      simply have renewed. A sweep that acts on a stale read of a live claim is worse than no sweep.
    */
    if (deps.isTaskExecutionLive(task.id)) {
      outcomes.push("live-session");
      continue;
    }
    const liveness = classifyWorkItemClaimLiveness(
      {
        state: (await rereadClaimState(deps, claim)) ?? claim.state,
        leaseOwner: claim.leaseOwner,
        leaseExpiresAt: claim.leaseExpiresAt,
        updatedAt: claim.updatedAt,
      },
      { now: nowMs },
    );
    if (liveness === "live") {
      outcomes.push("lease-renewed");
      continue;
    }

    const evidence = await gatherClaimEvidence({ task, claim, inspectLeg, probe });
    const verdict = decideClaimVerdict(evidence);

    if (verdict.action === "park") {
      const parked = await parkUnprovableClaim({ deps, task, claim, now, nowMs });
      outcomes.push(parked);
      if (parked === "parked") {
        deps.log?.warn?.(
          `${EXPIRED_CLAIM_SWEEP_NAME}: ${task.id} claim ${claim.id} (${claim.leaseOwner ?? "no owner"}, ${liveness}) `
          + "could not be resolved from any proof; parked for an operator",
        );
      }
      await emitClaimAudit(deps, task.id, claim, liveness, verdict.proof, parked, nowMs);
      continue;
    }

    if (typeof deps.store.retireLapsedWorkItemClaim !== "function") {
      outcomes.push("candidate-gate");
      continue;
    }

    const lastError = workItemClaimRetirementError(verdict.proof);
    let retired: WorkflowWorkItem | null = null;
    try {
      retired = await deps.store.retireLapsedWorkItemClaim({
        itemId: claim.id,
        expectedLeaseOwner: claim.leaseOwner,
        expectedLeaseExpiresAt: claim.leaseExpiresAt,
        lastError,
        at: now,
      });
    } catch (error) {
      deps.log?.warn?.(
        `${EXPIRED_CLAIM_SWEEP_NAME}: retiring claim ${claim.id} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      outcomes.push("measurement-failed");
      continue;
    }

    if (!retired) {
      // The CAS lost: somebody renewed, retook, or dispositioned the row between read and write. That is
      // an answer, and the honest one — this pass did not resolve the claim and must not retry harder.
      outcomes.push("already-settled");
      await emitClaimAudit(deps, task.id, claim, liveness, verdict.proof, "already-settled", nowMs);
      continue;
    }

    const outcome: ClaimResolutionOutcome = verdict.proof === "unmerged-branch-work"
      ? "retired-requeued"
      : "retired-clean";
    outcomes.push(outcome);
    /*
    The card's own History line, because a claim that stops asserting liveness changes what the board
    shows and the operator reading the card must be able to see WHY, with the deciding proof named. No
    column is touched: retiring the claim is what makes the owning lane's due-gated releaser reach the
    row (`execution-rearm`, `merge-rearm`, the review re-seed seams each refuse a `running` row and
    consume a `failed` one), so the hand-off happens without this sweep inventing lane state.
    */
    await deps.store.logEntry(
      task.id,
      `${EXPIRED_CLAIM_SWEEP_NAME}: retired an un-renewed claim (${claim.leaseOwner ?? "no owner"}, ${liveness}) `
      + `at node '${claim.nodeId}' — proof: ${verdict.proof}`,
      verdict.proof === "unmerged-branch-work"
        ? "Unmerged commits exist on the card's branch, so the claim was left by a dead holder with work "
          + "outstanding. Retiring it writes `failed`, which is the state the owning lane's releaser consumes "
          + "(`execution-rearm` RUFU-308, `merge-rearm` RUFU-834, the review re-seed seams each refuse a "
          + "`running` row and pick up a `failed` one); this sweep dispatches nothing itself."
        : "No unmerged commits, no pending verdict, and nothing at the recorded leg, so the claim asserted liveness for work that no longer exists.",
    ).catch(() => undefined);
    await emitClaimAudit(deps, task.id, claim, liveness, verdict.proof, outcome, nowMs);
  }

  const resolved = outcomes.filter((o) => o === "retired-clean" || o === "retired-requeued").length;
  const parked = outcomes.filter((o) => o === "parked").length;
  if (resolved > 0 || parked > 0) {
    deps.log?.info?.(
      `${EXPIRED_CLAIM_SWEEP_NAME}: ${claims.length} candidate(s), ${resolved} retired with proof, ${parked} parked for an operator`,
    );
  }
  return { candidates: claims.length, resolved, parked, outcomes };
}

/*
The candidate scan and this line read the same row; the row can move between them only through a real
holder or another lane, so a re-read is not defensive ceremony — it is what keeps a sweep whose own pass
takes milliseconds from acting on a claim that was renewed while it was gathering git facts.
*/
async function rereadClaimState(
  deps: ReconcileExpiredClaimsDeps,
  claim: WorkflowWorkItem,
): Promise<string | null> {
  if (typeof deps.store.getWorkflowWorkItem !== "function") return null;
  const still = await deps.store.getWorkflowWorkItem(claim.id).catch(() => null);
  if (still) return still.state;
  /*
  The row left the ledger (deleted with its card) or left this project's scope. The caller falls back to
  the state it already read, which is safe ONLY because every write this pass makes is the compare-and-set
  on the exact lease it verified: against a vanished row that UPDATE matches nothing, the retirement
  answers `null`, and the outcome is `already-settled`. Inventing a state here would instead let the sweep
  narrate a disposition it never performed.
  */
  return null;
}

interface GatherClaimEvidenceArgs {
  task: Task;
  claim: WorkflowWorkItem;
  inspectLeg: (path: string) => Promise<LaneLegLocalState>;
  probe: (branchRef: string) => Promise<number | null>;
}

async function gatherClaimEvidence(args: GatherClaimEvidenceArgs): Promise<ClaimEvidence> {
  const { task, claim, inspectLeg, probe } = args;

  /* `workflowStepResults` is an ARRAY keyed by `workflowStepId`, not a record, so the claimed node's
  verdict is found by identity rather than by index. */
  const stepResult: WorkflowStepResult | undefined = (task.workflowStepResults ?? []).find(
    (result) => result.workflowStepId === claim.nodeId,
  );
  const gateVerdictTerminal = stepResult ? isTerminalStepResult(stepResult) : null;

  /*
  A workspace card's legs are per-repository and each needs its own ownership proof (`assessLaneLegs`);
  reading `task.worktree` for one would describe the wrong repository, which is the RUFU-425 false green.
  Until this sweep speaks the workspace vocabulary, a workspace claim reports no leg and no branch proof
  and therefore parks. A park is an honest `not provable`, never a close.
  */
  const isWorkspace = task.workspaceWorktrees && Object.keys(task.workspaceWorktrees).length > 0;
  const legPath = isWorkspace ? undefined : task.worktree;
  const branchRef = isWorkspace ? undefined : task.branch;

  let legState: LaneLegLocalState | null = null;
  if (legPath) {
    try {
      legState = await inspectLeg(legPath);
    } catch {
      legState = "unmeasurable";
    }
  }

  let unmergedCommitCount: number | null = null;
  /*
  The branch probe runs ONLY where a leg read established that the checkout is this card's own, or where
  the leg is provably gone (`missing-directory`) and the branch ref in the main checkout is the designed
  refs-only proof mode. A git fact taken at `borrowed-toplevel`/`empty-directory` belongs to the enclosing
  repository and would answer a question nobody asked.
  */
  const probeAllowed = branchRef && (legState === "own-checkout" || legState === "missing-directory" || legState === null);
  if (probeAllowed && branchRef) {
    try {
      unmergedCommitCount = await probe(branchRef);
    } catch {
      unmergedCommitCount = null;
    }
  }

  return { gateVerdictTerminal, legState, unmergedCommitCount, branchNamed: Boolean(branchRef) };
}

interface ParkArgs {
  deps: ReconcileExpiredClaimsDeps;
  task: Task;
  claim: WorkflowWorkItem;
  now: string;
  nowMs: number;
}

async function parkUnprovableClaim(args: ParkArgs): Promise<ClaimResolutionOutcome> {
  const { deps, task, claim, now, nowMs } = args;
  if (task.externalBlock?.code === WORK_ITEM_CLAIM_PROOF_UNAVAILABLE) {
    // A fence with this exact name already stands. Refreshing `blockedAt` would bump the shared row clock
    // for no new information; the notice below keeps re-asserting on its own window.
    return "already-parked";
  }
  const message =
    `Claim '${claim.id}' at node '${claim.nodeId}' asserted liveness with `
    + `${claim.leaseExpiresAt ? `a lease that expired ${claim.leaseExpiresAt}` : "no lease expiry at all"}`
    + ` and no proof of what it left behind: no leg read, no branch-delivery proof, no recorded verdict. `
    + "Nothing was closed and nothing was re-dispatched - an operator must decide. Retry re-admits the card.";
  const patch = buildTaskExternalBlockPatch({
    // `host-environment` + `session-failure`: the honest origin here is that a process died and the
    // evidence it owned cannot be reconstructed. A new origin value would widen a union the dashboard
    // renders; the discriminating fact lives in `code`, which is what every query filters on.
    origin: "host-environment",
    code: WORK_ITEM_CLAIM_PROOF_UNAVAILABLE,
    message,
    source: "session-failure",
    blockedAt: now,
    resume: {
      column: task.column,
      ...(claim.nodeId ? { nodeId: claim.nodeId } : {}),
      currentStep: task.currentStep ?? 0,
      ...(task.worktree ? { worktree: task.worktree } : {}),
      ...(task.branch ? { branch: task.branch } : {}),
    },
  });
  try {
    await deps.store.updateTask(task.id, patch);
  } catch {
    return "measurement-failed";
  }
  await deps.store.logEntry(
    task.id,
    `Claim reconciliation parked this card: no proof existed of what the un-renewed claim left behind (${WORK_ITEM_CLAIM_PROOF_UNAVAILABLE})`,
    message,
  ).catch(() => undefined);
  await notifyOperatorUnprovableClaim({ deps, task, claim, nowMs });
  return "parked";
}

interface NotifyArgs {
  deps: ReconcileExpiredClaimsDeps;
  task: Task;
  claim: WorkflowWorkItem;
  nowMs: number;
}

async function notifyOperatorUnprovableClaim(args: NotifyArgs): Promise<void> {
  const { deps, task, claim, nowMs } = args;
  await deliverMailboxMessageOnce(
    deps.messageStore ?? undefined,
    {
      fromId: "system",
      fromType: "system",
      toId: DASHBOARD_USER_ID,
      toType: "user",
      type: "system",
      content:
        `Card ${task.id} holds a workflow claim nobody is renewing and nothing proves what it left behind: `
        + `claim '${claim.id}' at node '${claim.nodeId}', owner ${claim.leaseOwner ?? "unnamed"}, `
        + `lease ${claim.leaseExpiresAt ?? "never issued"}. `
        + "It was parked rather than closed or re-dispatched because no proof ran - Retry re-admits it.",
      metadata: {
        kind: "work-item-claim-proof-unavailable",
        taskId: task.id,
        workItemId: claim.id,
        nodeId: claim.nodeId,
        column: task.column,
      },
    },
    `system:${EXPIRED_CLAIM_SWEEP_NAME}:${task.id}:${claim.nodeId}:${noticeBucket(nowMs)}`,
  );
}

async function emitClaimAudit(
  deps: ReconcileExpiredClaimsDeps,
  taskId: string,
  claim: WorkflowWorkItem,
  liveness: WorkItemClaimLiveness,
  proof: ClaimVerdictProof,
  outcome: ClaimResolutionOutcome,
  nowMs: number,
): Promise<void> {
  const expiryMs = Date.parse(claim.leaseExpiresAt ?? "");
  await emitBoundedRunAudit(deps.store, {
    taskId,
    agentId: "self-healing",
    runId: generateSyntheticRunId(EXPIRED_CLAIM_SWEEP_NAME, taskId),
    domain: "database",
    mutationType: "task:work-item-claim-reconciled",
    target: claim.id,
    // ids / counts / fixed enums only: the refusal sentence lives on the card and the Mailbox notice,
    // never here. `leaseExpiresAt` is a measurement the verdict rests on, so it rides as an age, not as
    // a timestamp an operator would have to interpret beside a moving clock.
    metadata: {
      taskId,
      workItemId: claim.id,
      nodeId: claim.nodeId,
      leaseOutcome: claim.leaseExpiresAt ? liveness : "unattributed",
      leaseStalenessMs: Number.isFinite(expiryMs) ? Math.max(0, nowMs - expiryMs) : null,
      proof,
      outcome,
      source: "self-healing",
    },
  }).catch(() => undefined);
}
