/*
FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
The review lane produced zero approvals on 2026-11-29 because every live attempt row was an unattributable
zombie: 10 rows held RunFusion's whole review lane with `status='running'`, expired leases and no session
behind them, and 5 071 rows table-wide carried `claim_run_id IS NULL`. Two defects are pinned here, both
invisible to a typecheck because each half was individually well-typed:

1. The store-level entry point of the ledger declared FEWER fields than the writer it forwards to, so the
   dispatch sweep — the table's only production writer — could not pass the attribution the column exists for.
   The assertions below map the bound VALUE to the named COLUMN of the real INSERT, because "the claim string
   appears somewhere in the statement" would also be satisfied by a value that landed in the wrong slot.
2. The reap's lease test grew an attribution dependency by accident (`claim_run_id` is read nowhere in the
   decision), so `isReviewerRunLeaseDefended` is asserted as a truth table over the LEASE ONLY: absent,
   unparseable, expired, future — and a claimed/unclaimed row at the same instant must answer identically.

No PostgreSQL here: the writer's statement shape is asserted through a fake transaction, and the reap
predicate is pure. The index-level consequences of the same columns live in
`packages/core/src/__tests__/postgres/work-item-claim-lease.pg.test.ts`.
*/
import { describe, expect, it, vi } from "vitest";
import {
  isReviewerRunLeaseDefended,
  openReviewerRunForTask,
  REVIEWER_RUN_CLAIM_LEASE_MS,
} from "../reviewer-run-ledger.js";

/**
 * Flattens a drizzle `SQL` object into statement text plus its bound parameters, positionally.
 * Literal SQL arrives in `StringChunk`s (a `value` that is an array of strings); every interpolated value
 * arrives as the bare primitive between them — INCLUDING a `null`, which shows up as a nullish chunk and is
 * the reason a naive "skip what you cannot read" walk silently shifts every later column onto its
 * neighbour's value. Building the two lists in one pass is what lets `boundColumns` below name a column and
 * read ITS value.
 */
function captureStatement(query: unknown): { text: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const bind = (value: unknown): void => {
    parts.push("?");
    params.push(value);
  };
  const walk = (node: unknown): void => {
    if (node === null || node === undefined) {
      bind(null);
      return;
    }
    if (typeof node !== "object") {
      bind(node);
      return;
    }
    const asRecord = node as { queryChunks?: unknown; value?: unknown };
    if (Array.isArray(asRecord.queryChunks)) {
      for (const chunk of asRecord.queryChunks) walk(chunk);
      return;
    }
    if (Array.isArray(asRecord.value) && asRecord.value.every((part) => typeof part === "string")) {
      parts.push(asRecord.value.join(""));
      return;
    }
    if (typeof asRecord.value === "string") {
      parts.push(asRecord.value);
      return;
    }
    bind(null);
  };
  walk(query);
  return { text: parts.join(""), params };
}

/**
 * Maps the INSERT's column names onto their values by POSITION. The VALUES list is NOT all parameters —
 * `status` is written as the literal `'running'` — so the entries are walked in order and only a `?` consumes
 * a bound parameter. Mapping by the raw parameter index instead would shift every column after `status` onto
 * its neighbour's value, which is exactly the defect (a value landing in the wrong slot) this map exists to
 * catch.
 */
