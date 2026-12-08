/*
FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
The audited, forward-only, pause-respecting intake TTL sweep, as one exported runner plus pure
classification pieces the unit tests drive directly.

The operator's problem (measured 2026-11-23): ~111 of 137 open cards had never executed and sat in
the intake lanes indefinitely, with no automated owner. `intakeTtlDays` (project setting, default
30, 0 disables) names the age after which a NEVER-EXECUTED intake card is retired through the
existing soft-delete path.

Contracts this module owns and nothing else may re-derive:

- EVIDENCE, not history: "never executed" means no execution EVIDENCE on the row — `firstExecutionAt`,
  `sessionFile`, `branch`, `worktree`, `prInfo(s)`, a nonzero `currentStep`, or any
  `workflowStepResults` row. The `steps` field is NOT evidence: the operator's own witness (RUFU-215)
  sat in todo 74 days with 8 steps pending, and pending steps are a planning artifact, not work.
- FORWARD-ONLY: retirement is `deleteTask` (soft delete) and nothing else. No restore path, no
  `deletedAt` clear, no lane move, no column write before the delete. An operator recovers a card by
  undeleting it from the store, never through this sweep.
- Pause-respecting: `userPaused`/`paused` cards are held; a card with a non-null `status` (failed,
  parked, completed) has a different owner and is held; a live session holds the card.
- Typed refusals are DEFERRED, never matched by prose: `TaskHasDependentsError` /
  `TaskHasLineageChildrenError` prove the card still participates in the graph; the card is left
  untouched and re-examined on a later pass.
- Exactly one `task:intake-ttl-retired` audit row per retirement, emitted BEFORE the mailbox notice;
  exactly one `sendMessageOnce` notice per card (the idempotency key is the card id, so a retired
  card never announces again — retirement is permanent, so no cooldown bucket is needed).
- The generic engine-delete notice does NOT fire for this sweep (the operator's standing decision in
  `task-delete-notice.ts` keeps engine deletes silent); this module authors its own notice.
- Per-pass retirement cap + one summary line: the first enabled pass sees the whole backlog, so the
  cap bounds one pass's writes without starving the sweep.
*/
import {
  DASHBOARD_USER_ID,
  TaskHasDependentsError,
  TaskHasLineageChildrenError,
  resolveProjectColumnsForRoles,
  type TaskStore,
} from "@fusion/core";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { schedulerLog } from "../logger.js";

export const INTAKE_TTL_SWEEP_NAME = "reconcile-stale-intake-cards";

/** Bounds one pass's retirement writes; the backlog drains across passes, one summary line per pass. */
export const INTAKE_TTL_RETIREMENT_CAP_PER_PASS = 50;

const PAGE_SIZE = 500;

/* ── Setting resolution ─────────────────────────────────────────────────────── */

/**
 * The configured TTL in days, or `undefined` when the sweep is off (unset, 0, negative, fractional
 * or non-numeric values all disable — never coerced to a stricter policy).
 */
export function resolveIntakeTtlDays(settings: unknown): number | undefined {
  const raw = (settings as Record<string, unknown> | undefined | null)?.intakeTtlDays;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
    return undefined;
  }
  return raw;
}

/* ── Pure classification ────────────────────────────────────────────────────── */

export type IntakeTtlHoldReason =
  | "young"
  | "not-intake-lane"
  | "execution-evidence"
  | "paused"
  | "status-set"
  | "external-block"
  | "workspace-state"
  | "row-touched-this-pass"
  | "session-live"
  | "cap-reached"
  | "delete-refused-dependents"
  | "delete-refused-lineage"
  | "delete-failed";

