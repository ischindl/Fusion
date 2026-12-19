import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  __resetSchemaMutationLockRequestCountsForTests,
  acquireSchemaMutationLocks,
  getSchemaMutationLockRequestCounts,
} from "../postgres/advisory-locks.js";
import {
  extractQueryText,
  isProvablyReadOnlyStatement,
  probeSchemaBaselineGap,
  readAppliedMarkersLockFree,
  type SchemaBaselineHandle,
  type SchemaGapReason,
} from "../postgres/schema-gap-probe.js";

/*
FNXC:SchemaGapProbeTests 2026-12-18-21:56 (RUFU-1272):
DB-free unit tests for the lock-free marker reader and the advisory-request counter. Every case
runs against an injected fake handle that records the statements it was given, so the no-DDL
property is asserted from the recorded list rather than from a green build.
*/

type RecordedCall = { text: string };

function fakeHandle(responder: (text: string) => unknown): {
  handle: SchemaBaselineHandle;
  calls: RecordedCall[];
  gaps: SchemaGapReason[];
} {
  const calls: RecordedCall[] = [];
  const gaps: SchemaGapReason[] = [];
  const handle: SchemaBaselineHandle = {
    async execute(query) {
      const text = extractQueryText(query);
      calls.push({ text });
      return responder(text);
    },
    recordGap(reason) {
      gaps.push(reason);
    },
  };
  return { handle, calls, gaps };
}

describe("advisory-request counter (RUFU-1272 Step 1)", () => {
  it("counts one request per key per acquisition attempt", async () => {
    __resetSchemaMutationLockRequestCountsForTests();
    const fakeTx = {
      execute: async (query: unknown) => {
        extractQueryText(query as Parameters<typeof extractQueryText>[0]);
        return [];
      },
    };

    await acquireSchemaMutationLocks(fakeTx as never);
    expect(getSchemaMutationLockRequestCounts()).toEqual({
      sqliteMigrationState: 1,
      schemaApplier: 1,
    });

    await acquireSchemaMutationLocks(fakeTx as never);
    expect(getSchemaMutationLockRequestCounts()).toEqual({
      sqliteMigrationState: 2,
      schemaApplier: 2,
    });

    __resetSchemaMutationLockRequestCountsForTests();
    expect(getSchemaMutationLockRequestCounts()).toEqual({
      sqliteMigrationState: 0,
      schemaApplier: 0,
    });
  });
});

describe("lock-free marker read (RUFU-1272 Step 1)", () => {
  it("reports the table absent as a gap and executes no write when the table does not exist", async () => {
    const { handle, calls, gaps } = fakeHandle(() => [{ present: false }]);

    const result = await readAppliedMarkersLockFree(handle, "fusion_schema_migrations");

    expect(result).toEqual({ applied: [], tableAbsent: true });
    expect(gaps).toEqual(["bookkeeping-table-absent"]);
    // Every recorded statement is a catalog read; none is DDL or a marker write.
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.text.toUpperCase().startsWith("SELECT")).toBe(true);
    }
  });

  it("returns the recorded marker set when the table exists", async () => {
    const { handle, calls, gaps } = fakeHandle((text) => {
      if (text.includes("to_regclass")) return [{ present: true }];
      return [{ version: "0000" }, { version: "0106" }];
    });

    const result = await readAppliedMarkersLockFree(handle, "fusion_schema_migrations");

    expect(result).toEqual({ applied: ["0000", "0106"], tableAbsent: false });
    expect(gaps).toEqual([]);
    expect(calls.some((call) => call.text.includes("fusion_schema_migrations"))).toBe(true);
  });

  it("treats an unreadable existence probe as absent, never as current", async () => {
    const { handle, gaps } = fakeHandle(() => {
      throw new Error("permission denied for schema public");
    });

    await expect(readAppliedMarkersLockFree(handle, "fusion_schema_migrations")).rejects.toThrow(
      "permission denied",
    );
    // The reader does not swallow the throw; the probe entry point maps it to probe-unreadable.
    expect(gaps).toEqual([]);
  });
});

