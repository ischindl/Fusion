import { describe, expect, it, vi } from "vitest";
import {
  mergeRetryAdmissionRefusalSentence,
  recordMergeRetryAdmissionRefusal,
  MERGE_RETRY_ADMISSION_REFUSAL_CODES,
  type MergeRetryAdmissionRefusalCode,
} from "../tasks/merge-retry-admission-refusal.js";
import {
  mergeRetryAdmissionRefusalSentence as mergeRetryAdmissionRefusalSentenceGate,
  recordMergeRetryAdmissionRefusal as recordMergeRetryAdmissionRefusalGate,
  MERGE_RETRY_ADMISSION_REFUSAL_CODES as MERGE_RETRY_ADMISSION_REFUSAL_CODESGate,
} from "../index.gate.js";
import {
  mergeRetryAdmissionRefusalSentence as mergeRetryAdmissionRefusalSentenceIndex,
  recordMergeRetryAdmissionRefusal as recordMergeRetryAdmissionRefusalIndex,
  MERGE_RETRY_ADMISSION_REFUSAL_CODES as MERGE_RETRY_ADMISSION_REFUSAL_CODESIndex,
} from "../index.js";
import type { RetryRefusalLogStore } from "../tasks/retry-refusal-log.js";

/*
FNXC:MergeRetryAdmission 2026-12-16-02:50 (RUFU-1102):
The closed code set, its byte-identical protected sentences, the one-line-per-code narration contract and
the never-rejects guarantee. The byte-identity cases are the load-bearing ones: the merge-protection and
race sentences must keep answering exactly what they answered before, because existing consumers (and the
test corpus of the retry tool) assert them.
*/

const ALL_CODES = MERGE_RETRY_ADMISSION_REFUSAL_CODES;

describe("mergeRetryAdmissionRefusalSentence", () => {
  it("keeps the merge-protection and race sentences byte-identical to the pre-RUFU-1102 strings", () => {
    expect(mergeRetryAdmissionRefusalSentence("merge-queue-pending", "RUFU-718"))
      .toBe("Task RUFU-718 cannot be retried while a merge is queued or active");
    expect(mergeRetryAdmissionRefusalSentence("owner-probe-unavailable", "RUFU-718"))
      .toBe("Task RUFU-718 cannot be retried because merge ownership is unavailable");
    expect(mergeRetryAdmissionRefusalSentence("review-state-changed", "RUFU-718"))
      .toBe("Task RUFU-718 cannot be retried because its review state changed");
    // The three no-verdict fence outcomes share today's one unchanged sentence.
    for (const code of ["no-verdict-fence-pending", "no-verdict-fence-unavailable", "no-verdict-fence-changed"] as const) {
      expect(mergeRetryAdmissionRefusalSentence(code, "RUFU-718"))
        .toBe("Task RUFU-718 cannot be retried because review recovery ownership is unavailable, active, or changed");
    }
  });

  it("answers the wiring deficits with class-and-remedy prose that never borrows merge authority", () => {
    for (const code of ["reset-provider-unwired", "no-verdict-fence-unwired"] as const) {
      const sentence = mergeRetryAdmissionRefusalSentence(code, "RUFU-805");
      // The false-authority word is forbidden in the new prose; the scan in the engine audit test pins
      // the same literal across production sources.
      expect(sentence.toLowerCase()).not.toContain("authoritative");
      expect(sentence).toContain("RUFU-805");
    }
    // The reset-provider deficit names the class (wiring gap, not a card judgement) and the alternative
    // surface where ProjectEngine owns the queue.
    const unwired = mergeRetryAdmissionRefusalSentence("reset-provider-unwired", "RUFU-805");
    expect(unwired).toContain("wiring gap");
    expect(unwired).toContain("not a judgement about the card");
    expect(unwired).toContain("dashboard");
    expect(unwired).toContain("ProjectEngine");
  });

  it("gives every declared code exactly one sentence", () => {
    for (const code of ALL_CODES) {
      expect(typeof mergeRetryAdmissionRefusalSentence(code, "RUFU-1")).toBe("string");
    }
  });
});

