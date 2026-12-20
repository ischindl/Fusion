import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/*
FNXC:MergeLivenessDrift 2026-12-20-09:13 (RUFU-1305):
The shell lane has no TypeScript import path, so the only way to bind the shell library's windows to the
engine constants is a TEXT-TO-TEXT comparison: parse the numeric literals out of
`packages/engine/src/workflows/claim-liveness.ts` and assert the shell library carries the same numbers.
The whole point is that the two files may not disagree silently — a shell default of 300 where the engine
says 5 * 60_000 is the same number spelled differently, but 300 where the engine says 90 * 60_000 is a
drift the deploy guard would never notice.

FNXC:MergeLivenessDrift 2026-12-20-11:13 (RUFU-1305 code review remediation):
The vocabulary tests below used to assert INCLUSION only (every expected literal appears somewhere in
the file), so a seventh not-measured reason or an extra refusal code would pass unnoticed. They now
extract the ACTUAL tokens the artifacts assign/map and assert SET EQUALITY against the documented
lists, cross-checked for inclusion in the install map.
*/

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const LIB_PATH = resolve(repoRoot, "docs/deploy/fusion-merge-liveness-lib.sh");
const WINDOW_PATH = resolve(repoRoot, "docs/deploy/fusion-prod-redeploy-window-block.sh");
const ENGINE_CLAIM_PATH = resolve(repoRoot, "packages/engine/src/workflows/claim-liveness.ts");
const HANDOFF_PATH = resolve(repoRoot, "docs/deploy-handoff.md");
const INSTALL_PATH = resolve(repoRoot, "docs/deploy/INSTALL-RUFU-1305.md");
const RUN_TESTS_PATH = resolve(repoRoot, "docs/deploy/tests/run-tests.sh");

function readText(path) {
  assert.ok(existsSync(path), `expected file to exist: ${path}`);
  return readFileSync(path, "utf-8");
}

/** Parse `export const NAME = <number> * 60_000` or `export const NAME = <number>` from the engine file. */
function parseEngineConstant(source, name) {
  // Match `export const NAME = N * 60_000` or `export const NAME = N`.
  const re = new RegExp(`export const ${name} = (\\d+)(?:\\s*\\*\\s*60_000)?`, "m");
  const m = source.match(re);
  assert.ok(m, `could not find export const ${name} in ${ENGINE_CLAIM_PATH}`);
  const base = parseInt(m[1], 10);
  const hasMultiplier = /export const \w+ = \d+\s*\*\s*60_000/.test(m[0]);
  return hasMultiplier ? base * 60_000 : base;
}

/** Parse `MLV_NAME="${VAR:-default}"` from the shell library. */
function parseShellDefault(source, varName) {
  const re = new RegExp(`${varName}="\\$\\{[^}]+:-(.*?)\\}"`, "m");
  const m = source.match(re);
  assert.ok(m, `could not find ${varName} default in the shell library`);
  return m[1];
}

test("the library's lapse grace window equals the engine's WORK_ITEM_CLAIM_LAPSE_GRACE_MS", () => {
  const engine = readText(ENGINE_CLAIM_PATH);
  const lib = readText(LIB_PATH);

  const engineGraceMs = parseEngineConstant(engine, "WORK_ITEM_CLAIM_LAPSE_GRACE_MS");
  const shellGraceS = parseShellDefault(lib, "MLV_LAPSE_GRACE_S");

  assert.equal(
    parseInt(shellGraceS, 10) * 1000,
    engineGraceMs,
    `shell MLV_LAPSE_GRACE_S=${shellGraceS}s (${parseInt(shellGraceS, 10) * 1000}ms) != engine WORK_ITEM_CLAIM_LAPSE_GRACE_MS=${engineGraceMs}ms`,
  );
});

test("the library's unattributed floor window equals the engine's WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS", () => {
  const engine = readText(ENGINE_CLAIM_PATH);
  const lib = readText(LIB_PATH);

  const engineFloorMs = parseEngineConstant(engine, "WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS");
  const shellFloorS = parseShellDefault(lib, "MLV_UNATTRIBUTED_FLOOR_S");

  assert.equal(
    parseInt(shellFloorS, 10) * 1000,
    engineFloorMs,
    `shell MLV_UNATTRIBUTED_FLOOR_S=${shellFloorS}s (${parseInt(shellFloorS, 10) * 1000}ms) != engine WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS=${engineFloorMs}ms`,
  );
});

test("the library defines exactly the API docs/deploy-handoff.md step 3 advertises", () => {
  const lib = readText(LIB_PATH);
  const handoff = readText(HANDOFF_PATH);

  // Function names advertised in the protocol.
  for (const fn of ["merge_liveness_counts", "merge_liveness_note"]) {
    assert.match(
      lib,
      new RegExp(`^${fn}\\(\\)`, "m"),
      `library must define function ${fn}()`,
    );
    assert.ok(
      handoff.includes(fn),
      `docs/deploy-handoff.md must advertise ${fn} (step 3)`,
    );
  }

  // Return variables the protocol names.
  for (const v of ["MERGE_STATUS", "MERGE_LIVE", "MERGE_IGNORED", "MERGE_IGNORED_IDS"]) {
    assert.ok(
      lib.includes(v),
      `library must set return variable ${v}`,
    );
  }
});

