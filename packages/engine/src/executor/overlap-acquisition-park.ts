import { createHash } from "node:crypto";
import type { RunMutationContext, Task, TaskStore } from "@fusion/core";
import { isWorkspaceTask, OVERLAP_TERMINAL_HOLDER_FACES } from "@fusion/core";
import { activeSessionRegistry } from "../agents/active-session-registry.js";
import { resolveExternalExecutionCheckoutRoute } from "../execution/external-execution-checkout.js";
import { executorLog } from "../logger.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import type { OverlapRefusalArtifacts, OverlapResumeSynchronizationError } from "../executor/overlap-resume-gate.js";
import { RemovalReason, removeWorktree, WorktreeContentPreservationError, WorktrunkOperationError } from "../worktree/worktree-backend.js";

/*
FNXC:OverlapAcquisitionPark 2026-11-04-01:35 (RUFU-373):
The withheld-work record for a file-scope overlap refusal at acquisition time.

SANE-436 (2026-09-27T16:4xZ, project saneca) and ROZV-197 (7 856 / 7 855 todo<->in-progress bounces,
6 939 occurrences of `Delivered file evidence is not yet available for overlap synchronization` across
23 578 activity rows) were invisible in telemetry: the refusal produced no event, and the composed
exhaustion message named no predecessor. One bounded event per (task, episodes, reason) episode now
names the missing artifact. It is emitted through `emitBoundedRunAudit` — an absent, throwing, rejecting
or hanging sink cannot change the refusal, so telemetry never becomes a lifecycle dependency — and stays
outside the curated delivery-pipeline catalogue (documented as prose in docs/run-audit.md), which
`run-audit-catalogue.test.ts` locks table-for-table.

Metadata is ids/counts/fixed enums ONLY: `reason` and `missingEvidence` are the gate's closed vocabularies,
`registrationRelease` is this module's. The refusal sentence, delivered paths, and diffs never enter the row.
*/
export type OverlapRegistrationRelease =
  | "removed"
  | "absent"
  | "preserved"
  | "refused-active"
  | "refused-external-checkout"
  | "refused-workspace-task"
  | "no-registration"
  /*
  FNXC:OverlapAcquisitionPark 2026-11-14-15:50 (RUFU-1040):
  The executor's implementation-entry refusal keeps its checkout on purpose. `classifyFileScopeLease`
  (scheduler.ts) returns `kind: "active"` for a WIP column unconditionally — its own note records that
  "WIP skips the checkout question entirely by design" — so releasing there buys no wedge relief and only
  converts the next attempt from a checkout reuse into a fresh `worktree:create`. That is the churn this card
  exists to remove, so the lane reports `retained-wip-lease` rather than laundering the decision as
  `no-registration`, which would claim there was nothing to retain.
  */
  | "retained-wip-lease"
  | "failed";

/*
FNXC:OverlapReleaseRefusalCode 2026-11-15-02:30 (RUFU-1044 item A):
The `failed` verdict used to be the whole answer, and the whole reason died in an `executorLog.warn`
the agent lane cannot read (the `fusion-global-dir` boundary blocks the daemon log from agent sessions —
verified on this card's own reproduction). Measured on the live board: 14 identical
`registrationRelease: "failed"` parks across two engine processes with nothing on the card and nothing
in run-audit naming WHY the release failed, so every occurrence was diagnosable only from a log file
nobody could open.

The code is derived from the thrown error's CLASS and SHAPE, never its message text (RUFU-356's rule:
a decision made from prose is the defect): a `WorktrunkOperationError` carries its own closed code
domain and is mapped 1:1; an errnod string names a missing or unreadable path; the two awaited store
seams inside the release (`getSettings`, the pointer-clear `updateTask`) name themselves; anything else
is `unknown`, and the outer guard's escape is `release-raised`. `preserved` is a DELIBERATE refusal
(`WorktreeContentPreservationError`) and never receives a code — it is not a failure — and the key stays
ABSENT when no release was attempted (`retained-wip-lease`), so a reader can tell "not applicable"
from "we could not classify".
*/
export type OverlapRegistrationReleaseCode =
  /** `WorktrunkOperationError` code domain, mapped 1:1 from `WorktrunkOperationCode`. */
  | "worktrunk-operation-failed"
  | "worktrunk-binary-missing"
  | "worktrunk-timeout"
  | "worktrunk-sync-conflict"
  | "worktrunk-unsupported-operation"
  /** ENOENT-shaped removal fault: the recorded path is not there to remove. */
  | "checkout-path-missing"
  /** EACCES/EPERM-shaped removal fault: the host refuses the removal. */
  | "checkout-path-denied"
  /** `store.getSettings()` rejected — the removal could not even be configured. */
  | "settings-read-failed"
  /** The worktree removal settled but the pointer-clear `updateTask` rejected: the release is incomplete. */
  | "pointer-clear-failed"
  /** Anything that escaped the classifier at all — the outer guard's own catch arm. */
  | "release-raised"
  /** Reached the failed arm with no recognizable class or shape. */
  | "unknown";

