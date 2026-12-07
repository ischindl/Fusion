import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath, URL } from "node:url";

import {
  DEFAULT_UNIT,
  EXIT_BY_CODE,
  MARKER_NAME,
  REFUSAL_CODES,
  SCOPE_ENV_KEY,
  STATE_DIR_SUFFIX,
  deriveMarker,
  formatRows,
  resolveRequest,
  splitEnvAssignments,
  toJson,
} from "../prod-redeploy-marker.mjs";

/*
FNXC:DeployActivationPath 2026-12-06-19:05 (RUFU-1380):
Self-proving fixture for scripts/prod-redeploy-marker.mjs. The instrument exists because a deploy
request can be filed into a state directory no live unit reads: handoff entry D-0162a wrote the ACTIVATE
marker for main@2dce62c5f9 into a sibling watchdog directory of a card no installed unit runs, the file
matched the requested tip exactly, and the live unit's own marker stayed empty. Measured
2026-12-06T19:0xZ on this host: `systemctl --user show fusion-prod-redeploy-watchdog.service
-p Environment --value` answers `TASK_ID=RUFU-684 TARGET=main`, while the RUFU-1008 sibling still held a
41-byte tip and the live rufu-684 directory held no ACTIVATE file at all.

Everything here is built under a throwaway mkdtemp root and the init system is a fake: no real
systemctl, nothing under the host state root, no listener on the reserved dashboard port, and never the
redeploy wrapper. Each scenario prints a `<id>_rows_matched=N` counter and a zero-row match FAILS rather
than skips; the planted-mismatch test proves this harness can go red; and every refusal scenario compares
the fixture's full recursive listing before and after, so "refused" is proven as "no file and no new
directory anywhere" instead of being asserted from an exit code.
*/

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const scriptPath = join(repoRoot, "scripts", "prod-redeploy-marker.mjs");
const keepRequested = process.env.KEEP === "1";
const CLOCK = new Date("2026-12-06T18:40:00Z");
const LIVE_TASK_ID = "RUFU-684";
const DEAD_TASK_ID = "RUFU-1008";
const TIP = "6f502e778b2a0248b1537575590a7d9dee60c5e4";
const OTHER_TIP = "2dce62c5f9e0b0e0a3a4f5c6d7e8f9a0b1c2d3e4";

/** The live unit environment exactly as this host answers it, so paths assert the real spelling. */
const LIVE_ENV = `TASK_ID=${LIVE_TASK_ID} TARGET=main`;

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `Key=Value` block in property form; `shuffle` proves the reader parses by name, never by position. */
function unitProperties({
  loadState = "loaded",
  unitFileState = "static",
  activeState = "inactive",
  fragmentPath = "",
  environment = LIVE_ENV,
  shuffle = false,
} = {}) {
  const rows = [
    `LoadState=${loadState}`,
    `UnitFileState=${unitFileState}`,
    `ActiveState=${activeState}`,
    `FragmentPath=${fragmentPath}`,
    `Environment=${environment}`,
  ];
  return `${(shuffle ? [rows[4], rows[2], rows[0], rows[3], rows[1]] : rows).join("\n")}\n`;
}

/** A fake init system: answers `show` and `list-unit-files`, logs every call, mutates nothing. */
function fakeSystemctl(units) {
  const calls = [];
  const run = (args) => {
    calls.push(args.join(" "));
    if (calls[calls.length - 1].includes("list-unit-files")) {
      const glob = args[args.length - 1];
      const pattern = new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
      const rows = Object.keys(units).filter((name) => pattern.test(name)).map((name) => `${name} static`);
      return { ok: true, stdout: rows.length > 0 ? `${rows.join("\n")}\n` : "" };
    }
    const entry = units[args[args.indexOf("show") + 1]];
    if (entry === undefined) return { ok: true, stdout: unitProperties({ loadState: "not-found", unitFileState: "", environment: "" }) };
    if (entry.unavailable === true) return { ok: false, stdout: "", failure: "systemctl-unavailable" };
    return { ok: true, stdout: unitProperties(entry) };
  };
  return { run, calls };
}

/** Env text in the map shape the resolver consumes. */
function envMap(env) {
  return new Map(splitEnvAssignments(env).map((token) => [token.slice(0, token.indexOf("=")), token.slice(token.indexOf("=") + 1)]));
}

/**
 * A throwaway world: a state root holding ONLY the live task's directory, an init system naming that
 * task, and no other file. The dead sibling deliberately does not exist, so a stray write into it shows
 * up as a new path rather than as changed content.
 */
