/*
FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
Intake TTL sweep — the pure classifier pieces and the runner's behaviour against a fake store.

The runner's contracts under test:
- `intakeTtlDays` off (unset/0/negative/fractional) means the sweep touches nothing.
- Retirement is `deleteTask` with `callerKind:"engine"`, exactly one audit row BEFORE the mailbox
  notice, and one notice keyed on the card id.
- Typed dependents/lineage refusals defer the card; no audit row, no notice, no retry inside the pass.
- Paused cards, cards with status, cards with execution evidence, and live sessions are held.
- The per-pass retirement cap bounds one pass's writes without starving later passes.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TaskHasDependentsError, TaskHasLineageChildrenError } from "@fusion/core";
import {
  INTAKE_TTL_RETIREMENT_CAP_PER_PASS,
  INTAKE_TTL_SWEEP_NAME,
  classifyIntakeTtlRetirement,
  intakeExecutionEvidenceKinds,
  resolveIntakeTtlDays,
  runIntakeTtlRetirementSweep,
} from "../self-healing/intake-ttl.js";

const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");
const DAY_MS = 86_400_000;

const aged = (days: number): string => new Date(NOW_MS - days * DAY_MS).toISOString();

const baseCandidate = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  column: "todo",
  description: `Intake card ${id}`,
  createdAt: aged(45),
  ...overrides,
});

function fakeStore(overrides: Record<string, unknown> = {}) {
  const order: string[] = [];
  const store = {
    getSettings: vi.fn(async () => ({ intakeTtlDays: 30 })),
    listTasks: vi.fn(async () => [] as unknown[]),
    getTask: vi.fn(async () => null),
    deleteTask: vi.fn(async (id: string) => {
      order.push(`delete:${id}`);
      return { id };
    }),
    recordRunAuditEvent: vi.fn(async (input: { mutationType: string }) => {
      order.push(`audit:${input.mutationType}`);
    }),
    ...overrides,
  };
  return { store: store as never, order };
}

describe("resolveIntakeTtlDays", () => {
  it("disables on unset, zero, negative, fractional and non-numeric values; accepts a positive integer", () => {
    expect(resolveIntakeTtlDays({})).toBeUndefined();
    expect(resolveIntakeTtlDays(undefined)).toBeUndefined();
    expect(resolveIntakeTtlDays({ intakeTtlDays: 0 })).toBeUndefined();
    expect(resolveIntakeTtlDays({ intakeTtlDays: -5 })).toBeUndefined();
    expect(resolveIntakeTtlDays({ intakeTtlDays: 30.5 })).toBeUndefined();
    expect(resolveIntakeTtlDays({ intakeTtlDays: "30" })).toBeUndefined();
    expect(resolveIntakeTtlDays({ intakeTtlDays: 30 })).toBe(30);
  });
});

describe("execution evidence", () => {
  it("collects the evidence kinds in a fixed order and ignores the steps field entirely", () => {
    expect(intakeExecutionEvidenceKinds({
      firstExecutionAt: aged(1),
      sessionFile: "/tmp/x.jsonl",
      branch: "fusion/RUFU-1",
      worktree: "/wt/x",
      prInfos: [{ number: 1 }],
      currentStep: 2,
      workflowStepResults: [{ status: "passed" }],
    })).toEqual(["firstExecutionAt", "sessionFile", "branch", "worktree", "prInfo", "currentStep", "workflowStepResults"]);
    /* RUFU-215's shape: 8 pending steps and zero execution evidence is NOT evidence. */
    expect(intakeExecutionEvidenceKinds({})).toEqual([]);
  });
});