describe("query text extraction (RUFU-1272 Step 1)", () => {
  it("recovers the statement text of a raw and a templated statement", () => {
    expect(extractQueryText(sql.raw("CREATE TABLE IF NOT EXISTS public.t (id int)"))).toBe(
      "CREATE TABLE IF NOT EXISTS public.t (id int)",
    );
    const templated = extractQueryText(sql`SELECT version FROM public.${sql.identifier("fusion_schema_migrations")} WHERE version = ${"0000"}`);
    expect(templated.toUpperCase().startsWith("SELECT VERSION FROM PUBLIC.")).toBe(true);
    expect(templated).toContain("?");
  });
});

describe("probe read-only whitelist (RUFU-1272 Step 3)", () => {
  it("allows plain catalog SELECTs and refuses every write or lock shape", () => {
    expect(isProvablyReadOnlyStatement("SELECT to_regclass('project.tasks') IS NOT NULL AS present")).toBe(true);
    expect(isProvablyReadOnlyStatement("SELECT version FROM public.fusion_schema_migrations ORDER BY version")).toBe(true);
    expect(isProvablyReadOnlyStatement("SELECT 1 FROM project.reports WHERE project_id IN ('', '__legacy_unscoped__')")).toBe(true);

    for (const refused of [
      "INSERT INTO public.fusion_schema_migrations (version) VALUES ('0000')",
      "CREATE TABLE IF NOT EXISTS project.t (id int)",
      "ALTER TABLE project.t ADD COLUMN c text",
      "DROP INDEX project.i",
      "WITH x AS (SELECT 1) SELECT * FROM x",
      "DO $$ BEGIN END $$",
      "SELECT pg_advisory_xact_lock(1)",
      "SELECT set_config('fusion.project_id', 'p', true)",
      "SELECT * FROM project.tasks FOR UPDATE",
      "SELECT * FROM project.tasks FOR NO KEY UPDATE",
      "SELECT * FROM project.tasks FOR KEY SHARE",
      "SELECT * INTO project.copy FROM project.tasks",
      "SELECT nextval('project.seq')",
      "SELECT setval('project.seq', 1)",
      "",
    ]) {
      expect(isProvablyReadOnlyStatement(refused), refused).toBe(false);
    }
  });
});

