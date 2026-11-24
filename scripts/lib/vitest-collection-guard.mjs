#!/usr/bin/env node
/*
FNXC:VitestCollectionScope 2026-11-21-04:05 (RUFU-618):
The static census proves configs are WRAPPED; this proves the wrapper WORKS at the collector seam —
against the real vitest 4 file walker, not a mock of it. Vitest does not honor `.gitignore`, so a
repository-rooted collection without the canonical excludes executes stale whole-repo test copies
from `.fusion/worktrees/**`, `.fusion/recovery/worktrees/**`, `.worktrees/**`, `.tmp-fn-*`, and
`.tmp-kb-*` trees (measured on main 2026-10-10: 23 failures, all other cards' copies, real test
green). Green config-parser tests would keep passing if the glob strings stopped matching anything
vitest collects — only the real collector proves they do.

The fixture builds scratch trees whose NAMES deliberately sit inside the canonical glob families
but are not the real trees (`.fusion/guard-fixture-*`, so no path ever touches a live card's
directory), plants one failing test per family plus one control test, then runs the repository
root's real collector twice:
  control pass (no excludes): every planted test MUST be collected — without this, the guarded
  pass below is vacuous (the vitest-4-upgrade false-green lesson: a config whose include matched
  nothing "passed" forever);
  guarded pass (repository root vitest.config.ts): only the control may be collected and pass.
`vitest list --filesOnly` is pure collection: planted bodies are never executed.

pnpm script: test:vitest-collection-guard (wired from test:scripts; runnable standalone).
*/
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/*
Resolve a runnable vitest entry under the pnpm layout. The package `.bin` entry is a shell shim
in this install (feeding it to node throws), so the pnpm virtual-store package entry is the only
portable exec: node_modules/.pnpm/<vitest@version>/node_modules/vitest/vitest.mjs.
*/
function resolveVitestEntry() {
  const store = path.join(repoRoot, "node_modules", ".pnpm");
  if (existsSync(store)) {
    for (const dir of readdirSync(store)) {
      if (!dir.startsWith("vitest@")) continue;
      const entry = path.join(store, dir, "node_modules", "vitest", "vitest.mjs");
      if (existsSync(entry)) return { cmd: process.execPath, args: [entry] };
    }
  }
  return null;
}

const SCRATCH_FAMILIES = [
  ".fusion/guard-fixture-1/worktree-copy",
  ".fusion/recovery/guard-fixture-2",
  ".worktrees/guard-fixture-3",
  ".tmp-fn-guardfixture",
  ".tmp-kb-guardfixture",
];

const FAILING_TEST = (tag) => `// RUFU-618 fixture — never executed by \`vitest list\`; it must fail IF collected and run.\ntest("${tag}", () => { throw new Error("${tag} leaked into collection"); });\n`;
const PASSING_TEST = `test("guard-fixture control", () => { expect(1).toBe(1); });\n`;
const VITEST_GLOBALS_DTS = "/// <reference types=\"vitest/globals\" />\n";
const FIXTURE_CONFIG = `import { withFusionTreeExcludes } from "${path.join(repoRoot, "packages/core/src/__test-utils__/vitest-collection-exclude.ts")}";

export default {
  test: { globals: true, exclude: withFusionTreeExcludes(["**/node_modules/**", "**/.git/**"]) },
};
`;
const CONTROL_CONFIG = `export default { test: { globals: true } };\n`;

function runCollector(resolved, cwd, args) {
  const res = spawnSync(resolved.cmd, [...resolved.args, ...args], { cwd, encoding: "utf8", timeout: 180_000 });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function collectFiles(cwd, args, stdout) {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".test.ts"))
    .map((line) => path.resolve(cwd, line));
}

export function runVitestCollectionGuard() {
  const failures = [];
  const resolved = resolveVitestEntry();
  if (!resolved) {
    return ["no runnable vitest entry found (dashboard package bin or the pnpm vitest store directory) — the guard cannot exercise the real collector (run pnpm install)"];
  }
  if (!existsSync(path.join(repoRoot, "vitest.config.ts"))) {
    return ["repository root vitest.config.ts is missing — root-cwd collection has no exclusion enforcement point (RUFU-618)"];
  }

  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "rufu618-guard-"));
  try {
    for (const family of SCRATCH_FAMILIES) {
      const dir = path.join(fixtureRoot, family);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "copy.test.ts"), FAILING_TEST(family));
    }
    mkdirSync(path.join(fixtureRoot, "real"), { recursive: true });
    writeFileSync(path.join(fixtureRoot, "real", "control.test.ts"), PASSING_TEST);
    writeFileSync(path.join(fixtureRoot, "vitest.globals.d.ts"), VITEST_GLOBALS_DTS);
    writeFileSync(path.join(fixtureRoot, "vitest.control.config.ts"), CONTROL_CONFIG);
    writeFileSync(path.join(fixtureRoot, "vitest.config.ts"), FIXTURE_CONFIG);

    // Control pass: the collector CAN see every planted file (without this, a zero-collection
    // guarded pass proves nothing).
    const control = runCollector(resolved, fixtureRoot, ["list", "--config", "vitest.control.config.ts", "--filesOnly"]);
    const controlFiles = collectFiles(fixtureRoot, [], control.stdout);
    const expectedControl = SCRATCH_FAMILIES.length + 1;
    if (controlFiles.length !== expectedControl) {
      failures.push(
        `CONTROL PASS: collector saw ${controlFiles.length} test file(s), expected ${expectedControl} (status ${control.status}). A control that collects nothing makes every guarded-pass claim vacuous. stderr: ${control.stderr.slice(0, 300)}`,
      );
    }

    // Guarded pass: the same real collector under the shared exclusion constant.
    const guarded = runCollector(resolved, fixtureRoot, ["list", "--config", "vitest.config.ts", "--filesOnly"]);
    const guardedFiles = collectFiles(fixtureRoot, [], guarded.stdout);
    const leaked = guardedFiles.filter((f) => SCRATCH_FAMILIES.some((fam) => f.includes(fam)));
    if (leaked.length > 0) {
      failures.push(`GUARDED PASS: scratch-tree copies leaked into collection: ${leaked.map((f) => path.relative(fixtureRoot, f)).join(", ")}`);
    }
    if (!guardedFiles.some((f) => f.endsWith(path.join("real", "control.test.ts")))) {
      failures.push(`GUARDED PASS: the non-scratch control test was NOT collected (${guardedFiles.length} file(s), status ${guarded.status}) — exclusion is over-matching or the fixture broke. stderr: ${guarded.stderr.slice(0, 300)}`);
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
  return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const failures = runVitestCollectionGuard();
  if (failures.length > 0) {
    console.error(`vitest collection guard FAILED (${failures.length}):`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log("vitest collection guard OK: real collector refuses scratch-tree copies under the canonical excludes and still collects controls");
}