function makeWorld(t, { units = null, liveDirs = [`${LIVE_TASK_ID.toLowerCase()}${STATE_DIR_SUFFIX}`] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "prod-redeploy-marker-"));
  if (!keepRequested) t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, "fusion-watchdogs");
  mkdirSync(stateRoot, { recursive: true });
  for (const dir of liveDirs) mkdirSync(join(stateRoot, dir), { recursive: true });

  const fake = fakeSystemctl(
    units ?? {
      [DEFAULT_UNIT]: { environment: LIVE_ENV },
      "fusion-prod-redeploy-watchdog.timer": { environment: "" },
    },
  );
  const io = { log: (...args) => io.lines.push(args.join(" ")), error: (...args) => io.lines.push(args.join(" ")), lines: [] };
  return {
    root,
    stateRoot,
    calls: fake.calls,
    deps: { runSystemctl: fake.run, now: () => CLOCK, io },
    marker: (taskId) => join(stateRoot, `${taskId.toLowerCase()}${STATE_DIR_SUFFIX}`, MARKER_NAME),
    stateDir: (taskId) => join(stateRoot, `${taskId.toLowerCase()}${STATE_DIR_SUFFIX}`),
  };
}

/**
 * Full recursive listing with byte sizes, directories included: what every refusing scenario must leave
 * identical. Directories are rows too because the invariant being proven is "no file AND no directory".
 */
function snapshotTree(root) {
  const rows = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stats = statSync(path);
      if (stats.isDirectory()) {
        rows.push(`${relative(root, path)}/=dir`);
        walk(path);
      } else {
        rows.push(`${relative(root, path)}=${stats.size}`);
      }
    }
  };
  walk(root);
  return rows;
}

/** Count rows matching a pattern, print the counter, and FAIL on a zero-row match. */
function matchedRows(id, rows, pattern) {
  const hits = rows.filter((row) => pattern.test(row));
  console.log(`${id}_rows_matched=${hits.length}`);
  assert.ok(hits.length > 0, `${id}: no output row matched ${pattern}; the harness stopped looking at anything`);
  return hits;
}

/** A fakebin `systemctl` that logs its own invocations, so "refused without asking" is measurable. */
function installShim(t, { environment = LIVE_ENV, loadState = "loaded" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "prod-redeploy-shim-"));
  if (!keepRequested) t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "fakebin");
  mkdirSync(dir, { recursive: true });
  const log = join(root, "shim-calls.log");
  writeFileSync(
    join(dir, "systemctl"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${log}'`,
      'case "$*" in',
      `  *list-unit-files*) printf '%s\\n' '${DEFAULT_UNIT} static' ;;`,
      `  *) printf '%s\\n' 'LoadState=${loadState}' 'UnitFileState=static' 'ActiveState=inactive' 'FragmentPath=' 'Environment=${environment}' ;;`,
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(join(dir, "systemctl"), 0o755);
  return { dir, log, pathEnv: `${dir}${delimiter}${process.env.PATH}` };
}

function runCli(args, pathEnv) {
  const run = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
    cwd: repoRoot,
    env: { ...process.env, PATH: pathEnv ?? process.env.PATH, [SCOPE_ENV_KEY]: "user" },
  });
  assert.equal(run.error, undefined, `the CLI could not be spawned: ${run.error}`);
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

/* -----------------------------------------------------------------------------------------------
 * The two verdicts the incident turned on
 * ----------------------------------------------------------------------------------------------- */

test("live-directory acceptance: the derived path is written and the record line names it", (t) => {
  const world = makeWorld(t);
  const live = world.marker(LIVE_TASK_ID);
  assert.equal(live, join(world.stateRoot, "rufu-684-prod-redeploy", "ACTIVATE"), "the unit's uppercase id is lowercased into the path");

  const result = resolveRequest({ scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP }, world.deps);
  const rows = formatRows(result);
  assert.equal(result.exit, 0, `a live path must be accepted: ${rows.join(" | ")}`);
  assert.equal(result.verdict, "WRITTEN");
  assert.equal(readFileSync(live, "utf8"), `${TIP}\n`, "the marker holds exactly the tip the watchdog reads");
  assert.equal(result.facts.resolved_marker, live);
  assert.equal(result.facts.resolved_from, "environment");
  assert.match(
    result.facts.record_line,
    new RegExp(`^- activation-request: path=${escapeRe(live)} tip=${TIP} unit=${DEFAULT_UNIT} scope=user resolved-from=environment at=`),
  );
  assert.match(result.facts.record_line, /at=2026-12-06T18:40:00Z$/, "the record line is handoff-ready: it carries its own whole-second clock");
  matchedRows("live_accept", rows, /^record_line=- activation-request: path=/);
  assert.equal(rows[rows.length - 1], "verdict=WRITTEN", "the verdict is the last row");
});

