/*
FNXC:BootSchemaVerification 2026-11-28-06:32 (RUFU-1235):
This file is the ENFORCING surface in CI for the boot fan-out fix: `packages/core/package.json`
names exactly three files in `test:pg-gate`, so the companion `postgres/boot-schema-verification.pg.test.ts`
runs only in the non-blocking full-suite shards. Everything the pg file proves against a real
advisory lock is proven here against a fake `verify`, plus the call-site guard that stops the
invariant from being satisfied by an unused helper.
*/
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SCHEMA_MUTATION_LOCK_TIMEOUT_MS } from "../postgres/advisory-locks.js";
import {
  __resetBootSchemaVerificationForTests,
  deriveBootSchemaEndpointKey,
  ensureBootSchemaVerification,
  getBootSchemaVerificationStats,
} from "../postgres/boot-schema-verification.js";

const OUTCOME = { applied: false, pluginHooksRun: 7 };

function deferred(ms = 20): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

afterEach(() => {
  __resetBootSchemaVerificationForTests();
});

describe("boot schema verification is shared per endpoint and never caches a refusal", () => {
  it("runs the verification once for concurrent boots of one endpoint", async () => {
    let verifyCalls = 0;
    const verify = async () => {
      verifyCalls += 1;
      await deferred();
      return OUTCOME;
    };

    const [a, b, c] = await Promise.all([
      ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify }),
      ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify }),
      ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify }),
    ]);

    expect(verifyCalls).toBe(1);
    expect(a).toEqual(OUTCOME);
    expect(b).toEqual(OUTCOME);
    expect(c).toEqual(OUTCOME);
    // The two joiners reused work instead of starting their own lock wait.
    expect(getBootSchemaVerificationStats().hits).toBe(2);
  });

  it("remembers NOTHING about a completed verification, so a later boot runs its own pass", async () => {
    /*
    FNXC:BootSchemaVerification 2026-11-28-09:58 (RUFU-1235 code review P0): This is the case that
    the first cut of the seam failed. `applySchemaBaseline` is not only a read of database state, it
    is also the repair pass - a version whose bookkeeping marker is missing is re-run, its GRANTs are
    re-issued, drifted schema is re-added. A verification memoized for the life of the process deleted
    that half for every boot after the first one, so drift appearing later (an operator revoke, a
    restore-reconcile un-stamp, a sibling process's migration) was never repaired inside a long-lived
    engine. It also broke `startup-factory-integration.test.ts`'s restricted-runtime-role case, whose
    two boots derive one endpoint key. Sharing is therefore bounded to the burst: a joiner reuses work
    that is STILL running, and an isolated boot always pays its own uncontended exclusive pass.
    */
    let verifyCalls = 0;
    const verify = async () => {
      verifyCalls += 1;
      return OUTCOME;
    };

    await ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify });
    await ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify });
    const later = await ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify });

    expect(verifyCalls).toBe(3);
    expect(later).toEqual(OUTCOME);
    // No reuse happened, so no boot here skipped the repair pass.
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 3, hits: 0, inFlight: 0 });
  });

  it("never runs two exclusive passes for one endpoint at the same instant", async () => {
    /*
    The invariant that actually removes the measured defect. The queue that cost five projects their
    lanes needed two passes alive at once; this asserts no schedule of boots produces that, so the fix
    does not depend on the fan-out happening to be simultaneous.
    */
    let running = 0;
    let maxRunning = 0;
    let verifyCalls = 0;
    const verify = async () => {
      verifyCalls += 1;
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await deferred();
      running -= 1;
      return OUTCOME;
    };

    // Burst shape: every boot of the fan-out arrives at once.
    await Promise.all(
      Array.from({ length: 6 }, () => ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify })),
    );
    expect(maxRunning).toBe(1);
    expect(verifyCalls).toBe(1);
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 1, hits: 5 });

    // Staggered shape: each boot arrives after the previous one settled.
    for (let i = 0; i < 3; i += 1) {
      await ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify });
    }
    expect(maxRunning).toBe(1);
    expect(verifyCalls).toBe(4);
    expect(getBootSchemaVerificationStats().inFlight).toBe(0);
  });

  it("never remembers a refusal, so the next caller re-attempts the verification", async () => {
    let verifyCalls = 0;
    const failingThenWorking = async () => {
      verifyCalls += 1;
      if (verifyCalls === 1) throw new Error("Timed out waiting for the fusion:sqlite-migration-state advisory lock");
      return OUTCOME;
    };

    const refused = await ensureBootSchemaVerification({
      endpointKey: "pg:h:5432/db",
      verify: failingThenWorking,
    }).catch((thrown: unknown) => thrown);
    expect(refused).toBeInstanceOf(Error);
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 0, hits: 0 });

    const recovered = await ensureBootSchemaVerification({
      endpointKey: "pg:h:5432/db",
      verify: failingThenWorking,
    });

    expect(verifyCalls).toBe(2);
    expect(recovered).toEqual(OUTCOME);
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 1, failures: 1 });
  });

  it("does not let one endpoint's refusal poison a concurrent joiner into a cached success", async () => {
    let verifyCalls = 0;
    const verify = async () => {
      verifyCalls += 1;
      await deferred();
      throw new Error("holder still standing");
    };

    const settled = await Promise.allSettled([
      ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify }),
      ensureBootSchemaVerification({ endpointKey: "pg:h:5432/db", verify }),
    ]);

    expect(verifyCalls).toBe(1);
    expect(settled.every((outcome) => outcome.status === "rejected")).toBe(true);
    expect(getBootSchemaVerificationStats().passes).toBe(0);
  });

  it("verifies different endpoints independently", async () => {
    let verifyCalls = 0;
    const verify = async () => {
      verifyCalls += 1;
      return OUTCOME;
    };

    await ensureBootSchemaVerification({ endpointKey: "pg:host-a:5432/db", verify });
    await ensureBootSchemaVerification({ endpointKey: "pg:host-b:5432/db", verify });

    // A per-project key would look exactly like this and reproduce the fan-out; a per-endpoint key
    // counts two clusters here and still runs two verifications, so the hit count is the tell.
    expect(verifyCalls).toBe(2);
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 2, hits: 0 });
  });

  it("keeps the loud 20 s advisory-lock bound rather than raising it away", () => {
    /*
    Ratchet, not a tautology: widening SCHEMA_MUTATION_LOCK_TIMEOUT_MS is the tempting wrong fix,
    because it converts this defect into a slower boot and hides every future stalled holder.
    */
    expect(SCHEMA_MUTATION_LOCK_TIMEOUT_MS).toBe(20_000);
  });
});

