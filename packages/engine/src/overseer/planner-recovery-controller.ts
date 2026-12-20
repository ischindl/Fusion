/**
 * FNXC:PlannerOversight 2026-07-04-12:00:
 * FN-7512 engine-side dispatcher for bounded autonomous planner recovery.
 * Consumes the FN-7511 `PlannerOverseerMonitor` observation (or an injected
 * snapshot provider), calls the pure `decidePlannerRecovery` from
 * `@fusion/core`, and — ONLY when the observation's effective oversight
 * level is `"autonomous"` — dispatches the chosen bounded action (inject
 * guidance / retry the step / request a targeted fix) through injected
 * `PlannerRecoveryHandlers`. Mirrors the `AutoRecoveryDispatcher` +
 * `StuckTaskDetector` conventions: a per-`(taskId, watchedStage)` in-memory
 * attempt registry, degrade-to-no-op on any error, never throw.
 *
 * Minimum guards owned by this task (FN-7514 owns the comprehensive
 * human-control safeguards): `tick()` is a no-op when `task.userPaused` is
 * true, and no handler here ever performs a merge/PR or destructive/
 * external-service action — those are excluded by construction (only
 * `injectGuidance` / `retryStep` / `requestTargetedFix` exist) and are owned
 * by FN-7513's confirmation-gated layer.
 *
 * FNXC:PlannerOverseer 2026-07-04-15:00:
 * FN-7514 upgrades the userPaused-only guard above to the full human-control
 * predicate `evaluateOverseerHumanControl` (auto-merge-off/human-review PLUS
 * user-pause, including the non-`userPaused` `task.paused` user-source park
 * shape). The predicate is consulted at the TOP of `tick()`, before
 * `decidePlannerRecovery`/confirmation classification even runs — a
 * user-paused or auto-merge-off/human-review task never even records a
 * pending `PlannerConfirmationRequest`. When withheld, a bounded
 * `overseer:oversight-withheld-human-control` no-action audit event is
 * recorded (via the optional `recordHumanControlWithheld` handler) at most
 * once per (taskId, watchedStage, reason) — repeated `tick()`s for the same
 * still-withheld reason do not re-emit until the reason changes or the task
 * leaves the withheld state, so the audit trail isn't spammed every poll.
 *
 * FNXC:PlannerOversight 2026-07-04-19:45:
 * FN-7551 adds the optional `onConfirmationResolved` handler, invoked from
 * `resolveConfirmation` for both "approved" and "denied" outcomes so the
 * engine wiring (`project-engine.ts`) can emit a matching
 * `emitOverseerConfirmation({..., outcome: "succeeded"|"skipped"})`
 * resolution entry through the FN-7520 façade. Purely additive/audit-only —
 * it does not change the approve/deny execution semantics above.
 */

import type { PlannerConfirmationRequest, PlannerRecoveryDecision, PlannerRecoveryObservation, Settings, Task } from "@fusion/core";
import { allowsAutoMergeProcessing, decidePlannerRecovery, PLANNER_RECOVERY_MAX_ATTEMPTS } from "@fusion/core";
import type { PlannerSteeringGate, PlannerSteeringLedger, PlannerSteeringRequest } from "./planner-steering-ledger.js";
import { createLogger, type Logger } from "../logger.js";
import type { OverseerStageObservation } from "./planner-overseer.js";
import {
  evaluateOverseerHumanControl,
  type OverseerHumanControlDecision,
  type OverseerHumanControlWithholdReason,
} from "./overseer-human-control-policy.js";

/** Minimal shared context threaded through to handlers (e.g. a run-id or clock). */
export interface PlannerRecoveryContext {
  now?: () => number;
  /**
   * FN-7514: current engine `Settings` (or a narrowed pick of just
   * `autoMerge`), used ONLY by the human-control guard's
   * `allowsAutoMergeProcessing` check. When omitted, the guard falls back to
   * `{ autoMerge: true }` (auto-merge globally enabled) so existing callers
   * that don't yet thread settings are unaffected — the per-task
   * `autoMerge`/`prInfo`/`prInfos` fields on `task` itself still fully
   * participate in that check regardless.
   */
  settings?: Pick<Settings, "autoMerge">;
  [key: string]: unknown;
}

/**
 * Side-effecting handlers a caller wires up using ONLY existing mechanisms
 * (steering-comment API for guidance/targeted-fix, store retry/re-enqueue
 * for step retry). All optional and all async; a missing handler simply
 * means that action is not dispatched (degrades to no-op, never throws).
 */
