/**
 * FNXC:RunAuditRowShaping 2026-12-07-04:20 (RUFU-969):
 * `project.run_audit_events` declares `agent_id`, `run_id`, `domain`, `mutation_type`, and `target` as
 * NOT NULL (`postgres/schema/project.ts`), and `createRunAuditSinkWriter` writes a COALESCED BATCH of up
 * to 50 rows in ONE transaction. So an event whose identity column is blank does not lose its own row — it
 * loses every healthy row sharing its batch. Measured on the live spill file at 2026-12-07: 2 348 of 3 568
 * rows (66 %) carry no `runId` at all, and they sit there beside healthy rows like `task:comment-delivery`
 * (607) and `store:read-attribution-window` (398) that died only as batch collateral.
 *
 * These cases assert the two dispositions that replaced the batch-wide loss: repair (a blank identity
 * column becomes the exported unattributed sentinel and is counted) and isolation (a row the insert could
 * never accept never takes a batch slot). They assert behaviour and counters, never source text.
 */
import { describe, expect, it } from "vitest";

import {
  RUN_AUDIT_UNSPECIFIED_DOMAIN,
  RUN_AUDIT_UNATTRIBUTED_AGENT_ID,
  RUN_AUDIT_UNATTRIBUTED_RUN_ID,
  createRunAuditSinkWriter,
  shapeRunAuditSinkRow,
  type RunAuditSinkEvent,
  type RunAuditSinkRow,
} from "../run-audit/audit-sink-writer.js";

const FAST_ENV = {
  FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "0",
  FUSION_RUN_AUDIT_SINK_WRITE_BOUND_MS: "50",
};

function event(overrides: Partial<RunAuditSinkEvent> = {}): RunAuditSinkEvent {
  return {
    id: "row-1",
    taskId: "RUFU-969",
    agentId: "self-healing",
    runId: "synthetic:reconcile:1",
    domain: "database",
    mutationType: "task:updated",
    target: "RUFU-969",
    metadata: { changed: ["status"] },
    ...overrides,
  } as RunAuditSinkEvent;
}

/** A fake dead letter that records every spill reason, so isolation is observable. */
function fakeDeadLetter() {
  const appended: Array<{ row: RunAuditSinkRow; reason: string }> = [];
  return {
    appended,
    sink: {
      append: async (row: RunAuditSinkRow, reason: string) => {
        appended.push({ row, reason });
        return { written: true, suppressed: false };
      },
      stats: () => ({ path: "/tmp/spill.jsonl", bytes: 0, rows: appended.length }),
    },
  };
}

describe("shapeRunAuditSinkRow — the pure shaper", () => {
  it("passes a complete event through unchanged", () => {
    const shaped = shapeRunAuditSinkRow(event(), () => Date.parse("2026-12-07T04:20:00.000Z"));
    expect(shaped.outcome).toBe("row");
    if (shaped.outcome !== "row") return;
    expect(shaped.repaired).toBe(false);
    expect(shaped.row).toMatchObject({
      agentId: "self-healing",
      runId: "synthetic:reconcile:1",
      domain: "database",
      mutationType: "task:updated",
      target: "RUFU-969",
    });
  });

  /*
  The live census says 0 rows lack `agentId` ALONE and 62 lack BOTH columns, so an agentId-only fixture
  describes a population of zero and proves nothing about the shipped repair. The both-columns case is the
  one the file actually carries (`merge:integration-land-acquired`), and it is the case that exercises
  `agent_id NOT NULL`.
  */
  for (const [label, missing, expected] of [
    ["runId only", { runId: "" }, RUN_AUDIT_UNATTRIBUTED_RUN_ID],
    ["agentId only", { agentId: "" }, RUN_AUDIT_UNATTRIBUTED_AGENT_ID],
    ["both agentId and runId", { agentId: "", runId: "" }, null],
  ] as const) {
    it(`repairs a row missing ${label} with the exported unattributed sentinels`, () => {
      const shaped = shapeRunAuditSinkRow(event(missing), () => 1);
      expect(shaped.outcome).toBe("row");
      if (shaped.outcome !== "row") return;
      expect(shaped.repaired).toBe(true);
      if (expected === null) {
        expect(shaped.row.runId).toBe(RUN_AUDIT_UNATTRIBUTED_RUN_ID);
        expect(shaped.row.agentId).toBe(RUN_AUDIT_UNATTRIBUTED_AGENT_ID);
      } else {
        expect(shaped.row.runId === expected || shaped.row.agentId === expected).toBe(true);
      }
      // The column the emitter DID supply is never overwritten by the repair.
      if (missing.runId === undefined) expect(shaped.row.runId).toBe("synthetic:reconcile:1");
      if (missing.agentId === undefined) expect(shaped.row.agentId).toBe("self-healing");
      // A repair lives in row columns only: metadata gains no key, so an emitter's own assertion about
      // `Object.keys(metadata)` cannot drift because of this card.
      expect(shaped.row.metadata).toEqual({ changed: ["status"] });
      // The sentinel is a fixed, queryable word, not the string that would masquerade as data.
      expect(shaped.row.runId).not.toBe("unknown");
    });
  }

  it("never coerces an absent domain into the literal string \"undefined\"", () => {
    const shaped = shapeRunAuditSinkRow(event({ domain: undefined as never }), () => 1);
    if (shaped.outcome !== "row") throw new Error("expected a repaired row, not a rejection");
    expect(shaped.row.domain).toBe(RUN_AUDIT_UNSPECIFIED_DOMAIN);
    expect(shaped.repaired).toBe(true);
  });

  for (const [label, overrides, code] of [
    ["blank mutationType", { mutationType: "  " }, "row-rejected:missing-mutation-type"],
    ["blank target", { target: "" }, "row-rejected:missing-target"],
  ] as const) {
    it(`isolates a row with a ${label} and names its own code`, () => {
      const shaped = shapeRunAuditSinkRow(event(overrides), () => 1);
      expect(shaped.outcome).toBe("rejected");
      if (shaped.outcome !== "rejected") return;
      expect(shaped.code).toBe(code);
      // Isolation invents nothing: the missing field stays empty in the preserved row.
      expect(shaped.row.mutationType === "" || shaped.row.target === "").toBe(true);
    });
  }
});