describe("boot schema endpoint identity is credential-free", () => {
  it("collapses the same endpoint across roles, passwords and query parameters", () => {
    const bare = deriveBootSchemaEndpointKey("postgresql://127.0.0.1:54321/fusion");
    const withRole = deriveBootSchemaEndpointKey("postgresql://postgres:secret@127.0.0.1:54321/fusion");
    const withParam = deriveBootSchemaEndpointKey(
      "postgresql://postgres:secret@127.0.0.1:54321/fusion?sslmode=require",
    );

    expect(withRole).toBe(bare);
    expect(withParam).toBe(bare);
    expect(withRole).not.toContain("secret");
  });

  it("separates hosts, ports and databases", () => {
    const keys = new Set([
      deriveBootSchemaEndpointKey("postgresql://h1:5432/fusion"),
      deriveBootSchemaEndpointKey("postgresql://h2:5432/fusion"),
      deriveBootSchemaEndpointKey("postgresql://h1:5433/fusion"),
      deriveBootSchemaEndpointKey("postgresql://h1:5432/other"),
    ]);
    expect(keys.size).toBe(4);
  });

  it("defaults the port PostgreSQL itself defaults", () => {
    expect(deriveBootSchemaEndpointKey("postgresql://h/fusion")).toBe(
      deriveBootSchemaEndpointKey("postgresql://h:5432/fusion"),
    );
  });

  it("digests a unix-socket endpoint so no socket path becomes a key", () => {
    const key = deriveBootSchemaEndpointKey("postgresql:///fusion?host=/run/postgresql&password=hunter2");

    expect(key.startsWith("pg-sha256:")).toBe(true);
    expect(key).not.toContain("/run/postgresql");
    expect(key).not.toContain("hunter2");
    // Same socket endpoint, different role: still one endpoint.
    expect(key).toBe(deriveBootSchemaEndpointKey("postgresql:///fusion?host=/run/postgresql"));
  });

  it("digests a libpq keyword/value string that is not a URL", () => {
    const key = deriveBootSchemaEndpointKey("host=/var/run/postgresql dbname=fusion password=s3cr3t");
    expect(key.startsWith("pg-sha256:")).toBe(true);
    expect(key).not.toContain("s3cr3t");
  });
});

describe("startup-factory routes its boot schema work through the shared seam", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../postgres/startup-factory.ts", import.meta.url)),
    "utf8",
  );

  it("calls ensureBootSchemaVerification with the migration connection as verify", () => {
    expect(source).toMatch(/await\s+ensureBootSchemaVerification\s*\(/);
    expect(source).toMatch(/const\s+migrationPool\s*=\s*connections\.migration;/);
    expect(source).toMatch(/verify:\s*\(\)\s*=>\s*applySchemaBaseline\(\s*migrationPool\s*\)/);
  });

  it("derives its key from the resolved endpoint rather than the project", () => {
    expect(source).toMatch(/deriveBootSchemaEndpointKey\(\s*schemaEndpointUrl\s*\)/);
    expect(source).toMatch(
      /const\s+schemaEndpointUrl\s*=\s*resolvedBackend\.migrationUrl\s*\?\?\s*resolvedBackend\.runtimeUrl/,
    );
  });

  it("keeps the boot phase timing and stage callback around the seam", () => {
    expect(source).toContain("startup phase backend.applySchema:");
    expect(source).toContain('{ phase: "applySchema"');
  });

  it("leaves every non-boot applySchemaBaseline caller unshared", () => {
    const migrator = readFileSync(
      fileURLToPath(new URL("../postgres/sqlite-migrator.ts", import.meta.url)),
      "utf8",
    );
    const restoreReconcile = readFileSync(
      fileURLToPath(new URL("../postgres/restore-migration-reconcile.ts", import.meta.url)),
      "utf8",
    );
    expect(migrator).toMatch(/await\s+applySchemaBaseline\(/);
    expect(migrator).not.toContain("ensureBootSchemaVerification");
    expect(restoreReconcile).not.toContain("ensureBootSchemaVerification");
  });
});