export interface PlannerRecoveryHandlers {
  injectGuidance?: (task: Task, decision: PlannerRecoveryDecision, ctx: PlannerRecoveryContext) => Promise<void>;
  /**
   * FNXC:PlannerOversight 2026-07-21-22:56:
   * Return `false` when the bounce was intentionally skipped (e.g. live executor
   * session) so `tick()` does not burn the bounded recovery attempt budget.
   * Void/`true`/undefined still counts as dispatched.
   */
  retryStep?: (task: Task, decision: PlannerRecoveryDecision, ctx: PlannerRecoveryContext) => Promise<boolean | void>;
  requestTargetedFix?: (task: Task, decision: PlannerRecoveryDecision, ctx: PlannerRecoveryContext) => Promise<void>;
  /**
   * FN-7513: records/surfaces a pending `PlannerConfirmationRequest` for a
   * confirmation-required decision. MUST NOT perform the proposed side
   * effect itself — that only ever happens via `resolveConfirmation` after
   * an explicit approval. Optional; when absent the controller still tracks
   * the pending request in its own registry (so `getPendingConfirmations`
   * still reflects it), it just has no external surface to notify.
   */
  requestConfirmation?: (task: Task, request: PlannerConfirmationRequest, ctx: PlannerRecoveryContext) => Promise<void>;
  /**
   * FN-7513: executes a `"merge_pr"`-classified action (advance/retry a
   * merge, promote a shared branch, open/update/merge a pull request) by
   * reusing existing store/merger mechanisms. Invoked ONLY from
   * `resolveConfirmation(..., "approved")` — never from `tick`. Receives
   * `taskId` rather than a full `Task` because `resolveConfirmation` (an
   * out-of-band approval entry point) is not handed the task object;
   * wire a handler that looks the task up via its own store access if needed.
   */
  executeMergePrAction?: (taskId: string, request: PlannerConfirmationRequest, ctx: PlannerRecoveryContext) => Promise<void>;
  /**
   * FN-7513: executes a `"destructive_external"`-classified action. Invoked
   * ONLY from `resolveConfirmation(..., "approved")` — never from `tick`.
   */
  executeDestructiveExternalAction?: (taskId: string, request: PlannerConfirmationRequest, ctx: PlannerRecoveryContext) => Promise<void>;
  /**
   * FN-7514: notified (at most once per distinct withheld reason per
   * `(taskId, watchedStage)`, see `tick()`) when the human-control guard
   * withholds ALL oversight for a task. Callers wire this to a bounded
   * `RunAuditor.database({ type: "overseer:oversight-withheld-human-control", ... })`
   * no-action event. Optional; a missing handler is a pure no-op (the guard
   * still withholds action either way — this handler is audit-only).
   */
  recordHumanControlWithheld?: (
    task: Task,
    decision: OverseerHumanControlDecision & { reason: OverseerHumanControlWithholdReason },
    ctx: PlannerRecoveryContext,
  ) => Promise<void>;
  /**
   * FNXC:PlannerOversight 2026-07-04-19:45:
   * FN-7551: audit-only notification invoked from `resolveConfirmation` for
   * BOTH `"approved"` and `"denied"` resolutions, mirroring the optional/
   * never-throw contract of `recordHumanControlWithheld`. This handler must
   * NOT perform (or influence) the approve/deny execution path itself —
   * that remains `executeMergePrAction`/`executeDestructiveExternalAction`,
   * invoked separately from `executeApproved`. Callers wire this to
   * `emitOverseerConfirmation({..., outcome: resolution === "approved" ?
   * "succeeded" : "skipped"})` so the intervention timeline shows both the
   * request and its resolution. Optional; a missing handler is a pure no-op.
   */
  onConfirmationResolved?: (
    taskId: string,
    request: PlannerConfirmationRequest,
    resolution: "approved" | "denied",
    ctx: PlannerRecoveryContext,
  ) => Promise<void>;
}

/** Minimal seam for fetching the current watched-stage observation for a task. */
export interface PlannerRecoverySnapshotProvider {
  getSnapshot(taskId: string): OverseerStageObservation | null | undefined | Promise<OverseerStageObservation | null | undefined>;
}

/** The delivered `PlannerOverseerMonitor` shape this controller can also accept directly (FN-7511). */
export interface PlannerRecoveryObservationSource {
  getObservations(taskId: string): OverseerStageObservation[];
}

export interface PlannerRecoveryControllerOptions {
  /** Either a `{ getSnapshot(taskId) }` provider, or a `PlannerOverseerMonitor`-shaped source (adapted via its latest recorded observation). */
  snapshotProvider: PlannerRecoverySnapshotProvider | PlannerRecoveryObservationSource;
  handlers?: PlannerRecoveryHandlers;
  logger?: Logger;
  /**
   * FNXC:PlannerOversight 2026-11-11-12:40 (RUFU-586):
   * The durable per-reason steering budget, consulted BEFORE `dispatch()`. Optional by design: absent, the
   * controller behaves exactly as it did before this existed, which keeps every existing unit test, the
   * `retry_step` lane, and any caller without a store honest. Production wires the `TaskStore`-backed
   * ledger; the in-memory `attempts` registry stays the card's BADGE budget and never becomes the anti-spam
   * authority again, because an engine restart, FN-7577's healthy-signal clear, and a stage change all
   * lower it.
   */
  steeringLedger?: PlannerSteeringLedger;
}