test("the reported symptom: a tip filed into a sibling directory nothing reads is refused with both paths named", (t) => {
  const world = makeWorld(t);
  const dead = world.marker(DEAD_TASK_ID);
  const live = world.marker(LIVE_TASK_ID);
  const before = snapshotTree(world.root);

  const result = resolveRequest({ scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP, attempted: dead }, world.deps);
  const rows = formatRows(result);
  assert.equal(result.exit, 1, `a wrong directory is a decision, not a crash: ${rows.join(" | ")}`);
  const printed = rows.join("\n");
  assert.ok(printed.includes(dead), `the refusal must name the attempted path: ${printed}`);
  assert.ok(printed.includes(live), `the refusal must name the live path: ${printed}`);
  matchedRows("dead_sibling", rows, /^attempted_marker=.*rufu-1008-prod-redeploy/);
  assert.equal(existsSync(dead), false, "nothing was written at the dead path");
  assert.equal(existsSync(dirname(dead)), false, "no dead directory was created to hold it");
  assert.deepEqual(snapshotTree(world.root), before, "a refusal leaves the fixture exactly as it was");
});

test("symptom verification: a dead marker already holding the requested tip is refused, never read as done", (t) => {
  // The shape that actually shipped on 2026-12-06: the sibling directory's ACTIVATE already carried the
  // exact tip the writer was about to request, which is what let a human read it as proof that activation
  // could proceed. A tool that asked "is the requested tip already there?" before it asked "does any unit
  // read this path?" would answer 0 here, and the card would ship the same hole it set out to close.
  const world = makeWorld(t, {
    liveDirs: [`${LIVE_TASK_ID.toLowerCase()}${STATE_DIR_SUFFIX}`, `${DEAD_TASK_ID.toLowerCase()}${STATE_DIR_SUFFIX}`],
  });
  const dead = world.marker(DEAD_TASK_ID);
  writeFileSync(dead, `${TIP}\n`);
  const before = snapshotTree(world.root);

  const result = resolveRequest({ scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP, attempted: dead }, world.deps);
  const rows = formatRows(result);
  assert.equal(result.exit, 1, `a dead path that already matches the tip is still a refusal: ${rows.join(" | ")}`);
  assert.equal(result.code, "override-not-in-unit", "the unit carries only TASK_ID, so a matching file proves nothing about who reads it");
  assert.equal(result.facts.record_line, "", "no activation was requested, so there is no handoff-ready record line to paste");
  assert.equal(existsSync(world.marker(LIVE_TASK_ID)), false, "the refusal must not have written the live path instead");
  assert.equal(readFileSync(dead, "utf8"), `${TIP}\n`, "the dead marker is left byte-identical; retiring stale state is not this tool's call");
  assert.deepEqual(snapshotTree(world.root), before);
});

test("dead-directory code: a unit that declares its own STATE_DIR refuses every other marker path", (t) => {
  const declaredDir = join(mkdtempSync(join(tmpdir(), "prod-redeploy-declared-")), "declared-state");
  t.after(() => rmSync(join(declaredDir, ".."), { recursive: true, force: true }));
  mkdirSync(declaredDir, { recursive: true });
  const world = makeWorld(t, {
    units: { [DEFAULT_UNIT]: { environment: `STATE_DIR=${declaredDir} TARGET=main` } },
    liveDirs: [],
  });
  const attempted = world.marker(DEAD_TASK_ID);
  const before = snapshotTree(world.root);

  const result = resolveRequest({ scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP, attempted }, world.deps);
  const rows = formatRows(result);
  assert.equal(result.code, "dead-directory", rows.join(" | "));
  assert.equal(result.exit, 1);
  const printed = rows.join("\n");
  assert.ok(printed.includes(attempted) && printed.includes(join(declaredDir, MARKER_NAME)), `both paths must be named: ${printed}`);
  assert.equal(existsSync(attempted), false);
  assert.deepEqual(snapshotTree(world.root), before);
});

test("override discipline: an ACTIVATE_MARKER the unit itself carries is honored", (t) => {
  const world = makeWorld(t, { liveDirs: [] });
  const declared = join(world.stateRoot, "explicit-marker", MARKER_NAME);
  mkdirSync(dirname(declared), { recursive: true });
  const result = resolveRequest(
    { scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP, attempted: declared },
    {
      ...world.deps,
      runSystemctl: fakeSystemctl({ [DEFAULT_UNIT]: { environment: `ACTIVATE_MARKER=${declared} TASK_ID=${LIVE_TASK_ID}` } }).run,
    },
  );
  const rows = formatRows(result);
  assert.equal(result.exit, 0, `a marker the unit itself names must be writable: ${rows.join(" | ")}`);
  assert.equal(readFileSync(declared, "utf8"), `${TIP}\n`);
  assert.equal(result.facts.resolved_marker, declared);
  matchedRows("override_honored", rows, new RegExp(`^resolved_marker=${escapeRe(declared)}$`));
});

