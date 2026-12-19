/*
FNXC:BootSchemaVerification 2026-11-28-06:32 (RUFU-1235):
This file is the ENFORCING surface in CI for the boot fan-out fix: `packages/core/package.json`
names exactly three files in `test:pg-gate`, so the companion `postgres/boot-schema-verification.pg.test.ts`
runs only in the non-blocking full-suite shards. Everything the pg file proves against a real
advisory lock is proven here against a fake `verify`, plus the call-site guard that stops the
invariant from being satisfied by an unused helper.

FNXC:BootSchemaVerification 2026-12-17-20:30 (RUFU-1251):
Deliberate disposition of the source-text guards in the last describe block:
- DELETED: the two regexes on the former key-expression local (the key derivation and the
  `migrationUrl ?? runtimeUrl` assignment). They named a local variable, which is not
  behavior, and they could not tell a correct precedence from an inverted one. The precedence
  rule and the unnameable-endpoint fallback are now pinned by the two behavioral describe blocks
  above (real calls, real inputs, observable keys and pass counts).
- KEPT: the wiring assertion that the call site passes `deriveBootSchemaEndpointKeyForBackend`
  applied to the resolved backend as `endpointKey`, and that the `endpointKey` expression names
  no project identity. This is a structural call-site ratchet, not prose: it is the only thing
  that can catch the seam being satisfied by an unused helper or a per-project key creeping
  back into the call site, which no behavioral case of a pure function can reach. The other
  three guard cases (migration-pool verify, phase timing, non-boot callers unshared) stay
  byte-identical because they pin wiring facts no behavioral test can observe.
*/
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SCHEMA_MUTATION_LOCK_TIMEOUT_MS } from "../postgres/advisory-locks.js";
import {
  __resetBootSchemaVerificationForTests,
  deriveBootSchemaEndpointKey,
  deriveBootSchemaEndpointKeyForBackend,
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

describe("boot endpoint key selection follows the migration endpoint and never names a project", () => {
  /*
  FNXC:BootSchemaVerification 2026-12-17-20:00 (RUFU-1251):
  These cases are the behavioral replacement for the deleted source-text regexes on the old
  former key-expression local. The rule they pin is the one `connection.ts` encodes for pool
  construction (`migrationUrl ?? runtimeUrl`): the key must name the database that the boot's
  `verify` closure actually walks, so a split-endpoint host is verified against its schema
  database, not its runtime database.
  */
  it("keys a split-endpoint backend onto the migration endpoint, not the runtime one", () => {
    const key = deriveBootSchemaEndpointKeyForBackend({
      migrationUrl: "postgresql://schema_owner:pw1@schema-host:5432/fusion_schema",
      runtimeUrl: "postgresql://runtime_owner:pw2@runtime-host:5432/fusion_runtime",
    });

    expect(key).toBe(
      deriveBootSchemaEndpointKey("postgresql://schema-host:5432/fusion_schema"),
    );
    // The runtime database is a DIFFERENT identity, so this boot cannot join a runtime-only
    // project's shared pass.
    expect(key).not.toBe(
      deriveBootSchemaEndpointKey("postgresql://runtime-host:5432/fusion_runtime"),
    );
    expect(key).not.toContain("schema_owner");
    expect(key).not.toContain("pw1");
    expect(key).not.toContain("pw2");
  });

  it("keys a runtime-only backend onto the runtime endpoint, exactly as today", () => {
    const key = deriveBootSchemaEndpointKeyForBackend({
      migrationUrl: null,
      runtimeUrl: "postgresql://127.0.0.1:54321/fusion",
    });

    expect(key).toBe(deriveBootSchemaEndpointKey("postgresql://127.0.0.1:54321/fusion"));
  });

  it("keys a migration-only backend onto the migration endpoint", () => {
    const key = deriveBootSchemaEndpointKeyForBackend({
      migrationUrl: "postgresql://127.0.0.1:54322/fusion",
      runtimeUrl: null,
    });

    expect(key).toBe(deriveBootSchemaEndpointKey("postgresql://127.0.0.1:54322/fusion"));
  });

  it("keys two sibling backends naming one endpoint identically across roles and passwords", () => {
    /*
    The RUFU-1235 win: multi-project hosts on one shared cluster all derive ONE key and share a
    single verification pass. A credential variant must not fragment that pass.
    */
    const [first, second] = [
      deriveBootSchemaEndpointKeyForBackend({
        migrationUrl: "postgresql://role_a:pa@127.0.0.1:54321/fusion",
        runtimeUrl: "postgresql://role_a:pa@127.0.0.1:54321/fusion",
      }),
      deriveBootSchemaEndpointKeyForBackend({
        migrationUrl: "postgresql://role_b:pb@127.0.0.1:54321/fusion",
        runtimeUrl: "postgresql://role_b:pb@127.0.0.1:54321/fusion",
      }),
    ];

    expect(first).toBe(second);
    expect(first).toBe(deriveBootSchemaEndpointKey("postgresql://127.0.0.1:54321/fusion"));
  });

  it("never keys a split-endpoint backend onto its runtime database", () => {
    const split = deriveBootSchemaEndpointKeyForBackend({
      migrationUrl: "postgresql://schema-host:5432/fusion_schema",
      runtimeUrl: "postgresql://runtime-host:5432/fusion_runtime",
    });
    const runtimeOnly = deriveBootSchemaEndpointKeyForBackend({
      migrationUrl: null,
      runtimeUrl: "postgresql://runtime-host:5432/fusion_runtime",
    });

    expect(split).not.toBe(runtimeOnly);
  });
});

describe("an unnameable endpoint gets a fresh key per boot and verifies unshared", () => {
  /*
  FNXC:BootSchemaVerification 2026-12-17-20:15 (RUFU-1251):
  Before this card the `unresolved-endpoint:` fallback existed as exactly one production line
  with no test at all. A boot whose endpoint cannot be named must NOT fold onto a default key:
  folding would let it join (or be joined by) another boot's pass, so two unnameable boots would
  silently share one verification. Each gets a unique key, which the seam's own keying then
  proves unshared: every boot runs its own `verify`.
  */
  const UNNAMEABLE = { migrationUrl: null, runtimeUrl: null } as const;

  it("returns different unresolved-prefixed keys for successive unnameable backends", () => {
    const first = deriveBootSchemaEndpointKeyForBackend(UNNAMEABLE);
    const second = deriveBootSchemaEndpointKeyForBackend(UNNAMEABLE);

    expect(first).not.toBe(second);
    for (const key of [first, second]) {
      expect(key.startsWith("unresolved-endpoint:")).toBe(true);
      // An unnameable boot can never join a nameable endpoint's shared pass.
      expect(key).not.toBe(deriveBootSchemaEndpointKey("postgresql://127.0.0.1:54321/fusion"));
      expect(key).not.toBe(deriveBootSchemaEndpointKey(""));
    }
  });

  it("treats empty URLs the same as null: unnameable, fresh key", () => {
    const key = deriveBootSchemaEndpointKeyForBackend({ migrationUrl: "", runtimeUrl: "" });

    expect(key.startsWith("unresolved-endpoint:")).toBe(true);
    expect(key).not.toBe(deriveBootSchemaEndpointKeyForBackend({ migrationUrl: "", runtimeUrl: "" }));
  });

  it("runs each unnameable boot's own verification sequentially and concurrently", async () => {
    let verifyCalls = 0;
    const verify = async () => {
      verifyCalls += 1;
      await deferred();
      return OUTCOME;
    };

    // Sequential schedule: each boot arrives after the previous one settled.
    const keyA = deriveBootSchemaEndpointKeyForBackend(UNNAMEABLE);
    const keyB = deriveBootSchemaEndpointKeyForBackend(UNNAMEABLE);
    await ensureBootSchemaVerification({ endpointKey: keyA, verify });
    await ensureBootSchemaVerification({ endpointKey: keyB, verify });
    expect(verifyCalls).toBe(2);
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 2, hits: 0 });

    // Concurrent schedule: both boots arrive while the other is in flight.
    verifyCalls = 0;
    const keyC = deriveBootSchemaEndpointKeyForBackend(UNNAMEABLE);
    const keyD = deriveBootSchemaEndpointKeyForBackend(UNNAMEABLE);
    await Promise.all([
      ensureBootSchemaVerification({ endpointKey: keyC, verify }),
      ensureBootSchemaVerification({ endpointKey: keyD, verify }),
    ]);
    expect(verifyCalls).toBe(2);
    // "Unshared" means unshared in BOTH schedules: a unique key cannot be hit, so hits stays 0
    // and every boot paid its own pass.
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 4, hits: 0 });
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

  it("routes its endpoint key through the selection function, not through the project", () => {
    /*
    FNXC:BootSchemaVerification 2026-12-17-20:30 (RUFU-1251):
    Structural call-site ratchet (legitimate per AGENTS.md's code-construct boundary), NOT a
    prose assertion: it proves the seam consumes the named selection function at its only call
    site, which is the fact no behavioral case of a pure function can reach. The deleted
    source-text regexes on the former key-expression local are replaced by the two behavioral describe
    blocks above; what remains here is the wiring itself.
    */
    expect(source).toMatch(
      /endpointKey:\s*deriveBootSchemaEndpointKeyForBackend\(\s*resolvedBackend\s*\)/,
    );
    // The key must never name a project: a per-project key reproduces the fan-out this seam exists
    // to remove, so the endpointKey expression is refused here if it ever mentions one.
    expect(source).not.toMatch(/endpointKey:[^,\n]*\bproject/i);
    expect(source).not.toMatch(/endpointKey:[^,\n]*rootDir/i);
  });

  it("keeps the boot phase timing and stage callback around the seam", () => {
    expect(source).toContain("startup phase backend.applySchema:");
    /*
    RUFU-1272 reshaped the success payload into a multi-line object (it now carries the
    advisoryLockRequests count), so the wiring assertion matches the onBootStage call carrying
    the applySchema phase instead of the old single-line `{ phase: "applySchema"` literal.
    */
    expect(source).toMatch(/onBootStage\?\.\(\{[^}]*phase: "applySchema"/);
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
