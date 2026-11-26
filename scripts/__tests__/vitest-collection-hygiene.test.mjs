import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { runCollectionHygieneCensus } from "../check-vitest-collection-hygiene.mjs";

/*
FNXC:VitestCollectionScope 2026-11-24-04:35 (RUFU-618):
The census guard's own regression test, and the reason the census is callable: a guard that can only
be run over the real repository can never be SHOWN to reject a missing exclusion, because the real
tree only displays that defect while the defect is live. Each case below builds a throwaway fixture
tree carrying the shared constant plus one crafted Vitest config and asserts the census verdict, so
"the guard fails when the exclusion is removed" is measured rather than claimed.
The fixture families are the same ones the constant names (.fusion, .worktrees, .tmp-fn-*, .tmp-kb-*);
the real-collector proof that those globs actually stop vitest is the sibling
vitest-collection-excludes-fusion-tree.test.mjs, which spawns the real collector.
The last case runs the census over the real repository: a fixture that passes while the shipped tree
is broken is the false-green this suite exists to prevent.
*/

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONSTANTS_REL = "packages/core/src/__test-utils__/vitest-collection-exclude.ts";
const HELPER_IMPORT = `import { withFusionTreeExcludes } from "../../core/src/__test-utils__/vitest-collection-exclude";\n`;

function fixtureRoot(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "rufu618-census-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.dirname(path.join(root, CONSTANTS_REL)), { recursive: true });
  // Start every fixture from the real constant so a case only fails for the thing it perturbs.
  writeFileSync(path.join(root, CONSTANTS_REL), readFileSync(path.join(repoRoot, CONSTANTS_REL), "utf8"));
  return root;
}

function writeConfig(root, rel, body) {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, body);
  return rel;
}

const wrappedConfig = `
${HELPER_IMPORT}
export default {
  test: {
    exclude: withFusionTreeExcludes(["**/node_modules/**", "**/.git/**"]),
  },
};
`;

test("census accepts a config that composes the shared wrapper", (t) => {
  const root = fixtureRoot(t);
  writeConfig(root, "packages/widget/vitest.config.ts", wrappedConfig);
  const { violations } = runCollectionHygieneCensus({ root });
  assert.deepEqual(violations, [], `unexpected violations: ${violations.join(" | ")}`);
});

test("census rejects a config whose exclude drops the wrapper (the regression it guards)", (t) => {
  const root = fixtureRoot(t);
  writeConfig(
    root,
    "packages/widget/vitest.config.ts",
    `export default { test: { exclude: ["**/node_modules/**", "**/.git/**"] } };\n`,
  );
  const { violations } = runCollectionHygieneCensus({ root });
  assert.equal(violations.length, 1, `expected one violation, got: ${violations.join(" | ")}`);
  assert.match(violations[0], /packages\/widget\/vitest\.config\.ts/);
  assert.match(violations[0], /withFusionTreeExcludes/, "the violation must name the remedy");
});

test("census rejects a hand-rolled partial glob list that excludes only .fusion", (t) => {
  const root = fixtureRoot(t);
  writeConfig(
    root,
    "packages/widget/vitest.config.ts",
    `export default { test: { exclude: ["**/node_modules/**", "**/.fusion/**"] } };\n`,
  );
  const { violations } = runCollectionHygieneCensus({ root });
  assert.equal(violations.length, 1, `expected one violation, got: ${violations.join(" | ")}`);
  assert.match(violations[0], /withFusionTreeExcludes/);
});

test("census rejects a project-level exclude that escaped wrapping", (t) => {
  const root = fixtureRoot(t);
  writeConfig(
    root,
    "packages/widget/vitest.config.ts",
    `${HELPER_IMPORT}
export default {
  test: {
    exclude: withFusionTreeExcludes(["**/node_modules/**"]),
    projects: [
      { test: { name: "loose", exclude: ["**/dist/**"] } },
    ],
  },
};
`,
  );
  const { violations } = runCollectionHygieneCensus({ root });
  assert.equal(violations.length, 1, `expected one violation, got: ${violations.join(" | ")}`);
  assert.match(violations[0], /does not compose withFusionTreeExcludes/);
});