test("override discipline: a caller-only ACTIVATE_MARKER writes nothing and names the unit that was never told", (t) => {
  const world = makeWorld(t);
  const claimed = join(world.stateRoot, "operator-chosen", MARKER_NAME);
  const before = snapshotTree(world.root);

  const result = resolveRequest({ scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP, attempted: claimed }, world.deps);
  const rows = formatRows(result);
  assert.equal(result.code, "override-not-in-unit", rows.join(" | "));
  assert.equal(result.exit, 1);
  assert.ok(rows.join("\n").includes(world.marker(LIVE_TASK_ID)), "the live path is named in the refusal");
  assert.equal(existsSync(claimed), false);
  assert.deepEqual(snapshotTree(world.root), before);
});

/* -----------------------------------------------------------------------------------------------
 * Task-id spelling, asserted as concrete paths
 * ----------------------------------------------------------------------------------------------- */

test("task-id spelling: the uppercase id derives the lowercase directory and no unsafe id passes", (t) => {
  const world = makeWorld(t);
  const stateRoot = world.stateRoot;
  const derivedLive = join(stateRoot, "rufu-684-prod-redeploy", MARKER_NAME);
  const cases = [
    { id: "uppercase", env: LIVE_ENV, marker: derivedLive, source: "task-id" },
    { id: "already-lowercase", env: "TASK_ID=rufu-684 TARGET=main", marker: derivedLive, source: "task-id" },
    { id: "empty", env: "TASK_ID= TARGET=main", code: "task-id-missing" },
    { id: "absent", env: "TARGET=main", code: "task-id-missing" },
    { id: "posix-separator", env: "TASK_ID=rufu/../684", code: "task-id-unsafe" },
    { id: "dotdot", env: "TASK_ID=..", code: "task-id-unsafe" },
    { id: "windows-separator", env: "TASK_ID=rufu\\684", code: "task-id-unsafe" },
    { id: "state-dir-used-directly", env: `STATE_DIR=${dirname(derivedLive)}`, marker: derivedLive, source: "state-dir" },
    { id: "relative-state-dir", env: "STATE_DIR=relative/dir", code: "env-unresolvable" },
  ];
  for (const testCase of cases) {
    const derived = deriveMarker({ envMap: envMap(testCase.env), stateRoot });
    if (testCase.code) {
      assert.equal(derived.code, testCase.code, `${testCase.id}: ${JSON.stringify(testCase.env)}`);
    } else {
      assert.equal(derived.marker, testCase.marker, `${testCase.id}: ${JSON.stringify(testCase.env)}`);
      assert.equal(derived.source, testCase.source, testCase.id);
    }
  }
  console.log(`task_id_spelling_rows_matched=${cases.length}`);
  assert.ok(cases.length >= 9, "the spelling table shrank");

  const unsafe = resolveRequest(
    { scope: "user", stateRoot, mode: "write", tip: TIP },
    { ...world.deps, runSystemctl: fakeSystemctl({ [DEFAULT_UNIT]: { environment: "TASK_ID=rufu-684/../../elsewhere" } }).run },
  );
  assert.equal(unsafe.code, "task-id-unsafe");
  assert.equal(unsafe.exit, 2);
  assert.equal(existsSync(join(stateRoot, "elsewhere")), false, "an unsafe id must not grow a directory");
});

/* -----------------------------------------------------------------------------------------------
 * Probe honesty: every way the init system can fail to answer
 * ----------------------------------------------------------------------------------------------- */

test("an unknown manager scope is refused WITHOUT asking, the RUFU-1300 trap kept out", (t) => {
  const world = makeWorld(t);
  const result = resolveRequest({ scope: "vcera", stateRoot: world.stateRoot }, world.deps);
  const rows = formatRows(result);
  assert.equal(result.code, "scope-unknown", rows.join(" | "));
  assert.equal(result.exit, 2);
  assert.equal(world.calls.length, 0, `not one systemctl call may precede the scope verdict: ${world.calls.join(" ; ")}`);
  matchedRows("scope_unknown", rows, /^verdict=REFUSED\(scope-unknown\)$/);
});

test("every failure of the init system is an absence with its own code, never a default", (t) => {
  const world = makeWorld(t);
  const cases = [
    { id: "no-systemctl", units: { [DEFAULT_UNIT]: { unavailable: true } }, expect: "systemctl-unavailable" },
    { id: "wrong-manager", units: { [DEFAULT_UNIT]: { loadState: "", environment: "" } }, expect: "systemctl-unavailable" },
    { id: "not-found", units: { [DEFAULT_UNIT]: { loadState: "not-found", unitFileState: "", environment: "" } }, expect: "unit-not-found" },
    { id: "masked", units: { [DEFAULT_UNIT]: { loadState: "masked", environment: "" } }, expect: "unit-masked" },
  ];
  for (const testCase of cases) {
    const before = snapshotTree(world.root);
    const result = resolveRequest(
      { scope: "user", stateRoot: world.stateRoot },
      { ...world.deps, runSystemctl: fakeSystemctl(testCase.units).run },
    );
    assert.equal(result.code, testCase.expect, `${testCase.id}: got ${result.code}`);
    assert.equal(result.exit, 2, `${testCase.id}: no live path was established`);
    assert.deepEqual(snapshotTree(world.root), before, `${testCase.id}: wrote something anyway`);
  }
  console.log(`probe_honesty_rows_matched=${cases.length}`);
});