const controllerLog = createLogger("planner-recovery-controller");

/*
FNXC:PlannerOversight 2026-11-06-17:30:
RUFU-871: identical steering guidance is never re-posted inside this window.
Measured in production: 7,898 of 8,082 `tasks.steering_comments` entries (97.7 %) were byte-identical
`[planner-oversight] … — injecting steering guidance` rows spread over 476 tasks, one task carrying 681
copies (128 kB in one jsonb array), and ONE such sentence was retained 117,305 times in the dashboard
heap. Every append rewrites that whole array plus its `search_vector` GIN entries (~360 ms measured by
FN-7577).

Why this bounds the side effect and not the budget: FN-7577 fixed the reviewer stage by refusing to steer
on a healthy signal, but the executor stage legitimately steers on `stuck`/`blocked`, and FN-7577 also
clears `attempts` on any healthy signal — so a card whose signal oscillates (healthy, stuck, healthy …)
resets its bounded budget every other tick and can never reach `PLANNER_RECOVERY_MAX_ATTEMPTS`. That reset
must stay: the card's overseer badge is derived from `attemptCount > 0` (`derivePlannerOverseerState`), so
delaying the clear would keep a genuinely healthy card badged "recovering". Guidance the agent already
holds carries no new information, so a repeat is suppressed instead: nothing is posted, nothing is
recorded, and no budget is burned — the same "intentional skip does not burn budget" semantics `retry_step`
already returns.

The window is deliberately TIME-only. Clearing these records on a healthy signal (the shape the `attempts`
clear has) would re-open the exact flood this constant exists to stop, because the production oscillation
IS healthy→stuck→healthy every tick. A new episode is expressed by the window elapsing.
*/
export const PLANNER_OVERSEER_GUIDANCE_DEDUPE_MS = 30 * 60 * 1000;
/** FIFO cap on tracked `(taskId, stage, reason)` records; losing one costs a duplicate post, never correctness. */
export const PLANNER_OVERSEER_GUIDANCE_DEDUPE_MAX = 512;

function isSnapshotProvider(value: unknown): value is PlannerRecoverySnapshotProvider {
  return typeof (value as PlannerRecoverySnapshotProvider)?.getSnapshot === "function";
}

function normalizeProvider(
  provider: PlannerRecoverySnapshotProvider | PlannerRecoveryObservationSource,
): PlannerRecoverySnapshotProvider {
  if (isSnapshotProvider(provider)) {
    return provider;
  }
  const source = provider as PlannerRecoveryObservationSource;
  return {
    getSnapshot: (taskId: string) => {
      const observations = source.getObservations(taskId);
      return observations.length > 0 ? observations[observations.length - 1] : null;
    },
  };
}

/**
 * FNXC:PlannerOversight 2026-07-04-12:00:
 * Bounded autonomous-recovery dispatcher. Holds a per-`(taskId,
 * watchedStage)` attempt registry (in-memory; not persisted — the wider
 * intervention timeline is FN-7519's responsibility) and increments it only
 * when an action is actually dispatched. Once a stage's attempt count
 * reaches `PLANNER_RECOVERY_MAX_ATTEMPTS`, `decidePlannerRecovery` returns
 * `exhausted: true` and `tick()` takes no further action for that stage.
 */
export class PlannerRecoveryController {
  private readonly snapshotProvider: PlannerRecoverySnapshotProvider;
  private readonly handlers: PlannerRecoveryHandlers;
  private readonly logger: Logger;
  private readonly attempts = new Map<string, number>();
  /**
   * FN-7513: pending confirmation requests keyed by `(taskId, watchedStage)`.
   * A stage can carry at most one pending request at a time — `tick` never
   * creates a duplicate for a stage that already has one pending, keeping
   * the request surface idempotent for downstream UX/audit consumers.
   */
  private readonly pendingConfirmations = new Map<string, PlannerConfirmationRequest>();
  private confirmationSeq = 0;
  /**
   * FN-7514: last withheld reason recorded per taskId, so the
   * `overseer:oversight-withheld-human-control` audit event is emitted only
   * on the first `tick()` a task enters (or changes) a withheld state — not
   * on every subsequent poll while it remains withheld for the same reason.
   */
  private readonly lastWithheldReason = new Map<string, OverseerHumanControlWithholdReason>();
  /**
   * FNXC:PlannerOversight 2026-07-04-17:00:
   * FN-7517 addition: last dispatched bounded-recovery action OR manually
   * recorded operator action (see `recordManualAction`) per
   * `(taskId, watchedStage)`, surfaced via `getLastAction` for the
   * task-detail "explain current action" control. Purely additive
   * inspection state — never read by `tick()`'s decision logic.
   */
  private readonly lastActions = new Map<string, { action: string; at: number }>();
  /**
   * RUFU-871: when a guidance text was last POSTED, keyed `(taskId, stage, reason)`.
   * Insertion-ordered so the FIFO cap above evicts the oldest record. Read by `dispatch`
   * only; never surfaced as board state.
   */
  private readonly guidancePostedAt = new Map<string, number>();
  private guidanceSuppressedCount = 0;
  private guidanceSuppressionLogAt = 0;
  /** RUFU-586: the durable steering budget; `undefined` means "no durable bound wired". */
  private readonly steeringLedger?: PlannerSteeringLedger;

