/*
FNXC:ReviewLaneDispatch 2026-11-30-01:50 (stranded-reap-noaction):
`reconcileStrandedReviewerRuns` reported itself ONLY by writing a per-candidate row, so a pass with nothing
to examine left no trace anywhere. Measured on production 2026-11-30: after the 01:10Z engine restart the
event produced ZERO rows while six reviewer attempt rows sat `status='running'` with `started_at` between
01:03 and 01:29 — older than the 30-minute liveness floor `REVIEWER_RUN_LIVENESS_FLOOR_MS` — and no
`agent_task_sessions` row behind them. The engine journal showed the maintenance pass 381 times since
01:10Z and never named this step. So "the sweep never ran" and "the sweep ran and its scan returned
nothing" were indistinguishable from disk, which is exactly the ambiguity every `-no-action` companion
exists to remove (RUFU-273's `task:planning-admission-stalled-no-action`, RUFU-318's
`task:merge-unrun-gate-park-no-action`).

WHAT THIS MODULE CLAIMS AND WHAT IT DOES NOT: it names which arm of the pass ended without examining a
candidate. It changes no reap decision — the floor, the scan limit, the liveness triple, the one-way
completion guard, and every lifecycle behavior stay exactly where they were. The reap predicate is
untouched; only the silence is instrumented.

THE BOUND IS NOT OPTIONAL. Every existing `-no-action` event in this repo is CANDIDATE-gated (a card had to
be examined for the row to exist), so it is naturally quiet on a healthy board. `no-candidates` is the
steady healthy state of this sweep, and it recurs on every maintenance pass (shipped default
`maintenanceIntervalMs` is 15 min; the measured host ran 381 passes in under a day). One row per pass would
be 381 rows/day/project describing nothing that happened — the RUFU-393 flood shape (16 536 rows for one
card) and the RUFU-442 trap restated. So the row is window-bounded with the shared
`WEDGE_RENOTIFY_COOLDOWN_MS` bucket through the same claim helper RUFU-898's `sweep-failure-audit` uses:
at most one row per (outcome, 6 h window), which keeps "the sweep ran and found nothing" answerable
(~4 rows/day) while zero rows still means the sweep did not run. The memo is in-process, so a restart —
the exact event that produced this measurement — clears it and the first pass after boot re-announces.

The per-pass info log lives in the sweep body, NOT here, because the log is the unbounded heartbeat for
`journalctl` and must still print when the audit row was deduped.

CATALOGUE DECISION, measured not guessed: the event stays OUTSIDE
`DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`. `run-audit-catalogue.test.ts` compares that array table-for-table
against `docs/run-audit.md`'s TABLE ROWS only, and a maintenance-pass no-op is not a delivery-pipeline
step — documented as prose under its own heading, the way RUFU-273/RUFU-318/RUFU-898 each registered theirs.
*/
import { WEDGE_RENOTIFY_COOLDOWN_MS } from "@fusion/core";
import { emitBoundedRunAudit, type RunAuditSinkHost } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";
import { claimSweepFailureEpisode } from "./sweep-failure-audit.js";

/** The pass-level companion event. The per-candidate row keeps its own name and shape. */
export const STRANDED_REVIEWER_RUN_NO_ACTION_EVENT = "task:reconcile-stranded-reviewer-runs-no-action";

/** The step name, and the row's `target`: `run_audit_events.target` is NOT NULL and a pass has no card. */
export const STRANDED_REVIEWER_RUN_SWEEP_NAME = "reconcile-stranded-reviewer-runs";

/*
The scan bound the sweep already used, lifted out of the call site only so the pass row can REPORT it.
The value is unchanged (200) — a report that quietly re-chosen the bound would be a second authority.
*/
export const STRANDED_REVIEWER_RUN_SCAN_LIMIT = 200;

/**
 * Why the pass ended with nothing examined. Closed vocabulary, and every arm is reachable:
 * `no-candidates` — the scan completed and produced nothing to act on (either zero rows, or every row was
 * pre-filtered as deleted / userPaused / gone); `global-paused` / `engine-paused` — the pass was withheld
 * before any scan; `scan-failed` — the candidate scan threw, and the pass still returns 0.
 */
export const STRANDED_REVIEWER_RUN_NO_ACTION_OUTCOMES = [
  "no-candidates",
  "global-paused",
  "engine-paused",
  "scan-failed",
] as const;

export type StrandedReviewerRunNoActionOutcome = (typeof STRANDED_REVIEWER_RUN_NO_ACTION_OUTCOMES)[number];

