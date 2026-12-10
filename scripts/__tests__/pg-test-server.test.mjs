import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertPlatformSupportsCommand,
  classifyClusterHealth,
  classifyOwnership,
  classifyProbeGating,
  deriveIdentityForUrl,
  isEphemeralNativeRoot,
  parseArgs,
  planReplacement,
  resolveTarget,
  stagedRootFor,
} from "../pg-test-server.mjs";
// Namespace import so the new RUFU-848 exports are referenced lazily: before the
// guard exists the file still loads and each policy test fails on its own assertion
// (the red-first baseline) instead of the whole file dying on an import error.
import * as pgTestServer from "../pg-test-server.mjs";

const osUser = "node";
const env = {};
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scriptSourcePath = join(repoRoot, "scripts", "pg-test-server.mjs");
const defaultsSourcePath = join(repoRoot, "packages", "core", "src", "__test-utils__", "pg-test-defaults.ts");
const harnessSourcePath = join(repoRoot, "packages", "core", "src", "__test-utils__", "pg-test-harness.ts");

/*
FNXC:PgTestReservedPorts 2026-12-09-22:30 (RUFU-848):
The reserved-port policy has three testable halves and this file pins all of them:
  1. resolveReservedPorts is ADDITIVE - the base set {4040 dashboard, 5432 global
     PostgreSQL default} survives every FUSION_RESERVED_PORTS value, and the env list
     only ever adds validated in-range integers (no NaN, no out-of-range poison).
  2. The code-owned default port is a member of NO reserved set, so bare `pnpm pg:test:up`
     can never bind a port this repository declares off-limits.
  3. The reserved-port refusal is scoped to provisioning (`up`); `status` and `down`
     stay exempt so CI's read-only prerequisite and stopping a legacy script-owned
     cluster on a now-reserved port keep working. Omitting the command behaves as `up`
     (fail-closed for every current call site).
The libpq mirrors (env.PGPORT || 5432 and the probePort fallback in resolveTarget, plus
pg-startup-probe.ts's parsePgProbeTarget) are deliberately NOT re-pointed at the default:
they mirror what the client library dials for a port-less URL, so they keep resolving 5432
and the reservation guard is what turns that honest mirror into a loud refusal. The
pg-startup-probe pinning test stays green untouched; that is the libpq-mirror proof.
*/

function readSource(path) {
  return readFileSync(path, "utf8");
}

function walkSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(full, out);
    else if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function sourceFilesUnder(relDir) {
  const base = join(repoRoot, relDir);
  try { return walkSourceFiles(base); } catch { return []; }
}

// A line matches the fallback shape when it names FUSION_PG_TEST_URL_BASE, follows it
// with ??/||, and carries a digit-bounded 5432 on the same line (so 25432/55432 never
// trip the guard).
function isReservedPortFallbackLine(line) {
  if (!line.includes("FUSION_PG_TEST_URL_BASE")) return false;
  if (!line.includes("??") && !line.includes("||")) return false;
  return /(^|[^0-9])5432([^0-9]|$)/.test(line);
}

test("reserved-port set: base ports survive and FUSION_RESERVED_PORTS only adds validated entries", () => {
  const base = pgTestServer.resolveReservedPorts({});
  assert.ok(base instanceof Set);
  assert.ok(base.has(4040), "4040 (Fusion dashboard) must be reserved by default");
  assert.ok(base.has(5432), "5432 (global PostgreSQL default) must be reserved by default");

  const extended = pgTestServer.resolveReservedPorts({ FUSION_RESERVED_PORTS: "5000,5001" });
  assert.ok(extended.has(5000) && extended.has(5001), "env entries are added");
  assert.ok(extended.has(4040) && extended.has(5432), "env entries never REPLACE the base set");

  for (const raw of ["", "   ", "abc", "5433,abc", "0", "1023", "65536", "-1", "50,000", ",,"]) {
    const set = pgTestServer.resolveReservedPorts({ FUSION_RESERVED_PORTS: raw });
    assert.ok(set.has(4040) && set.has(5432), `base set survives FUSION_RESERVED_PORTS=${JSON.stringify(raw)}`);
    for (const port of set) {
      assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, `no poison entry (${port}) from ${JSON.stringify(raw)}`);
    }
  }
  // A valid extra entry with noise around it still lands.
  const mixed = pgTestServer.resolveReservedPorts({ FUSION_RESERVED_PORTS: " 5000 , abc " });
  assert.ok(mixed.has(5000));
});

