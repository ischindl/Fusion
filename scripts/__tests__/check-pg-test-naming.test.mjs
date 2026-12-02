import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

/*
FNXC:PgTestNamingContract 2026-11-23-04:55 (RUFU-869):
The decision table for the PostgreSQL test-naming contract, driven entirely from in-memory content so
one gate validator's own suite costs no `git init` per case and no database (AGENTS.md "Do Not Add
Slow Tests"). Exactly one case leaves the seam and drives the real `git ls-files` CLI entry point, so
the seam cannot drift from what the blocking gate actually runs.
*/
import {
  ALLOWLIST_PATH,
  evaluateTestFileNaming,
  formatViolations,
  loadAllowlist,
  main,
  validateAllowlistEntries,
} from "../check-pg-test-naming.mjs";
import { findPgEvidence, isPgBearingName, isTestFileName } from "../lib/pg-test-evidence.mjs";
import { extractTestExcludeEntries, extractTestProjectInclude } from "../lib/vitest-config-parse.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const PG_CLIENT_FILE = [
  'import postgres from "postgres";',
  'import { pgDescribe } from "../__test-utils__/pg-test-harness.js";',
  "",
  'pgDescribe("needs a database", () => {',
  '  it("connects", async () => { const sql = postgres("postgresql://localhost:5432"); await sql`select 1`; });',
  "});",
  "",
].join("\n");

