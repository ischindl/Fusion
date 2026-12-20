import { describe, expect, it, vi } from "vitest";
import {
  classifyPartitionReconciliationFailure,
  classifyPartitionRekeyRequirement,
  decidePartitionDegradedBinding,
  describePartitionReconciliationRefusal,
  ProjectPartitionRekeyError,
  rekeyFallbackProjectPartition,
  type ProjectPartitionOwnership,
} from "../../postgres/migration-stamping.js";

/**
 * FNXC:ProjectPartitionRekey 2026-12-03-15:13 (RUFU-1326):
 * A registered project whose `local-*` fallback partition holds zero rows still re-entered partition
 * promotion on EVERY boot, and promotion's first statement is the contended
 * `fusion:sqlite-migration-state` advisory lock under a 20 s bound. Losing that race threw a plain
 * postgres error, the caller keyed its binding decision on the ERROR CLASS rather than on ownership, and
 * the project booted with no engine at all — measured on /home/schindler/git/stash, four projects
 * refusing inside one minute. These cases pin the two halves of the repair: emptiness is measured before
 * the lock is requested, and the binding after a failure is decided by a read.
 *
 * No PostgreSQL here: every case runs on a recording fake, so the emptiness decision, the classification,
 * and the refusal sentence are all asserted without a server.
 */

const FALLBACK = "local-5123793eb34f0b2c7ce430d4";
const REGISTERED = "proj_203869387892476c";

function statementText(query: unknown): string {
  const raw = (query as { queryChunks?: Array<{ value: string[] }>; value?: string }).value;
  if (typeof raw === "string") return raw;
  return (query as { queryChunks?: Array<{ value: string[] }> }).queryChunks
    ?.flatMap((chunk) => chunk.value).join("") ?? String(raw ?? "");
}

interface OwnershipScript {
  /** Per-relation existence answers, keyed by the relation named in the read. */
  relations: Record<string, { fallback: boolean; registered: boolean }>;
  stateTableExists?: boolean;
  /** Makes the ownership read itself die, which is the fail-closed case. */
  fail?: boolean;
}

function scriptedDb(script: OwnershipScript) {
  const execute = vi.fn(async (query: unknown) => {
    const text = statementText(query);
    if (script.fail) throw new Error("canceling statement due to lock timeout");
    if (text.includes("information_schema.columns")) {
      return Object.keys(script.relations).map((table) => ({ schema: "project", table }));
    }
    if (text.includes("to_regclass('public.fusion_sqlite_migrations')")) {
      return [{ exists: script.stateTableExists === true }];
    }
    /*
    FNXC:ProjectPartitionRekey 2026-12-20-18:40 (RUFU-1324):
    The ownership sweep is ONE batched UNION ALL statement (readPartitionOwnership): each arm
    carries `AS relation,` plus the per-relation fallback/registered EXISTS pair. The fake
    answers it with one row per scripted relation (plus the state-table row when the script
    says the table exists), mirroring the old per-relation branch's answers without issuing
    N statements.
    */
    if (text.includes(" AS relation,")) {
      const rows = Object.entries(script.relations).map(([table, value]) => ({
        relation: `project.${table}`,
        fallback: value.fallback,
        registered: value.registered,
      }));
      if (script.stateTableExists) {
        rows.push({ relation: "public.fusion_sqlite_migrations", fallback: false, registered: true });
      }
      return rows;
    }
    return [];
  });
  return { execute };
}

function emptyFallbackDb() {
  return scriptedDb({
    relations: {
      tasks: { fallback: false, registered: true },
      missions: { fallback: false, registered: true },
    },
    stateTableExists: true,
  });
}

function heldFallbackDb() {
  return scriptedDb({
    relations: { tasks: { fallback: true, registered: false } },
    stateTableExists: true,
  });
}

function ownership(overrides: Partial<ProjectPartitionOwnership> = {}): ProjectPartitionOwnership {
  return {
    fallbackProjectId: FALLBACK,
    registeredProjectId: REGISTERED,
    fallbackOwnedRows: false,
    registeredOwnedRows: true,
    ownershipByRelation: { "project.tasks": { fallback: false, registered: true } },
    ...overrides,
  };
}

describe("partition rekey requirement measured before the boot lock", () => {
  it("reports an empty fallback partition without asking for the migration lock", async () => {
    const db = emptyFallbackDb();
    expect(await classifyPartitionRekeyRequirement(db, FALLBACK, REGISTERED)).toBe("empty-fallback");
    // The requirement read is read-only: it never opens the promotion transaction.
    expect(db.execute.mock.calls.every(([query]) => !statementText(query).includes("pg_advisory_xact_lock"))).toBe(true);
  });

  it("reports a held fallback partition, which is exactly the case that must still queue on the lock", async () => {
    expect(await classifyPartitionRekeyRequirement(heldFallbackDb(), FALLBACK, REGISTERED)).toBe("needed");
  });

  it("reports unknown when the read dies, and unknown never means skip", async () => {
    const db = scriptedDb({ relations: { tasks: { fallback: false, registered: true } }, fail: true });
    expect(await classifyPartitionRekeyRequirement(db, FALLBACK, REGISTERED)).toBe("unknown");
  });

  it("reports unknown for a db that cannot answer a read at all", async () => {
    expect(await classifyPartitionRekeyRequirement({}, FALLBACK, REGISTERED)).toBe("unknown");
  });

  it("skips promotion entirely for an empty fallback, so the boot lock is never requested", async () => {
    const db = emptyFallbackDb();
    const transaction = vi.fn(async (callback: (tx: { execute: unknown }) => Promise<unknown>) =>
      callback({ execute: db.execute }));

    await expect(rekeyFallbackProjectPartition({ ...db, transaction } as never, FALLBACK, REGISTERED)).resolves.toBe(false);
    expect(transaction).not.toHaveBeenCalled();
    expect(db.execute.mock.calls.some(([query]) => statementText(query).includes("advisory"))).toBe(false);
  });

  it("still runs the locked promotion path when the fallback holds rows", async () => {
    const db = heldFallbackDb();
    const statements: string[] = [];
    const transaction = vi.fn(async (callback: (tx: { execute: (q: unknown) => Promise<unknown> }) => Promise<unknown>) =>
      callback({
        execute: async (query: unknown) => {
          const text = statementText(query);
          // The bounded lock prepends a transaction-local `set_config('lock_timeout', …)`; the invariant
          // under test is the ORDER of the semantic statements, matching migration-stamping-lock-order.
          if (!text.includes("set_config('lock_timeout'")) statements.push(text);
          return db.execute(query);
        },
      }));

    await rekeyFallbackProjectPartition({ ...db, transaction } as never, FALLBACK, REGISTERED);
    expect(transaction).toHaveBeenCalledTimes(1);
    // The lock stays the first statement of the transaction — the pre-pass did not move it.
    expect(statements[0]).toContain("fusion:sqlite-migration-state");
  });
});

