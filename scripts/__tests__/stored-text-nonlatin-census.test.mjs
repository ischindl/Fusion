/*
FNXC:StoredTextCharset 2026-12-15-14:45 (RUFU-1098):
End-to-end tests for scripts/stored-text-nonlatin-census.mjs. The census script reads the filesystem
directly, so each test materializes a temp root from the checked-in fixture subdirectory
(scripts/__tests__/fixtures/stored-text-nonlatin/) and runs the real script against it. The memory
fixture carries literal \uXXXX escape text (the tracked file must stay inside the tracked-file gate);
the harness decodes it to real code points at write time. The script itself must never write.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const scriptPath = join(repoRoot, "scripts", "stored-text-nonlatin-census.mjs");
const fixtureDir = join(here, "fixtures", "stored-text-nonlatin");

const OFFENDER = "\u4F9D";

function decodeEscapes(text) {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

async function makeFixtureRoot() {
  const dir = await mkdtemp(join(tmpdir(), "rufu-1098-script-"));
  await mkdir(join(dir, ".fusion", "tasks", "RUFU-SCRIPT1"), { recursive: true });
  await mkdir(join(dir, ".fusion", "memory"), { recursive: true });
  await writeFile(
    join(dir, ".fusion", "tasks", "RUFU-SCRIPT1", "task.json"),
    await readFile(join(fixtureDir, "task-RUFU-SCRIPT1.json"), "utf-8"),
  );
  await writeFile(
    join(dir, ".fusion", "memory", "MEMORY.md"),
    decodeEscapes(await readFile(join(fixtureDir, "memory-MEMORY.md"), "utf-8")),
    "utf-8",
  );
  return dir;
}

async function runScript(args, cwd = repoRoot) {
  try {
    const { stdout } = await execFileAsync(process.execPath, [scriptPath, ...args], { cwd });
    return { code: 0, stdout };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? "" };
  }
}

async function snapshotTree(dir) {
  const out = [];
  for (const entry of await readdir(dir, { recursive: true })) {
    const full = join(dir, entry);
    const stat = await readFileStat(full);
    if (stat.isFile) out.push(`${entry}:${stat.size}`);
  }
  return out.sort();
}

async function readFileStat(path) {
  const { stat } = await import("node:fs/promises");
  return stat(path);
}

test("census script reports findings end-to-end over a fixture root", async (t) => {
  const dir = await makeFixtureRoot();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const before = await snapshotTree(dir);

  const result = await runScript(["--root", dir, "--json"]);
  assert.equal(result.code, 0);
  const aggregate = JSON.parse(result.stdout);

  assert.equal(aggregate.scanned, 2); // one mirror + one memory file
  assert.equal(aggregate.cardsWithFindings, 1);
  assert.equal(aggregate.byField.comment, 1);
  assert.equal(aggregate.byField.steering, 2);
  assert.ok(aggregate.distinctCodePoints >= 3);
  assert.equal(aggregate.truncated, false);
  // The offending character never leaves the script as a raw glyph.
  assert.ok(!result.stdout.includes(OFFENDER));
  assert.ok(aggregate.findings.every((f) => /^U\+[0-9A-F]{4}$/.test(f.codePoint)));

  const after = await snapshotTree(dir);
  assert.deepEqual(after, before); // the census script writes nothing
});

test("census script is deterministic across runs", async (t) => {
  const dir = await makeFixtureRoot();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await runScript(["--root", dir, "--json"]);
  const second = await runScript(["--root", dir, "--json"]);
  assert.equal(first.code, 0);
  assert.equal(second.code, 0);
  assert.deepEqual(JSON.parse(first.stdout), JSON.parse(second.stdout));
});

test("census script scopes with --tasks-only and --memory-only", async (t) => {
  const dir = await makeFixtureRoot();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tasksOnly = await runScript(["--root", dir, "--json", "--tasks-only"]);
  assert.equal(tasksOnly.code, 0);
  const tasksAggregate = JSON.parse(tasksOnly.stdout);
  assert.equal(tasksAggregate.scanned, 1);
  assert.equal(tasksAggregate.byField.memory ?? 0, 0);

  const memoryOnly = await runScript(["--root", dir, "--json", "--memory-only"]);
  assert.equal(memoryOnly.code, 0);
  const memoryAggregate = JSON.parse(memoryOnly.stdout);
  assert.equal(memoryAggregate.scanned, 1);
  assert.equal(memoryAggregate.cardsWithFindings, 0); // memory files are not cards
  assert.ok((memoryAggregate.byField.memory ?? 0) >= 1);
});

test("census script exits zero with zero findings and never writes", async (t) => {
  const dir = await makeFixtureRoot();
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, ".fusion", "tasks", "RUFU-SCRIPT1", "task.json"),
    JSON.stringify({ id: "RUFU-SCRIPT1", title: "Clean", description: "Clean.", comments: [], steeringComments: [] }),
    "utf-8",
  );
  await writeFile(join(dir, ".fusion", "memory", "MEMORY.md"), "Clean memory line.\n", "utf-8");
  const before = await snapshotTree(dir);

  const result = await runScript(["--root", dir]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Scanned: 2\s+Unreadable: 0/);
  assert.match(result.stdout, /Cards with findings: 0/);
  const after = await snapshotTree(dir);
  assert.deepEqual(after, before);
});