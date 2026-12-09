/*
FNXC:PlanningAdmissionLiveRow 2026-12-09-18:26:
Regression for the stale-snapshot admission bypass measured on RUFU-743/RUFU-505 (2026-12-09):
the admission coordinator's `refresh` re-filters the poll's CAPTURED `triageTasks` snapshot on
every slot release, so a long-lived `admitNext` could hand `specifyTask` a card whose live row
had since been paused, operator-parked, terminally statused, or placed in a recovery backoff —
and the chokepoint's guards checked only in-process state, so the planner session started anyway.
A `userPaused` card re-specified every ~5 minutes for 40+ minutes while every fresh poll's
`couldBeCandidate` refused it, and `fn task pause` could not stop the loop.

The invariant this file pins is the one the fix installs: **the admission chokepoint decides from
the LIVE row, never from the snapshot object.** Every refusal surface enumerated below is a row
state that `couldBeCandidate` refuses on fresh discovery; the control proves a clean row still
passes. Surfaces (FN-5893 enumeration): paused, userPaused, operator-closure fence, terminal
statuses, recovery backoff, vanished row, unreadable row (fail-closed).

The guard's eighth arm mirrors `couldBeCandidate`'s `getActivePrincipalHoldCooldown` check but is
NOT pinned here: `principalHoldBackoffBaseMs()` deliberately resolves to 0 under VITEST, so the
ladder can never read active in a test without a real 15 s wait — a slow-test the repo's own rules
forbid. The arm stays because the production admitNext window is minutes wide and the cooldown
ladder runs 15 s–5 min.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBootstrapPrompt, type Task, type TaskStore } from "@fusion/core";

import { TriageProcessor } from "../triage.js";
import { planLog } from "../logger.js";
import {
  registerPreHeldExecutorSlot,
  dropPreHeldExecutorSlot,
} from "../concurrency/concurrency.js";

const roots: string[] = [];
const touchedTaskIds: string[] = [];

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-LIVE-GUARD",
    title: "Live-row admission guard",
    description: "Assert the planning admission chokepoint reads the live row, not the snapshot",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  } as Task;
}

/**
 * Builds a processor whose `getTask` answers with `liveRow` (the row the chokepoint must trust)
 * while the caller passes a separate, possibly stale, snapshot object to `specifyTask`.
 */
async function makeProcessor(liveRow: Task | null | "throw") {
  const root = await mkdtemp(join(tmpdir(), "fusion-live-row-guard-"));
  roots.push(root);
  const id = "FN-LIVE-GUARD";
  const dir = join(root, ".fusion", "tasks", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "PROMPT.md"), buildBootstrapPrompt(id, "Live-row admission guard", "Assert the planning admission chokepoint reads the live row"));

  const onSpecifyStart = vi.fn();
  const semaphore = { release: vi.fn() };
  const store = {
    on: vi.fn(),
    off: vi.fn(),
    getSettings: vi.fn(async () => ({ maxConcurrent: 4, autoMerge: true })),
    getTask: vi.fn(async () => {
      if (liveRow === "throw") throw new Error("simulated store outage");
      return liveRow;
    }),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: [] })),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
  } as unknown as TaskStore;

  const processor = new TriageProcessor(store, root, {
    onSpecifyStart,
    semaphore,
  } as unknown as ConstructorParameters<typeof TriageProcessor>[2]);

  touchedTaskIds.push(id);
  return { processor, onSpecifyStart, semaphore, warnSpy: vi.spyOn(planLog, "warn") };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of touchedTaskIds.splice(0)) {
    dropPreHeldExecutorSlot(id);
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * The stale-snapshot scenario in one shape: the snapshot object handed to `specifyTask` is CLEAN
 * (it predates the row change), the live row carries `liveOverrides`, and the guard must refuse.
 */
async function expectRefusal(liveOverrides: Partial<Task>, expectedReason: string) {
  const snapshot = task(); // clean — the stale mirror
  const live = task({ ...liveOverrides, updatedAt: "2026-12-09T18:00:00.000Z" });
  const { processor, onSpecifyStart, semaphore, warnSpy } = await makeProcessor(live);
  // The coordinator pre-holds a real slot before `start()`; the refusal must give it back.
  registerPreHeldExecutorSlot(snapshot.id, true);

  await processor.specifyTask(snapshot);

  expect(onSpecifyStart).not.toHaveBeenCalled();
  expect(semaphore.release).toHaveBeenCalledTimes(1);
  expect(dropPreHeldExecutorSlot(snapshot.id)).toBe(false); // already dropped by the guard
  const refusalLines = warnSpy.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.includes("planning admission refused at the live-row chokepoint"));
  expect(refusalLines).toHaveLength(1);
  expect(refusalLines[0]).toContain(expectedReason);
}

describe("planning admission live-row guard (stale-snapshot bypass)", () => {
  it("refuses a card paused after the snapshot was captured", async () => {
    await expectRefusal({ paused: true, userPaused: true }, "paused");
  });

  it("refuses a user-paused card even when the paused mirror was cleared", async () => {
    // RUFU-648's half-clear shape: `paused` answers false, `userPaused` survives.
    await expectRefusal({ paused: false, userPaused: true }, "user-paused");
  });

  it("refuses an operator-closure parked card (fence is the source of truth)", async () => {
    // The RUFU-648 half-clear shape: the `paused` mirror was cleared, the fence stands. The
    // closure arm must answer on the fence alone — the mirror is what the stale snapshot read.
    await expectRefusal(
      { paused: false, userPaused: false, externalBlock: { origin: "operator-closure", code: "OPERATOR_CLOSE_REQUIRED" } as unknown as Task["externalBlock"] },
      "operator-closure",
    );
  });

  it("refuses a card terminally statused after the snapshot (failed)", async () => {
    await expectRefusal({ status: "failed" }, "terminal-status:failed");
  });

  it("refuses a card inside a recovery backoff the snapshot predates", async () => {
    await expectRefusal({ nextRecoveryAt: new Date(Date.now() + 10 * 60_000).toISOString() }, "recovery-backoff");
  });

  it("refuses a vanished row — planning a card that no longer exists launders it back", async () => {
    const { processor, onSpecifyStart, semaphore } = await makeProcessor(null);
    registerPreHeldExecutorSlot("FN-LIVE-GUARD", true);
    await processor.specifyTask(task());
    expect(onSpecifyStart).not.toHaveBeenCalled();
    expect(semaphore.release).toHaveBeenCalledTimes(1);
  });

  it("refuses fail-closed when the live row cannot be read", async () => {
    const { processor, onSpecifyStart, semaphore, warnSpy } = await makeProcessor("throw");
    registerPreHeldExecutorSlot("FN-LIVE-GUARD", true);
    await processor.specifyTask(task());
    expect(onSpecifyStart).not.toHaveBeenCalled();
    expect(semaphore.release).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls.map(([m]) => String(m)).join("\n")).toContain("live-row-unreadable");
  });

  it("control: a clean live row passes the guard and starts planning", async () => {
    const snapshot = task();
    const live = task({ updatedAt: "2026-12-09T18:00:00.000Z" });
    const { processor, onSpecifyStart } = await makeProcessor(live);
    // Downstream body runs against a minimal store; the invariant under test is the GUARD, so a
    // downstream failure with the stub store must not mask (or fake) the admission decision.
    await processor.specifyTask(snapshot).catch(() => undefined);
    expect(onSpecifyStart).toHaveBeenCalledTimes(1);
  });
});