test("the code-owned default port is not a member of the default reserved set", () => {
  assert.equal(typeof pgTestServer.DEFAULT_PG_TEST_PORT, "number");
  assert.ok(!pgTestServer.resolveReservedPorts({}).has(pgTestServer.DEFAULT_PG_TEST_PORT),
    "the default provisioning port must never be reserved");
  assert.equal(pgTestServer.DEFAULT_PG_TEST_PORT, 25432);
  assert.equal(pgTestServer.DEFAULT_PG_TEST_URL_BASE, "postgresql://localhost:25432");
  // The base reservation set is a named constant, and the libpq mirror port stays 5432:
  // it mirrors what the client library dials for a port-less URL, never what we provision.
  assert.deepEqual([...pgTestServer.RESERVED_PORT_BASES].sort((a, b) => a - b), [4040, 5432]);
  assert.equal(pgTestServer.LIBPQ_DEFAULT_PORT, 5432);
});

test("describeReservation names the owner of a reserved port", () => {
  assert.match(pgTestServer.describeReservation(4040, {}), /4040/);
  assert.match(pgTestServer.describeReservation(4040, {}), /dashboard/i);
  assert.match(pgTestServer.describeReservation(5432, {}), /5432/);
  assert.match(pgTestServer.describeReservation(5432, {}), /PostgreSQL/i);
  assert.match(pgTestServer.describeReservation(5000, { FUSION_RESERVED_PORTS: "5000" }), /FUSION_RESERVED_PORTS/);
});

test("default resolution picks the code-owned port, never 5432", () => {
  const bare = resolveTarget({ argv: {}, env: {}, osUsername: osUser });
  assert.equal(bare.refusal, undefined);
  assert.equal(bare.port, pgTestServer.DEFAULT_PG_TEST_PORT);
  assert.equal(bare.urlBase, pgTestServer.DEFAULT_PG_TEST_URL_BASE);
});

test("implicit 5432 paths (PGPORT and port-less URL) are refused under up, resolve under status", () => {
  // A port-less URL is the only shape where PGPORT decides the resolved port (url.port wins
  // when the URL carries one), so both implicit-5432 paths are port-less-URL shapes.
  const viaPgPort = resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "postgresql://localhost", PGPORT: "5432" }, osUsername: osUser });
  assert.equal(viaPgPort.refusal, "reserved-port");
  assert.match(viaPgPort.message, /5432/);

  const portless = resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "postgresql://localhost" }, osUsername: osUser });
  assert.equal(portless.refusal, "reserved-port", "a port-less URL resolves to the libpq default 5432, which is reserved");

  // The read-only exemption: the same targets resolve without a reserved-port refusal.
  const statusPgPort = resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "postgresql://localhost", PGPORT: "5432" }, osUsername: osUser, command: "status" });
  assert.notEqual(statusPgPort.refusal, "reserved-port");
  const statusPortless = resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "postgresql://localhost" }, osUsername: osUser, command: "status" });
  assert.notEqual(statusPortless.refusal, "reserved-port");
  assert.equal(statusPortless.port, 5432, "the libpq mirror still resolves 5432 for a port-less URL");
});

test("explicit reserved-port requests under up fail loudly and name the reservation with a remediation", () => {
  for (const reserved of [5432, 4040]) {
    const refused = resolveTarget({ argv: { port: reserved }, env: {}, osUsername: osUser });
    assert.equal(refused.refusal, "reserved-port", `--port ${reserved} must be refused under up`);
    assert.match(refused.message, new RegExp(String(reserved)), "the refusal names the port");
    assert.match(refused.message, /pg:test:up -- --port 25432/, "the refusal carries the default-port remediation");
    assert.match(refused.message, /export FUSION_PG_TEST_URL_BASE=postgresql:\/\/localhost:25432/, "the refusal carries the export remediation");
  }
  // An operator's own FUSION_RESERVED_PORTS entry is refused and named as such.
  const own = resolveTarget({ argv: { port: 5000 }, env: { FUSION_RESERVED_PORTS: "5000" }, osUsername: osUser });
  assert.equal(own.refusal, "reserved-port");
  assert.match(own.message, /FUSION_RESERVED_PORTS/, "an operator-added reservation is attributed to the env list");
});

