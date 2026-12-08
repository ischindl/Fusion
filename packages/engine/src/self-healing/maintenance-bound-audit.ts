/*
FNXC:MaintenanceBoundAudit 2026-12-08-18:25 (RUFU-1247 Step 1):
RUFU-1298 shipped the enforcement half (per-step wall bound, per-batch budget, rotation) with the
visibility half (watchdog log line, `notReached=`/`withheld=` batch fragment) — but every refusal was
LOG-ONLY. The card's delivery contract is "a log line AND a durable record saying which pass and for how
long", because the journal is not a queryable surface: an operator cannot ask "how often did the budget
withhold step N across projects this week" of `journalctl`, and a log rotation erases the evidence that
a sweep the repair queue depends on never ran. This family makes each refusal of waiting countable:

- `maintenance:step-deadline-exceeded` — one row per step that hit its wall bound and was handed back
  (the orphan keeps running; the row names the bound it exceeded, never the step's work).
- `maintenance:batch-budget-exceeded` — one row per batch that ended on its budget cut with
  `notReached > 0`, so "recovery never reached step N for this project" is a row, not an inference
  from a missing completion line (RUFU-1223's promise, one surface further).

Metadata is ids/counts/fixed enums only (`phase`, `step`, `boundMs`, `budgetMs`, `notReached`,
`projectId`, withheld step names capped at six). Step names are closed-vocabulary identifiers declared
by the step lists, never prose; refusal sentences, error text, and project paths never enter a row.
Emission is the FN-9175 bounded seam: an absent, throwing, hanging, or late-settling sink cannot
alter, delay, or fail the batch that overran.

CATALOGUE DECISION: both events stay OUTSIDE `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS` — a maintenance
bound refusal is not a delivery-pipeline step, and `run-audit-catalogue.test.ts` locks the curated
table against `docs/run-audit.md` table rows only. Documented as prose in `docs/run-audit.md` →
"Maintenance bound refusals", the placement `runtime:heap-ceiling` and the `sweep:*` family use.
Dedupe is by cadence, not by window: one overrun emits at most one row per step per maintenance
cycle (the deferral guard prevents a second copy while the orphan runs), so a sustained stall costs
one row per cycle — the same bound the batch line already carries.
*/
import { emitBoundedRunAudit, type RunAuditSinkHost } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";

/** A step hit its wall bound and was handed back; the orphan keeps running detached. */
export const MAINTENANCE_STEP_DEADLINE_EXCEEDED_EVENT = "maintenance:step-deadline-exceeded";

/** A batch ended on its budget cut with steps reported `notReached`. */
export const MAINTENANCE_BATCH_BUDGET_EXCEEDED_EVENT = "maintenance:batch-budget-exceeded";

/**
 * The closed phase vocabulary. `runMaintenanceStepList` is called with the literal labels
 * "batch 1" / "batch 2"; startup recovery routes through the same emitters with "startup".
 * Normalized here so the row's `phase` is one fixed enum, never a caller's free string.
 */
export type MaintenancePhase = "batch-1" | "batch-2" | "startup";

export function normalizeMaintenancePhase(batchLabel: string): MaintenancePhase {
  if (batchLabel === "batch 1") return "batch-1";
  if (batchLabel === "batch 2") return "batch-2";
  return "startup";
}

export interface MaintenanceStepDeadlineExceededReport {
  store: RunAuditSinkHost;
  phase: MaintenancePhase;
  /** Closed-vocabulary step identifier from the step list, never prose. */
  step: string;
  boundMs: number;
  /** Resolved project id, or the literal `"unscoped"` sentinel when the store cannot answer. */
  projectId: string;
}

export interface MaintenanceBatchBudgetExceededReport {
  store: RunAuditSinkHost;
  phase: MaintenancePhase;
  /** Steps the budget cut withheld from this pass. */
  notReached: number;
  totalSteps: number;
  budgetMs: number;
  /** Withheld step names, capped at six so the row stays bounded at any batch size. */
  withheldStepNames: string[];
  projectId: string;
}

export async function emitMaintenanceStepDeadlineExceeded(
  report: MaintenanceStepDeadlineExceededReport,
): Promise<void> {
  await emitBoundedRunAudit(report.store, {
    agentId: "self-healing",
    runId: generateSyntheticRunId("maintenance-step-deadline", report.phase),
    domain: "database",
    mutationType: MAINTENANCE_STEP_DEADLINE_EXCEEDED_EVENT,
    // RUFU-430's lesson: `run_audit_events.target` is NOT NULL. The step name is the target;
    // no card is attributable to a maintenance bound.
    target: report.step,
    metadata: {
      phase: report.phase,
      step: report.step,
      boundMs: report.boundMs,
      projectId: report.projectId,
      outcome: "handed-back",
    },
  });
}

export async function emitMaintenanceBatchBudgetExceeded(
  report: MaintenanceBatchBudgetExceededReport,
): Promise<void> {
  await emitBoundedRunAudit(report.store, {
    agentId: "self-healing",
    runId: generateSyntheticRunId("maintenance-batch-budget", report.phase),
    domain: "database",
    mutationType: MAINTENANCE_BATCH_BUDGET_EXCEEDED_EVENT,
    target: `maintenance-${report.phase}`,
    metadata: {
      phase: report.phase,
      notReached: report.notReached,
      totalSteps: report.totalSteps,
      budgetMs: report.budgetMs,
      withheldStepNames: report.withheldStepNames.slice(0, 6),
      projectId: report.projectId,
      outcome: "budget-cut",
    },
  });
}
