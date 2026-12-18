/*
FNXC:AbandonedWriteOutcome 2026-12-18-09:20 (RUFU-1208):
The Symptom Verification file for this card. Reproduction (no PostgreSQL, no wall-clock sleep):
a census-listed mutating tool name wrapped with `wrapExtensionToolExecute(name, execute, 25, GRACE)`
where the post-deadline observation window is overridden to 25 ms through the exported test seam.

On the PRE-FIX tree the first two cases answered the same boot-stall sentence with
`details.transient === "taskstore-boot-timeout"` and the created id silently discarded — the
caller was told to retry a mutation that had landed, which is how two byte-identical refine cards
were minted on 2026-11-24. The assertions below are the post-fix truth: the wrapper names the
outcome it OBSERVED, never a bare tool name plus a number, and never answers its own watchdog
expiry as a TaskStore boot stall for a mutating tool.
*/
import { describe, it, expect, afterEach } from "vitest";
import * as fusionCore from "@fusion/core";
import { storeWriteFailure } from "@fusion/engine";
import {
  wrapExtensionToolExecute,
  __setAbandonedOutcomeGraceMsForTesting,
  isTransientStoreBootFailure,
  TaskStoreBootTransientError,
} from "../extension";

const GRACE_MS = 25;

function detailsOf(result: unknown): Record<string, unknown> {
  return ((result as { details?: unknown }).details ?? {}) as Record<string, unknown>;
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  return content.map((block) => block.text ?? "").join("\n");
}

afterEach(() => {
  __setAbandonedOutcomeGraceMsForTesting(5_000);
});