test("reserved-port refusal is provision-scoped: status and down stay exempt, omitted command fails closed as up", () => {
  for (const command of ["status", "down"]) {
    const resolved = resolveTarget({ argv: { port: 5432 }, env: {}, osUsername: osUser, command });
    assert.notEqual(resolved.refusal, "reserved-port", `${command} must stay exempt so CI's prerequisite and legacy-cluster stop keep working`);
    assert.equal(resolved.port, 5432);
  }
  const omitted = resolveTarget({ argv: { port: 5432 }, env: {}, osUsername: osUser });
  assert.equal(omitted.refusal, "reserved-port", "omitting command must behave as up (fail-closed)");
  const explicitUp = resolveTarget({ argv: { port: 5432 }, env: {}, osUsername: osUser, command: "up" });
  assert.equal(explicitUp.refusal, "reserved-port");
});

test("pre-existing refusals keep their codes and order", () => {
  assert.equal(resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "not a url" }, osUsername: osUser }).refusal, "malformed-url");
  assert.equal(resolveTarget({ argv: { port: 80 }, env: {}, osUsername: osUser }).refusal, "invalid-port");
  assert.equal(resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "postgresql://example.com:55432" }, osUsername: osUser }).refusal, "non-local-host");
  const conflict = resolveTarget({ argv: { port: 55433 }, env: { FUSION_PG_TEST_URL_BASE: "postgresql://localhost:55432" }, osUsername: osUser });
  assert.equal(conflict.refusal, "port-conflict");
  const divergence = resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "postgresql://localhost", PGPORT: "55432" }, osUsername: osUser });
  assert.equal(divergence.refusal, "env-target-divergence");
  const concat = resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "postgresql://localhost:55432/path" }, osUsername: osUser });
  assert.equal(concat.warnings[0].code, "harness-url-concat");
});

test("drift guard (a): the harness default URL is built from the same port the script owns", () => {
  const scriptSrc = readSource(scriptSourcePath);
  const defaultsSrc = readSource(defaultsSourcePath);
  const harnessSrc = readSource(harnessSourcePath);
  const scriptPort = /DEFAULT_PG_TEST_PORT\s*=\s*(\d+)/.exec(scriptSrc)?.[1];
  const defaultsPort = /DEFAULT_PG_TEST_PORT\s*=\s*(\d+)/.exec(defaultsSrc)?.[1];
  assert.ok(scriptPort, "the script must declare DEFAULT_PG_TEST_PORT");
  assert.ok(defaultsPort, "the side-effect-free defaults leaf must declare DEFAULT_PG_TEST_PORT");
  assert.equal(scriptPort, defaultsPort, "script and defaults leaf must share ONE code-owned default port");
  assert.ok(/export \{[^}]*DEFAULT_PG_TEST_URL_BASE[^}]*\}\s*from\s*["']\.\/pg-test-defaults\.js["']/.test(harnessSrc),
    "the harness must re-export the shared constant from the defaults leaf");
  assert.match(harnessSrc, /PG_TEST_URL_BASE\s*=\s*\n?\s*process\.env\.FUSION_PG_TEST_URL_BASE\s*\?\?\s*DEFAULT_PG_TEST_URL_BASE/,
    "the harness fallback must reference the shared constant, not a literal");
  // The defaults leaf must stay side-effect-free: no imports at all.
  assert.ok(!/^\s*import\s/m.test(defaultsSrc), "the defaults leaf must have no imports (no probe side effects)");
});