test("properties are read BY NAME: a shuffled property list resolves to the same path", (t) => {
  const world = makeWorld(t);
  const calls = [];
  const runner = (args) => {
    calls.push(args.join(" "));
    if (args.join(" ").includes("list-unit-files")) return { ok: true, stdout: `${DEFAULT_UNIT} static\n` };
    return { ok: true, stdout: unitProperties({ shuffle: true }) };
  };
  const result = resolveRequest({ scope: "user", stateRoot: world.stateRoot }, { ...world.deps, runSystemctl: runner });
  const rows = formatRows(result);
  assert.equal(result.exit, 0, rows.join(" | "));
  assert.equal(result.facts.resolved_marker, world.marker(LIVE_TASK_ID), "property order cannot move the derived path");
  assert.equal(result.facts.active_state, "inactive", "every property still landed on its own key");
  assert.match(calls[0], /^--user show fusion-prod-redeploy-watchdog\.service -p LoadState -p UnitFileState -p ActiveState -p FragmentPath -p Environment$/);
  matchedRows("read_by_name", rows, /^resolved_marker=.*rufu-684-prod-redeploy\/ACTIVATE$/);
});

test("an empty Environment property with no unit-file answer is refused, never answered with a guess", (t) => {
  const world = makeWorld(t);
  const fragment = join(world.root, "unit.service");
  writeFileSync(fragment, "[Service]\nExecStart=/bin/true\n");
  const result = resolveRequest(
    { scope: "user", stateRoot: world.stateRoot },
    { ...world.deps, runSystemctl: fakeSystemctl({ [DEFAULT_UNIT]: { environment: "", fragmentPath: fragment } }).run },
  );
  const rows = formatRows(result);
  assert.equal(result.code, "env-unresolvable", rows.join(" | "));
  assert.equal(result.exit, 2, "an empty answer is not a path to write into");
  matchedRows("empty_env", rows, /^verdict=REFUSED\(env-unresolvable\)$/);
});

test("fragment fallback: the installed unit file repairs an empty property, and only the unit file can", (t) => {
  const world = makeWorld(t);
  const envFile = join(world.root, "watchdog.env");
  writeFileSync(envFile, `# reached through EnvironmentFile=\nTASK_ID=${LIVE_TASK_ID}\nTARGET=main\n`);
  const fragment = join(world.root, "unit.service");
  writeFileSync(fragment, `[Service]\nEnvironmentFile=${envFile}\nExecStart=/bin/true\n`);

  const resolved = resolveRequest(
    { scope: "user", stateRoot: world.stateRoot },
    { ...world.deps, runSystemctl: fakeSystemctl({ [DEFAULT_UNIT]: { environment: "", fragmentPath: fragment } }).run },
  );
  const rows = formatRows(resolved);
  assert.equal(resolved.exit, 0, rows.join(" | "));
  assert.equal(resolved.facts.resolved_from, "unit-file", "the output says which source answered");
  assert.equal(resolved.facts.resolved_marker, world.marker(LIVE_TASK_ID));
  matchedRows("fragment_fallback", rows, /^resolved_from=unit-file$/);

  const unreadable = resolveRequest(
    { scope: "user", stateRoot: world.stateRoot },
    { ...world.deps, runSystemctl: fakeSystemctl({ [DEFAULT_UNIT]: { environment: "", fragmentPath: join(world.root, "gone.service") } }).run },
  );
  assert.equal(unreadable.code, "unit-file-unreadable", "an unreadable fragment is named, not guessed around");
  assert.equal(unreadable.exit, 2);
});

test("state-dir-missing: a resolved live directory absent from disk is refused, never repaired", (t) => {
  const world = makeWorld(t, { liveDirs: [] });
  const before = snapshotTree(world.root);
  const result = resolveRequest({ scope: "user", stateRoot: world.stateRoot }, world.deps);
  const rows = formatRows(result);
  assert.equal(result.code, "state-dir-missing", rows.join(" | "));
  assert.equal(result.exit, 2);
  assert.equal(existsSync(world.stateDir(LIVE_TASK_ID)), false, "the tool must not create the state directory it was told to use");
  assert.deepEqual(snapshotTree(world.root), before);
});