function evaluate({ files, allowlist = [] }) {
  return evaluateTestFileNaming({
    files: Object.keys(files),
    readFile: (file) => {
      const content = files[file];
      if (typeof content !== "string") throw new Error(`no fixture content for ${file}`);
      return content;
    },
    allowlist,
  });
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const entry = (file) => ({
  file,
  reason: "Fixture exemption: retire by adding the PostgreSQL suffix.",
  allowlistedAt: "2026-11-23",
});

test("a test file importing the postgres client under a plain name is refused", () => {
  const result = evaluate({ files: { "packages/engine/src/foo.test.ts": PG_CLIENT_FILE } });
  const misNamed = result.violations.filter((violation) => violation.kind === "mis-named");

  assert.equal(misNamed.length, 1);
  assert.equal(misNamed[0].file, "packages/engine/src/foo.test.ts");
  const kinds = new Set(misNamed[0].evidences.map((evidence) => evidence.kind));
  assert.ok(kinds.has("postgres-package-import"), `expected a specifier hit, got ${[...kinds]}`);
  assert.ok(kinds.has("pg-harness-import"), `expected a harness specifier hit, got ${[...kinds]}`);
  assert.ok(kinds.has("pg-harness-identifier"), `expected an identifier hit, got ${[...kinds]}`);
  assert.ok(kinds.has("postgres-construction"), `expected a postgres() construction hit, got ${[...kinds]}`);
});

test("the reported reproduction: the same content passes once renamed to the suffix", () => {
  const result = evaluate({ files: { "packages/engine/src/foo.pg.test.ts": PG_CLIENT_FILE } });
  assert.deepEqual(result.violations, []);
});

test("every real harness specifier spelling is caught, including the alias", () => {
  const spellings = {
    relative: 'import { pgDescribe } from "../__test-utils__/pg-test-harness.js";',
    crossPackage: 'import { pgDescribe } from "../../../core/src/__test-utils__/pg-test-harness.js";',
    alias: 'import { pgDescribe } from "@fusion/test-utils/pg-test-harness";',
  };
  for (const [label, line] of Object.entries(spellings)) {
    // Identifier use alone is what a masked harness import still trips, but the specifier path must
    // fire on its own or a file with no identifier in it (a pure re-export) would be missed.
    const source = `${line}\nexport const available = true;\n`;
    const evidences = findPgEvidence(source);
    assert.ok(
      evidences.some((evidence) => evidence.kind === "pg-harness-import"),
      `${label} spelling must report pg-harness-import, got ${JSON.stringify(evidences)}`,
    );
    assert.deepEqual(
      evaluate({ files: { "packages/core/src/subject.test.ts": source } }).violations.filter((v) => v.kind === "mis-named").map((v) => v.file),
      ["packages/core/src/subject.test.ts"],
      `${label} spelling must be a violation under a plain name`,
    );
  }
});

test("a plugin-local re-export is caught by identifier use, which no specifier reveals", () => {
  // plugins/fusion-plugin-compound-engineering/src/__tests__/_harness.ts re-exports pgDescribe and
  // PG_AVAILABLE; its consumers import "./_harness.js", a specifier the scanner cannot classify.
  const source = [
    'import { pgDescribe, PG_AVAILABLE } from "./_harness.js";',
    "",
    'pgDescribe("orchestrator", () => { it("runs", () => {}); });',
    "",
  ].join("\n");
  const evidences = findPgEvidence(source);
  assert.ok(!evidences.some((evidence) => evidence.kind === "pg-harness-import"), "a re-export specifier is not classifiable by name");
  assert.ok(evidences.some((evidence) => evidence.kind === "pg-harness-identifier"), "identifier use must carry the detection");
  assert.equal(
    evaluate({ files: { "plugins/p/src/__tests__/orchestrator.test.ts": source } }).violations.filter((v) => v.kind === "mis-named").length,
    1,
  );
});

test("drizzle postgres-js and a bare postgres() construction are both evidence", () => {
  const drizzle = 'import { drizzle } from "drizzle-orm/postgres-js";\nexport const x = drizzle;\n';
  const constructed = 'import postgres from "postgres";\nexport const make = (url) => postgres(url);\n';
  for (const [label, source] of [["drizzle", drizzle], ["construction", constructed]]) {
    const violations = evaluate({ files: { "packages/core/src/subject.test.ts": source } }).violations;
    assert.equal(violations.length, 1, `${label} must be refused, got ${JSON.stringify(violations)}`);
    assert.equal(violations[0].file, "packages/core/src/subject.test.ts");
  }
});

test("a reliability-fixture identifier is evidence even though it names neither the harness nor postgres", () => {
  /*
  FNXC:PgTestNamingContract 2026-11-30-01:40 (RUFU-869):
  The fourth detection path. packages/engine/src/__tests__/reliability-interactions/_helpers.ts re-exports
  PostgreSQL construction under its OWN names (createPgLayer, makePgTaskStore, makePgAgentStore) and gates on
  hasPg, so a test reaching the database through that helper writes no harness specifier and no harness
  identifier: the first three paths all report nothing, and the file is scheduled into a database-less lane by
  its own name. packages/engine/src/__tests__/merger-cwd-fallback-removed.test.ts is the measured live instance.
  Measured before this path existed: 32 test files imported that helper and 27 produced zero evidence. The
  Git-tier exports of the same helper (hasGit, git, reliabilityTestTempParent) must NOT fire: a Git-only suite
  does not reach PostgreSQL, and widening past the measured population would quarantine files that were never
  mis-scheduled.
  */
  const fixtureBody = [
    'import { makeReliabilityFixture, hasPg } from "./reliability-interactions/_helpers.js";',
    "",
    'it("rebuilds the claim table", async () => {',
    '  const f = await makeReliabilityFixture({ taskId: "FN-1" });',
    "  if (!hasPg) return;",
    "  expect(f.store).toBeDefined();",
    "});",
    "",
  ].join("\n");

  const violations = evaluate({ files: { "packages/engine/src/__tests__/subject.test.ts": fixtureBody } }).violations;
  assert.equal(violations.length, 1, `expected the fixture family to be refused, got ${JSON.stringify(violations)}`);
  assert.ok(
    violations[0].evidences.some((e) => e.kind === "pg-reliability-fixture-identifier"),
    `expected the reliability-fixture evidence kind, got ${JSON.stringify(violations[0].evidences)}`,
  );

  // Same content, suffixed name: the naming contract is satisfied and nothing is reported.
  const renamed = evaluate({ files: { "packages/engine/src/__tests__/subject.pg.test.ts": fixtureBody } });
  assert.equal(renamed.violations.length, 0, "the suffix must clear an identical fixture-using file");

  // The Git tier of the same helper is not PostgreSQL evidence.
  const gitOnly = [
    'import { hasGit, git, reliabilityTestTempParent } from "./reliability-interactions/_helpers.js";',
    'it("shells out to git only", () => { if (hasGit) git(reliabilityTestTempParent(), "init"); });',
    "",
  ].join("\n");
  const clean = evaluate({ files: { "packages/engine/src/__tests__/git-only.test.ts": gitOnly } });
  assert.equal(clean.violations.length, 0, "a Git-only fixture file must not be reported as mis-scheduled");
});

test("the accepted filename set is exactly the suffix plus the lane-identified pipeline tier", () => {
  for (const accepted of [
    "packages/core/src/__tests__/postgres/x.pg.test.ts",
    "packages/engine/src/__tests__/x.pg.test.tsx",
    "packages/engine/src/__tests__/pipeline-smoke/y.pipeline.test.ts",
  ]) {
    assert.ok(isPgBearingName(accepted), `${accepted} must be accepted`);
    assert.deepEqual(evaluate({ files: { [accepted]: PG_CLIENT_FILE } }).violations, []);
  }
  for (const rejected of [
    "packages/engine/src/__tests__/x.test.ts",
    "packages/engine/src/__tests__/x.test.tsx",
    "packages/engine/src/__tests__/distributed-claim-mutex.integration.test.ts",
    "packages/engine/src/__tests__/x.real-git.test.ts",
    "packages/engine/src/__tests__/x.slow.test.ts",
  ]) {
    assert.ok(!isPgBearingName(rejected), `${rejected} must not be accepted`);
    assert.ok(isTestFileName(rejected));
    assert.equal(
      evaluate({ files: { [rejected]: PG_CLIENT_FILE } }).violations.filter((v) => v.kind === "mis-named").length,
      1,
      `${rejected} must be refused`,
    );
  }
});

test("detection reads masked code, so a meta-test naming the literals as text stays clean", () => {
  const counterExamples = {
    "packages/core/src/__tests__/pg-setup-participation.test.ts": [
      'const env = { DATABASE_URL: "postgresql://secret@example.test/fusion" };',
      "export { env };",
      "function assertion(source) {",
      "  // pg-test-harness and pgDescribe must not appear in the setup file at all.",
      "  expect(source).not.toMatch(/postgres|pg-test-harness|node:net|node:fs/);",
      "}",
      "export { assertion };",
      "",
    ].join("\n"),
    "packages/core/src/__tests__/vitest-setup-pg-inertness.test.ts": [
      "function assertion(source) {",
      "  expect(source).not.toMatch(/from\\s+[\"'](?:postgres|\\.\\/pg-test-harness)/);",
      "  expect(source).not.toContain(\"createSharedPgTaskStoreTestHarness\");",
      "}",
      "export { assertion };",
      "",
    ].join("\n"),
    "packages/engine/src/__tests__/pg-in-fnxc-prose.test.ts": [
      "/*",
      "FNXC:Something 2026-11-23-00:00:",
      "This explains why pgDescribe and the pg-test-harness import are absent from this file, and why",
      "PG_AVAILABLE is never read here.",
      "*/",
      'import { describe, it } from "vitest";',
      'describe("clean", () => { it("runs", () => {}); });',
      "",
    ].join("\n"),
    // Code position is what makes an import an import. A fixture that quotes a published `.d.ts`
    // fragment inside a plain string is not one: this exact shape once put
    // packages/cli/src/__tests__/plugin-sdk-export.test.ts into the shrink-only allowlist under the
    // reason "PostgreSQL-backed suite", which that list can never retire because the file will keep
    // asserting that text. The operand of a real `from` is recovered from the raw source; a `from`
    // blanked as string interior never becomes a site.
    "packages/cli/src/__tests__/declaration-fragment-not-an-import.test.ts": [
      'import { readFileSync } from "node:fs";',
      "export function readPublishedTypes(path: string) {",
      "  const declaration = 'import type { PostgresJsDatabase } from \"drizzle-orm/postgres-js\"; import { EventEmitter } from \"node:events\";';",
      "  return declaration + readFileSync(path, \"utf8\");",
      "}",
      "",
    ].join("\n"),
    // A division expression must not be mistaken for a regex literal, or a real hit could hide behind
    // a phantom literal opened on the same line.
    "packages/engine/src/__tests__/division-not-regex.test.ts": [
      'import { pgDescribe } from "../__test-utils__/pg-test-harness.js";',
      "const ratio = 1024 / 2 / pgDescribe.items;",
      "",
    ].join("\n"),
  };
  for (const [file, source] of Object.entries(counterExamples)) {
    const expected = file.endsWith("division-not-regex.test.ts");
    const violations = evaluate({ files: { [file]: source } }).violations.filter((v) => v.kind === "mis-named");
    if (expected) {
      assert.equal(violations.length, 1, `a real harness import behind a division must still be caught: ${file}`);
      continue;
    }
    assert.deepEqual(violations, [], `${file} must not fire: ${JSON.stringify(findPgEvidence(source))}`);
  }
});

/*
FNXC:PgTestNamingContract 2026-11-23-04:45 (RUFU-869):
The counter-example above is a fixture; this reads the real shipped file whose quoted `.d.ts` fragment
produced the census's only false positive. It is the tree-level witness for the code-position rule: the
file imports no harness, constructs no client, and quotes a drizzle import as assertion text, so it must
report zero PostgreSQL evidence and must never re-enter the shrink-only allowlist.
*/
test("a shipped fixture that quotes a drizzle import fragment is not PostgreSQL evidence", () => {
  const file = "packages/cli/src/__tests__/plugin-sdk-export.test.ts";
  const source = readFileSync(join(repoRoot, file), "utf8");
  assert.match(source, /from "drizzle-orm\/postgres-js"/, "the quoted fragment this guard exists for must still be present");
  assert.deepEqual(findPgEvidence(source), [], `${file} must report no PostgreSQL evidence`);
});

test("a grandfathered exemption silences exactly its own file", () => {
  const files = {
    "packages/engine/src/__tests__/legacy-one.test.ts": PG_CLIENT_FILE,
    "packages/engine/src/__tests__/legacy-two.test.ts": PG_CLIENT_FILE,
  };
  const result = evaluate({ files, allowlist: [entry("packages/engine/src/__tests__/legacy-one.test.ts")] });
  const misNamed = result.violations.filter((v) => v.kind === "mis-named").map((v) => v.file);

  assert.deepEqual(misNamed, ["packages/engine/src/__tests__/legacy-two.test.ts"]);
  assert.equal(result.exempted, 1);
});

test("the allowlist shrinks only: a stale or nonexistent entry is itself a violation", () => {
  const repaired = evaluate({
    files: { "packages/engine/src/__tests__/fixed.test.ts": 'import { describe } from "vitest";\nexport { describe };\n' },
    allowlist: [entry("packages/engine/src/__tests__/fixed.test.ts")],
  });
  assert.deepEqual(repaired.violations.map((v) => [v.kind, v.file]), [["stale-allowlist", "packages/engine/src/__tests__/fixed.test.ts"]]);
  assert.equal(repaired.violations[0].exists, true);

  const vanished = evaluate({ files: {}, allowlist: [entry("packages/engine/src/__tests__/deleted.test.ts")] });
  assert.deepEqual(vanished.violations.map((v) => [v.kind, v.exists]), [["stale-allowlist", false]]);

  assert.match(formatViolations(vanished), /delete this entry from scripts\/lib\/pg-test-naming-allowlist\.json/);
});

test("the allowlist shape is validated at load, so a malformed reason cannot widen it", () => {
  const cases = [
    [[{ file: "a.test.ts", reason: "  ", allowlistedAt: "2026-11-23" }], /non-empty reason/],
    [[{ file: "a.test.ts", allowlistedAt: "2026-11-23" }], /non-empty reason/],
    [[{ reason: "why", allowlistedAt: "2026-11-23" }], /non-empty file/],
    [[{ file: "a.test.ts", reason: "why", allowlistedAt: "not-a-date" }], /ISO-8601 allowlistedAt/],
    [[{ file: "a.test.ts", reason: "why" }], /ISO-8601 allowlistedAt/],
    ["not-an-array", /must contain an entries array/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(() => validateAllowlistEntries(input), pattern, `must reject ${JSON.stringify(input)}`);
  }
});

test("the shipped allowlist is dated, and the real tracked scan is violation-free under it", () => {
  const entries = loadAllowlist(ALLOWLIST_PATH, process.cwd());
  assert.ok(entries.length > 0, "the census-seeded list must not be empty on the landing commit");
  assert.equal(new Set(entries.map((e) => e.file)).size, entries.length, "one entry per file");

  // One seam, one listing: the validator's own default `git ls-files` scan is what the blocking gate
  // runs, so the census and the verdict below are read from that same path, never a hand-rolled glob.
  const census = evaluateTestFileNaming({ allowlist: [] }).census;
  assert.ok(census.length > 0);
  for (const entry of entries) {
    assert.ok(
      census.includes(entry.file),
      `stale exemption for ${entry.file}: the file no longer reaches PostgreSQL without the suffix`,
    );
  }
  assert.deepEqual(evaluateTestFileNaming({}).violations, [], "the landed tree must be clean under its own allowlist");
});

/*
FNXC:PgTestNamingContract 2026-11-23-05:20 (RUFU-869):
The ONE case that drives the shipped CLI entry point over a real `git ls-files`, so the injectable seam
above cannot drift from what the blocking chain actually executes. It is also the report's reproduction
expressed as an automated test rather than a manual lane run: a file named `foo.test.ts` that opens a
postgres client connection is refused by name, and adding the suffix is what clears it. A single
throwaway repo serves both directions, so this costs one `git init` for the whole suite.

FNXC:PgTestNamingContract 2026-11-23-09:30 (RUFU-869):
The refusal is asserted at BOTH sides of staging, and the untracked half is the one that matters. The
first version of this test staged with `git add -A` before running the CLI, so it passed while the guard
missed its own reported reproduction: a brand-new file the author has not staged is absent from a plain
`git ls-files`, and "refused at the introducing commit" is a verdict on the working tree. Enumerating
tracked-plus-untracked is what makes the two halves agree.
*/
test("real CLI path: a mis-named postgres test file is refused by name and the suffix clears it", () => {
  const root = mkdtempSync(join(tmpdir(), "pg-test-naming-cli-"));
  try {
    // The validator resolves its allowlist and its scan roots relative to the process cwd, so the
    // throwaway repo mirrors the same relative layout with the shipped sources copied in verbatim.
    const here = dirname(fileURLToPath(import.meta.url));
    for (const relative of ["scripts/check-pg-test-naming.mjs", "scripts/lib/pg-test-evidence.mjs"]) {
      const target = join(root, relative);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(join(here, "..", "..", relative)));
    }
    mkdirSync(join(root, "scripts/lib"), { recursive: true });
    writeFileSync(
      join(root, "scripts/lib/pg-test-naming-allowlist.json"),
      JSON.stringify({ $comment: "fixture: empty exemptions so a mis-named file cannot be swallowed", entries: [] }),
    );
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "fixture@example.test"]);
    git(root, ["config", "user.name", "fixture"]);

    const script = join(root, "scripts/check-pg-test-naming.mjs");
    const runCli = () => {
      try {
        const out = execFileSync(process.execPath, [script], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return { code: 0, output: out };
      } catch (error) {
        return { code: error.status, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
      }
    };

    mkdirSync(join(root, "packages/engine/src/__tests__"), { recursive: true });
    writeFileSync(join(root, "packages/engine/src/__tests__/foo.test.ts"), PG_CLIENT_FILE);

    // Untracked: the author's pre-commit state, and the state a tracked-only scan reports nothing about.
    const untracked = runCli();
    assert.equal(untracked.code, 1, `a mis-named UNTRACKED file must exit 1 before it is staged, got ${untracked.code}: ${untracked.output}`);
    assert.match(untracked.output, /packages\/engine\/src\/__tests__\/foo\.test\.ts/, "the untracked file must be named, not silently absent from the scan");
    assert.match(untracked.output, /postgres-package-import/);

    git(root, ["add", "-A"]);
    const refused = runCli();
    assert.equal(refused.code, 1, `a mis-named file must exit 1, got ${refused.code}: ${refused.output}`);
    assert.match(refused.output, /packages\/engine\/src\/__tests__\/foo\.test\.ts/);
    assert.match(refused.output, /postgres-package-import/);
    assert.match(refused.output, /rename the file to the \.pg\.test\.ts suffix/);

    renameSync(join(root, "packages/engine/src/__tests__/foo.test.ts"), join(root, "packages/engine/src/__tests__/foo.pg.test.ts"));
    git(root, ["add", "-A"]);
    const cleared = runCli();
    assert.equal(cleared.code, 0, `the suffix must clear the same content, got ${cleared.code}: ${cleared.output}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--list-violations prints the census machine-readably and exits 0 even when non-empty", () => {
  const lines = [];
  assert.equal(main(["--list-violations"], { stdout: (line) => lines.push(line), stderr: () => {} }), 0);
  assert.match(lines[0], /census: \d+ file\(s\) reach PostgreSQL under a name that does not say so/);
  assert.match(lines.join("\n"), /grandfathered since 2026-11-23/);
  assert.match(lines.join("\n"), /Unexempted violations right now: 0/);

  const json = [];
  assert.equal(main(["--json"], { stdout: (line) => json.push(line), stderr: () => {} }), 0);
  const payload = JSON.parse(json.join(""));
  assert.equal(payload.summary.violations, 0);
  assert.ok(payload.summary.census > 0);
  assert.ok(payload.summary.exempted > 0);
});

test("formatViolations names the file, the evidence kind, the line, and both remedies", () => {
  const message = formatViolations(
    evaluate({ files: { "packages/engine/src/foo.test.ts": PG_CLIENT_FILE } }),
  );
  assert.match(message, /packages\/engine\/src\/foo\.test\.ts:postgres-package-import:\d+/);
  assert.match(message, /packages\/engine\/src\/foo\.test\.ts:pg-harness-identifier:\d+/);
  assert.match(message, /rename the file to the \.pg\.test\.ts suffix/);
  assert.match(message, /split the database-free tests out/);
  assert.match(message, /naming contract, not a lane/);
});

/*
FNXC:PgTestNamingContract 2026-11-23-08:20 (RUFU-869):
The suffix is naming, not a lane, and this pins the measurement rather than leaving it as a claim in a
comment. No engine project selects by the suffix: engine-default discovers every engine test file by the
.test.ts ending, so the engine's PostgreSQL-suffixed files already sit inside it and each one self-skips through
pgDescribe when no database URL is configured. Renaming a file therefore moves nothing, which is why the
motivating file was split rather than renamed — and why an exclusion is the wrong remedy, since the
blocking gate-policy guard asserts that the default core config must keep discovering PostgreSQL tests.

Two claims, both read from shipped declarations: the default lane still discovers by the plain .test.ts
ending, and the split added no concrete exclude for either half. Concrete excludes come from the repo's
own scanner rather than a hand-rolled parse, because that scanner is the same one the quarantine lockstep
guard and the merge-gate policy already trust.
*/
test("the suffix selects no engine lane and the split removed no file from the default lane", () => {
  const config = readFileSync(join(repoRoot, "packages/engine/vitest.config.ts"), "utf8");
  const defaultBlock = /name:\s*"engine-default"[\s\S]*?include:\s*\[[^\]]*\]/.exec(config)?.[0] ?? "";
  assert.match(defaultBlock, /include:\s*\[\s*"src\/\*\*\/\*\.test\.ts"/, "engine-default discovery must stay the broad .test.ts glob, not a suffix-aware one");

  const excluded = extractTestExcludeEntries(config);
  for (const file of ["src/__tests__/agent-activity-writers.test.ts", "src/__tests__/agent-activity-writers.pg.test.ts"]) {
    assert.ok(!excluded.includes(file), `the split must not have excluded ${file}; quarantine is whole-file and a second sighting would now evict both halves`);
  }

  // The ledger agrees: neither half is a quarantined row, so the deletion clock runs over neither.
  const ledger = JSON.parse(readFileSync(join(repoRoot, "scripts/lib/test-quarantine.json"), "utf8")).entries.map((entry) => entry.file);
  for (const file of ["packages/engine/src/__tests__/agent-activity-writers.test.ts", "packages/engine/src/__tests__/agent-activity-writers.pg.test.ts"]) {
    assert.ok(!ledger.includes(file), `${file} must not carry a quarantine row with a deletion clock`);
  }

  // The only lane that selects by suffix names core canaries explicitly; an engine split cannot touch it.
  const corePgScript = JSON.parse(readFileSync(join(repoRoot, "packages/core/package.json"), "utf8")).scripts["test:pg-gate"];
  assert.ok(!corePgScript.includes("agent-activity-writers"), "the core PostgreSQL canary lane must be unaffected by an engine split");
});