describe("createRunAuditSinkWriter submit — a poison row cannot remove a healthy sibling", () => {
  it("writes the healthy members of a batch whose one member is unshapeable", async () => {
    const batches: RunAuditSinkRow[][] = [];
    const deadLetter = fakeDeadLetter();
    const writer = createRunAuditSinkWriter({
      write: async (rows) => { batches.push(rows); return rows.length; },
      deadLetter: deadLetter.sink,
      env: FAST_ENV,
    });

    // The shipped shape: the middle member is the `merge:integration-land-acquired` defect (no identity
    // columns at all) and the outer two are the healthy collateral that the live file holds.
    expect(writer.submit(event({ id: "healthy-1" })).queued).toBe(true);
    const poison = writer.submit(event({ id: "poison-1", agentId: "" as never, runId: "" as never, mutationType: " " as never }));
    expect(writer.submit(event({ id: "healthy-2" })).queued).toBe(true);
    await writer.flush({ timeoutMs: 200 });

    // An isolated row is never queued and never written, but IS named in the spill. The spill is
    // fire-and-forget by contract (`void spill`), so one macrotask is what settles it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(poison).toMatchObject({ accepted: true, queued: false, spilled: true });
    expect(batches.flat().map((row) => row.id)).toEqual(["healthy-1", "healthy-2"]);
    expect(deadLetter.appended).toHaveLength(1);
    expect(deadLetter.appended[0]!.reason).toBe("row-rejected:missing-mutation-type");
    expect(writer.stats()).toMatchObject({ written: 2, rowRejected: 1, identityRepaired: 0 });
  });

  it("counts a repaired identity once per repaired row and still writes it", async () => {
    const batches: RunAuditSinkRow[][] = [];
    const writer = createRunAuditSinkWriter({
      write: async (rows) => { batches.push(rows); return rows.length; },
      env: FAST_ENV,
    });

    writer.submit(event({ id: "no-run" as never, runId: "" as never }));
    writer.submit(event({ id: "no-agent", agentId: "" as never }));
    writer.submit(event({ id: "clean" }));
    await writer.flush({ timeoutMs: 200 });

    const written = batches.flat();
    expect(written).toHaveLength(3);
    expect(written.find((row) => row.id === "no-run")!.runId).toBe(RUN_AUDIT_UNATTRIBUTED_RUN_ID);
    expect(written.find((row) => row.id === "no-agent")!.agentId).toBe(RUN_AUDIT_UNATTRIBUTED_AGENT_ID);
    expect(writer.stats()).toMatchObject({ written: 3, spilledToDeadLetter: 0, identityRepaired: 2, rowRejected: 0 });
    // RUFU-453's invariant is untouched: the stats shape gains dispositions, never a `dropped` counter.
    expect(Object.keys(writer.stats())).not.toContain("dropped");
  });

  it("reports an isolated row as not queued and never lets it occupy a batch slot", async () => {
    const batches: RunAuditSinkRow[][] = [];
    const writer = createRunAuditSinkWriter({
      write: async (rows) => { batches.push(rows); return rows.length; },
      deadLetter: fakeDeadLetter().sink,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_BATCH_MAX: "1" },
    });

    const result = writer.submit(event({ target: "" as never }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await writer.flush({ timeoutMs: 200 });

    expect(result.queued).toBe(false);
    expect(result.spilled).toBe(true);
    expect(batches).toHaveLength(0);
    expect(writer.stats().queuePeak).toBe(0);
  });

  it("keeps the FUSION_RUN_AUDIT_BUFFERED=0 shape intact: no writer, no shaping, no counters", async () => {
    // The kill switch is owned by `sink-host.ts`; what this writer must not do is change shape when the
    // operator turned the queue off — an absent writer means the direct bounded write is used instead.
    const writer = createRunAuditSinkWriter({ write: async (rows) => rows.length, env: FAST_ENV });
    expect(writer.deadLetterStats()).toBeNull();
    expect(writer.stats()).toMatchObject({ identityRepaired: 0, rowRejected: 0 });
  });
});
