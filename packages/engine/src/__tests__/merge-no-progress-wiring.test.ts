/*
FNXC:MergeNoProgressBound 2026-12-16-11:40 (RUFU-1289):
The wiring test for the merge lane's bounded no-progress verdict: a card whose stored episode sits at
the ceiling is terminalized at runAiMerge's entry — BEFORE any git work — with the named park write,
the `task:merge-no-progress-terminalized` audit row, the History line, and the typed refusal the merge
drain recognizes. A card below the ceiling grows the episode and proceeds (no park write, no audit
row); an exempt card neither counts nor resets.
*/
import { describe, expect, it, vi } from "vitest";
import type { RunAuditEventInput, Task } from "@fusion/core";
import { MERGE_NO_PROGRESS_METADATA_KEY } from "@fusion/core";
import { runAiMerge } from "../merge/merger-ai.js";
import {
  buildMergeWorkSignature,
  MAX_MERGE_NO_PROGRESS_CYCLES,
  MERGE_NO_PROGRESS_EXHAUSTED_PREFIX,
  type MergeNoProgressEpisode,
} from "../merge/merge-progress.js";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1289-W",
    autoMerge: true,
    steps: [{ id: "s1", title: "plan", status: "done" }],
    ...overrides,
  } as unknown as Task;
}

function makeFakeStore(task: Task) {
  const auditRows: RunAuditEventInput[] = [];
  const updates: Array<Record<string, unknown>> = [];
  const logLines: string[] = [];
  return {
    task,
    auditRows,
    updates,
    logLines,
    store: {
      getTask: vi.fn(async () => task),
      getSettings: vi.fn(async () => ({})),
      /*
      FNXC:MergeNoProgressBound 2026-12-16-11:40 (RUFU-1289):
      The fixture-store surface guard requires every read production performs to be answered: the
      merge drain reads the project id and the stale-callback waiver receipts before the gate is
      reached, so the fake answers both with the honest neutral values the repaired fixtures use.
      */
      getProjectId: vi.fn(async () => "project-rufu-1289"),
      getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
      updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
        updates.push(patch);
        return task;
      }),
      logEntry: vi.fn(async (_id: string, message: string) => {
        logLines.push(message);
      }),
      recordRunAuditEvent: vi.fn(async (input: RunAuditEventInput) => {
        auditRows.push(input);
      }),
    },
  };
}

