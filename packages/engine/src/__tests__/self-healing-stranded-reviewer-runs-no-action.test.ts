import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
FNXC:ReviewLaneDispatch 2026-11-30-01:50 (stranded-reap-noaction):
The symptom contract is the SILENCE, in both directions. Measured on production 2026-11-30: after the
01:10Z engine restart `task:reconcile-stranded-reviewer-runs` produced zero rows for the whole uptime while
six reviewer attempt rows sat `running` with `started_at` between 01:03 and 01:29 — older than the
30-minute floor — with no `agent_task_sessions` row behind them, and the engine journal recorded the
maintenance pass 381 times without naming this step. So a pass that looked and found nothing was
byte-identical on disk to a pass that never ran.

Assertions therefore pin three things: a pass that examined nothing reports exactly one `-no-action` row
with a closed outcome and the counts the pass actually measured; a pass that examined a candidate reports
NO `-no-action` row (the sibling per-candidate row already names it); and the counts on the arms that never
reached a scan are null, never a zero that would read as "the ledger is empty". Nothing here touches the
reap predicate — `self-healing-stranded-reviewer-runs.test.ts` remains the authority for that.
*/
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  listStrandedLiveReviewerRuns: vi.fn(),
  completeReviewerRunForTask: vi.fn(),
}));

import {
  REVIEWER_RUN_LIVENESS_FLOOR_MS,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  completeReviewerRunForTask,
  listStrandedLiveReviewerRuns,
} from "@fusion/core";

import { SelfHealingManager } from "../self-healing.js";
import {
  STRANDED_REVIEWER_RUN_NO_ACTION_EVENT,
  STRANDED_REVIEWER_RUN_SCAN_LIMIT,
  STRANDED_REVIEWER_RUN_SWEEP_NAME,
  strandedReviewerRunNoActionKey,
} from "../self-healing/stranded-reviewer-run-pass-report.js";

const completeMock = vi.mocked(completeReviewerRunForTask);
const scanMock = vi.mocked(listStrandedLiveReviewerRuns);

const NO_ACTION = "task:reconcile-stranded-reviewer-runs-no-action";

function strandedRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "revrun_RUFU-1_r1_2026-11-30T01:03:00.000Z",
    taskId: "RUFU-1",
    reviewerAgentId: "reviewer-1",
    status: "running",
    reworkRound: 1,
    startedAt: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
    completedAt: null,
    invalidatedAt: null,
    leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  };
}

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: "RUFU-1",
    lineageId: "lineage-1",
    column: "in-review",
    userPaused: false,
    deletedAt: null,
    ...overrides,
  };
}

function storeFor(options: { task?: ReturnType<typeof task> | null; settings?: Record<string, unknown>; projectId?: string | null } = {}) {
  const store: any = Object.assign(new EventEmitter(), {
    // The sweep reads its lane through the same accessor task-lifecycle retention uses. The fake must answer,
    // or the project axis of the dedupe key would be asserted against a lane the pass never saw.
    getAsyncLayer: vi.fn(() => (options.projectId === null ? null : { projectId: options.projectId ?? "proj-test" })),
    getSettings: vi.fn().mockResolvedValue(options.settings ?? { globalPause: false, enginePaused: false }),
    getTask: vi.fn().mockResolvedValue(options.task === undefined ? task() : options.task),
    logEntry: vi.fn().mockResolvedValue(undefined),
    recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
    workflowDefinitionEpoch: vi.fn(() => 0),
  });
  return store;
}

/** Every `-no-action` row this store was handed. */
function noActionRows(store: any): Array<Record<string, any>> {
  return store.recordRunAuditEvent.mock.calls
    .map((call: any[]) => call[0])
    .filter((event: any) => event.mutationType === NO_ACTION);
}