test("a bad tip is a usage answer, and a marker holding another tip is reported before it is replaced", (t) => {
  const world = makeWorld(t);
  const bad = resolveRequest({ scope: "user", stateRoot: world.stateRoot, mode: "write", tip: "vcera" }, world.deps);
  assert.equal(bad.code, "bad-tip");
  assert.equal(bad.exit, 2, "an unusable tip is 'you asked wrong', the same exit as a usage error");
  assert.equal(existsSync(world.marker(LIVE_TASK_ID)), false);

  writeFileSync(world.marker(LIVE_TASK_ID), `${OTHER_TIP}\n`);
  const overwrote = resolveRequest({ scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP }, world.deps);
  assert.equal(overwrote.exit, 0);
  assert.equal(overwrote.facts.previous_tip, OTHER_TIP, "the tip that was there is named before it is replaced");
  assert.equal(readFileSync(world.marker(LIVE_TASK_ID), "utf8"), `${TIP}\n`);

  const sameTip = resolveRequest({ scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP }, world.deps);
  assert.equal(sameTip.facts.previous_tip, "", "re-requesting the tip already requested is not a change worth reporting");
});

/* -----------------------------------------------------------------------------------------------
 * The invariant across every scenario, plus the proof this harness can go red
 * ----------------------------------------------------------------------------------------------- */

test("invariant: a scenario that refuses writes no file and grows no directory anywhere in the fixture", (t) => {
  const scenarios = [
    { id: "unknown-scope", options: { scope: "vcera" } },
    { id: "no-systemctl", options: { scope: "user" }, units: { [DEFAULT_UNIT]: { unavailable: true } } },
    { id: "not-found", options: { scope: "user" }, units: { [DEFAULT_UNIT]: { loadState: "not-found", environment: "" } } },
    { id: "masked", options: { scope: "user" }, units: { [DEFAULT_UNIT]: { loadState: "masked", environment: "" } } },
    { id: "empty-env-no-fragment", options: { scope: "user" }, units: { [DEFAULT_UNIT]: { loadState: "loaded", environment: "" } } },
    { id: "task-id-empty", options: { scope: "user" }, units: { [DEFAULT_UNIT]: { environment: "TARGET=main" } } },
    { id: "task-id-unsafe", options: { scope: "user" }, units: { [DEFAULT_UNIT]: { environment: "TASK_ID=a/../../b" } } },
    { id: "write-without-tip", options: { scope: "user", mode: "write" } },
    { id: "dead-sibling", options: { scope: "user", mode: "write", tip: TIP }, deadAttempt: true },
    { id: "caller-override", options: { scope: "user", mode: "write", tip: TIP }, overrideAttempt: true },
    { id: "state-dir-missing", options: { scope: "user" }, noLiveDir: true },
    { id: "relative-state-root", options: { scope: "user", mode: "write", tip: TIP }, relativeStateRoot: true },
    { id: "relative-attempt", options: { scope: "user", mode: "write", tip: TIP }, relativeAttempt: true },
  ];

  for (const scenario of scenarios) {
    const world = makeWorld(t, {
      units: scenario.units ?? undefined,
      liveDirs: scenario.noLiveDir ? [] : undefined,
    });
    const options = { ...scenario.options, stateRoot: world.stateRoot };
    if (scenario.deadAttempt) options.attempted = world.marker(DEAD_TASK_ID);
    if (scenario.overrideAttempt) options.attempted = join(world.stateRoot, "operator-chosen", MARKER_NAME);
    if (scenario.relativeStateRoot) options.stateRoot = "fusion-watchdogs";
    if (scenario.relativeAttempt) options.attempted = join("fusion-watchdogs", `${DEAD_TASK_ID.toLowerCase()}${STATE_DIR_SUFFIX}`, MARKER_NAME);

    const before = snapshotTree(world.root);
    const deps = scenario.units ? { ...world.deps, runSystemctl: fakeSystemctl(scenario.units).run } : world.deps;
    const result = resolveRequest(options, deps);
    const after = snapshotTree(world.root);
    assert.notEqual(result.exit, 0, `${scenario.id}: a refusal scenario returned success`);
    assert.deepEqual(after, before, `${scenario.id}: the fixture changed even though the tool refused`);
    assert.equal(result.facts.record_line, "", `${scenario.id}: a refusal must not print a handoff record line`);
  }
  console.log(`invariant_scenarios_checked=${scenarios.length}`);
  assert.ok(scenarios.length >= 13, "the invariant table shrank");
});

test("a relative address is refused by name instead of being completed against the current directory", (t) => {
  const world = makeWorld(t);
  const before = snapshotTree(world.root);

  const relativeRoot = resolveRequest({ scope: "user", stateRoot: "fusion-watchdogs", mode: "write", tip: TIP }, world.deps);
  assert.equal(relativeRoot.code, "state-root-relative", factRows(relativeRoot).join(" | "));
  assert.equal(relativeRoot.exit, 2, "no live path was established, so there is nothing to compare an --at against");
  assert.match(relativeRoot.detail, /"fusion-watchdogs"/, "the refusal prints the root it was handed");
  assert.equal(
    existsSync(join(process.cwd(), "fusion-watchdogs")),
    false,
    "a relative root must never be completed against the caller's directory, here or on the host",
  );

  const relativeClaim = resolveRequest(
    { scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP, attempted: join("fusion-watchdogs", `${LIVE_TASK_ID.toLowerCase()}${STATE_DIR_SUFFIX}`, MARKER_NAME) },
    world.deps,
  );
  assert.equal(relativeClaim.exit, 1, "the live path WAS resolved, so a relative claim is a decision to refuse");
  assert.ok(
    relativeClaim.detail.includes(world.marker(LIVE_TASK_ID)),
    `the refusal names the live path it compared against: ${relativeClaim.detail}`,
  );
  assert.equal(existsSync(world.marker(LIVE_TASK_ID)), false, "the relative claim must not have written through the live path either");
  assert.deepEqual(snapshotTree(world.root), before);
});