describe("probe entry point (RUFU-1272 Step 3)", () => {
  function fakeDb(responder: (text: string) => unknown): {
    db: { execute(query: Parameters<typeof extractQueryText>[0]): Promise<unknown> };
    calls: string[];
  } {
    const calls: string[] = [];
    return {
      db: {
        async execute(query) {
          const text = extractQueryText(query);
          calls.push(text);
          return responder(text);
        },
      },
      calls,
    };
  }

  it("reports a healthy pass as needing no repair and passes the marker set through", async () => {
    const { db, calls } = fakeDb((text) => (text.includes("to_regnamespace") ? [{ present: true }] : [{ version: "0000" }]));
    const outcome = await probeSchemaBaselineGap({
      db,
      bookkeepingTable: "fusion_schema_migrations",
      applicationSchemas: ["project", "central", "archive"],
      runBody: async (handle) => {
        const markers = await handle.execute(sql`SELECT version FROM public.fusion_schema_migrations`);
        expect(markers).toEqual([{ version: "0000" }]);
        return { schemaChanged: false, applied: ["0000"] };
      },
    });
    expect(outcome.needsRepair).toBe(false);
    expect([...outcome.gaps]).toEqual([]);
    expect(outcome.applied).toEqual(["0000"]);
    // the application-schema probe and the body read both ran as plain SELECTs
    expect(calls.every((text) => text.toUpperCase().startsWith("SELECT"))).toBe(true);
  });

  it("refuses a body write as the marker-set-incomplete gap without executing it", async () => {
    const { db, calls } = fakeDb(() => [{ present: true }]);
    const outcome = await probeSchemaBaselineGap({
      db,
      bookkeepingTable: "fusion_schema_migrations",
      applicationSchemas: ["project", "central", "archive"],
      runBody: async (handle) => {
        const result = await handle.execute(sql.raw("INSERT INTO public.fusion_schema_migrations (version) VALUES ('0000')"));
        expect(result).toEqual([]);
        return { schemaChanged: true, applied: [] };
      },
    });
    expect(outcome.needsRepair).toBe(true);
    expect([...outcome.gaps]).toEqual(["marker-set-incomplete"]);
    // the refused write never reached the underlying connection
    expect(calls.some((text) => text.includes("INSERT"))).toBe(false);
  });

  it("honours a gap recorded by the body and a schemaChanged flag without any gap", async () => {
    const { db } = fakeDb(() => [{ present: true }]);
    const recorded = await probeSchemaBaselineGap({
      db,
      bookkeepingTable: "fusion_schema_migrations",
      applicationSchemas: ["project", "central", "archive"],
      runBody: async (handle) => {
        handle.recordGap("hook-predicate-red");
        return { schemaChanged: false, applied: [] };
      },
    });
    expect(recorded.needsRepair).toBe(true);
    expect([...recorded.gaps]).toEqual(["hook-predicate-red"]);

    const changed = await probeSchemaBaselineGap({
      db,
      bookkeepingTable: "fusion_schema_migrations",
      applicationSchemas: ["project", "central", "archive"],
      runBody: async () => ({ schemaChanged: true, applied: [] }),
    });
    expect(changed.needsRepair).toBe(true);
    expect([...changed.gaps]).toEqual([]);
  });

  it("maps an absent application schema and a throwing body to gaps, never to current", async () => {
    const absentSchema = await probeSchemaBaselineGap({
      db: fakeDb(() => [{ present: false }]).db,
      bookkeepingTable: "fusion_schema_migrations",
      applicationSchemas: ["project", "central", "archive"],
      runBody: async () => ({ schemaChanged: false, applied: [] }),
    });
    expect(absentSchema.needsRepair).toBe(true);
    expect([...absentSchema.gaps]).toEqual(["application-schema-absent"]);

    const throwing = await probeSchemaBaselineGap({
      db: fakeDb(() => [{ present: true }]).db,
      bookkeepingTable: "fusion_schema_migrations",
      applicationSchemas: ["project", "central", "archive"],
      runBody: async () => {
        throw new Error("permission denied for schema project");
      },
    });
    expect(throwing.needsRepair).toBe(true);
    expect([...throwing.gaps]).toContain("probe-unreadable");
  });

  it("probes every ensured namespace: a missing central or archive schema is a gap even when project exists", async () => {
    /*
    FNXC:ProbeSchemaTripwire 2026-12-18-22:31 (RUFU-1272):
    The locked branch creates project, central AND archive unconditionally (FN-8051), so the
    probe must prove all three. The Krok 0 F-2 trap: probing only `project` would let a database
    that lost central or archive probe-skip the pair forever. The fake answers present for the
    first namespace probe and absent for the rest, modelling a database that kept only `project`.
    */
    let namespaceProbeCount = 0;
    const { db } = fakeDb((text) => {
      if (text.includes("to_regnamespace")) {
        namespaceProbeCount += 1;
        return [{ present: namespaceProbeCount === 1 }];
      }
      return [{ version: "0000" }];
    });
    const outcome = await probeSchemaBaselineGap({
      db,
      bookkeepingTable: "fusion_schema_migrations",
      applicationSchemas: ["project", "central", "archive"],
      runBody: async () => ({ schemaChanged: false, applied: ["0000"] }),
    });
    expect(namespaceProbeCount).toBe(3);
    expect(outcome.needsRepair).toBe(true);
    expect([...outcome.gaps]).toEqual(["application-schema-absent"]);
  });
});