  constructor(options: PlannerRecoveryControllerOptions) {
    this.snapshotProvider = normalizeProvider(options.snapshotProvider);
    this.handlers = options.handlers ?? {};
    this.logger = options.logger ?? controllerLog;
    this.steeringLedger = options.steeringLedger;
  }

  private attemptKey(taskId: string, stage: string): string {
    return `${taskId}::${stage}`;
  }

  /**
   * RUFU-871: true when this exact guidance text was already posted for this stage inside
   * `PLANNER_OVERSEER_GUIDANCE_DEDUPE_MS`. Read-only by contract. A duplicate never re-stamps the record:
   * the window is measured from the last POST, and re-stamping on a hit would let a continuously
   * oscillating card slide its own window forward forever and never admit a new episode (RUFU-442: "a
   * bound whose key changed each cycle").
   */
  private isDuplicateGuidance(dedupeKey: string, nowMs: number): boolean {
    const postedAt = this.guidancePostedAt.get(dedupeKey);
    return postedAt !== undefined && nowMs - postedAt < PLANNER_OVERSEER_GUIDANCE_DEDUPE_MS;
  }

  /**
   * RUFU-871: record a successful post. Only reached after the handler resolved, so a handler that threw
   * leaves no record and the next tick may still steer. Re-insertion gives the FIFO cap its recency order.
   */
  private recordGuidancePost(dedupeKey: string, nowMs: number): void {
    this.guidancePostedAt.delete(dedupeKey);
    this.guidancePostedAt.set(dedupeKey, nowMs);
    while (this.guidancePostedAt.size > PLANNER_OVERSEER_GUIDANCE_DEDUPE_MAX) {
      const oldest = this.guidancePostedAt.keys().next();
      if (oldest.done) break;
      this.guidancePostedAt.delete(oldest.value);
    }
  }

  /** Count of guidance injections suppressed as identical re-posts (RUFU-871). */
  getSuppressedGuidanceCount(): number {
    return this.guidanceSuppressedCount;
  }

  private nextRequestId(taskId: string): string {
    this.confirmationSeq += 1;
    return `planner-confirm-${taskId}-${Date.now()}-${this.confirmationSeq}`;
  }

