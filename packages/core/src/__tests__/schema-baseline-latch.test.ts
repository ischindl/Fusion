import { beforeEach, describe, expect, it } from "vitest";
import type { ResolvedBackend } from "../postgres/backend-resolver.js";
import {
  applySchemaBaselineOncePerProcess,
  resetSchemaBaselineLatch,
  schemaBaselineLatchKey,
} from "../postgres/schema-baseline-latch.js";

/*
FNXC:SchemaBaselineLatch 2026-11-30-07:22:
The reported failure was one project (the RunFusion board) but the invariant is general: within one
process, ANY number of boots against ONE schema target applies the cluster-wide baseline exactly once,
and boots against DIFFERENT targets each apply it. Both directions are asserted because each half breaks
differently — over-deduping starves a real second database of its schema, under-deduping is the convoy
that killed 20 lane-runtime boots on the production engine (`Timed out after 20000ms waiting for the
fusion:sqlite-migration-state advisory lock`, `backend.schemaBackend FAILED after 21140ms`).

The latch is a memo, so the shapes that turn a memo into an outage are asserted here rather than left to
luck: a remembered failure, a joiner that proceeds before the schema exists, and a key that dedupes two
different clusters.
*/

function backend(url: string | null, migrationUrl: string | null = null): ResolvedBackend {
  return {
    mode: url ? "external" : "embedded",
    runtimeUrl: url,
    migrationUrl,
    migrationUrlOverridden: migrationUrl !== null,
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Counts baseline runs. Gated mode holds each run open so a case can observe the latch WHILE an apply
 * is still in flight; ungated mode settles it immediately for sequential assertions.
 */
function makeApply(options: { rejectFirst?: boolean; gated?: boolean } = {}) {
  const calls: Array<{ started: number; release: () => void }> = [];
  let next = 0;
  const fn = async () => {
    const started = next++;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    calls.push({ started, release });
    if (!options.gated) release();
    await gate;
    if (options.rejectFirst && started === 0) throw new Error("ddl refused");
    return { applied: true };
  };
  return { fn, calls };
}

describe("schema baseline latch", () => {
  beforeEach(() => {
    resetSchemaBaselineLatch();
  });

  describe("Surface Enumeration — every shape that reaches the latch", () => {
    it("applies once for repeated boots against the same target", async () => {
      const key = schemaBaselineLatchKey(backend("postgresql://user:pw@db.host:5432/fusion"), null);
      const { fn, calls } = makeApply();

      const first = await applySchemaBaselineOncePerProcess(key, fn);
      const second = await applySchemaBaselineOncePerProcess(key, fn);
      const third = await applySchemaBaselineOncePerProcess(key, fn);

      expect(first.ran).toBe(true);
      expect(second.ran).toBe(false);
      expect(third.ran).toBe(false);
      expect(calls).toHaveLength(1);
    });

    it("applies once per DISTINCT target — two databases are not one schema", async () => {
      const a = schemaBaselineLatchKey(backend("postgresql://u:p@db.host:5432/fusion_a"), null);
      const b = schemaBaselineLatchKey(backend("postgresql://u:p@db.host:5432/fusion_b"), null);
      const { fn, calls } = makeApply();

      expect((await applySchemaBaselineOncePerProcess(a, fn)).ran).toBe(true);
      expect((await applySchemaBaselineOncePerProcess(a, fn)).ran).toBe(false);
      expect((await applySchemaBaselineOncePerProcess(b, fn)).ran).toBe(true);
      expect(calls).toHaveLength(2);
    });

    it("derives an embedded target from its data directory when no URL exists", () => {
      expect(schemaBaselineLatchKey(backend(null), "/var/lib/fusion/pg")).toBe(
        "embedded:/var/lib/fusion/pg",
      );
      expect(schemaBaselineLatchKey(backend(null), null)).toBeNull();
    });

    it("prefers the migration target, because that is where the DDL lands", () => {
      const key = schemaBaselineLatchKey(
        backend("postgresql://u:p@pool.host:6432/fusion", "postgresql://u:p@direct.host:5432/fusion"),
        null,
      );
      expect(key).toBe("pg:direct.host:5432/fusion");
    });

    it("runs uncounted when no key can be proven — absence of a key is not permission to skip", async () => {
      const { fn, calls } = makeApply();
      expect(schemaBaselineLatchKey(backend("not a url"), null)).toBeNull();

      for (let i = 0; i < 3; i += 1) {
        expect((await applySchemaBaselineOncePerProcess(null, fn)).ran).toBe(true);
      }
      expect(calls).toHaveLength(3);
    });
  });

  describe("memo failure shapes — the ways a latch becomes an outage", () => {
    it("forgets a rejected apply so the next boot retries instead of wedging", async () => {
      const key = "pg:db.host:5432/fusion";
      const { fn, calls } = makeApply({ rejectFirst: true });

      await expect(applySchemaBaselineOncePerProcess(key, fn)).rejects.toThrow("ddl refused");

      expect((await applySchemaBaselineOncePerProcess(key, fn)).ran).toBe(true);
      expect(calls).toHaveLength(2);
    });

    it("makes a concurrent joiner WAIT for the in-flight apply, never proceed without a schema", async () => {
      const key = "pg:db.host:5432/fusion";
      const { fn, calls } = makeApply({ gated: true });
      const order: string[] = [];

      const first = applySchemaBaselineOncePerProcess(key, fn).then((r) => order.push(`first:${r.ran}`));
      const joiner = applySchemaBaselineOncePerProcess(key, fn).then((r) => order.push(`joiner:${r.ran}`));

      await tick();
      expect(calls).toHaveLength(1);
      expect(order).toEqual([]);

      calls[0].release();
      await Promise.all([first, joiner]);
      // Nothing reported before the apply settled, and the joiner reports as a joiner.
      expect(order[0]).toBe("first:true");
      expect(order).toContain("joiner:false");
    });

    it("propagates the rejection to a joiner rather than claiming success it did not prove", async () => {
      const key = "pg:db.host:5432/fusion";
      const { fn, calls } = makeApply({ rejectFirst: true, gated: true });

      const first = applySchemaBaselineOncePerProcess(key, fn);
      const joiner = applySchemaBaselineOncePerProcess(key, fn);
      await tick();
      calls[0].release();

      await expect(first).rejects.toThrow("ddl refused");
      await expect(joiner).rejects.toThrow("ddl refused");
    });
  });

  describe("key hygiene — a key is a string that outlives its caller", () => {
    it("carries no credential material from the connection URL", () => {
      const key = schemaBaselineLatchKey(
        backend("postgresql://fusion_owner:S3cr3t-Pass@db.host:6432/fusion?sslmode=require"),
        null,
      );
      expect(key).toBe("pg:db.host:6432/fusion");
      expect(key).not.toContain("S3cr3t");
      expect(key).not.toContain("fusion_owner");
    });

    it("treats a pooler endpoint and a direct endpoint as different targets", () => {
      const pooler = schemaBaselineLatchKey(backend("postgresql://u:p@pool.host:6432/fusion"), null);
      const direct = schemaBaselineLatchKey(backend("postgresql://u:p@db.host:5432/fusion"), null);
      expect(pooler).not.toBe(direct);
    });

    it("is stable across repeated derivation so a later boot actually joins", () => {
      const b = backend("postgresql://u:p@db.host:5432/fusion");
      expect(schemaBaselineLatchKey(b, null)).toBe(schemaBaselineLatchKey(b, null));
    });
  });
});