beforeEach(() => {
  scanMock.mockReset();
  completeMock.mockReset();
  completeMock.mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reconcileStrandedReviewerRuns reports the passes that examined nothing", () => {
  it("emits exactly one no-candidates row when the scan returns nothing, with the counts it measured", async () => {
    scanMock.mockResolvedValue([] as never);
    const store = storeFor();

    await expect(new SelfHealingManager(store, { rootDir: "/repo" }).reconcileStrandedReviewerRuns()).resolves.toBe(0);

    const rows = noActionRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agentId: "self-healing",
      domain: "database",
      mutationType: NO_ACTION,
      // A pass has no card, and `run_audit_events.target` is NOT NULL: the step name carries it.
      target: STRANDED_REVIEWER_RUN_SWEEP_NAME,
    });
    expect(rows[0].taskId).toBeUndefined();
    expect(rows[0].metadata).toEqual({
      // A count without a lane is not attributable on the 28-project host this row ships into.
      projectId: "proj-test",
      scannedCount: 0,
      candidateCount: 0,
      floorMs: REVIEWER_RUN_LIVENESS_FLOOR_MS,
      limit: STRANDED_REVIEWER_RUN_SCAN_LIMIT,
      outcome: "no-candidates",
    });
    // And no per-candidate row was written, so the pair is exactly one row for the pass.
    expect(store.recordRunAuditEvent.mock.calls.filter((c: any[]) => c[0].mutationType === "task:reconcile-stranded-reviewer-runs")).toHaveLength(0);
  });

  it("emits NO -no-action row when the pass closed a row (the per-candidate row already names it)", async () => {
    scanMock.mockResolvedValue([strandedRun()] as never);
    const store = storeFor();

    await expect(new SelfHealingManager(store, { rootDir: "/repo" }).reconcileStrandedReviewerRuns()).resolves.toBe(1);

    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(noActionRows(store)).toHaveLength(0);
  });

  it("names a lane of pre-filtered rows as scanned-but-nothing-to-examine, not as an empty ledger", async () => {
    scanMock.mockResolvedValue([strandedRun(), strandedRun({ id: "revrun_RUFU-2", taskId: "RUFU-2" })] as never);
    const store = storeFor({ task: task({ userPaused: true }) });

    await new SelfHealingManager(store, { rootDir: "/repo" }).reconcileStrandedReviewerRuns();

    const rows = noActionRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ scannedCount: 2, candidateCount: 0, outcome: "no-candidates" });
    // The userPaused veto is not a reap: nothing was terminalised.
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("distinguishes the two pauses and states that no scan happened", async () => {
    for (const [settings, outcome] of [
      [{ globalPause: true, enginePaused: false }, "global-paused"],
      [{ globalPause: false, enginePaused: true }, "engine-paused"],
    ] as const) {
      scanMock.mockResolvedValue([] as never);
      const store = storeFor({ settings });
      const manager = new SelfHealingManager(store, { rootDir: "/repo" });

      await expect(manager.reconcileStrandedReviewerRuns()).resolves.toBe(0);

      expect(scanMock).not.toHaveBeenCalled();
      const rows = noActionRows(store);
      expect(rows).toHaveLength(1);
      // Honest absence: a pass that never scanned reports null, never a zero that reads as an empty ledger.
      expect(rows[0].metadata).toMatchObject({ outcome, scannedCount: null, candidateCount: null });
    }
  });

  it("keeps returning 0 on a failed scan but reports scan-failed with unmeasured counts", async () => {
    scanMock.mockRejectedValue(new Error("connection reset")) as never;
    const store = storeFor();

    await expect(new SelfHealingManager(store, { rootDir: "/repo" }).reconcileStrandedReviewerRuns()).resolves.toBe(0);

    const rows = noActionRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ outcome: "scan-failed", scannedCount: null, candidateCount: null });
    // The refusal sentence never enters run-audit.
    expect(JSON.stringify(rows[0].metadata)).not.toContain("connection reset");
  });

  it("stays bounded across passes: the same cause is one row per window, not one per pass", async () => {
    scanMock.mockResolvedValue([] as never);
    const store = storeFor();
    const manager = new SelfHealingManager(store, { rootDir: "/repo" });

    await manager.reconcileStrandedReviewerRuns();
    await manager.reconcileStrandedReviewerRuns();
    await manager.reconcileStrandedReviewerRuns();

    // 381 maintenance passes in a day must not become 381 rows reporting the same nothing.
    expect(noActionRows(store)).toHaveLength(1);
  });

  it("re-announces an unchanged verdict once the window rolls, and treats a changed cause as new", () => {
    const window = WEDGE_RENOTIFY_COOLDOWN_MS;
    const first = strandedReviewerRunNoActionKey("no-candidates", 0, "proj-a");
    expect(strandedReviewerRunNoActionKey("no-candidates", window - 1, "proj-a")).toBe(first);
    expect(strandedReviewerRunNoActionKey("no-candidates", window, "proj-a")).not.toBe(first);
    expect(strandedReviewerRunNoActionKey("scan-failed", 0, "proj-a")).not.toBe(first);
  });

  /*
  FNXC:ReviewLaneDispatch 2026-11-30-03:10 (stranded-reap-noaction): the discriminating assertion for the
  defect shipped in the previous commit. The sweep is PER PROJECT, and on a 28-project host the first lane to
  state `no-candidates` claimed the shared bucket and muted every other lane for six hours — measured as
  `scanned=9` / `scanned=2` journal passes matching OTHER projects' live-slot counts while RunFusion's own 6
  rows were never reported. Two projects stating the same verdict in the same window must be two rows.
  */
  it("gives every project its own verdict in the same window, because the sweep runs per project", () => {
    const first = strandedReviewerRunNoActionKey("no-candidates", 0, "proj-a");
    expect(strandedReviewerRunNoActionKey("no-candidates", 0, "proj-b")).not.toBe(first);
    // An unscoped pass is its own lane too, and must not collide with a named one.
    expect(strandedReviewerRunNoActionKey("no-candidates", 0, null)).not.toBe(first);
  });

  it("logs the pass at info level even when it acted on nothing, so journalctl answers 'did it look?'", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(String(args[0] ?? ""));
    });
    scanMock.mockResolvedValue([] as never);

    await new SelfHealingManager(storeFor(), { rootDir: "/repo" }).reconcileStrandedReviewerRuns();

    expect(spy).toHaveBeenCalled();
    const passLine = lines.find((line) => line.includes(`${STRANDED_REVIEWER_RUN_SWEEP_NAME}: pass looked`));
    expect(passLine).toBeDefined();
    expect(passLine).toContain(`scanned=0 candidates=0 closed=0 floorMs=${REVIEWER_RUN_LIVENESS_FLOOR_MS}`);
  });
});