  /**
   * Evaluate and, when warranted, dispatch one bounded recovery action for
   * `task`'s currently watched stage. Never throws — any handler/registry
   * error degrades to a no-op. Returns the computed decision (even when no
   * action was dispatched) for logging/testing, or `null` when the task is
   * user-paused, has no active observation, or the snapshot lookup failed.
   */
  async tick(task: Task, ctx: PlannerRecoveryContext = {}): Promise<PlannerRecoveryDecision | null> {
    try {
      if (!task) {
        return null;
      }

      // FN-7514: the human-control guard runs BEFORE anything else — before
      // the snapshot lookup, before decidePlannerRecovery, before confirmation
      // classification. A withheld task never even reaches the point where a
      // pending confirmation could be recorded.
      const humanControl = evaluateOverseerHumanControl(task, ctx.settings);
      if (humanControl.withhold) {
        // Snapshot lookup here is READ-ONLY metadata enrichment for the audit
        // event (stage/oversightLevel) — it never feeds back into the
        // withhold decision, which was already made above purely from `task`
        // + `ctx.settings`.
        const snapshotForAudit = await this.getSnapshotSafe(task.id);
        await this.recordWithheldIfChanged(
          task,
          humanControl as OverseerHumanControlDecision & { reason: OverseerHumanControlWithholdReason },
          snapshotForAudit,
          ctx,
        );
        return null;
      }
      this.lastWithheldReason.delete(task.id);

      const snapshot = await this.getSnapshotSafe(task.id);
      if (!snapshot) {
        return null;
      }

      const key = this.attemptKey(task.id, snapshot.stage);

      // FNXC:PlannerOversight 2026-07-05-11:00:
      // FN-7577: once a task's watched stage reports a HEALTHY (`progressing`/
      // `complete`) or human-wait (`awaiting-human`) signal, it is no longer
      // being recovered — drop any stale attempt / last-action records for the
      // (taskId, stage) so the card badge falls back from "recovering" to
      // "watching" on the next `GET /api/tasks` serialization, and a later
      // genuine problem starts from a fresh bounded budget. A still-problematic
      // signal (`stuck`/`blocked`/`failed`) keeps its attempts so the bound holds.
      //
      // FNXC:PlannerOversight 2026-12-19-18:43 (RUFU-1131): the executor-stage
      // `sessionless`/`unknown` signals DELIBERATELY stay out of this clearing
      // set — they carry no activity claim, so treating them as healthy would
      // launder the bounded recovery budget (a flaky or absent liveness reading
      // could reset the budget mid-episode). They are non-healthy and
      // non-problem: attempts are kept, no steering fires (see
      // decidePlannerRecovery in @fusion/core).
      const signal = snapshot.signal;
      if (signal === "progressing" || signal === "complete" || signal === "awaiting-human") {
        this.attempts.delete(key);
        this.lastActions.delete(key);
      }

      const attemptCount = this.attempts.get(key) ?? 0;

      // FNXC:PlannerOversight 2026-07-08-00:00:
      // FN-7692: reuse the existing `allowsAutoMergeProcessing` predicate
      // (same fallback semantics as the `evaluateOverseerHumanControl` guard
      // above — `ctx.settings ?? { autoMerge: true }`) to tell
      // `decidePlannerRecovery` whether the pending merger/pull-request
      // confirmation is actually advisory (auto-merge will proceed unattended)
      // or a genuine block. Messaging-only: this does not add a settings
      // lookup beyond what `ctx.settings` already provides, and does not
      // change the confirmation-required gating below.
      const autoMergeWillProceed = allowsAutoMergeProcessing(task, ctx.settings ?? { autoMerge: true });

      const decision = decidePlannerRecovery({
        snapshot: snapshot as unknown as PlannerRecoveryObservation,
        attemptState: { attemptCount, attemptLimit: PLANNER_RECOVERY_MAX_ATTEMPTS },
        autoMergeWillProceed,
      });

      if (decision.action === "none") {
        return decision;
      }

      // FN-7513: confirmation-required decisions (merge/PR, destructive/
      // external) NEVER dispatch a side-effecting handler from `tick` — they
      // only ever surface (idempotently) as a pending `PlannerConfirmationRequest`.
      // Actual execution happens strictly via `resolveConfirmation(..."approved"...)`.
      if (decision.requiresConfirmation) {
        await this.requestConfirmationIfAbsent(task, decision, key, ctx);
        return decision;
      }

      // FNXC:PlannerOversight 2026-11-11-12:40 (RUFU-586):
      // The durable steering gate, BEFORE `dispatch()` and never inside the writer. RUFU-533's lesson is
      // that a cap enforced inside an atomic write is skipped exactly when that write fails: a writer that
      // has already been handed the instruction is the last party able to refuse it honestly. Only the two
      // steering actions pass here - `retry_step` posts no instruction, so it has nothing to bound, and
      // confirmations dispatched nothing in the first place.
      //
      // A refusal returns the decision tagged `steeringDeduped`, and nothing else. It clears no status,
      // writes no error, and burns no in-memory attempt: refusing to POST is not evidence that the card got
      // better, and the badge that says "a planner is engaged on this card" must survive its own silence.
      let steeringRequest: PlannerSteeringRequest | null = null;
      if (this.steeringLedger && (decision.action === "inject_guidance" || decision.action === "request_targeted_fix")) {
        steeringRequest = {
          taskId: task.id,
          action: decision.action,
          stage: snapshot.stage,
          reason: decision.reason,
          now: ctx.now?.() ?? Date.now(),
        };
        // FNXC:PlannerOversight 2026-11-12-15:24 (RUFU-586 review F-3): the gate fails OPEN, and the seam is
        // this call, not the ledger's internals. A budget that cannot be read must not withhold steering:
        // withholding on an unreadable card silences a card that may be genuinely stuck, which is the louder
        // failure than one extra comment. `TaskStorePlannerSteeringLedger.evaluate` already absorbs its own
        // store faults, so the only thing that reaches this catch is a ledger that throws outright - and the
        // spec's fail-open ("ledger throws -> tick still returns the decision, with a warn") is only real
        // when the call is wrapped HERE, because tick's single outer catch turns any escaped throw into a
        // null return, which reads as "no decision was computed" rather than "the budget was unavailable".
        const gate = await this.evaluateSteeringGate(steeringRequest);
        if (gate && !gate.allowed) {
          await this.bookSteeringSuppression(steeringRequest);
          return { ...decision, steeringDeduped: true };
        }
      }

      const dispatched = await this.dispatch(decision, task, ctx);
      if (dispatched) {
        this.attempts.set(key, attemptCount + 1);
        this.lastActions.set(key, { action: decision.action, at: ctx.now?.() ?? Date.now() });
        if (steeringRequest) await this.bookSteeringDelivery(steeringRequest);
      }
      return decision;
    } catch (err) {
      this.logger.warn(`tick failed for ${task?.id ?? "?"}: ${(err as Error)?.message ?? String(err)}`);
      return null;
    }
  }