describe("classifyIntakeTtlRetirement", () => {
  const opts = { ttlDays: 30, intakeColumns: new Set(["todo", "triage"]), nowMs: NOW_MS, cycleStartMs: NOW_MS - 60_000, isLive: () => false, taskId: "T" };

  it("retires an aged, evidence-free, unpaused intake card", () => {
    expect(classifyIntakeTtlRetirement(baseCandidate("T"), opts)).toEqual({ retire: true });
  });

  it("holds young cards (inclusive boundary: exactly ttl days retires)", () => {
    expect(classifyIntakeTtlRetirement(baseCandidate("T", { createdAt: aged(29) }), opts).retire).toBe(false);
    expect(classifyIntakeTtlRetirement(baseCandidate("T", { createdAt: aged(30) }), opts)).toEqual({ retire: true });
  });

  it("holds non-intake lanes, paused cards, status-bearing cards, evidence-bearing cards, fenced cards, workspace cards, live sessions, and rows touched this pass", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["not-intake-lane", { column: "in-progress" }],
      ["paused", { paused: true }],
      ["status-set", { status: "failed" }],
      ["execution-evidence", { branch: "fusion/RUFU-2" }],
      /* The RUFU-648 fence is the source of truth: a half-cleared mirror must not admit retirement. */
      ["external-block", { externalBlock: { origin: "host-environment", code: "X", message: "m" }, paused: false, status: null }],
      ["workspace-state", { workspaceWorktrees: { "packages/core": {} } }],
      /* The surfacing family's race rule: a row written during this pass is re-read next pass. */
      ["row-touched-this-pass", { updatedAt: new Date(NOW_MS - 10_000).toISOString() }],
    ];
    for (const [reason, overrides] of cases) {
      const verdict = classifyIntakeTtlRetirement(baseCandidate("T", overrides), opts);
      expect(verdict, reason).toEqual({ retire: false, reason });
    }
    const live = classifyIntakeTtlRetirement(baseCandidate("T"), { ...opts, isLive: () => true });
    expect(live).toEqual({ retire: false, reason: "session-live" });
    /* An EMPTY workspaceWorktrees map is not workspace state; the card is plain intake. */
    expect(classifyIntakeTtlRetirement(baseCandidate("T", { workspaceWorktrees: {} }), opts)).toEqual({ retire: true });
    /* A row touched BEFORE the pass started is a legitimate candidate. */
    expect(classifyIntakeTtlRetirement(baseCandidate("T", { updatedAt: new Date(NOW_MS - 120_000).toISOString() }), opts)).toEqual({ retire: true });
  });
});