/** Census of the closed vocabulary; asserted by a test so a new arm cannot enter the row unlisted. */
export const OVERLAP_REGISTRATION_RELEASE_CODES = [
  "worktrunk-operation-failed",
  "worktrunk-binary-missing",
  "worktrunk-timeout",
  "worktrunk-sync-conflict",
  "worktrunk-unsupported-operation",
  "checkout-path-missing",
  "checkout-path-denied",
  "settings-read-failed",
  "pointer-clear-failed",
  "release-raised",
  "unknown",
] as const satisfies readonly OverlapRegistrationReleaseCode[];

/** The release ladder's answer: the fixed verdict plus, only for `failed`, the fixed cause code. */
export interface OverlapRegistrationReleaseOutcome {
  release: OverlapRegistrationRelease;
  /** Present ONLY when `release === "failed"`. Absent means "no failure to explain". */
  code?: OverlapRegistrationReleaseCode;
}

/** Derive the code from the error's class and shape — never from its message text. */
function classifyReleaseFailure(error: unknown): OverlapRegistrationReleaseCode {
  if (error instanceof WorktrunkOperationError) {
    switch (error.code) {
      case "worktrunk_binary_missing": return "worktrunk-binary-missing";
      case "worktrunk_timeout": return "worktrunk-timeout";
      case "worktrunk_sync_conflict": return "worktrunk-sync-conflict";
      case "worktrunk_unsupported_operation": return "worktrunk-unsupported-operation";
      default: return "worktrunk-operation-failed";
    }
  }
  const errcode = typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
  if (errcode === "ENOENT") return "checkout-path-missing";
  if (errcode === "EACCES" || errcode === "EPERM") return "checkout-path-denied";
  return "unknown";
}

/** Deduped per (task, reason, episode set) so a repeated wait is countable, not a per-heartbeat flood. */
const announcedEpisodes = new Set<string>();

/** Test seam: the dedup set is process-local, like every other `-no-action` dedup in the engine. */
export function __resetOverlapAcquisitionParkDedup(): void {
  announcedEpisodes.clear();
}

function episodeKey(taskId: string, reason: string, artifacts: OverlapRefusalArtifacts, code?: OverlapRegistrationReleaseCode): string {
  /*
  FNXC:OverlapReleaseRefusalCode 2026-11-15-02:30 (RUFU-1044 item A):
  The code joins the announce identity because it is a STATE field, not a counter (RUFU-442's hygiene
  rule excludes growth counters, not changed conditions): a release that fails for a NEW reason is new
  information and must re-announce; the identical reason collapses exactly as before. With no code the
  key is byte-identical to the pre-RUFU-1044 key, so every release that never failed keeps its shipped
  dedupe behavior.
  */
  return `${taskId}|${reason}|${[...artifacts.episodeIds].sort().join(",")}${code ? `|${code}` : ""}`;
}