function factRows(result) {
  return formatRows(result).map((row) => row);
}

test("self-test: the tree comparison the invariant rests on can actually go red", (t) => {
  const world = makeWorld(t);
  const before = snapshotTree(world.root);
  assert.ok(before.length > 0, "a fixture with no files at all would make every comparison vacuously true");
  writeFileSync(join(world.stateDir(LIVE_TASK_ID), "PLANTED"), "a stray file the harness must notice\n");
  const after = snapshotTree(world.root);
  assert.notDeepEqual(after, before, "a planted stray must change the snapshot or the invariant proves nothing");
  assert.ok(
    after.some((row) => row.startsWith(join("fusion-watchdogs", "rufu-684-prod-redeploy", "PLANTED"))),
    `the planted path must appear in the snapshot: ${after.join(", ")}`,
  );
  assert.ok(
    before.some((row) => row.endsWith("rufu-684-prod-redeploy/=dir")),
    "the snapshot must carry directory rows or the invariant could not see a stray directory",
  );
});

test("the module carries no directory-creating call and no mutating systemctl verb", () => {
  const source = readFileSync(scriptPath, "utf8");
  assert.doesNotMatch(source, /mkdirSync|mkdirp|mkdir\(/, "the tool must be unable to create a state directory");
  assert.doesNotMatch(source, /"(start|stop|restart|reload|daemon-reload|enable|disable)"/, "only show and list-unit-files may be issued");
  assert.match(source, /"show"/);
  assert.match(source, /"list-unit-files"/);
  for (const code of REFUSAL_CODES) {
    assert.equal(typeof EXIT_BY_CODE[code], "number", `refusal code ${code} must be mapped to an exit`);
  }
  assert.equal(new Set(REFUSAL_CODES).size, REFUSAL_CODES.length, "a refusal code may not be listed twice");
});

/* -----------------------------------------------------------------------------------------------
 * The contract through a real process, with a fake systemctl on PATH
 * ----------------------------------------------------------------------------------------------- */

test("CLI end to end: 0 writes where the unit looks, 1 refuses a dead directory naming both, 2 could not ask", (t) => {
  const world = makeWorld(t);
  const shim = installShim(t);
  const live = world.marker(LIVE_TASK_ID);
  const dead = world.marker(DEAD_TASK_ID);

  const written = runCli(["--write", "--tip", TIP, "--state-root", world.stateRoot, "--scope", "user"], shim.pathEnv);
  assert.equal(written.code, 0, written.out);
  assert.match(written.out, new RegExp(`record_line=- activation-request: path=${escapeRe(live)} tip=${TIP}`));
  assert.equal(readFileSync(live, "utf8"), `${TIP}\n`);
  assert.ok(existsSync(shim.log), "the shim proves the CLI really asked the init system");

  const refused = runCli(["--write", "--tip", TIP, "--at", dead, "--state-root", world.stateRoot, "--scope", "user"], shim.pathEnv);
  assert.equal(refused.code, 1, refused.out);
  assert.ok(refused.out.includes(dead) && refused.out.includes(live), `both paths must be in the refusal: ${refused.out}`);
  assert.equal(existsSync(dead), false);

  const goneShim = installShim(t, { loadState: "not-found", environment: "" });
  const gone = runCli(["--resolve", "--state-root", world.stateRoot, "--scope", "user"], goneShim.pathEnv);
  assert.equal(gone.code, 2, gone.out);
  assert.match(gone.out, /verdict=REFUSED\(unit-not-found\)/);

  const usage = runCli(["--write", "--state-root", world.stateRoot], shim.pathEnv);
  assert.equal(usage.code, 2, usage.out);
  assert.match(usage.out, /usage: node scripts\/prod-redeploy-marker\.mjs/);

  const positional = runCli(["--resolve", "/some/path"], shim.pathEnv);
  assert.equal(positional.code, 2, positional.out);
  assert.match(positional.out, /positional arguments are not accepted/);
});

test("the CLI refuses an unknown manager scope without ever invoking systemctl", (t) => {
  const world = makeWorld(t);
  const shim = installShim(t);
  const run = runCli(["--resolve", "--state-root", world.stateRoot, "--scope", "vcera"], shim.pathEnv);
  assert.equal(run.code, 2, run.out);
  assert.match(run.out, /verdict=REFUSED\(scope-unknown\)/);
  assert.equal(existsSync(shim.log), false, "the refusal must not have asked the init system anything");
});

test("--json prints the same facts and the same verdict the rows print", (t) => {
  const world = makeWorld(t);
  const dead = world.marker(DEAD_TASK_ID);
  const result = resolveRequest({ scope: "user", stateRoot: world.stateRoot, mode: "write", tip: TIP, attempted: dead }, world.deps);
  const json = toJson(result);
  assert.equal(json.verdict, result.verdict);
  assert.equal(json.exit, result.exit);
  assert.equal(json.resolved_marker, world.marker(LIVE_TASK_ID));
  assert.deepEqual(json.live_markers, [world.marker(LIVE_TASK_ID)]);
  assert.equal(json.attempted_marker, dead);
  assert.equal(json.record_line, "", "a refusal carries no record line in either shape");
  assert.ok(json.remedy.includes(world.marker(LIVE_TASK_ID)), "the remedy names a path, never a command");
  assert.doesNotMatch(json.remedy, /\b(rm|mkdir|touch|echo)\b/, "the remedy never tells the caller to repair the directory itself");
});

/* -----------------------------------------------------------------------------------------------
 * The documents a human follows, judged by content
 * ----------------------------------------------------------------------------------------------- */

test("the deploy guide states the resolution step, the record field, and every code it can print", () => {
  const guide = readFileSync(new URL("../../docs/deploy-handoff.md", import.meta.url), "utf8");
  assert.match(guide, /prod-redeploy-marker\.mjs/, "the guide must name the tool that resolves the path");
  assert.match(guide, /- activation-request:/, "the guide must document the record field a DEPLOY request carries");
  assert.match(guide, /--resolve/, "the guide must show the read-only resolution step");
  let documented = 0;
  for (const code of REFUSAL_CODES) {
    assert.ok(guide.includes(code), `refusal code ${code} must be named where a human reads it`);
    documented += 1;
  }
  console.log(`guide_refusal_codes_documented=${documented}`);
});

test("no tracked document tells a human to touch a watchdog state directory that no unit reads", () => {
  const docsRoot = fileURLToPath(new URL("../../docs/", import.meta.url));
  const deadDir = `${DEAD_TASK_ID.toLowerCase()}${STATE_DIR_SUFFIX}`;
  // A runbook line is executed literally, so what may not survive is a COMMAND aimed at the dead
  // directory - that is exactly how D-0162a verified a tip nobody polls. Prose may NAME the directory:
  // a finding that cannot say where the failure happened teaches nothing, and this repo's own FNXC
  // convention requires it to say so. Lines, not whole files, are the unit of judgement.
  const verbs = "(?:grep|cat|ls|echo|tee|touch|rm|cp|mv|head|tail|node|systemctl|journalctl)";
  const commandAtDeadDir = new RegExp(`(?:^|[;&|]|\\s)${verbs}\\s[^\\n]*${deadDir}`);
  const redirectIntoDeadDir = new RegExp(`>[^\\n]*${deadDir}`);
  const scanned = walkDocuments(docsRoot);
  const offenders = [];
  let lines = 0;
  for (const path of scanned) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      lines += 1;
      if (commandAtDeadDir.test(line) || redirectIntoDeadDir.test(line)) offenders.push(`${relative(docsRoot, path)}: ${line.trim()}`);
    }
  }
  console.log(`docs_lines_scanned=${lines}`);
  assert.ok(scanned.length > 20, `the documents walk found only ${scanned.length} files; the scan itself is broken`);
  assert.ok(lines > 5000, `the scan saw only ${lines} lines; it is not walking the runbooks`);
  assert.deepEqual(offenders, [], `these document lines command the dead state directory:\n${offenders.join("\n")}`);

  // The detector itself has to be able to fire, or a green run means the pattern stopped matching.
  assert.match(`grep -h "freeze:" ~/fusion-watchdogs/${deadDir}/watchdog-log.txt | tail -5`, commandAtDeadDir);
  assert.match(`echo ${TIP} > ~/fusion-watchdogs/${deadDir}/ACTIVATE`, redirectIntoDeadDir);
  assert.doesNotMatch(`marker=$(node scripts/prod-redeploy-marker.mjs --resolve | sed -n 's/^resolved_marker=//p')`, commandAtDeadDir);
});

test("the install runbook that measured this incident names the resolving command instead of a guessed directory", () => {
  const runbook = readFileSync(new URL("../../docs/deploy/INSTALL-RUFU-1187.md", import.meta.url), "utf8");
  assert.match(runbook, /prod-redeploy-marker\.mjs --resolve/, "the first-run proof must read what the tool resolved, not a sibling folder");
});

function walkDocuments(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walkDocuments(path));
    else if (entry.name.endsWith(".md") || entry.name.endsWith(".sh")) found.push(path);
  }
  return found;
}
