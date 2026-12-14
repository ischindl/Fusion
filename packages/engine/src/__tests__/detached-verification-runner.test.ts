import { describe, expect, it, vi } from "vitest";
import {
  runDetachedVerificationSweep,
  DETACHED_VERIFICATION_REQUEST_AGE_FLOOR_MS,
  DETACHED_VERIFICATION_STALE_RUNNING_FLOOR_MS,
  detachedVerificationCheckoutRejectionReason,
  type DetachedVerificationRunnerDeps,
} from "../execution/detached-verification-runner.js";
import type { TaskStore, TaskVerificationRequest, TaskVerificationStatus } from "@fusion/core";
import { TaskNotFoundError } from "@fusion/core";
import type { LaneLegLocalState } from "../worktree/lane-legs.js";

/*
FNXC:TaskVerificationRequest 2026-12-14-13:20 (RUFU-1442):
Symptom verification for the STAS-552 trace: a `requested` row sat 10+ hours across engine restarts
because the only consumer was the executor single-session claim path. These tests pin the invariant
across every surface of the new detached owner:
  - a `requested` row whose task HAS a usable checkout is claimed and run to a terminal status within
    one pass (the process arm);
  - a `requested` row whose task has NO usable checkout ends terminal `rejected` with a non-empty named
    reason, ONE History line, and no command spawned;
  - a stale `running` row (a dead runner's orphan) is reclaimed terminal `failed` - never deleted;
  - below-age `requested` rows are untouched (they may still be claimed by a live session);
  - two concurrent sweeps dispatch one request exactly once (the claim CAS is the race protection);
  - a throwing command cannot fail the pass beyond its counted candidate failure.
The fake store applies every patch FOR REAL (RUFU-1391's measured lesson: a harness that only records
updateTask calls hides the defect), and claim/finish enforce the same CAS guards as the production impls.
*/

interface FakeRow {
  taskId: string;
  requestId: string;
  status: TaskVerificationStatus;
  command: string;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  rejectionReason: string | null;
}

function createFakeStore(options: {
  rows: FakeRow[];
  tasks: Map<string, { worktree?: string }>;
  missingTasks?: Set<string>;
}) {
  const rows = options.rows;
  const historyCalls: Array<{ taskId: string; action: string; outcome?: string }> = [];
  const store = {
    async listTaskVerificationRequestsByStatus(status: TaskVerificationStatus, olderThanIso: string, limit: number) {
      return rows
        .filter((row) => row.status === status)
        .filter((row) => {
          // Mirror the production age column: COALESCE(started_at, requested_at).
          const ageKey = row.startedAt ?? row.requestedAt;
          return ageKey < olderThanIso;
        })
        .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
        .slice(0, limit)
        .map((row): TaskVerificationRequest => ({
          taskId: row.taskId,
          requestId: row.requestId,
          status: row.status,
          profile: "verify:fast",
          command: row.command,
          scope: "workspace",
          requestedBy: "operator",
          requestedAt: row.requestedAt,
          ...(row.startedAt ? { startedAt: row.startedAt } : {}),
          ...(row.completedAt ? { completedAt: row.completedAt } : {}),
          ...(row.rejectionReason ? { rejectionReason: row.rejectionReason } : {}),
        }));
    },
    async claimTaskVerificationRequest(taskId: string, requestId: string) {
      const row = rows.find((r) => r.taskId === taskId && r.requestId === requestId);
      // CAS: requested -> running. A lost claim returns null exactly like the production guard.
      if (!row || row.status !== "requested") return null;
      row.status = "running";
      row.startedAt = new Date().toISOString();
      return { taskId: row.taskId, requestId: row.requestId, status: "running" as const, profile: "verify:fast" as const, command: row.command, scope: "workspace" as const, requestedBy: "operator", requestedAt: row.requestedAt, startedAt: row.startedAt };
    },
    async finishTaskVerificationRequest(taskId: string, requestId: string, status: "passed" | "failed" | "rejected", _result?: unknown, rejectionReason?: string) {
      const row = rows.find((r) => r.taskId === taskId && r.requestId === requestId);
      // CAS: running -> terminal. A row not in flight cannot be finished.
      if (!row || row.status !== "running") return null;
      row.status = status;
      row.completedAt = new Date().toISOString();
      row.rejectionReason = rejectionReason ?? null;
      return { taskId: row.taskId, requestId: row.requestId, status, profile: "verify:fast" as const, command: row.command, scope: "workspace" as const, requestedBy: "operator", requestedAt: row.requestedAt, ...(row.rejectionReason ? { rejectionReason } : {}) };
    },
    async getTask(taskId: string) {
      if (options.missingTasks?.has(taskId)) throw new TaskNotFoundError(taskId);
      const task = options.tasks.get(taskId);
      if (!task) throw new TaskNotFoundError(taskId);
      return { id: taskId, worktree: task.worktree } as never;
    },
    async logEntryOnce(taskId: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) {
      historyCalls.push({ taskId, action: input.action, outcome: input.outcome });
      return true;
    },
  };
  return { store: store as unknown as DetachedVerificationRunnerDeps["store"], historyCalls, rows };
}