test("drift guard (b): no FUSION_PG_TEST_URL_BASE fallback expression anywhere resolves to 5432", () => {
  const offenders = [];
  for (const relDir of ["packages", "plugins"]) {
    for (const file of sourceFilesUnder(relDir)) {
      const lines = readSource(file).split("\n");
      lines.forEach((line, index) => {
        if (isReservedPortFallbackLine(line)) offenders.push(`${file.replace(repoRoot + "/", "")}:${index + 1}`);
      });
    }
  }
  for (const file of sourceFilesUnder("scripts").filter((f) => f.endsWith(".mjs"))) {
    const lines = readSource(file).split("\n");
    lines.forEach((line, index) => {
      if (isReservedPortFallbackLine(line)) offenders.push(`${file.replace(repoRoot + "/", "")}:${index + 1}`);
    });
  }
  // No allowlist: the census is the complete list of sites, and every one migrates in
  // this change set. An unregistered tenth site is a hard red here, by design.
  assert.deepEqual(offenders, [], "FUSION_PG_TEST_URL_BASE fallback expressions must never resolve to 5432");
});

test("drift guard (c): CI workflows use only the reserved foreign port or the code-owned default and never provision", () => {
  const workflowDir = join(repoRoot, ".github", "workflows");
  let workflows = [];
  try { workflows = readdirSync(workflowDir).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml")).map((name) => join(workflowDir, name)); } catch { workflows = []; }
  assert.ok(workflows.length > 0, "the workflow directory must be scanned");
  for (const file of workflows) {
    const lines = readSource(file).split("\n");
    lines.forEach((line, index) => {
      if (line.includes("FUSION_PG_TEST_URL_BASE")) {
        assert.ok(/:5432/.test(line) || /:25432/.test(line),
          `${file.replace(repoRoot + "/", "")}:${index + 1} must use the reserved CI service port (5432) or the code-owned default (25432)`);
      }
      assert.ok(!line.includes("pg:test:up"),
        `${file.replace(repoRoot + "/", "")}:${index + 1}: CI supplies its own PostgreSQL service and must never run the provisioning command`);
    });
  }
});

test("drift guard (d): the task-storage PostgreSQL path references none of the test-server policy tokens", () => {
  for (const rel of ["packages/core/src/postgres/embedded-lifecycle.ts", "packages/core/src/postgres/pg-backup.ts"]) {
    const src = readSource(join(repoRoot, rel));
    assert.ok(!src.includes("FUSION_PG_TEST"), `${rel} must not reference the test-server policy`);
    assert.ok(!src.includes("pg-test-server"), `${rel} must not reference the provisioning script`);
    assert.ok(!src.includes("FUSION_RESERVED_PORTS"), `${rel} must not reference the reserved-port list`);
  }
});

test("rejects ephemeral roots and parses supported commands", () => {
  assert.equal(isEphemeralNativeRoot(".worktrees/task/native"), true);
  assert.equal(isEphemeralNativeRoot("/repo/.worktrees/task/native"), true);
  assert.equal(isEphemeralNativeRoot("/opt/fusion/native"), false);
  assert.deepEqual(parseArgs(["up", "--", "--port", "55432", "--replace", "--json"]), { command: "up", port: 55432, replace: true, purge: false, json: true, help: false });
  assert.throws(() => parseArgs(["bogus"]), /unknown argument/);
  assert.match(stagedRootFor({ home: "/home/node/.fusion/pg-test-server", platform: "linux", arch: "arm64" }), /15\.18\.0-beta\.17-linux-arm64$/);
});

test("permits Darwin status while refusing all provisioning commands before side effects", () => {
  assert.doesNotThrow(() => assertPlatformSupportsCommand("darwin", "status"));
  assert.throws(() => assertPlatformSupportsCommand("darwin", "up"), /Unsupported platform darwin/);
  assert.throws(() => assertPlatformSupportsCommand("darwin", "down"), /Unsupported platform darwin/);
  assert.doesNotThrow(() => assertPlatformSupportsCommand("linux", "up"));
});

test("derives identity exactly as postgres URL and environment fallbacks", () => {
  assert.deepEqual(deriveIdentityForUrl({ url: "postgresql://localhost:5432", env, osUsername: osUser }), { role: osUser, password: "", database: osUser });
  assert.deepEqual(deriveIdentityForUrl({ url: "postgresql://alice:p%40ss@localhost:5432", env, osUsername: osUser }), { role: "alice", password: "p@ss", database: "alice" });
  assert.deepEqual(deriveIdentityForUrl({ url: "postgresql://localhost:5432/fusion_test", env: { PGUSER: "fallback" }, osUsername: osUser }), { role: "fallback", password: "", database: "fusion_test" });
  assert.deepEqual(deriveIdentityForUrl({ url: "postgresql://localhost:5432", env: { PGUSERNAME: "preferred", PGUSER: "other", PGDATABASE: "db", PGPASSWORD: "pw" }, osUsername: osUser }), { role: "preferred", password: "pw", database: "db" });
});

test("closes health gates over identities provisioning guarantees", () => {
  const configured = "postgresql://alice:pw@localhost:55432/db";
  const bare = "postgresql://localhost:55432";
  assert.equal(classifyProbeGating({ probeUrl: configured, env, osUsername: osUser, ownership: "script-owned", roleCfg: "alice", databaseCfg: "db" }), "gating");
  assert.equal(classifyProbeGating({ probeUrl: bare, env, osUsername: osUser, ownership: "script-owned", roleCfg: "alice", databaseCfg: "db" }), "diagnostic");
  const health = classifyClusterHealth([
    { kind: "configured", ok: true, gating: true },
    { kind: "plpgsql", ok: true, gating: true },
    { kind: "bare", ok: false, gating: false, code: "28000", message: 'role "node" does not exist' },
  ]);
  assert.equal(health.status, "healthy");
  assert.equal(health.defects.length, 0);
  assert.equal(health.notes.length, 1);
});

test("classifies all blocking PostgreSQL readiness defects", () => {
  assert.equal(classifyClusterHealth([{ ok: false, code: "58P01", message: 'could not access file "$libdir/plpgsql"' }]).status, "missing-plpgsql");
  assert.equal(classifyClusterHealth([{ ok: false, code: "28000", message: 'role "node" does not exist' }]).status, "missing-login-role");
  assert.equal(classifyClusterHealth([{ ok: false, code: "3D000", message: 'database "node" does not exist' }]).status, "missing-database");
  assert.equal(classifyClusterHealth([{ ok: false, code: "ECONNREFUSED" }]).status, "unreachable");
  const both = classifyClusterHealth([{ ok: false, code: "58P01", message: "$libdir/plpgsql" }, { ok: false, code: "28000" }]);
  assert.equal(both.status, "missing-plpgsql");
  assert.deepEqual(both.defects, ["missing-plpgsql", "missing-login-role"]);
});

test("resolves target safeguards and replacement ownership", () => {
  assert.equal(resolveTarget({ argv: { port: 55432 }, env: {}, osUsername: osUser }).port, 55432);
  assert.equal(resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "not a url" }, osUsername: osUser }).refusal, "malformed-url");
  assert.equal(resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "postgresql://example.com:55432" }, osUsername: osUser }).refusal, "non-local-host");
  assert.equal(resolveTarget({ argv: {}, env: { FUSION_PG_TEST_URL_BASE: "postgresql://localhost:55432/path" }, osUsername: osUser }).warnings[0].code, "harness-url-concat");
  assert.equal(classifyOwnership({ dataDir: "/runtime", runtimeDataDir: "/runtime" }), "runtime-app-cluster");
  assert.equal(classifyOwnership({ dataDir: "/foreign", ownerMatches: false, executableIsPostgres: true }), "foreign-other-user");
  assert.equal(classifyOwnership({ dataDir: "/foreign", ownerMatches: true, executableIsPostgres: false }), "not-postgres");
  assert.equal(classifyOwnership({}), "foreign-unprovable");
  assert.equal(planReplacement({ ownership: "foreign-proven", health: { status: "healthy", defects: [] }, replaceRequested: true }), "reuse");
  assert.equal(planReplacement({ ownership: "foreign-proven", health: { status: "missing-login-role", defects: ["missing-login-role"] }, replaceRequested: true }), "refuse-foreign-identity-missing");
  assert.equal(planReplacement({ ownership: "foreign-proven", health: { status: "missing-plpgsql", defects: ["missing-plpgsql"] }, replaceRequested: true }), "stop-then-provision");
  assert.equal(planReplacement({ ownership: "foreign-other-user", health: { status: "missing-plpgsql", defects: ["missing-plpgsql"] }, replaceRequested: true }), "refuse-never-touch");
  assert.equal(planReplacement({ ownership: "not-postgres", health: { status: "missing-plpgsql", defects: ["missing-plpgsql"] }, replaceRequested: true }), "refuse-never-touch");
});