/*
FNXC:OverlapAcquisitionPark 2026-11-04-01:35 (RUFU-373):
The registration a refused acquisition leaves behind is the re-arm half of the wedge. SANE-436 kept its
worktree pointer through the failure, and `reconcile-dependency-blocking-lease` (RUFU-200) rebounds the
HOLDER for a dormant lease — so the waiter's own dead checkout could block the very predecessor it waits on.
The release reuses the proof-gated defensive path (registry guard + `git status --porcelain` + allowlist +
`WorktreeContentPreservationError`), so it can never destroy task-authored content: a checkout that is not
provably empty keeps both the checkout AND its pointers, which is what makes a release safe to attempt
before execution has ever started.
*/
export async function releaseRefusedAcquisitionRegistration(input: {
  store: TaskStore;
  rootDir: string;
  task: Task;
}): Promise<OverlapRegistrationReleaseOutcome> {
  const { store, rootDir, task } = input;
  if (!task.worktree) return { release: "no-registration" };
  // A workspace lane's registration spans per-repo members; only the workspace lane owns that teardown.
  if (isWorkspaceTask(task)) return { release: "refused-workspace-task" };
  /*
   * An operator-configured external checkout is never an engine-owned acquisition to roll back. The
   * refusal can be misread when the operator set `enabled:false` while a stale pointer still names their
   * path — the `configured` flag alone is the proof of intent, matching every other release site's guard.
   */
  if ((await resolveExternalExecutionCheckoutRoute(task)).configured) return { release: "refused-external-checkout" };
  // Fail closed while anything still holds the path: a live session outranks a refusal that predates it.
  if (activeSessionRegistry.isPathActive(task.worktree)) return { release: "refused-active" };

  let settings: Awaited<ReturnType<TaskStore["getSettings"]>>;
  try {
    /*
    FNXC:OverlapReleaseRefusalCode 2026-11-15-02:30 (RUFU-1044 item A):
    This store seam used to sit OUTSIDE the try, so a rejected settings read escaped to the outer guard
    and the ladder answered `failed` with no cause. Named here because "we could not even read the
    settings that gate removal" is a different operator diagnosis than "git refused the removal".
    */
    settings = await store.getSettings();
  } catch (error) {
    executorLog.warn(`${task.id}: overlap release could not read project settings: ${error instanceof Error ? error.message : String(error)}`);
    return { release: "failed", code: "settings-read-failed" };
  }
  try {
    const outcome = await removeWorktree({
      rootDir,
      worktreePath: task.worktree,
      settings,
      taskId: task.id,
      reason: RemovalReason.AcquisitionRefused,
    });
    // The backend signals preservation by THROWING, so a returned outcome is never a preservation.
    if (outcome.classification === "not-registered-after-prune") {
      // Nothing left to remove but the pointers still named it: clearing them is the whole repair.
      return await clearRegistrationPointers(store, task, "absent");
    }
    return await clearRegistrationPointers(store, task, "removed");
  } catch (error) {
    // A preservation refusal keeps the pointers: clearing them over a preserved checkout is how orphans are made.
    if (error instanceof WorktreeContentPreservationError) return { release: "preserved" };
    const code = classifyReleaseFailure(error);
    executorLog.warn(`${task.id}: could not release the worktree refused by overlap synchronization (${code}): ${error instanceof Error ? error.message : String(error)}`);
    return { release: "failed", code };
  }
}

/** The release is only done when the pointers are gone too — a rejected pointer-clear is an incomplete release. */
async function clearRegistrationPointers(store: TaskStore, task: Task, verdict: "removed" | "absent"): Promise<OverlapRegistrationReleaseOutcome> {
  try {
    await store.updateTask(task.id, { worktree: null, branch: null, baseCommitSha: null });
    return { release: verdict };
  } catch (error) {
    executorLog.warn(`${task.id}: overlap release cleared or pruned the checkout but could not clear the pointers: ${error instanceof Error ? error.message : String(error)}`);
    return { release: "failed", code: "pointer-clear-failed" };
  }
}