  /**
   * Ask the durable steering budget for permission, degrading to "no opinion" (deliver) when the ledger
   * throws. Returns `null` when no ledger is wired or the ledger failed outright; a real refusal is the
   * only value that can stop a dispatch. Never throws.
   *
   * FNXC:PlannerOversight 2026-11-12-15:24 (RUFU-586 review F-3): one wrap for all three ledger calls, so
   * "the anti-spam ledger is best-effort" is one fact at one seam rather than a property each call site has
   * to remember. The warn is the record: a degraded gate has no other trace, because a fail-open delivery
   * deliberately leaves no row behind.
   */
  private async evaluateSteeringGate(request: PlannerSteeringRequest): Promise<PlannerSteeringGate | null> {
    try {
      return (await this.steeringLedger?.evaluate(request)) ?? null;
    } catch (err) {
      this.logger.warn(
        `steering budget unavailable for ${request.taskId}, delivering without it: ${(err as Error)?.message ?? String(err)}`,
      );
      return null;
    }
  }

  /** Book a steering post that really landed. Best-effort: the comment is already durable, so a failed
   * ledger write costs the NEXT episode its cadence and must never reach the caller. */
  private async bookSteeringDelivery(request: PlannerSteeringRequest): Promise<void> {
    try {
      await this.steeringLedger?.recordDelivery(request);
    } catch (err) {
      this.logger.warn(
        `steering budget delivery bookkeeping failed for ${request.taskId}: ${(err as Error)?.message ?? String(err)}`,
      );
    }
  }

  /** Book a refusal and its one-shot notice. Best-effort for the same reason and in the same direction: a
   * ledger that cannot record a suppression must not convert a deliberate silence into a tick failure. */
  private async bookSteeringSuppression(request: PlannerSteeringRequest): Promise<void> {
    try {
      await this.steeringLedger?.recordSuppression(request);
    } catch (err) {
      this.logger.warn(
        `steering budget suppression bookkeeping failed for ${request.taskId}: ${(err as Error)?.message ?? String(err)}`,
      );
    }
  }

  private async dispatch(decision: PlannerRecoveryDecision, task: Task, ctx: PlannerRecoveryContext): Promise<boolean> {
    try {
      // RUFU-871: both steering actions post `decision.reason` verbatim to the agent, so an
      // identical reason inside the window adds no information and is not posted.
      const steeringAction = decision.action === "inject_guidance" || decision.action === "request_targeted_fix";
      const nowMs = ctx.now?.() ?? Date.now();
      const guidanceKey = steeringAction
        ? `${this.attemptKey(task.id, decision.watchedStage ?? "executor")}::${decision.reason}`
        : "";
      if (steeringAction && this.isDuplicateGuidance(guidanceKey, nowMs)) {
        this.guidanceSuppressedCount += 1;
        // Rate-limited: a stalled card ticks every 45 s, so the counter is the record and
        // the log line is only a periodic hint that the counter is moving.
        if (nowMs - this.guidanceSuppressionLogAt >= PLANNER_OVERSEER_GUIDANCE_DEDUPE_MS) {
          this.guidanceSuppressionLogAt = nowMs;
          this.logger.debug(
            `[planner-oversight] suppressed ${this.guidanceSuppressedCount} identical steering post(s) within ${PLANNER_OVERSEER_GUIDANCE_DEDUPE_MS}ms (last: ${task.id})`,
          );
        }
        return false;
      }
      if (decision.action === "inject_guidance") {
        if (!this.handlers.injectGuidance) return false;
        await this.handlers.injectGuidance(task, decision, ctx);
        if (steeringAction) this.recordGuidancePost(guidanceKey, nowMs);
        return true;
      }
      if (decision.action === "retry_step") {
        if (!this.handlers.retryStep) return false;
        const result = await this.handlers.retryStep(task, decision, ctx);
        // Explicit false = intentional skip (live session); do not burn budget.
        return result !== false;
      }
      if (decision.action === "request_targeted_fix") {
        if (!this.handlers.requestTargetedFix) return false;
        await this.handlers.requestTargetedFix(task, decision, ctx);
        if (steeringAction) this.recordGuidancePost(guidanceKey, nowMs);
        return true;
      }
      return false;
    } catch (err) {
      this.logger.warn(`handler for action="${decision.action}" failed on ${task.id}: ${(err as Error)?.message ?? String(err)}`);
      return false;
    }
  }

  /**
   * FN-7514: records `overseer:oversight-withheld-human-control` (via the
   * optional `recordHumanControlWithheld` handler) the first time `task`
   * enters a withheld reason, or when the withheld reason changes — never
   * on repeated `tick()`s for the same still-withheld reason. Never throws.
   */
  private async recordWithheldIfChanged(
    task: Task,
    decision: OverseerHumanControlDecision & { reason: OverseerHumanControlWithholdReason },
    snapshotForAudit: OverseerStageObservation | null,
    ctx: PlannerRecoveryContext,
  ): Promise<void> {
    const previous = this.lastWithheldReason.get(task.id);
    if (previous === decision.reason) {
      return;
    }
    this.lastWithheldReason.set(task.id, decision.reason);

    if (!this.handlers.recordHumanControlWithheld) {
      return;
    }
    try {
      await this.handlers.recordHumanControlWithheld(task, decision, {
        ...ctx,
        stage: snapshotForAudit?.stage,
        oversightLevel: snapshotForAudit?.oversightLevel,
      });
    } catch (err) {
      this.logger.warn(`recordHumanControlWithheld handler failed for ${task.id}: ${(err as Error)?.message ?? String(err)}`);
    }
  }