export interface IntakeTtlCandidateInput {
  column: string;
  createdAt: string;
  updatedAt?: string;
  userPaused?: boolean;
  paused?: boolean;
  status?: string | null;
  /**
   * The RUFU-648 fence field. A card carrying ANY fence is held: the mirrors (`paused`, `status`)
   * can be half-cleared by other lanes while the fence survives, and a fence is a standing human or
   * engine disposition this sweep must never re-admit to retirement.
   */
  externalBlock?: { origin?: string; code?: string; message?: string } | null;
  /**
   * A workspace card with ANY recorded sub-repo state is mid-land territory: the spec's "never
   * retire a card that is mid-land" guard. Only a card with zero entries can be plain intake.
   */
  workspaceWorktrees?: Record<string, unknown> | null;
  firstExecutionAt?: string;
  sessionFile?: string;
  branch?: string;
  worktree?: string;
  prInfo?: unknown;
  prInfos?: unknown[];
  currentStep?: number;
  workflowStepResults?: unknown[];
}

/** The execution-evidence kinds present on a row, in a fixed order for testability. */
export function intakeExecutionEvidenceKinds(task: IntakeTtlCandidateInput): string[] {
  const kinds: string[] = [];
  if (task.firstExecutionAt) kinds.push("firstExecutionAt");
  if (task.sessionFile) kinds.push("sessionFile");
  if (task.branch) kinds.push("branch");
  if (task.worktree) kinds.push("worktree");
  if (task.prInfo || (Array.isArray(task.prInfos) && task.prInfos.length > 0)) kinds.push("prInfo");
  if (typeof task.currentStep === "number" && task.currentStep > 0) kinds.push("currentStep");
  if (Array.isArray(task.workflowStepResults) && task.workflowStepResults.length > 0) kinds.push("workflowStepResults");
  return kinds;
}

/**
 * Classify one intake-lane row for retirement. `isLive` is the caller's session-liveness probe, so
 * the classifier stays pure and unit-testable.
 */
export function classifyIntakeTtlRetirement(
  task: IntakeTtlCandidateInput,
  opts: { ttlDays: number; intakeColumns: ReadonlySet<string>; nowMs: number; cycleStartMs: number; isLive: (taskId: string) => boolean; taskId: string },
): { retire: true } | { retire: false; reason: IntakeTtlHoldReason } {
  if (!opts.intakeColumns.has(task.column)) return { retire: false, reason: "not-intake-lane" };
  if (task.userPaused === true || task.paused === true) return { retire: false, reason: "paused" };
  if (task.status) return { retire: false, reason: "status-set" };
  /* The fence field is the source of truth (RUFU-648): a standing external block or operator-closure
  disposition is held even when the pause/status mirrors were cleared elsewhere. */
  if (task.externalBlock) return { retire: false, reason: "external-block" };
  /* Mid-land: any recorded workspace state means the card participates in a multi-repo land. */
  if (task.workspaceWorktrees && Object.keys(task.workspaceWorktrees).length > 0) {
    return { retire: false, reason: "workspace-state" };
  }
  if (intakeExecutionEvidenceKinds(task).length > 0) return { retire: false, reason: "execution-evidence" };
  if (opts.isLive(opts.taskId)) return { retire: false, reason: "session-live" };
  /*
  A row written during this pass is re-read next pass: the same race rule the surfacing runner
  applies (`surfacing-sweeps.ts`), because this sweep's own discovery deletes bump `updatedAt`.
  */
  if (task.updatedAt && Date.parse(task.updatedAt) >= opts.cycleStartMs) {
    return { retire: false, reason: "row-touched-this-pass" };
  }
  const createdAtMs = Date.parse(task.createdAt);
  if (!Number.isFinite(createdAtMs)) return { retire: false, reason: "young" };
  if (opts.nowMs - createdAtMs < opts.ttlDays * 86_400_000) return { retire: false, reason: "young" };
  return { retire: true };
}

/* ── The sweep runner ───────────────────────────────────────────────────────── */

export interface IntakeTtlSweepSummary {
  ttlDays: number | undefined;
  scanned: number;
  retired: number;
  deferred: number;
  capReached: number;
  outcomes: Record<string, number>;
}