function boundColumns(statement: { text: string; params: unknown[] }): Map<string, unknown> {
  const columnList = /INSERT INTO project\.task_reviewer_runs\s*\(([^)]*)\)/i.exec(statement.text)?.[1];
  const valueList = /VALUES\s*\(([^)]*)\)/i.exec(statement.text)?.[1];
  expect(columnList, `no column list in ${statement.text}`).toBeTruthy();
  expect(valueList, `no VALUES list in ${statement.text}`).toBeTruthy();
  const names = columnList!.split(",").map((part) => part.trim());
  const entries = valueList!.split(",").map((part) => part.trim());
  // No entry in this statement contains a comma, so a length mismatch means the INSERT grew a shape this
  // reader must be updated for rather than mis-attributing a value one column over.
  expect(entries).toHaveLength(names.length);
  let nextParam = 0;
  return new Map(names.map((name, index) => {
    const entry = entries[index]!;
    if (entry !== "?") return [name, entry.replace(/'/g, "")];
    const value = statement.params[nextParam];
    nextParam += 1;
    return [name, value ?? null];
  }));
}

function fakeStore(calls: Array<{ text: string; params: unknown[] }>, projectId = "proj-review") {
  const tx = {
    execute: vi.fn(async (query: unknown) => {
      const statement = captureStatement(query);
      calls.push(statement);
      // The INSERT's `RETURNING id` — a row came back, which is how the caller reads `created: true`.
      return [{ id: "revrun_RUFU-1_r1_2026-11-29T20:00:00.000Z" }];
    }),
  };
  return {
    asyncLayer: {
      projectId,
      transactionImmediate: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
    },
  };
}

const AT = "2026-11-29T20:00:00.000Z";
const BASE_INPUT = {
  taskId: "RUFU-1",
  boardId: "builtin:coding",
  reviewerAgentId: "agent-reviewer",
  reworkRound: 1,
  at: AT,
};

describe("openReviewerRunForTask threads the claim identity it is given", () => {
  it("binds a caller-supplied claim run id to the claim_run_id column", async () => {
    const calls: Array<{ text: string; params: unknown[] }> = [];
    const claimRunId = "review-dispatch:RUFU-1:r1:2026-11-29T20:00:00.000Z";

    const opened = await openReviewerRunForTask(fakeStore(calls) as never, { ...BASE_INPUT, claimRunId });

    expect(opened.created).toBe(true);
    const insert = calls.find((call) => call.text.includes("INSERT INTO project.task_reviewer_runs"));
    expect(insert, "the ledger wrote no attempt row").toBeTruthy();
    const columns = boundColumns(insert!);
    // The whole defect was this one cell: the writer supported the column, the entry point hid the parameter.
    expect(columns.get("claim_run_id")).toBe(claimRunId);
    expect(columns.get("lease_owner")).toBe(BASE_INPUT.reviewerAgentId);
    // Proof that the column→value map resolves a literal as well as a parameter: were `status` mis-parsed,
    // every assertion above would be reading a shifted list and could pass on the wrong cells.
    expect(columns.get("status")).toBe("running");
  });

  it("still arms a lease window for an unattributed caller, so an open row always carries a deadline", async () => {
    const calls: Array<{ text: string; params: unknown[] }> = [];

    await openReviewerRunForTask(fakeStore(calls) as never, BASE_INPUT);

    const insert = calls.find((call) => call.text.includes("INSERT INTO project.task_reviewer_runs"));
    const columns = boundColumns(insert!);
    expect(columns.get("claim_run_id")).toBeNull();
    // The lease is the half the reap actually reads, so it must not depend on having a claim to name.
    expect(columns.get("lease_expires_at")).toBe(new Date(Date.parse(AT) + REVIEWER_RUN_CLAIM_LEASE_MS).toISOString());
  });

  it("forwards an explicit lease window instead of overwriting it with the default", async () => {
    const calls: Array<{ text: string; params: unknown[] }> = [];
    const leaseExpiresAt = "2026-11-29T23:59:59.000Z";

    await openReviewerRunForTask(fakeStore(calls) as never, { ...BASE_INPUT, leaseExpiresAt });

    const columns = boundColumns(calls.find((call) => call.text.includes("INSERT INTO"))!);
    expect(columns.get("lease_expires_at")).toBe(leaseExpiresAt);
  });
});

/*
The reap's guard, stated as the closed set it is. `claim_run_id` is deliberately absent from this object
shape's inputs: the predicate must answer the same way for an attributed and an unattributed row, which is
the property that turned "slow to reap" into "never reaps" when it was inverted in practice by a writer that
could not attribute anything.
*/
describe("isReviewerRunLeaseDefended reads the lease and nothing else", () => {
  const NOW = Date.parse("2026-11-29T21:00:00.000Z");

  it("defends only a lease that is genuinely ahead of the clock", () => {
    expect(isReviewerRunLeaseDefended({ leaseExpiresAt: new Date(NOW + 1).toISOString() }, NOW)).toBe(true);
  });

  it("refuses to defend an expired lease, attributed or not", () => {
    const expired = new Date(NOW - 1).toISOString();
    expect(isReviewerRunLeaseDefended({ leaseExpiresAt: expired }, NOW)).toBe(false);
    expect(isReviewerRunLeaseDefended({ leaseExpiresAt: expired, claimRunId: null }, NOW)).toBe(false);
    expect(isReviewerRunLeaseDefended({ leaseExpiresAt: expired, claimRunId: "run-abc" }, NOW)).toBe(false);
  });

  it("treats an absent lease as no defence, never as an unknown that must be waited out", () => {
    // Pre-migration-0100 rows and callers that armed no window: 5 071 rows on the measured host.
    expect(isReviewerRunLeaseDefended({ leaseExpiresAt: null }, NOW)).toBe(false);
    expect(isReviewerRunLeaseDefended({}, NOW)).toBe(false);
  });

  it("treats an unreadable lease as no defence", () => {
    expect(isReviewerRunLeaseDefended({ leaseExpiresAt: "not a timestamp" }, NOW)).toBe(false);
  });

  it("never consults attribution", () => {
    const future = new Date(NOW + 60_000).toISOString();
    expect(isReviewerRunLeaseDefended({ leaseExpiresAt: future }, NOW))
      .toBe(isReviewerRunLeaseDefended({ leaseExpiresAt: future, claimRunId: "run-abc" }, NOW));
  });
});