  private async getSnapshotSafe(taskId: string): Promise<OverseerStageObservation | null> {
    try {
      const result = await this.snapshotProvider.getSnapshot(taskId);
      return result ?? null;
    } catch {
      return null;
    }
  }

  /**
   * FN-7513: records a pending `PlannerConfirmationRequest` for `decision`
   * (which has `requiresConfirmation: true`) unless one already exists for
   * this `(taskId, watchedStage)` — idempotent, so repeated `tick`s never
   * create duplicates. Never throws — a `requestConfirmation` handler
   * rejection is swallowed (the pending record is still tracked locally).
   */
  private async requestConfirmationIfAbsent(
    task: Task,
    decision: PlannerRecoveryDecision,
    key: string,
    ctx: PlannerRecoveryContext,
  ): Promise<void> {
    const existing = this.pendingConfirmations.get(key);
    if (existing && existing.status === "pending") {
      return;
    }

    const request: PlannerConfirmationRequest = {
      requestId: this.nextRequestId(task.id),
      taskId: task.id,
      watchedStage: decision.watchedStage ?? (key.split("::")[1] as PlannerConfirmationRequest["watchedStage"]),
      sideEffectClass: decision.sideEffectClass,
      proposedAction: decision.proposedAction ?? decision.action,
      reason: decision.reason,
      sourceLinks: decision.sourceLinks,
      requestedAt: Date.now(),
      status: "pending",
    };
    this.pendingConfirmations.set(key, request);

    if (this.handlers.requestConfirmation) {
      try {
        await this.handlers.requestConfirmation(task, request, ctx);
      } catch (err) {
        this.logger.warn(`requestConfirmation handler failed for ${task.id}: ${(err as Error)?.message ?? String(err)}`);
      }
    }
  }

  /**
   * FN-7513: getters so downstream UX/audit (FN-7515+/FN-7517/FN-7519/FN-7520)
   * can read the currently pending confirmation requests for a task.
   */
  getPendingConfirmations(taskId: string): PlannerConfirmationRequest[] {
    const prefix = `${taskId}::`;
    const result: PlannerConfirmationRequest[] = [];
    for (const [key, request] of this.pendingConfirmations) {
      if (key.startsWith(prefix) && request.status === "pending") {
        result.push(request);
      }
    }
    return result;
  }

  /**
   * FN-7513: resolves a pending confirmation. On `"approved"`, dispatches the
   * proposed action through the matching execution handler (`merge_pr` →
   * `executeMergePrAction`, `destructive_external` →
   * `executeDestructiveExternalAction`) and clears the pending request. On
   * `"denied"`, clears the request with no side effect — the task is left
   * for other escalation (FN-7514+).
   *
   * FNXC:PlannerOversight 2026-07-04-14:30: a `"denied"` resolution also
   * consumes one bounded-recovery attempt for this `(taskId, watchedStage)`
   * pair (the same attempt budget `dispatch()` consumes for bounded actions).
   * Without this, a denial simply cleared the pending slot and the very next
   * `tick()` would recreate an identical confirmation prompt forever — a
   * human `"denied"` a merge/PR/destructive action, so it must not keep
   * resurfacing on every poll. Counting denials against
   * `PLANNER_RECOVERY_MAX_ATTEMPTS` means the same gated action stops
   * re-prompting once the budget is exhausted (surfaced as `none,
   * exhausted: true` by `decidePlannerRecovery`), matching bounded-recovery
   * exhaustion semantics rather than inventing a new state machine.
   * Never throws — a rejecting execution handler is logged and swallowed;
   * the request is still cleared so it does not linger as pending forever.
   */
  async resolveConfirmation(
    taskId: string,
    requestId: string,
    resolution: "approved" | "denied",
    resolvedBy?: string,
    ctx: PlannerRecoveryContext = {},
  ): Promise<PlannerConfirmationRequest | null> {
    try {
      const prefix = `${taskId}::`;
      let matchedKey: string | null = null;
      let matched: PlannerConfirmationRequest | null = null;
      for (const [key, request] of this.pendingConfirmations) {
        if (key.startsWith(prefix) && request.requestId === requestId && request.status === "pending") {
          matchedKey = key;
          matched = request;
          break;
        }
      }
      if (!matchedKey || !matched) {
        return null;
      }

      const resolved: PlannerConfirmationRequest = {
        ...matched,
        status: resolution === "approved" ? "approved" : "denied",
        resolvedAt: Date.now(),
        resolvedBy,
      };

      // Clear the pending slot regardless of outcome — an approved/denied
      // request must never be re-surfaced as pending.
      this.pendingConfirmations.delete(matchedKey);

      if (resolution === "approved") {
        await this.executeApproved(taskId, resolved, ctx);
      } else {
        // FN-7513: a denial consumes one bounded-recovery attempt for this
        // (taskId, watchedStage) pair so the identical confirmation prompt
        // does not resurface on every subsequent tick() — it stops once the
        // shared PLANNER_RECOVERY_MAX_ATTEMPTS budget is exhausted (see the
        // resolveConfirmation JSDoc above).
        const stage = resolved.watchedStage ?? matchedKey.split("::")[1];
        if (stage) {
          const attemptKey = this.attemptKey(taskId, stage);
          this.attempts.set(attemptKey, (this.attempts.get(attemptKey) ?? 0) + 1);
        }
      }

      // FN-7551: audit-only resolution notification, additive to the
      // approve/deny execution above — never influences it. Best-effort.
      if (this.handlers.onConfirmationResolved) {
        try {
          await this.handlers.onConfirmationResolved(taskId, resolved, resolution, ctx);
        } catch (err) {
          this.logger.warn(`onConfirmationResolved handler failed for ${taskId}: ${(err as Error)?.message ?? String(err)}`);
        }
      }

      return resolved;
    } catch (err) {
      this.logger.warn(`resolveConfirmation failed for ${taskId}: ${(err as Error)?.message ?? String(err)}`);
      return null;
    }
  }