/**
 * Records one bounded withheld-work episode and, unless the caller says otherwise, releases the leaked
 * registration. Returns the fixed outcomes so the caller's run result carries them too.
 *
 * `releaseRegistration` defaults to true so the heartbeat lane stays byte-identical: a planning-lane peer's
 * retained checkout is a DORMANT lease that can block its own predecessor (RUFU-373 defect 3), which is why
 * that lane releases. The executor's WIP lane passes false for the opposite reason — see
 * `retained-wip-lease` above. One helper, one parameter, no second copy of the release ladder.
 */
export async function recordOverlapAcquisitionPark(input: {
  store: TaskStore;
  rootDir: string;
  task: Task;
  agentId: string;
  error: OverlapResumeSynchronizationError;
  nodeId?: string;
  releaseRegistration?: boolean;
}): Promise<{ registrationRelease: OverlapRegistrationRelease; announced: boolean; registrationReleaseCode?: OverlapRegistrationReleaseCode }> {
  const { store, task, agentId, error } = input;
  const artifacts = error.artifacts;
  const releaseOutcome: OverlapRegistrationReleaseOutcome = input.releaseRegistration === false
    ? { release: "retained-wip-lease" }
    : await releaseRegistrationGuarded(input);
  const { release: registrationRelease, code: registrationReleaseCode } = releaseOutcome;
  const key = episodeKey(task.id, error.reason, artifacts, registrationReleaseCode);
  const announced = !announcedEpisodes.has(key);
  if (announced) {
    announcedEpisodes.add(key);
    await emitBoundedRunAudit(store, {
      taskId: task.id,
      agentId,
      runId: `overlap-acquisition-park:${task.id}:${key}`,
      domain: "database",
      mutationType: "task:overlap-acquisition-parked",
      target: task.id,
      metadata: {
        taskId: task.id,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        reason: error.reason,
        missingEvidence: artifacts.missingEvidence,
        episodeIds: artifacts.episodeIds.slice(0, 20),
        blockerTaskIds: artifacts.blockerTaskIds.slice(0, 20),
        repositories: artifacts.repositories.slice(0, 20),
        episodeCount: artifacts.episodeIds.length,
        // The whole point of the event: a deterministic wait consumed none of the broken-checkout budget.
        strikeBudgetConsumed: 0,
        registrationRelease,
        /*
        FNXC:OverlapReleaseRefusalCode 2026-11-15-02:30 (RUFU-1044 item A):
        The cause travels as a fixed enum only when a release WAS attempted and FAILED. `preserved`,
        every `refused-*` verdict, and `retained-wip-lease` grow no code key, so a query can tell
        "not applicable" from "unclassifiable failure" without parsing anything.
        */
        ...(registrationReleaseCode ? { registrationReleaseCode } : {}),
      },
    });
    const blockers = artifacts.blockerTaskIds.length > 0 ? artifacts.blockerTaskIds.join(", ") : "unknown";
    // The action line is what the card face shows, so it names the predecessor rather than the mechanism.
    // A store double that returns nothing must not turn the notice into a second failure path, hence Promise.resolve.
    await Promise.resolve(store.logEntry(
      task.id,
      `Waiting on ${blockers} for file-scope delivery — execution withheld, no retry strike consumed`,
      `Missing artifact: ${artifacts.missingEvidence}; repositories: ${artifacts.repositories.join(", ") || "unknown"}; episodes: ${artifacts.episodeIds.join(", ") || "unknown"}; registration release: ${registrationRelease}`,
    )).catch(() => undefined);
    /*
    FNXC:OverlapReleaseRefusalCode 2026-11-15-02:30 (RUFU-1044 item A):
    The predecessor line above reports the release verdict as an appended detail and said nothing about
    a FAILED release — the failure was only ever an `executorLog.warn`, which the agent lane cannot read
    and which no card surface shows. This second line puts the fixed code on the card face where both
    the lane (agent log) and the operator (History) read it. Prose stays here; run-audit keeps only the
    enum, per the documented metadata contract.
    */
    if (registrationReleaseCode) {
      await Promise.resolve(store.logEntry(
        task.id,
        `Registration release failed (${registrationReleaseCode}) — the card keeps its working-copy registration`,
        `The proof-gated release of the refused acquisition's worktree failed with cause code ${registrationReleaseCode}; the daemon log holds the underlying error text.`,
      )).catch(() => undefined);
    }
  }
  return { registrationRelease, announced, ...(registrationReleaseCode ? { registrationReleaseCode } : {}) };
}