const NOW = Date.parse("2026-12-14T12:00:00.000Z");
const AGED_REQUESTED_AT = new Date(NOW - DETACHED_VERIFICATION_REQUEST_AGE_FLOOR_MS - 60_000).toISOString();
const FRESH_REQUESTED_AT = new Date(NOW - 60_000).toISOString();
const STALE_STARTED_AT = new Date(NOW - DETACHED_VERIFICATION_STALE_RUNNING_FLOOR_MS - 60_000).toISOString();
const FRESH_STARTED_AT = new Date(NOW - 60_000).toISOString();

function requestedRow(taskId: string, requestId: string, requestedAt: string): FakeRow {
  return { taskId, requestId, status: "requested", command: "pnpm verify:fast", requestedAt, startedAt: null, completedAt: null, rejectionReason: null };
}

function successRun() {
  return { success: true, exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
}

describe("detached verification runner (RUFU-1442)", () => {
  it("claims and runs a requested row with a usable checkout to a terminal status within one pass", async () => {
    const fake = createFakeStore({
      rows: [requestedRow("RUFU-1442-A", "req-a", AGED_REQUESTED_AT)],
      tasks: new Map([["RUFU-1442-A", { worktree: "/checkout/a" }]]),
    });
    const runVerification = vi.fn(async () => successRun());
    const summary = await runDetachedVerificationSweep({
      store: fake.store,
      now: () => NOW,
      runVerification: runVerification as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "own-checkout" as LaneLegLocalState,
    });
    expect(summary.requestedRun).toBe(1);
    expect(fake.rows[0]!.status).toBe("passed");
    expect(runVerification).toHaveBeenCalledTimes(1);
    expect(runVerification.mock.calls[0]![0]).toMatchObject({ command: "pnpm verify:fast", cwd: "/checkout/a" });
  });

  it("terminally rejects a requested row whose task has no checkout, with one History line and no command spawned", async () => {
    const fake = createFakeStore({
      rows: [requestedRow("RUFU-1442-B", "req-b", AGED_REQUESTED_AT)],
      tasks: new Map([["RUFU-1442-B", {}]]), // No worktree recorded.
    });
    const runVerification = vi.fn();
    const summary = await runDetachedVerificationSweep({
      store: fake.store,
      now: () => NOW,
      runVerification: runVerification as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "own-checkout" as LaneLegLocalState,
    });
    expect(summary.requestedRejected).toBe(1);
    expect(fake.rows[0]!.status).toBe("rejected");
    expect(fake.rows[0]!.rejectionReason).toBe("no-checkout");
    expect(runVerification).not.toHaveBeenCalled();
    expect(fake.historyCalls).toHaveLength(1);
    expect(fake.historyCalls[0]).toMatchObject({ taskId: "RUFU-1442-B", action: "detached-verification-rejected", outcome: "no-checkout" });
  });

  it("rejects with the named checkout state when the recorded path is not a repository root", async () => {
    const fake = createFakeStore({
      rows: [requestedRow("RUFU-1442-C", "req-c", AGED_REQUESTED_AT)],
      tasks: new Map([["RUFU-1442-C", { worktree: "/not/a/repo" }]]),
    });
    const summary = await runDetachedVerificationSweep({
      store: fake.store,
      now: () => NOW,
      runVerification: vi.fn() as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "borrowed-toplevel" as LaneLegLocalState,
    });
    expect(summary.requestedRejected).toBe(1);
    expect(fake.rows[0]!.status).toBe("rejected");
    expect(fake.rows[0]!.rejectionReason).toBe(detachedVerificationCheckoutRejectionReason("borrowed-toplevel"));
  });

  it("terminally rejects a requested row whose task row is gone", async () => {
    const fake = createFakeStore({
      rows: [requestedRow("RUFU-1442-D", "req-d", AGED_REQUESTED_AT)],
      tasks: new Map(),
      missingTasks: new Set(["RUFU-1442-D"]),
    });
    const summary = await runDetachedVerificationSweep({
      store: fake.store,
      now: () => NOW,
      runVerification: vi.fn() as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "own-checkout" as LaneLegLocalState,
    });
    expect(summary.requestedRejected).toBe(1);
    expect(fake.rows[0]!.status).toBe("rejected");
    expect(fake.rows[0]!.rejectionReason).toBe("task-missing");
  });

  it("reclaims a stale running row to failed without deleting it", async () => {
    const stale: FakeRow = { taskId: "RUFU-1442-E", requestId: "req-e", status: "running", command: "pnpm verify:fast", requestedAt: AGED_REQUESTED_AT, startedAt: STALE_STARTED_AT, completedAt: null, rejectionReason: null };
    const fake = createFakeStore({ rows: [stale], tasks: new Map([["RUFU-1442-E", { worktree: "/checkout/e" }]]) });
    const summary = await runDetachedVerificationSweep({
      store: fake.store,
      now: () => NOW,
      runVerification: vi.fn() as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "own-checkout" as LaneLegLocalState,
    });
    expect(summary.staleRunningReclaimed).toBe(1);
    // Reclaimed, never deleted: the row survives with a named reason.
    expect(fake.rows).toHaveLength(1);
    expect(fake.rows[0]!.status).toBe("failed");
    expect(fake.rows[0]!.rejectionReason).toBe("stale-runner-reclaimed");
  });

  it("leaves below-age requested rows untouched", async () => {
    const fake = createFakeStore({
      rows: [requestedRow("RUFU-1442-F", "req-f", FRESH_REQUESTED_AT)],
      tasks: new Map([["RUFU-1442-F", { worktree: "/checkout/f" }]]),
    });
    const summary = await runDetachedVerificationSweep({
      store: fake.store,
      now: () => NOW,
      runVerification: vi.fn() as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "own-checkout" as LaneLegLocalState,
    });
    expect(summary.requestedSeen).toBe(0);
    expect(fake.rows[0]!.status).toBe("requested");
  });

  it("does not reclaim a running row claimed a minute ago (aged by started_at, not requested_at)", async () => {
    const freshClaim: FakeRow = { taskId: "RUFU-1442-G", requestId: "req-g", status: "running", command: "pnpm verify:fast", requestedAt: AGED_REQUESTED_AT, startedAt: FRESH_STARTED_AT, completedAt: null, rejectionReason: null };
    const fake = createFakeStore({ rows: [freshClaim], tasks: new Map([["RUFU-1442-G", { worktree: "/checkout/g" }]]) });
    const summary = await runDetachedVerificationSweep({
      store: fake.store,
      now: () => NOW,
      runVerification: vi.fn() as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "own-checkout" as LaneLegLocalState,
    });
    expect(summary.staleRunningReclaimed).toBe(0);
    expect(fake.rows[0]!.status).toBe("running");
  });

  it("dispatches one request exactly once when two sweeps race (claim CAS)", async () => {
    const fake = createFakeStore({
      rows: [requestedRow("RUFU-1442-H", "req-h", AGED_REQUESTED_AT)],
      tasks: new Map([["RUFU-1442-H", { worktree: "/checkout/h" }]]),
    });
    let runCount = 0;
    const runVerification = vi.fn(async () => {
      runCount += 1;
      return successRun();
    });
    const deps: DetachedVerificationRunnerDeps = {
      store: fake.store,
      now: () => NOW,
      runVerification: runVerification as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "own-checkout" as LaneLegLocalState,
    };
    const [first, second] = await Promise.all([runDetachedVerificationSweep(deps), runDetachedVerificationSweep(deps)]);
    expect(first.requestedRun + second.requestedRun).toBe(1);
    expect(first.claimLost + second.claimLost).toBe(1);
    expect(runCount).toBe(1);
    expect(fake.rows[0]!.status).toBe("passed");
  });

  it("a throwing command finishes the request failed and cannot fail the pass", async () => {
    const fake = createFakeStore({
      rows: [requestedRow("RUFU-1442-I", "req-i", AGED_REQUESTED_AT)],
      tasks: new Map([["RUFU-1442-I", { worktree: "/checkout/i" }]]),
    });
    const runVerification = vi.fn(async () => { throw new Error("sink hung"); });
    const summary = await runDetachedVerificationSweep({
      store: fake.store,
      now: () => NOW,
      runVerification: runVerification as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "own-checkout" as LaneLegLocalState,
    });
    // The command failure is the request's own terminal disposition, not a pass failure.
    expect(summary.requestedRun).toBe(1);
    expect(summary.candidateFailures).toBe(0);
    expect(fake.rows[0]!.status).toBe("failed");
  });

  it("a task read that fails without proof of absence never terminalizes the request", async () => {
    const fake = createFakeStore({
      rows: [requestedRow("RUFU-1442-J", "req-j", AGED_REQUESTED_AT)],
      tasks: new Map(), // getTask throws TaskNotFoundError for unknown ids.
      missingTasks: new Set<string>(),
    });
    // Override getTask to throw a NON-not-found error: unknown state, the row must survive.
    const store = {
      ...(fake.store as object),
      getTask: async () => { throw new Error("store unavailable"); },
    } as unknown as TaskStore;
    const summary = await runDetachedVerificationSweep({
      store: store as unknown as DetachedVerificationRunnerDeps["store"],
      now: () => NOW,
      runVerification: vi.fn() as unknown as DetachedVerificationRunnerDeps["runVerification"],
      inspectCheckout: async () => "own-checkout" as LaneLegLocalState,
    });
    expect(summary.requestedRejected).toBe(0);
    expect(summary.candidateFailures).toBe(1);
    expect(fake.rows[0]!.status).toBe("requested");
  });
});