describe("abandoned write outcome (RUFU-1208)", () => {
  it("case 1: a never-settling mutating write answers unknown-in-flight, never a boot stall, and never promises a safe retry", async () => {
    __setAbandonedOutcomeGraceMsForTesting(GRACE_MS);
    const execute = () =>
      new Promise(() => {
        /* never settles — the abandoned store call keeps running */
      });
    const wrapped = wrapExtensionToolExecute("fn_task_refine", execute, 25);
    const result = await wrapped("id", { id: "STAS-335" }, undefined, undefined, { cwd: "/nonexistent-rufu-1208" } as never);

    expect(result).toMatchObject({ isError: true });
    const details = detailsOf(result);
    expect(details.abandonedWriteOutcome).toBe("unknown-in-flight");
    /* The negative that closes the incident: the wrapper's own timeout is NOT a boot stall. */
    expect(details.transient).toBeUndefined();
    expect(details.retryable).toBeUndefined();
    /* The shipped deadline sentence stays readable in details.error, and the budget is named. */
    expect(String(details.error)).toMatch(/fn_task_refine timed out after 25ms/);
    expect(details.budgetMs).toBe(25);

    const text = textOf(result);
    expect(text).not.toContain("Retry this same call");
    expect(text).toContain("had not returned");
    expect(text).toContain("duplicate");
  });

  it("case 2: an operation that settles after the deadline inside the window answers landed and names the allowlisted id", async () => {
    __setAbandonedOutcomeGraceMsForTesting(500);
    const execute = () =>
      new Promise((resolve) => {
        /* settles at ~60 ms: after the 25 ms deadline, inside the observation window */
        setTimeout(() => resolve({ content: [], details: { newTaskId: "STAS-515" } }), 60);
      });
    const wrapped = wrapExtensionToolExecute("fn_task_refine", execute, 25);
    const result = await wrapped("id", { id: "STAS-335" }, undefined, undefined, { cwd: "/nonexistent-rufu-1208" } as never);

    expect(result).toMatchObject({ isError: true });
    const details = detailsOf(result);
    expect(details.abandonedWriteOutcome).toBe("landed");
    expect(details.landedId).toBe("STAS-515");
    expect(details.transient).toBeUndefined();

    const text = textOf(result);
    expect(text).toContain("STAS-515");
    expect(text).toContain("Do NOT resend");
    expect(text).not.toContain("Retry this same call");
  });

  it("case 2b: a settled result whose details carry no allowlisted id still answers landed without inventing one", async () => {
    __setAbandonedOutcomeGraceMsForTesting(500);
    const execute = () =>
      new Promise((resolve) => {
        setTimeout(() => resolve({ content: [], details: { feedback: "user content that must never leak" } }), 60);
      });
    const wrapped = wrapExtensionToolExecute("fn_task_refine", execute, 25);
    const result = await wrapped("id", {}, undefined, undefined, { cwd: "/nonexistent-rufu-1208" } as never);

    const details = detailsOf(result);
    expect(details.abandonedWriteOutcome).toBe("landed");
    expect(details.landedId).toBeUndefined();
    /* The id allowlist makes user-content leakage unrepresentable. */
    expect(textOf(result)).not.toContain("user content that must never leak");
  });

  it("case 3: a rejection after the deadline answers not-landed with the real reason, and a planning-lifecycle lock rejection is its own class", async () => {
    __setAbandonedOutcomeGraceMsForTesting(500);
    const lockRefusal = new fusionCore.PlanningLifecycleLockTransportError(
      fusionCore.planningLifecycleLockTimeoutMessage("acquisition", 5_000),
      { phase: "acquisition", reason: "contention", budgetMs: 5_000 },
    );
    const execute = () =>
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(lockRefusal), 60);
      });
    const wrapped = wrapExtensionToolExecute("fn_task_refine", execute, 25);
    const result = await wrapped("id", {}, undefined, undefined, { cwd: "/nonexistent-rufu-1208" } as never);

    const details = detailsOf(result);
    expect(details.abandonedWriteOutcome).toBe("not-landed");
    expect(details.transient).toBeUndefined();
    /* The real rejection sentence is forwarded, not the timeout. */
    expect(String(details.rejection)).toContain("Planning lifecycle lock acquisition timed out after 5000ms");
  });

  it("a synchronous planning-lifecycle lock refusal is answered as lock contention, never as a boot stall", async () => {
    const lockRefusal = new fusionCore.PlanningLifecycleLockTransportError(
      fusionCore.planningLifecycleLockTimeoutMessage("acquisition", 5_000),
      { phase: "acquisition", reason: "contention", budgetMs: 5_000 },
    );
    const execute = () => Promise.reject(lockRefusal);
    const wrapped = wrapExtensionToolExecute("fn_task_update", execute, 1_000);
    const result = await wrapped("id", {}, undefined, undefined, { cwd: "/nonexistent-rufu-1208" } as never);

    expect(result).toMatchObject({ isError: true });
    const details = detailsOf(result);
    expect(details.code).toBe("PLANNING_LIFECYCLE_LOCK_REFUSED");
    expect(details.transient).toBeUndefined();
    const text = textOf(result);
    expect(text).toContain("planning-lifecycle lock");
    expect(text).not.toContain("Retry this same call");
  });

  it("case 4: an abandoned write that settles with a routed isError composer result answers not-landed, never landed (code-review P0)", async () => {
    /*
    FNXC:AbandonedWriteOutcome 2026-12-18-11:28 (RUFU-1208, code-review P0):
    Production routing: a mutator wrapped in `writeFailureResult` does not THROW on a post-deadline
    store rejection — it RETURNS `storeWriteFailure(...)`, an isError result. The old ladder read
    `settlement.error === undefined` as landed and told the caller "Do NOT resend" for a write that
    recorded nothing. The settled isError value is a rejection that arrived as a result: the answer
    is not-landed and forwards the composer's own sentence.
    */
    __setAbandonedOutcomeGraceMsForTesting(500);
    const execute = () =>
      new Promise((resolve) => {
        setTimeout(() => resolve(storeWriteFailure("fn_task_refine", new Error("connection terminated without a response"))), 60);
      });
    const wrapped = wrapExtensionToolExecute("fn_task_refine", execute, 25);
    const result = await wrapped("id", { id: "STAS-335" }, undefined, undefined, { cwd: "/nonexistent-rufu-1208" } as never);

    expect(result).toMatchObject({ isError: true });
    const details = detailsOf(result);
    expect(details.abandonedWriteOutcome).toBe("not-landed");
    expect(details.landedId).toBeUndefined();
    expect(details.transient).toBeUndefined();
    /* The composer's own sentence is forwarded through the redaction walk, not the timeout. */
    expect(String(details.rejection)).toContain("connection terminated without a response");

    const text = textOf(result);
    expect(text).not.toContain("LANDED");
    expect(text).not.toContain("Do NOT resend");
    expect(text).toContain("did NOT land");
  });

  it("case 4b: a settled isError result whose sentence lives in details.error forwards that sentence", async () => {
    __setAbandonedOutcomeGraceMsForTesting(500);
    const execute = () =>
      new Promise((resolve) => {
        setTimeout(() => resolve({
          content: [{ type: "text", text: "generic failure text" }],
          details: { error: "the store refused the write: row locked" },
          isError: true,
        }), 60);
      });
    const wrapped = wrapExtensionToolExecute("fn_task_refine", execute, 25);
    const result = await wrapped("id", {}, undefined, undefined, { cwd: "/nonexistent-rufu-1208" } as never);

    const details = detailsOf(result);
    expect(details.abandonedWriteOutcome).toBe("not-landed");
    expect(String(details.rejection)).toContain("row locked");
    expect(textOf(result)).not.toContain("Do NOT resend");
  });

  it("a read tool keeps today's answer byte-identically: its own watchdog expiry stays the boot-stall retry instruction", async () => {
    const execute = () =>
      new Promise(() => {
        /* never settles */
      });
    const wrapped = wrapExtensionToolExecute("fn_task_show", execute, 25);
    const result = await wrapped("id", {}, undefined, undefined, { cwd: "/nonexistent-rufu-1208" } as never);

    const details = detailsOf(result);
    expect(details.transient).toBe("taskstore-boot-timeout");
    expect(details.retryable).toBe(true);
    expect(textOf(result)).toContain("Retry this same call");
  });
});

describe("isTransientStoreBootFailure narrowing (RUFU-1208)", () => {
  it("a bare wrapper-timeout message is no longer classified as a boot stall", () => {
    /* The pre-fix baseline B1: this exact sentence matched BOOT_DEADLINE_CLASS and was answered
       with the boot-retry hint. The narrowing is what stops the misclassification. */
    expect(isTransientStoreBootFailure(new Error("fn_task_refine timed out after 60000ms"))).toBe(false);
    expect(isTransientStoreBootFailure(new Error("Planning lifecycle lock acquisition timed out after 5000ms"))).toBe(false);
  });

  it("a real boot stall stays retryable through the typed identity", () => {
    const stall = new TaskStoreBootTransientError("fn extension TaskStore boot timed out after 30000ms", 30_000);
    expect(isTransientStoreBootFailure(stall)).toBe(true);
    /* The name-fallback survives for synthesized/cross-realm instances. */
    const crossRealm = new Error("fn extension TaskStore boot timed out after 30000ms");
    crossRealm.name = "TaskStoreBootTransientError";
    expect(isTransientStoreBootFailure(crossRealm)).toBe(true);
  });
});