describe("runAiMerge no-progress gate wiring (RUFU-1289)", () => {
  it("terminalizes a card at the ceiling before any git work, with the audit row and typed refusal", async () => {
    const episode: MergeNoProgressEpisode = {
      signature: buildMergeWorkSignature(makeTask()),
      // Stored at ceiling-1: the NEXT identical attempt is the ceiling-th count that terminalizes.
      cycleCount: MAX_MERGE_NO_PROGRESS_CYCLES - 1,
      firstAt: "2026-12-16T10:00:00.000Z",
      lastAt: "2026-12-16T10:50:00.000Z",
    };
    const task = makeTask({ sourceMetadata: { [MERGE_NO_PROGRESS_METADATA_KEY]: episode } });
    const fake = makeFakeStore(task);

    let thrown: unknown;
    try {
      await runAiMerge(fake.store as never, "/nonexistent-root", task.id);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe("MergeNoProgressExhaustedError");
    expect((thrown as Error).message.startsWith(MERGE_NO_PROGRESS_EXHAUSTED_PREFIX)).toBe(true);

    // The park write: status failed + the named error + the episode register.
    const park = fake.updates.find((patch) => patch.status === "failed");
    expect(park).toBeDefined();
    expect(String(park!.error).startsWith(MERGE_NO_PROGRESS_EXHAUSTED_PREFIX)).toBe(true);
    expect(park!.sourceMetadataPatch).toBeDefined();

    // The audit row: ids/counts/fixed enums only.
    const row = fake.auditRows.find((input) => input.mutationType === "task:merge-no-progress-terminalized");
    expect(row).toBeDefined();
    expect(row!.taskId).toBe(task.id);
    const metadata = row!.metadata as Record<string, unknown>;
    expect(metadata.taskId).toBe(task.id);
    expect(metadata.cycleCount).toBe(MAX_MERGE_NO_PROGRESS_CYCLES);
    expect(metadata.maxCycles).toBe(MAX_MERGE_NO_PROGRESS_CYCLES);
    expect(typeof metadata.progressSignature).toBe("string");

    // The History line names the terminal sentence.
    expect(fake.logLines.some((line) => line.startsWith(MERGE_NO_PROGRESS_EXHAUSTED_PREFIX))).toBe(true);
  });

  it("grows the episode for a card below the ceiling and does not terminalize", async () => {
    const episode: MergeNoProgressEpisode = {
      signature: buildMergeWorkSignature(makeTask()),
      cycleCount: 1,
      firstAt: "2026-12-16T10:00:00.000Z",
      lastAt: "2026-12-16T10:10:00.000Z",
    };
    const task = makeTask({ sourceMetadata: { [MERGE_NO_PROGRESS_METADATA_KEY]: episode } });
    const fake = makeFakeStore(task);

    // The gate passes; the merge then fails later (no repository at the root) — that is expected and
    // proves the gate did NOT terminalize. The assertions are about what the gate wrote.
    await runAiMerge(fake.store as never, "/nonexistent-root", task.id).catch(() => undefined);

    const grown = fake.updates.find(
      (patch) => patch.sourceMetadataPatch
        && (patch.sourceMetadataPatch as Record<string, unknown>)[MERGE_NO_PROGRESS_METADATA_KEY],
    );
    expect(grown).toBeDefined();
    const stored = (grown!.sourceMetadataPatch as Record<string, unknown>)[MERGE_NO_PROGRESS_METADATA_KEY] as MergeNoProgressEpisode;
    expect(stored.cycleCount).toBe(2);
    expect(fake.auditRows.some((input) => input.mutationType === "task:merge-no-progress-terminalized")).toBe(false);
    expect(fake.updates.some((patch) => patch.status === "failed")).toBe(false);
  });

  it("seeds a fresh episode at zero for a card with no register", async () => {
    const task = makeTask();
    const fake = makeFakeStore(task);
    await runAiMerge(fake.store as never, "/nonexistent-root", task.id).catch(() => undefined);
    const seeded = fake.updates.find(
      (patch) => patch.sourceMetadataPatch
        && (patch.sourceMetadataPatch as Record<string, unknown>)[MERGE_NO_PROGRESS_METADATA_KEY],
    );
    expect(seeded).toBeDefined();
    const stored = (seeded!.sourceMetadataPatch as Record<string, unknown>)[MERGE_NO_PROGRESS_METADATA_KEY] as MergeNoProgressEpisode;
    expect(stored.cycleCount).toBe(0);
    expect(stored.signature).toBe(buildMergeWorkSignature(task));
  });

  it("an exempt card (autoMerge off) neither counts nor resets nor terminalizes", async () => {
    const episode: MergeNoProgressEpisode = {
      signature: buildMergeWorkSignature(makeTask()),
      cycleCount: MAX_MERGE_NO_PROGRESS_CYCLES,
      firstAt: "2026-12-16T10:00:00.000Z",
      lastAt: "2026-12-16T10:50:00.000Z",
    };
    const task = makeTask({
      autoMerge: false,
      sourceMetadata: { [MERGE_NO_PROGRESS_METADATA_KEY]: episode },
    });
    const fake = makeFakeStore(task);
    await runAiMerge(fake.store as never, "/nonexistent-root", task.id).catch(() => undefined);
    expect(fake.updates.some((patch) => (patch.sourceMetadataPatch as Record<string, unknown> | undefined)?.[MERGE_NO_PROGRESS_METADATA_KEY])).toBe(false);
    expect(fake.auditRows.some((input) => input.mutationType === "task:merge-no-progress-terminalized")).toBe(false);
    expect(fake.updates.some((patch) => patch.status === "failed")).toBe(false);
  });
});