/*
FNXC:OverlapAcquisitionPark 2026-11-14-11:52 (RUFU-896):
A refused acquisition is a WAIT, so it must be stored as a wait. The arm that caught this refusal used to
write `status: "failed"` plus the refusal prose, and that prose is what kept the loop alive: a `failed`
todo card is re-admitted, re-acquires a worktree, is refused again, and the engine itself logged
`no retry strike consumed` while using a field shape no counter could bound. RUFU-476 measured 17 of those
cycles in three hours and rebuilt its worktree after a daemon restart.

So the refusal now writes the same hold shape the executor's dispatch gate already writes
(`file-scope-lease-dispatch-gate.ts`): `transitionQueuedEpisode` owns `status`, `blockedBy`,
`overlapBlockedBy` and the queue-log edge, and it has NO `error` field — which is the point. The card stays
in `todo`, named by its predecessor, and the already-shipped planning-lane acquisition skip
(`heartbeatPlanningLaneAcquisitionSkip`, RUFU-200) then keeps later heartbeats from touching a checkout at
all. No new counter is introduced here: bounded waiting is owned by `reconcileTaskOverlapWaits` and
`reconcileReleasedOverlapWaits`, and RUFU-673 owns attempt budgets — this file deliberately takes neither.

`overlapBlockedBy` stays a SINGLE id because every live value is one; with several predecessors the
deterministic first (sorted) is used, so one wait cannot oscillate between two names across heartbeats.
*/
export type OverlapHoldWrite = "held" | "fallback-terminal";

/** Why this hold exists; kept in the signature so a typed refusal and a composed cap never share an identity. */
export type OverlapHoldReason = "typed-refusal" | "cap-composed";

/*
FNXC:OverlapAcquisitionAttribution 2026-12-03-16:05 (RUFU-1232): the phases that end a durable obligation.
`ready` is inside the shared pending vocabulary on purpose (a retired or discharged row stays reachable so a
wiped waiter branch can still be re-armed), which is exactly why the attribution read must consult it: pending
answers "is this card still reachable", never "is this card still owed".
*/
const DISCHARGED_OVERLAP_PHASES: ReadonlySet<string> = new Set(["ready", "delivered", "cancelled"]);

/**
 * Names the predecessors from the episode table, for the arm that carries no typed artifacts.
 *
 * FNXC:OverlapAcquisitionPark 2026-11-14-11:52 (RUFU-896):
 * Without this, the cap-composed hold could only write `overlapBlockedBy: null`, and a hold that names nobody
 * does not stop the loop: the planning-lane skip decides from that column, so the next heartbeat would acquire
 * again and rebuild the worktree — the same defect, reached through the other arm. One bounded read on a path
 * that has already failed is the cheaper answer, and the attribution then comes from the same rows every other
 * consumer reads. Best-effort by nature: an unreadable episode table leaves the card held but unattributed,
 * which still beats a prose failure, and `reconcileTaskOverlapWaits` remains the resolver either way.
 */