  private async executeApproved(taskId: string, request: PlannerConfirmationRequest, ctx: PlannerRecoveryContext): Promise<void> {
    try {
      if (request.sideEffectClass === "merge_pr") {
        await this.handlers.executeMergePrAction?.(taskId, request, ctx);
        return;
      }
      if (request.sideEffectClass === "destructive_external") {
        await this.handlers.executeDestructiveExternalAction?.(taskId, request, ctx);
        return;
      }
    } catch (err) {
      this.logger.warn(
        `execution handler for sideEffectClass="${request.sideEffectClass}" failed on ${taskId}: ${(err as Error)?.message ?? String(err)}`,
      );
    }
  }

  /** Reset all attempt state and pending confirmations for `taskId` (every watched stage) — call on terminal task transitions. */
  clear(taskId: string): void {
    // FNXC:PlannerOversight 2026-11-11-12:45 (RUFU-586): deliberately does NOT touch the durable steering
    // budgets. `clear` drops in-memory bookkeeping a poll loop may legitimately lose; the episode on the card
    // is the one thing an engine restart, an oversight-level change, or this call must not be able to refill -
    // RUFU-871 reached the same conclusion about its own window ("clearing these records on a healthy signal
    // would re-open the exact flood"). An operator Retry does not clear it either: unlike the four episodes
    // `buildManualRetryResetPatch` lifts, this one parks nothing, so a Retry is fully effective while it
    // stands and the re-arm path is the cooldown (see the constant's note in `task-core.ts`).
    const prefix = `${taskId}::`;
    for (const key of [...this.attempts.keys()]) {
      if (key.startsWith(prefix)) {
        this.attempts.delete(key);
      }
    }
    for (const key of [...this.pendingConfirmations.keys()]) {
      if (key.startsWith(prefix)) {
        this.pendingConfirmations.delete(key);
      }
    }
    this.lastWithheldReason.delete(taskId);
    for (const key of [...this.lastActions.keys()]) {
      if (key.startsWith(prefix)) {
        this.lastActions.delete(key);
      }
    }
  }

  /** Test/inspection seam: current attempt count for a `(taskId, watchedStage)` pair. */
  getAttemptCount(taskId: string, stage: string): number {
    return this.attempts.get(this.attemptKey(taskId, stage)) ?? 0;
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-17:00:
   * FN-7517: the last dispatched bounded-recovery action label, or a
   * manually recorded operator action (see `recordManualAction`), for a
   * `(taskId, watchedStage)` pair. Read by the task-detail "explain current
   * action" control via `ProjectEngine.explainOverseerTask`.
   */
  getLastAction(taskId: string, stage: string): string | undefined {
    return this.lastActions.get(this.attemptKey(taskId, stage))?.action;
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-17:00:
   * FN-7517: records a manual operator action (e.g. "manual_nudge" from the
   * task-detail nudge button, "manual_stop" from the stop-oversight button)
   * against a `(taskId, watchedStage)` pair so `getLastAction`/`explain`
   * reflects operator-driven actions, not only autonomous bounded-recovery
   * dispatches. Never mutates the attempt-budget registry — manual actions
   * are guidance-only and do not consume/gate the autonomous recovery
   * attempt budget.
   */
  recordManualAction(taskId: string, stage: string, action: string, now: () => number = Date.now): void {
    this.lastActions.set(this.attemptKey(taskId, stage), { action, at: now() });
  }
}