export interface IntakeTtlSweepDeps {
  store: Pick<TaskStore, "getSettings" | "listTasks" | "getTask" | "deleteTask" | "recordRunAuditEvent">;
  /** The mailbox seam; absent means notices are skipped (the retirements still stand). */
  messageStore?: {
    sendMessageOnce(input: {
      fromId: string;
      fromType: "system";
      toId: string;
      toType: "user";
      type: "system";
      content: string;
      metadata?: Record<string, unknown>;
    }, idempotencyKey: string): Promise<{ inserted: boolean }>;
  } | null;
  /** Canonical liveness probe (session registry + executing lock + engine task-active). */
  isTaskLive: (taskId: string) => boolean;
  now?: () => number;
}

export async function runIntakeTtlRetirementSweep(deps: IntakeTtlSweepDeps): Promise<IntakeTtlSweepSummary> {
  const summary: IntakeTtlSweepSummary = {
    ttlDays: undefined,
    scanned: 0,
    retired: 0,
    deferred: 0,
    capReached: 0,
    outcomes: {},
  };
  const nowMs = (deps.now ?? Date.now)();
  /* The pass-start anchor for the "row touched during this pass" race rule. */
  const cycleStartMs = nowMs;

  const settings = await deps.store.getSettings().catch(() => undefined);
  /*
  FNXC:IntakeHygiene 2026-12-07-21:47 (RUFU-313):
  Project/engine pause skips the sweep at the runner itself, not only at the registration site:
  batch 1 does NOT wrap its steps in a pause gate (each destructive step gates itself, e.g.
  `maintenancePaused || ... ? Promise.resolve(0) : ...`), so a registration without its own gate
  would retire cards on a paused board. One authority here covers the startup registration (which
  runStartupRecovery gates externally) and the maintenance twin alike, and the test drives it
  directly instead of assuming the wrapper covers it.
  */
  if (settings && (settings.globalPause === true || settings.enginePaused === true)) {
    schedulerLog.debug(`${INTAKE_TTL_SWEEP_NAME}: skipped - project pause is active`);
    return summary;
  }
  const ttlDays = resolveIntakeTtlDays(settings);
  summary.ttlDays = ttlDays;
  if (ttlDays === undefined) return summary;

  /*
  The lane set comes from the role vocabulary, never a hard-coded lane list: on a renamed or custom
  board a literal would match nothing (the population never retires) or the wrong lane. An unreadable
  vocabulary yields an empty set, which holds every candidate — the same fail-closed decision the
  terminal-branch-conflict sweep makes.
  */
  const intakeColumns = new Set<string>(
    [...await resolveProjectColumnsForRoles(deps.store as TaskStore, ["intake", "hold"])],
  );
  if (intakeColumns.size === 0) {
    schedulerLog.debug(`${INTAKE_TTL_SWEEP_NAME}: no intake/hold column resolved - holding every candidate`);
    return summary;
  }

  /*
  DISCOVERY AND MUTATION ARE SEPARATE PHASES. `deleteTask` bumps the board while the page loop reads
  it, so a delete mid-paging would shift the window; phase 1 collects ids only, and every candidate is
  re-read and re-classified from the LIVE row before it is touched.
  */
  const candidateIds: string[] = [];
  const seen = new Set<string>();
  for (const column of intakeColumns) {
    let offset = 0;
    for (;;) {
      const page = await deps.store.listTasks({
        column,
        slim: true,
        includeArchived: false,
        excludeLog: true,
        limit: PAGE_SIZE,
        offset,
      });
      for (const task of page) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        summary.scanned += 1;
        /* Cheap page-level pre-filter; the live-row classification below is the authority. */
        if (task.paused === true || task.userPaused === true) continue;
        candidateIds.push(task.id);
      }
      if (page.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }
  }
  if (candidateIds.length === 0) return summary;

  for (const candidateId of candidateIds) {
    if (summary.retired >= INTAKE_TTL_RETIREMENT_CAP_PER_PASS) {
      summary.capReached += 1;
      continue;
    }
    const fresh = await deps.store.getTask(candidateId).catch(() => null);
    if (!fresh) continue;
    const verdict = classifyIntakeTtlRetirement(fresh, {
      ttlDays,
      intakeColumns,
      nowMs,
      cycleStartMs,
      isLive: deps.isTaskLive,
      taskId: fresh.id,
    });
    if (!verdict.retire) {
      summary.outcomes[verdict.reason] = (summary.outcomes[verdict.reason] ?? 0) + 1;
      continue;
    }

    try {
      await deps.store.deleteTask(fresh.id, {
        auditContext: {
          agentId: "self-healing",
          runId: `self-healing:${INTAKE_TTL_SWEEP_NAME}`,
          callerKind: "engine",
        },
      });
    } catch (error) {
      /*
      Typed refusals prove the card still participates in the graph (dependents, lineage children).
      Defer: leave the card untouched, count it, and let a later pass re-examine it once the graph
      edge changes. An unexpected error is also deferred, never retried inside this pass.
      */
      if (error instanceof TaskHasDependentsError || error instanceof TaskHasLineageChildrenError) {
        summary.outcomes[error instanceof TaskHasDependentsError ? "delete-refused-dependents" : "delete-refused-lineage"] =
          (summary.outcomes[error instanceof TaskHasDependentsError ? "delete-refused-dependents" : "delete-refused-lineage"] ?? 0) + 1;
        summary.deferred += 1;
      } else {
        summary.outcomes["delete-failed"] = (summary.outcomes["delete-failed"] ?? 0) + 1;
        summary.deferred += 1;
        schedulerLog.warn(`${INTAKE_TTL_SWEEP_NAME}: delete failed for ${fresh.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }

    summary.retired += 1;
    summary.outcomes.retired = (summary.outcomes.retired ?? 0) + 1;
    const ageDays = Math.floor((nowMs - Date.parse(fresh.createdAt)) / 86_400_000);

    /*
    Exactly one audit row per retirement, BEFORE the notice. Metadata is the spec's closed set:
    taskId, ageDays, ttlDays, sourceType, and the fixed outcome. Never a title, description, or path.
    The outcome is fixed "retired" because the row is emitted before the notice attempt (the plan's
    settled decision): a mailbox outage suppresses the notice, never the retirement or its row.
    */
    try {
      void emitBoundedRunAudit(deps.store, {
        taskId: fresh.id,
        agentId: "self-healing",
        runId: `self-healing:${INTAKE_TTL_SWEEP_NAME}`,
        domain: "database",
        mutationType: "task:intake-ttl-retired",
        target: fresh.id,
        metadata: {
          taskId: fresh.id,
          ageDays,
          ttlDays,
          sourceType: fresh.source?.sourceType ?? "unknown",
          outcome: "retired",
        },
      });
    } catch {
      // Bounded telemetry is best-effort; the retirement already landed.
    }

    /*
    One mailbox notice per card, keyed on the card id with no cooldown bucket: retirement is
    permanent, so a retired card is never a candidate again and cannot re-announce. A mailbox outage
    leaves the retirement and its audit row standing.
    */
    if (deps.messageStore?.sendMessageOnce) {
      try {
        await deps.messageStore.sendMessageOnce(
          {
            fromId: "system",
            fromType: "system",
            toId: DASHBOARD_USER_ID,
            toType: "user",
            type: "system",
            content:
              `${fresh.id} was never executed and sat in the intake lanes for ${ageDays} days; `
              + `the intake TTL sweep retired it (soft delete, callerKind "engine"). `
              + `Restore it from the store if it is still needed. Setting: intakeTtlDays=${ttlDays}.`,
            metadata: {
              kind: "intake-ttl-retired",
              taskId: fresh.id,
              ageDays,
              ttlDays,
            },
          },
          `system:intake-ttl-retired:${fresh.id}`,
        );
      } catch {
        schedulerLog.debug(`${INTAKE_TTL_SWEEP_NAME}: mailbox notice failed for ${fresh.id}; the retirement stands`);
      }
    }
  }

  if (summary.retired > 0 || summary.deferred > 0) {
    schedulerLog.log(
      `${INTAKE_TTL_SWEEP_NAME}: scanned=${summary.scanned} retired=${summary.retired} deferred=${summary.deferred} capReached=${summary.capReached} ttlDays=${ttlDays}`,
    );
  }
  return summary;
}