export async function attributeOverlapBlockers(
  store: Pick<TaskStore, "listTaskOverlapWaits">,
  taskId: string,
): Promise<string[]> {
  const rows = await store.listTaskOverlapWaits(taskId, { pendingOnly: true }).catch(() => []);
  const blockers = new Set<string>();
  for (const row of rows ?? []) {
    const blocker = (row as { blockerTaskId?: string }).blockerTaskId;
    if (!blocker || blocker === taskId) continue;
    /*
    FNXC:OverlapAcquisitionAttribution 2026-12-03-16:05 (RUFU-1232 — a hold may not name a wait that already ended):
    `pendingOnly` INCLUDES the `ready` phase by design (RUFU-1132: a retired obligation is still pending, so a
    wiped branch is still re-armed), and that is why a holder whose obligation was retired — or discharged
    because it can never deliver — was still named here, and `holdRefusedAcquisition` then wrote that finished
    card into `overlapBlockedBy`. A marker naming a card that owes nothing is not an attribution, it is a false
    premise the planning-lane skip acts on.

    The filter reads the EPISODE, never the task row, and never filters on absence of evidence: only a phase the
    durable vocabulary already ended, or a stamp naming a terminal release face, removes a blocker from the list.
    A live holder behind an unreadable row keeps being named exactly as before.
    */
    const phase = (row as { phase?: string }).phase;
    if (phase && DISCHARGED_OVERLAP_PHASES.has(phase)) continue;
    const releaseReason = (row as { observation?: { releaseReason?: string } }).observation?.releaseReason;
    if (releaseReason && OVERLAP_TERMINAL_HOLDER_FACES.includes(releaseReason as never)) continue;
    blockers.add(blocker);
  }
  return [...blockers].sort();
}

/*
 * Bounded, deterministic episode identity. An unbounded signature would make every heartbeat a NEW wait,
 * which is exactly how an edge-triggered queue log becomes a flood.
 */
function acquisitionSignature(reason: OverlapHoldReason, episodeIds: string[], blockers: string[]): string {
  const sorted = [...episodeIds].sort().join(",") || [...blockers].sort().join(",") || "unattributed";
  const short = `overlap-acquisition:${reason}:${sorted}`;
  if (sorted.length <= 96) return short;
  return `overlap-acquisition:${reason}:${createHash("sha256").update(sorted).digest("hex").slice(0, 16)}`;
}

export async function holdRefusedAcquisition(input: {
  store: TaskStore;
  task: Task;
  blockers: string[];
  episodeIds?: string[];
  reason: OverlapHoldReason;
  runContext?: RunMutationContext;
}): Promise<OverlapHoldWrite> {
  const { store, task } = input;
  const blockers = [...input.blockers].filter((id) => typeof id === "string" && id.length > 0).sort();
  const named = blockers[0] ?? task.overlapBlockedBy ?? null;
  try {
    await store.transitionQueuedEpisode(task.id, {
      signature: acquisitionSignature(input.reason, input.episodeIds ?? [], blockers),
      blockedBy: task.blockedBy ?? null,
      overlapBlockedBy: named,
      action: `queued — waiting on ${named ?? "unknown"} for file-scope delivery (execution withheld, no retry strike consumed)`,
      outcome: "Acquisition refused by overlap synchronization; the card is held in its queue lane, not failed.",
      runContext: input.runContext,
    });
    return "held";
  } catch (error) {
    // A card that cannot be durably held must not look runnable either: the caller keeps the terminal write.
    executorLog.warn(`${task.id}: overlap hold write refused, falling back to the terminal record: ${error instanceof Error ? error.message : String(error)}`);
    return "fallback-terminal";
  }
}

/** Never let a release failure or a missing pointer turn a refusal into a second failure path. */
async function releaseRegistrationGuarded(input: { store: TaskStore; rootDir: string; task: Task }): Promise<OverlapRegistrationReleaseOutcome> {
  try {
    return await releaseRefusedAcquisitionRegistration(input);
  } catch (error) {
    /*
    FNXC:OverlapReleaseRefusalCode 2026-11-15-02:30 (RUFU-1044 item A):
    The outer arm must classify too — it is the arm that caught the live board's 14 identical failures
    (a rejected `getSettings` escaped here before RUFU-1044 named the settings seam). Anything still
    reaching this guard is `release-raised`: the classifier itself was bypassed, which is its own fixed
    diagnosis, distinct from `unknown` (the classifier ran and recognized nothing).
    */
    executorLog.warn(`${input.task.id}: overlap registration release raised: ${error instanceof Error ? error.message : String(error)}`);
    return { release: "failed", code: "release-raised" };
  }
}