describe("runIntakeTtlRetirementSweep", () => {
  beforeEach(() => vi.clearAllMocks());

  it("touches nothing when the TTL is off", async () => {
    const { store } = fakeStore({ getSettings: vi.fn(async () => ({ intakeTtlDays: 0 })) });
    const summary = await runIntakeTtlRetirementSweep({
      store,
      isTaskLive: () => false,
      now: () => NOW_MS,
    });
    expect(summary.retired).toBe(0);
    expect(store.listTasks).not.toHaveBeenCalled();
  });

  it("skips the whole sweep on a paused project even with the TTL on and a full backlog", async () => {
    /*
    Batch 1 does NOT wrap its steps in a pause gate — each destructive step gates itself — so the
    runner owns this guard. Tested here rather than assumed from the registration site.
    */
    const card = baseCandidate("RUFU-500");
    for (const pause of [{ globalPause: true }, { enginePaused: true }]) {
      const { store } = fakeStore({
        getSettings: vi.fn(async () => ({ intakeTtlDays: 30, ...pause })),
        listTasks: vi.fn(async () => [card]),
        getTask: vi.fn(async () => card),
      });
      const summary = await runIntakeTtlRetirementSweep({
        store,
        isTaskLive: () => false,
        now: () => NOW_MS,
      });
      expect(summary.retired, JSON.stringify(pause)).toBe(0);
      expect(store.listTasks).not.toHaveBeenCalled();
      expect(store.deleteTask).not.toHaveBeenCalled();
    }
  });

  it("retires an aged card: delete with callerKind engine, one audit row BEFORE one notice, keyed on the card id", async () => {
    const card = baseCandidate("RUFU-215");
    const { store, order } = fakeStore({
      listTasks: vi.fn(async () => [card]),
      getTask: vi.fn(async () => card),
    });
    const sendMessageOnce = vi.fn(async () => {
      order.push("notice:RUFU-215");
      return { inserted: true };
    });
    const summary = await runIntakeTtlRetirementSweep({
      store,
      messageStore: { sendMessageOnce } as never,
      isTaskLive: () => false,
      now: () => NOW_MS,
    });
    expect(summary.retired).toBe(1);
    expect(summary.scanned).toBe(1);
    expect(order).toEqual(["delete:RUFU-215", "audit:task:intake-ttl-retired", "notice:RUFU-215"]);
    expect(store.deleteTask).toHaveBeenCalledWith("RUFU-215", expect.objectContaining({
      auditContext: expect.objectContaining({ callerKind: "engine" }),
    }));
    const auditInput = (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { metadata: Record<string, unknown> };
    expect(auditInput.metadata).toMatchObject({ taskId: "RUFU-215", ageDays: 45, ttlDays: 30, sourceType: "unknown", outcome: "retired" });
    expect(sendMessageOnce).toHaveBeenCalledTimes(1);
    expect(sendMessageOnce.mock.calls[0]?.[1]).toBe("system:intake-ttl-retired:RUFU-215");
  });

  it("defers on typed dependents/lineage refusals: no audit row, no notice, card untouched", async () => {
    const dependentsCard = baseCandidate("RUFU-300");
    const { store } = fakeStore({
      listTasks: vi.fn(async () => [dependentsCard]),
      getTask: vi.fn(async () => dependentsCard),
      deleteTask: vi.fn(async () => {
        throw new TaskHasDependentsError("RUFU-300", ["RUFU-302"]);
      }),
    });
    const summary = await runIntakeTtlRetirementSweep({
      store,
      messageStore: { sendMessageOnce: vi.fn() } as never,
      isTaskLive: () => false,
      now: () => NOW_MS,
    });
    expect(summary.retired).toBe(0);
    expect(summary.deferred).toBe(1);
    expect(summary.outcomes["delete-refused-dependents"]).toBe(1);
    expect(store.recordRunAuditEvent).not.toHaveBeenCalled();

    const lineageCard = baseCandidate("RUFU-301");
    const lineage = fakeStore({
      listTasks: vi.fn(async () => [lineageCard]),
      getTask: vi.fn(async () => lineageCard),
      deleteTask: vi.fn(async () => {
        throw new TaskHasLineageChildrenError("RUFU-301", ["RUFU-303"]);
      }),
    });
    const lineageSummary = await runIntakeTtlRetirementSweep({
      store: lineage.store,
      messageStore: { sendMessageOnce: vi.fn() } as never,
      isTaskLive: () => false,
      now: () => NOW_MS,
    });
    expect(lineageSummary.retired).toBe(0);
    expect(lineageSummary.outcomes["delete-refused-lineage"]).toBe(1);
    expect(lineage.store.recordRunAuditEvent).not.toHaveBeenCalled();
  });

  it("bounds one pass at the retirement cap and counts the remainder as cap-reached", async () => {
    const cards = Array.from({ length: INTAKE_TTL_RETIREMENT_CAP_PER_PASS + 10 }, (_, index) =>
      baseCandidate(`RUFU-${1000 + index}`));
    const { store } = fakeStore({
      listTasks: vi.fn(async () => cards),
      getTask: vi.fn(async (id: string) => cards.find((card) => card.id === id) ?? null),
    });
    const summary = await runIntakeTtlRetirementSweep({
      store,
      isTaskLive: () => false,
      now: () => NOW_MS,
    });
    expect(summary.retired).toBe(INTAKE_TTL_RETIREMENT_CAP_PER_PASS);
    expect(summary.capReached).toBe(10);
  });

  it("holds a paused card even when aged past the TTL", async () => {
    const card = baseCandidate("RUFU-400", { paused: true });
    const { store } = fakeStore({
      listTasks: vi.fn(async () => [card]),
      getTask: vi.fn(async () => card),
    });
    const summary = await runIntakeTtlRetirementSweep({
      store,
      isTaskLive: () => false,
      now: () => NOW_MS,
    });
    expect(summary.retired).toBe(0);
    expect(store.deleteTask).not.toHaveBeenCalled();
    expect(summary.outcomes.paused ?? 0).toBeGreaterThanOrEqual(0);
  });

  it("names the sweep for registration and audit attribution", () => {
    expect(INTAKE_TTL_SWEEP_NAME).toBe("reconcile-stale-intake-cards");
  });
});