test("the library's not-measured vocabulary is a closed set", () => {
  const lib = readText(LIB_PATH);
  const install = readText(INSTALL_PATH);
  const expected = [
    "database-url-absent",
    "psql-missing",
    "psql-failed",
    "unparsable-output",
    "lane-vocabulary-unreadable",
    "timeout",
  ];
  // Extract the ACTUAL assignments (MERGE_NOT_MEASURED_REASON="..."), not an inclusion check: a
  // seventh reason assigned anywhere in the library must fail this test.
  const actual = [
    ...new Set(
      [...lib.matchAll(/MERGE_NOT_MEASURED_REASON="([a-z0-9-]+)"/g)].map((m) => m[1]),
    ),
  ].sort();
  assert.deepEqual(
    actual,
    [...expected].sort(),
    `library must assign exactly the documented not-measured reasons; got ${JSON.stringify(actual)}`,
  );
  // The install map documents the same closed list in the merge-not-measured row.
  for (const reason of expected) {
    assert.ok(
      install.includes(reason),
      `install map must document not-measured reason: ${reason}`,
    );
  }
});

test("the window block's refusal and decision codes are a closed set", () => {
  const window = readText(WINDOW_PATH);
  const install = readText(INSTALL_PATH);
  const expected = [
    "merge-busy",
    "merge-liveness-lib-missing",
    "freeze-lever-missing",
    "drain-deadline-exceeded",
    "merge-not-measured",
    "drain-not-monotonic",
    "freeze-ownership-lost",
    "escape-proof-failed",
  ];
  // Extract the ACTUAL PART B case labels (rc -> named code via the notify argument), not an
  // inclusion check: an extra mapped code in either artifact must fail this test.
  const extractCodes = (src) =>
    [
      ...new Set(
        [
          ...src.matchAll(
            /^\s*#?\s*\d+\)\s+log "[^"]*"; notify "([a-z0-9-]+)"/gm,
          ),
        ].map((m) => m[1]),
      ),
    ].sort();
  assert.deepEqual(
    extractCodes(window),
    [...expected].sort(),
    `window block PART B must map exactly the documented codes; got ${JSON.stringify(extractCodes(window))}`,
  );
  assert.deepEqual(
    extractCodes(install),
    [...expected].sort(),
    `install map must map exactly the documented codes; got ${JSON.stringify(extractCodes(install))}`,
  );
});

test("both new artifacts are named in docs/deploy-handoff.md", () => {
  const handoff = readText(HANDOFF_PATH);
  assert.ok(
    handoff.includes("fusion-merge-liveness-lib.sh"),
    "docs/deploy-handoff.md must name the library's repo source",
  );
  assert.ok(
    handoff.includes("fusion-prod-redeploy-window-block.sh"),
    "docs/deploy-handoff.md must name the window block",
  );
});

test("the install map names both artifacts, the host install path, both thresholds, and the harness command", () => {
  const install = readText(INSTALL_PATH);
  assert.ok(install.includes("fusion-merge-liveness-lib.sh"), "install map must name the library");
  assert.ok(install.includes("fusion-prod-redeploy-window-block.sh"), "install map must name the window block");
  assert.ok(install.includes("$HOME/bin/lib/fusion-merge-liveness.sh"), "install map must name the host install path");
  assert.ok(install.includes("DW_ESCAPE_AFTER_REFUSALS"), "install map must name the refusal threshold");
  assert.ok(install.includes("DW_ESCAPE_AFTER_AGE_S"), "install map must name the age threshold");
  assert.ok(install.includes("run-tests.sh"), "install map must name the harness command");
});

test("the install map names the escape state file's field names", () => {
  const install = readText(INSTALL_PATH);
  const fields = [
    "REQUEST_ID",
    "FIRST_REFUSAL_AT",
    "CONSECUTIVE_REFUSALS",
    "LAST_LIVE_COUNT",
    "LAST_DECIDING_PREDICATE",
    "LAST_UPDATE_AT",
  ];
  for (const field of fields) {
    assert.ok(
      install.includes(field),
      `install map must document episode field: ${field}`,
    );
  }
});

test("the install map documents the episode key rule: request identity, never the live id list", () => {
  const install = readText(INSTALL_PATH);
  assert.ok(
    install.includes("REQUEST_ID") && install.includes("live id list"),
    "install map must document that the episode key is the request identity, never the live id list",
  );
});

test("run-tests.sh invokes the new shim harness", () => {
  const runTests = readText(RUN_TESTS_PATH);
  assert.ok(
    runTests.includes("run-merge-liveness-tests.sh"),
    "run-tests.sh must invoke run-merge-liveness-tests.sh",
  );
});