test("census leaves coverage excludes alone (they filter reports, not collection)", (t) => {
  const root = fixtureRoot(t);
  writeConfig(
    root,
    "packages/widget/vitest.config.ts",
    `export default {
  test: { exclude: ["**/node_modules/**"] },
  coverage: { exclude: ["dist/**"] },
};
`,
  );
  const { violations } = runCollectionHygieneCensus({ root });
  assert.equal(violations.length, 1, `only the test-level exclude may offend: ${violations.join(" | ")}`);
  assert.match(violations[0], /\(in test scope/);
});

test("census rejects a wrapper used without importing the shared module", (t) => {
  const root = fixtureRoot(t);
  writeConfig(
    root,
    "packages/widget/vitest.config.ts",
    `const withFusionTreeExcludes = (x) => x;\nexport default { test: { exclude: withFusionTreeExcludes(["**/node_modules/**"]) } };\n`,
  );
  const { violations } = runCollectionHygieneCensus({ root });
  assert.deepEqual(
    violations.map((v) => (v.includes("without importing") ? "missing-import" : v)),
    ["missing-import"],
  );
});

test("census reports a constant that lost a canonical family glob", (t) => {
  const root = fixtureRoot(t);
  writeConfig(root, "packages/widget/vitest.config.ts", wrappedConfig);
  const weakened = readFileSync(path.join(root, CONSTANTS_REL), "utf8").replace('  "**/.worktrees/**",\n', "");
  writeFileSync(path.join(root, CONSTANTS_REL), weakened);
  const { violations } = runCollectionHygieneCensus({ root });
  assert.equal(violations.length, 1, `expected one violation, got: ${violations.join(" | ")}`);
  assert.match(violations[0], /\*\*\/\.worktrees\/\*\*/, "must name the missing glob");
});

test("census reports a missing shared constant outright", (t) => {
  const root = fixtureRoot(t);
  rmSync(path.join(root, CONSTANTS_REL));
  writeConfig(root, "packages/widget/vitest.config.ts", wrappedConfig);
  const { violations } = runCollectionHygieneCensus({ root });
  assert.equal(violations.length, 1, `expected one violation, got: ${violations.join(" | ")}`);
  assert.match(violations[0], /shared exclusion constant is missing/);
});

test("plugin exemption holds without a wrapper and dies with test.root", (t) => {
  const plain = fixtureRoot(t);
  writeConfig(
    plain,
    "plugins/example/vitest.config.ts",
    `export default { test: { exclude: ["**/node_modules/**"] } };\n`,
  );
  const exempt = runCollectionHygieneCensus({ root: plain });
  assert.deepEqual(exempt.violations, [], `plugin with a package-scoped root must stay exempt: ${exempt.violations.join(" | ")}`);
  assert.equal(exempt.pluginExempt, 1);
  assert.match(exempt.notes.join(" "), /plugin config\(s\) exempt/, "the exemption must print its premise");

  const redirected = fixtureRoot(t);
  writeConfig(
    redirected,
    "plugins/example/vitest.config.ts",
    `export default { test: { root: "..", exclude: ["**/node_modules/**"] } };\n`,
  );
  const voided = runCollectionHygieneCensus({ root: redirected });
  assert.equal(voided.violations.length, 1, `a redirected plugin root must offend: ${voided.violations.join(" | ")}`);
  assert.match(voided.violations[0], /plugin exemption/);
});

test("the real repository passes the census it just failed in fixtures", () => {
  const { violations, configCount } = runCollectionHygieneCensus({ root: repoRoot });
  assert.ok(configCount >= 10, `census should see every package and plugin config, saw ${configCount}`);
  assert.deepEqual(violations, [], `real repository violates collection hygiene: ${violations.join(" | ")}`);
});

test("a git-ignored config is never censused, while every tracked one still is", () => {
  /*
  FNXC:VitestCollectionHygiene 2026-11-26-17:30 (RUFU-1232):
  Measured on a machine that had built the desktop deploy artifacts: `packages/desktop/deploy/` is ignored by
  `.gitignore` and its generated `vitest.config.ts` carries `exclude: <identifier>`, so `pnpm test:gate` was
  RED here while CI and a fresh worktree (which lack the ignored tree entirely) were GREEN. The census must
  describe the tree a clean checkout has: an ignored path is not evidence about anyone's test collection.
  Asserted as a set relationship over the real repository, because "the filter removes only phantoms" is only
  falsifiable against the tracked set: tracked files are never ignored, so a censused config that is not
  tracked can only be a phantom.
  */
  const { configs } = runCollectionHygieneCensus({ root: repoRoot });
  const tracked = new Set(execFileSync("git", ["-C", repoRoot, "ls-files", "*vitest*.config.*"], { encoding: "utf8" })
    .split("\n").filter((line) => line.length > 0));
  const untracked = configs.filter((rel) => !tracked.has(rel));
  assert.deepEqual(untracked, [], `census included config(s) git does not track: ${untracked.join(" | ")}`);
  assert.ok(tracked.size > 0, "the repository must track its vitest configs for this assertion to mean anything");
});