describe("recordMergeRetryAdmissionRefusal", () => {
  it("writes one deduped History line keyed merge-retry-admission:<taskId>:<code>", async () => {
    const once = vi.fn(async () => true);
    const store: RetryRefusalLogStore = { logEntryOnce: once, logEntry: vi.fn(async () => {}) };

    await recordMergeRetryAdmissionRefusal(store, "RUFU-718", "reset-provider-unwired", "chat-tool");

    expect(once).toHaveBeenCalledTimes(1);
    const [taskId, input] = once.mock.calls[0];
    expect(taskId).toBe("RUFU-718");
    expect(input.dedupeKey).toBe("merge-retry-admission:RUFU-718:reset-provider-unwired");
    expect(input.action).toContain("Retry refused (chat-tool):");
    expect(input.action).toContain(mergeRetryAdmissionRefusalSentence("reset-provider-unwired", "RUFU-718"));
    expect(input.windowMs).toBeGreaterThan(0);
  });

  it("writes one line per code with distinct dedupe keys", async () => {
    const once = vi.fn(async () => true);
    const store: RetryRefusalLogStore = { logEntryOnce: once };

    for (const code of ALL_CODES) {
      await recordMergeRetryAdmissionRefusal(store, "RUFU-9", code, "dashboard-restart");
    }

    expect(once).toHaveBeenCalledTimes(ALL_CODES.length);
    const keys = once.mock.calls.map(([, input]) => input.dedupeKey);
    expect(new Set(keys).size).toBe(ALL_CODES.length);
    for (const code of ALL_CODES) {
      expect(keys).toContain(`merge-retry-admission:RUFU-9:${code}`);
    }
  });

  it("falls back to logEntry on a store without logEntryOnce", async () => {
    const logEntry = vi.fn(async () => {});
    await recordMergeRetryAdmissionRefusal({ logEntry }, "RUFU-718", "merge-queue-pending", "cli");
    expect(logEntry).toHaveBeenCalledTimes(1);
    expect(logEntry.mock.calls[0][0]).toBe("RUFU-718");
    expect(String(logEntry.mock.calls[0][1])).toContain("merge is queued or active");
  });

  it("never rejects on a hostile sink", async () => {
    const stores: Array<{ label: string; store: RetryRefusalLogStore | undefined }> = [
      { label: "absent store", store: undefined },
      { label: "throwing logEntryOnce", store: { logEntryOnce: () => { throw new Error("sink down"); } } },
      { label: "rejecting logEntryOnce", store: { logEntryOnce: () => Promise.reject(new Error("sink down")) } },
      { label: "throwing logEntry", store: { logEntry: () => { throw new Error("sink down"); } } },
      { label: "rejecting logEntry", store: { logEntry: () => Promise.reject(new Error("sink down")) } },
      { label: "no log surface at all", store: {} },
    ];
    for (const { store } of stores) {
      await expect(recordMergeRetryAdmissionRefusal(store, "RUFU-718", "reset-provider-unwired", "chat-tool"))
        .resolves.toBeUndefined();
    }
  });

  it("never settles past the write bound on a hanging sink", async () => {
    vi.useFakeTimers();
    try {
      const hanging: RetryRefusalLogStore = {
        logEntryOnce: () => new Promise<boolean>(() => {}),
      };
      const record = recordMergeRetryAdmissionRefusal(hanging, "RUFU-718", "owner-probe-unavailable", "chat-tool");
      let settled = false;
      void record.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("merge-retry admission refusal barrel exports", () => {
  /*
  FNXC:MergeRetryAdmission 2026-12-16-02:50 (RUFU-1102):
  The engine-core vitest project resolves @fusion/core through index.gate.ts, so a gate-barrel omission is
  a TypeError inside the merge gate that local lint/typecheck/build never see. Copy of the
  agent-text-charset.test.ts dual-barrel pin.
  */
  it("exposes the same functions from BOTH barrels (index + index.gate stay in sync)", () => {
    expect(mergeRetryAdmissionRefusalSentenceGate).toBe(mergeRetryAdmissionRefusalSentenceIndex);
    expect(recordMergeRetryAdmissionRefusalGate).toBe(recordMergeRetryAdmissionRefusalIndex);
    expect(MERGE_RETRY_ADMISSION_REFUSAL_CODESGate).toBe(MERGE_RETRY_ADMISSION_REFUSAL_CODESIndex);
    expect(mergeRetryAdmissionRefusalSentence("merge-queue-pending", "X")).toBe(
      mergeRetryAdmissionRefusalSentenceGate("merge-queue-pending", "X"),
    );
  });
});