describe("partition reconciliation failure is named by class, never by store text", () => {
  it("names our own bounded acquisition as the cause, not the cancellation underneath it", () => {
    const acquisition = new Error(
      "Timed out after 20000ms waiting for the fusion:sqlite-migration-state advisory lock — another session is holding it",
      { cause: new Error("canceling statement due to lock timeout") },
    );
    expect(classifyPartitionReconciliationFailure(acquisition)).toBe("lock-acquisition-timeout");
  });

  it("names a bare cancellation when no acquisition bound is in the chain", () => {
    expect(classifyPartitionReconciliationFailure(new Error("Failed query: UPDATE ...\nparams: ")))
      .toBe("unknown");
    expect(classifyPartitionReconciliationFailure(
      new Error("Failed query", { cause: new Error("canceling statement due to lock timeout") }),
    )).toBe("statement-cancelled");
  });

  it("names a transport failure and a typed rekey refusal", () => {
    expect(classifyPartitionReconciliationFailure(new Error("connect ECONNREFUSED 127.0.0.1:54321")))
      .toBe("connection-failed");
    expect(classifyPartitionReconciliationFailure(
      new ProjectPartitionRekeyError("unsupported-unique-metadata", ownership(), "project.tasks.x"),
    )).toBe("rekey-refused");
  });
});

describe("the degraded binding is decided by measured ownership", () => {
  it("binds the registered partition when an infrastructure failure meets a provably empty fallback", async () => {
    const failure = new Error(
      "Timed out after 20000ms waiting for the fusion:sqlite-migration-state advisory lock — another session is holding it",
      { cause: new Error("canceling statement due to lock timeout") },
    );
    const decision = await decidePartitionDegradedBinding(emptyFallbackDb(), FALLBACK, REGISTERED, failure);
    expect(decision).toEqual({
      target: "registered",
      causeKind: "lock-acquisition-timeout",
      fallbackRows: "empty",
    });
  });

  it("binds the fallback partition when the rows really are still there", async () => {
    const decision = await decidePartitionDegradedBinding(
      heldFallbackDb(), FALLBACK, REGISTERED, new Error("canceling statement due to statement timeout"),
    );
    expect(decision.target).toBe("fallback");
    expect(decision.fallbackRows).toBe("held");
  });

  it("refuses when the ownership read itself dies — a missing answer is never an all-clear", async () => {
    const db = scriptedDb({ relations: { tasks: { fallback: false, registered: true } }, fail: true });
    const decision = await decidePartitionDegradedBinding(db, FALLBACK, REGISTERED, new Error("canceling statement due to lock timeout"));
    expect(decision).toEqual({ target: "refuse", causeKind: "statement-cancelled", fallbackRows: "unreadable" });
  });

  it("refuses when neither partition holds rows, so nothing can be credited to a binding", async () => {
    const db = scriptedDb({ relations: { tasks: { fallback: false, registered: false } } });
    const decision = await decidePartitionDegradedBinding(db, FALLBACK, REGISTERED, new Error("boom"));
    expect(decision.target).toBe("refuse");
    expect(decision.fallbackRows).toBe("empty");
  });

  it("keeps a typed rekey refusal on its own pre-transaction snapshot and reads nothing", async () => {
    const db = emptyFallbackDb();
    const decision = await decidePartitionDegradedBinding(
      db, FALLBACK, REGISTERED,
      new ProjectPartitionRekeyError("unsupported-unique-metadata", ownership({ fallbackOwnedRows: true }), "project.tasks.uq"),
    );
    expect(decision).toEqual({ target: "fallback", causeKind: "rekey-refused", fallbackRows: "held" });
    expect(db.execute).not.toHaveBeenCalled();
  });
});

describe("the operator sentence names the cause and the measurement", () => {
  it("carries both enums and no store error text", () => {
    const decision = { target: "refuse" as const, causeKind: "lock-acquisition-timeout" as const, fallbackRows: "unreadable" as const };
    const sentence = describePartitionReconciliationRefusal({
      rootDir: "/home/schindler/git/stash",
      fallbackProjectId: FALLBACK,
      registeredProjectId: REGISTERED,
      decision,
    });
    expect(sentence).toContain("cause: lock-acquisition-timeout");
    expect(sentence).toContain("fallback rows: unreadable");
    expect(sentence).toContain(FALLBACK);
    expect(sentence).not.toContain("postgres://");
  });
});
