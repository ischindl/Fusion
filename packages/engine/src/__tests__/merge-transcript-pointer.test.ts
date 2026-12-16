/*
FNXC:MergeLaneEvidence 2026-12-16-11:25 (RUFU-1289):
RUFU-864 merged for 50 minutes with zero transcript directories for any ai-merge path while four
executor lanes wrote live transcripts in the same window: the lane runs real sessions but never
recorded where their transcripts live. These tests pin the pointer contract: a runtime-reported path
is recorded verbatim, an absent one becomes the explicit marker (never an invented path), the list is
bounded with the oldest dropped, History mirrors the pointer, and a store failure never throws into
the merge that owns the session.
*/
import { describe, expect, it, vi } from "vitest";
import type { MergeSessionPointer, Task, TaskStore } from "@fusion/core";
import { mergeDetailsCarriesMergeEvidence } from "@fusion/core";
import {
  buildMergeSessionPointer,
  recordMergeSessionPointer,
  MERGE_SESSION_POINTER_MAX,
  MERGE_TRANSCRIPT_ABSENT_MARKER,
} from "../merge/merge-transcript.js";

describe("buildMergeSessionPointer (RUFU-1289)", () => {
  it("records a runtime-reported transcript path verbatim", () => {
    const pointer = buildMergeSessionPointer({
      role: "apply",
      sessionFile: "/home/x/.pi/agent/sessions/2026-12-16-ai-merge.jsonl",
      runtimeId: "pi",
      cwd: "/repo",
      startedAt: "2026-12-16T11:00:00.000Z",
    });
    expect(pointer).toEqual({
      role: "apply",
      sessionFile: "/home/x/.pi/agent/sessions/2026-12-16-ai-merge.jsonl",
      runtimeId: "pi",
      cwd: "/repo",
      startedAt: "2026-12-16T11:00:00.000Z",
      runtimeCaptured: true,
    });
  });

  it("records the explicit absence marker when the runtime captured none — never invents a path", () => {
    for (const sessionFile of [undefined, null, "", "   "]) {
      const pointer = buildMergeSessionPointer({ role: "review", sessionFile });
      expect(pointer.sessionFile).toBe(MERGE_TRANSCRIPT_ABSENT_MARKER);
      expect(pointer.runtimeCaptured).toBe(false);
      expect(pointer.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });
});

function makeFakeTask(mergeDetails: Task["mergeDetails"] = undefined): Task {
  return { id: "RUFU-1289", mergeDetails } as unknown as Task;
}

describe("recordMergeSessionPointer (RUFU-1289)", () => {
  it("appends the pointer under mergeDetails and mirrors it onto History", async () => {
    const task = makeFakeTask();
    const logEntry = vi.fn(async () => undefined);
    const store = {
      updateTaskAtomic: vi.fn(async (_id: string, updater: (current: Task) => unknown) => {
        const patch = updater(task) as { mergeDetails?: Task["mergeDetails"] } | null;
        if (patch?.mergeDetails) task.mergeDetails = patch.mergeDetails;
        return task;
      }),
      logEntry,
    } as unknown as Pick<TaskStore, "updateTaskAtomic" | "logEntry">;

    const pointer = buildMergeSessionPointer({ role: "apply", sessionFile: "/tmp/t.jsonl" });
    const ok = await recordMergeSessionPointer(store, "RUFU-1289", pointer);
    expect(ok).toBe(true);
    expect(task.mergeDetails?.mergeSessionPointers).toEqual([pointer]);
    expect(logEntry).toHaveBeenCalledWith("RUFU-1289", "[merge-session] apply transcript: /tmp/t.jsonl");
  });

  it("mirrors an absence pointer with the marker on History", async () => {
    const task = makeFakeTask();
    const logEntry = vi.fn(async () => undefined);
    const store = {
      updateTaskAtomic: vi.fn(async (_id: string, updater: (current: Task) => unknown) => {
        const patch = updater(task) as { mergeDetails?: Task["mergeDetails"] } | null;
        if (patch?.mergeDetails) task.mergeDetails = patch.mergeDetails;
        return task;
      }),
      logEntry,
    } as unknown as Pick<TaskStore, "updateTaskAtomic" | "logEntry">;

    const pointer = buildMergeSessionPointer({ role: "conflict-arbitration", sessionFile: undefined });
    await recordMergeSessionPointer(store, "RUFU-1289", pointer);
    expect(logEntry).toHaveBeenCalledWith(
      "RUFU-1289",
      `[merge-session] conflict-arbitration transcript: ${MERGE_TRANSCRIPT_ABSENT_MARKER}`,
    );
  });

  it("bounds the list, dropping the oldest past the cap", async () => {
    const task = makeFakeTask();
    const store = {
      updateTaskAtomic: vi.fn(async (_id: string, updater: (current: Task) => unknown) => {
        const patch = updater(task) as { mergeDetails?: Task["mergeDetails"] } | null;
        if (patch?.mergeDetails) task.mergeDetails = patch.mergeDetails;
        return task;
      }),
      logEntry: vi.fn(async () => undefined),
    } as unknown as Pick<TaskStore, "updateTaskAtomic" | "logEntry">;

    for (let i = 0; i < MERGE_SESSION_POINTER_MAX + 3; i += 1) {
      await recordMergeSessionPointer(store, "RUFU-1289", buildMergeSessionPointer({ role: `role-${i}`, sessionFile: `/t/${i}.jsonl` }));
    }
    const pointers = task.mergeDetails?.mergeSessionPointers ?? [];
    expect(pointers).toHaveLength(MERGE_SESSION_POINTER_MAX);
    // Oldest dropped: the retained window ends with the newest pointer.
    expect(pointers[pointers.length - 1]?.role).toBe(`role-${MERGE_SESSION_POINTER_MAX + 2}`);
    expect(pointers[0]?.role).toBe("role-3");
  });

  it("keeps existing mergeDetails keys while appending pointers", async () => {
    const task = makeFakeTask({ commitSha: "abc1234", mergeConfirmed: true });
    const store = {
      updateTaskAtomic: vi.fn(async (_id: string, updater: (current: Task) => unknown) => {
        const patch = updater(task) as { mergeDetails?: Task["mergeDetails"] } | null;
        if (patch?.mergeDetails) task.mergeDetails = patch.mergeDetails;
        return task;
      }),
      logEntry: vi.fn(async () => undefined),
    } as unknown as Pick<TaskStore, "updateTaskAtomic" | "logEntry">;

    await recordMergeSessionPointer(store, "RUFU-1289", buildMergeSessionPointer({ role: "merge", sessionFile: "/t/m.jsonl" }));
    expect(task.mergeDetails?.commitSha).toBe("abc1234");
    expect(task.mergeDetails?.mergeConfirmed).toBe(true);
    expect(task.mergeDetails?.mergeSessionPointers).toHaveLength(1);
  });

  it("never throws into the merge when the store fails", async () => {
    const store = {
      updateTaskAtomic: vi.fn(async () => { throw new Error("store down"); }),
      logEntry: vi.fn(async () => undefined),
    } as unknown as Pick<TaskStore, "updateTaskAtomic" | "logEntry">;
    await expect(
      recordMergeSessionPointer(store, "RUFU-1289", buildMergeSessionPointer({ role: "apply" })),
    ).resolves.toBe(false);
  });

  it("classifies pointers as recovery bookkeeping, never merge evidence (RUFU-583 shape)", () => {
    const pointersOnly: MergeSessionPointer[] = [buildMergeSessionPointer({ role: "apply", sessionFile: "/t/a.jsonl" })];
    expect(mergeDetailsCarriesMergeEvidence({ mergeSessionPointers: pointersOnly })).toBe(false);
    expect(mergeDetailsCarriesMergeEvidence({ mergeSessionPointers: pointersOnly, commitSha: "abc1234" })).toBe(true);
  });
});