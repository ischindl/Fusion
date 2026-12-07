/**
 * FNXC:RunAuditEmitIdentity 2026-12-07-02:55 (RUFU-969):
 * `project.run_audit_events` declares BOTH `agent_id NOT NULL` and `run_id NOT NULL`
 * (`packages/core/src/postgres/migrations/0000_initial.sql`), and `RunAuditSinkRow` declares both as
 * required strings. An emit that omits either one is not a row that goes missing on its own: the sink
 * writes a coalesced batch of up to 50 rows in ONE transaction, so the NOT NULL violation destroys every
 * healthy row sharing the batch, and the spill file then holds a poison row that makes every replay batch
 * of 50 throw as well.
 *
 * These are behavioural emitter tests — they drive the real call site and read the event the seam was
 * handed. They deliberately do not assert source text, because a comment cannot bind a column.
 *
 * The `task:agent-text-charset-warned` case lives in
 * `agent-tools-agent-text-charset.test.ts` (RUFU-1025 landed its `runId` first and pinned it there), and
 * `task:stale-review-callback-waived` in `self-healing-orphaned-pending-step-results.test.ts`, beside the
 * harnesses that can actually reach those emits.
 */
import { describe, expect, it } from "vitest";

import { createDispatchLatencyRecorder } from "../util/dispatch-latency.js";
import {
  INTEGRATION_LAND_ACQUIRED_EVENT,
  INTEGRATION_LAND_AUDIT_AGENT_ID,
  INTEGRATION_LAND_CONTENDED_EVENT,
  integrationLandLeaseKey,
  tryAcquireIntegrationLandClaim,
} from "../merge/integration-land-claim.js";
import type { DispatchLatencyObservation } from "../util/dispatch-latency.js";

/** Both identity columns, as the durable schema demands: a present, non-empty string. */
function expectNonEmptyIdentity(event: Record<string, unknown>, mutationType: string): void {
  expect(event.mutationType, mutationType).toBe(mutationType);
  expect(typeof event.agentId, `${mutationType}.agentId`).toBe("string");
  expect((event.agentId as string).length, `${mutationType}.agentId`).toBeGreaterThan(0);
  expect(typeof event.runId, `${mutationType}.runId`).toBe("string");
  expect((event.runId as string).length, `${mutationType}.runId`).toBeGreaterThan(0);
  // An invented identity is the other failure mode: `unknown` is what a filler writes and reads as data.
  for (const key of ["agentId", "runId"] as const) {
    expect(event[key], `${mutationType}.${key}`).not.toBe("unknown");
  }
}

function capturingHost() {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    host: { recordRunAuditEvent: (input: unknown) => { events.push(input as Record<string, unknown>); } },
  };
}

describe("RUFU-969: task:dispatch-latency-observed binds both identity columns", () => {
  const observation: DispatchLatencyObservation = {
    taskId: "RUFU-969",
    wakeOrigin: "periodic-backstop",
    phase: "admission",
    outcome: "refused",
    reasonCode: "capacity",
    observedMs: 5,
  };

  it("supplies a runId from the process identity when the caller holds no run context", () => {
    const { host, events } = capturingHost();
    expect(createDispatchLatencyRecorder({ host }).record(observation)).toBe(true);
    expect(events).toHaveLength(1);
    expectNonEmptyIdentity(events[0]!, "task:dispatch-latency-observed");
    // Honest about being unattributed: the fallback names the lane and the pid, never a fake run.
    expect(events[0]!.runId).toContain(String(process.pid));
    // The repair lives in row columns only: the metadata key set is untouched.
    expect(Object.keys(events[0]!.metadata as object).sort()).toEqual(
      ["observedMs", "outcome", "phase", "reasonCode", "taskId", "wakeOrigin"],
    );
  });

  it("prefers a caller-supplied runId over the process fallback", () => {
    const { host, events } = capturingHost();
    createDispatchLatencyRecorder({ host, runId: "real-run-42" }).record(observation);
    expect(events[0]!.runId).toBe("real-run-42");
  });
});

describe("RUFU-969: merge:integration-land-* binds both identity columns", () => {
  type Captured = { events: Array<Record<string, unknown>>; store: never };

  function leaseStore(acquireOutcome: "acquired" | "conflict"): Captured {
    const events: Array<Record<string, unknown>> = [];
    const store = {
      getAsyncLayer: () => ({ pid: 1 }),
      acquireWorkspaceLease: async () => acquireOutcome === "acquired"
        ? { outcome: "acquired", handle: { leaseKey: "k", owner: { taskId: "RUFU-969", nodeId: "n", incarnationId: "i" }, fenceToken: 1 } }
        : { outcome: "conflict", conflict: { taskId: "RUFU-OTHER" } },
      releaseWorkspaceLease: async () => true,
      recordRunAuditEvent: async (input: unknown) => { events.push(input as Record<string, unknown>); },
    };
    return { events, store: store as never };
  }

  for (const outcome of ["acquired", "conflict"] as const) {
    it(`records ${outcome === "acquired" ? INTEGRATION_LAND_ACQUIRED_EVENT : INTEGRATION_LAND_CONTENDED_EVENT} with a lane agent id and a synthetic run id`, async () => {
      const { events, store } = leaseStore(outcome);
      const result = await tryAcquireIntegrationLandClaim(store, {
        taskId: "RUFU-969",
        repoKey: "root",
        integrationBranch: "main",
      });
      if (result.outcome === "acquired") await result.claim.release();

      expect(events).toHaveLength(1);
      expectNonEmptyIdentity(
        events[0]!,
        outcome === "acquired" ? INTEGRATION_LAND_ACQUIRED_EVENT : INTEGRATION_LAND_CONTENDED_EVENT,
      );
      // The lane name is exported and fixed, so a query can name the emitter without reading source.
      expect(events[0]!.agentId).toBe(INTEGRATION_LAND_AUDIT_AGENT_ID);
      // AC4's closed three-key metadata shape gains no key from this repair.
      expect(Object.keys(events[0]!.metadata as object).sort()).toEqual(["holderTaskId", "outcome", "taskId"]);
      expect(events[0]!.target).toBe(integrationLandLeaseKey("root", "main"));
    });
  }

  it("never leaves the emit unawaited as an unhandled rejection when the sink refuses", async () => {
    const store = {
      getAsyncLayer: () => ({ pid: 1 }),
      acquireWorkspaceLease: async () => ({ outcome: "conflict", conflict: { taskId: "RUFU-OTHER" } }),
      recordRunAuditEvent: () => { throw new Error("sink exploded"); },
    } as never;
    const result = await tryAcquireIntegrationLandClaim(store, {
      taskId: "RUFU-969",
      repoKey: "root",
      integrationBranch: "main",
    });
    // The refusal is swallowed at the seam: a contended claim still answers with its holder.
    expect(result.outcome).toBe("conflict");
  });
});