describe("the pass row is registered where the family says it must be", () => {
  const source = readFileSync("src/self-healing.ts", "utf8");

  it("declares the event in the run-audit union and keeps it outside the curated catalogue", async () => {
    const unionSource = readFileSync("src/util/run-audit.ts", "utf8");
    expect(unionSource).toContain(`| "${STRANDED_REVIEWER_RUN_NO_ACTION_EVENT}"`);
    expect(STRANDED_REVIEWER_RUN_NO_ACTION_EVENT).toBe(NO_ACTION);

    const { DELIVERY_PIPELINE_RUN_AUDIT_EVENTS } = await import("../run-audit/run-audit-catalogue.js");
    // Documented as prose in docs/run-audit.md; adding it to the curated set without a doc TABLE ROW
    // would fail `run-audit-catalogue.test.ts`'s lock-step assertion.
    expect(DELIVERY_PIPELINE_RUN_AUDIT_EVENTS).not.toContain(NO_ACTION);
    const doc = readFileSync(fileURLToPath(new URL("../../../../docs/run-audit.md", import.meta.url)), "utf8");
    expect(doc).toContain(`\`${NO_ACTION}\``);
  });

  it("reports the same step name the pass lists are registered under", () => {
    expect(source).toContain(`name: "reconcile-stranded-reviewer-runs"`);
    expect(source).toContain("const batch2Fns");
  });
});