/**
 * The row's whole metadata shape, closed. `scannedCount`/`candidateCount` are `null` on the arms that never
 * reached a scan — honest absence (RUFU-372), never a zero that would read as "the ledger is empty".
 * No error text, no run id, no card title, no path: an error message is unrepresentable here by signature.
 */
export type StrandedReviewerRunNoActionMetadata = {
  scannedCount: number | null;
  candidateCount: number | null;
  floorMs: number;
  limit: number;
  outcome: StrandedReviewerRunNoActionOutcome;
  /** Present whenever the lane is known; an absent key means unscoped, never a guessed id. */
  projectId?: string;
};

export function strandedReviewerRunNoActionMetadata(input: {
  outcome: StrandedReviewerRunNoActionOutcome;
  /** Rows the scan returned; null when the pass never scanned (pause arms, scan-failed). */
  scannedCount: number | null;
  /** Rows that survived the pre-filters; null when the pass never scanned. */
  candidateCount: number | null;
  floorMs: number;
  limit: number;
  projectId?: string | null;
}): StrandedReviewerRunNoActionMetadata {
  return {
    scannedCount: input.scannedCount,
    candidateCount: input.candidateCount,
    floorMs: input.floorMs,
    limit: input.limit,
    outcome: input.outcome,
    // An id, permitted by the family's metadata contract; never a project name, path, or card prose.
    ...(input.projectId ? { projectId: input.projectId } : {}),
  };
}

/*
FNXC:ReviewLaneDispatch 2026-11-30-03:10 (stranded-reap-noaction):
The project is part of the episode identity, because the sweep is PER PROJECT and this host serves 28 of them.
Measured the first hour after this row shipped: the journal printed `scanned=9` and `scanned=2` in different
passes, which are exactly the live-slot populations of two other projects, while RunFusion's own 6 rows were
never reported at all — the first project to state `no-candidates` claimed the (outcome, window) bucket and
silenced every later project for six hours. A bound whose key omits the subject is not a bound on that subject:
it is a global mute that happens to be filed under one project's counts, and it makes the very question this
row exists to answer ("did it look at MY lane?") unanswerable on exactly the multi-project host that needs it.
*/
/** Window-bucketed episode key: project and outcome are both part of the identity, so a changed cause or a
 * different lane is new information rather than a duplicate. */
export function strandedReviewerRunNoActionKey(
  outcome: StrandedReviewerRunNoActionOutcome,
  now: number,
  projectId?: string | null,
): string {
  return `${STRANDED_REVIEWER_RUN_SWEEP_NAME}:no-action:${projectId ?? "unscoped"}:${outcome}`
    + `:${Math.floor(now / WEDGE_RENOTIFY_COOLDOWN_MS)}`;
}

export interface StrandedReviewerRunPassReport {
  store: RunAuditSinkHost;
  /** The manager's in-process memo, held on the instance so the bound survives across passes. */
  memo: Map<string, number>;
  outcome: StrandedReviewerRunNoActionOutcome;
  /** Which lane this pass looked at; the dedupe is per project, see the key's FNXC note. */
  projectId?: string | null;
  scannedCount: number | null;
  candidateCount: number | null;
  floorMs: number;
  limit: number;
  /** Injectable clock so the window boundary is testable without waiting six hours. */
  now?: number;
}

/**
 * Emit one window-bounded pass row through the FN-9175 bounded seam, and report whether this call wrote it.
 * Never throws and never changes the caller's return value: a row that cannot be written must not turn a
 * pass that looked-and-found-nothing into a pass that failed.
 */
export async function reportStrandedReviewerRunPassNoAction(
  report: StrandedReviewerRunPassReport,
): Promise<boolean> {
  const now = report.now ?? Date.now();
  if (!claimSweepFailureEpisode(
    report.memo,
    strandedReviewerRunNoActionKey(report.outcome, now, report.projectId),
    now,
  )) {
    return false;
  }
  await emitBoundedRunAudit(report.store, {
    // A pass row has no card, so it grows no `taskId` at all — an absent key, never a guessed one.
    agentId: "self-healing",
    runId: generateSyntheticRunId("reconcile-stranded-reviewer-runs-no-action", STRANDED_REVIEWER_RUN_SWEEP_NAME),
    domain: "database",
    mutationType: STRANDED_REVIEWER_RUN_NO_ACTION_EVENT,
    target: STRANDED_REVIEWER_RUN_SWEEP_NAME,
    metadata: strandedReviewerRunNoActionMetadata(report),
  });
  return true;
}
