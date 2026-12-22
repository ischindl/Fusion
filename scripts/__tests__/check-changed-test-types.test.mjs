#!/usr/bin/env node

/*
FNXC:TestGateCoverage 2026-12-05-02:20 (RUFU-825):
Tests for the validator that puts changed test files back inside a blocking gate. Every package
tsconfig in this repository excludes its own test files, so the blocking `Typecheck` PR check never
compiled one of the 2 759 test files on main, and five deterministically red ones proved it
(RUFU-446, RUFU-813). The validator's contract has three parts and each is driven at the narrowest
seam that exists: pure resolver/classifier functions in-process, the base contract over throwaway
git repositories, and ONE real compiler run over a throwaway fixture package.

The fixture repositories are hermetic by construction: `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`
and `HOME` are redirected into a scratch directory, so a contributor's global `core.hooksPath`,
signing configuration or `status.showUntrackedFiles` can neither break a commit nor hide an
untracked file, and every fixture commit carries `-c commit.gpgsign=false`. No network, no worker
knobs, and no workspace compile happens here (AGENTS.md "Do Not Add Slow Tests").

Assertions are on behaviour and code constructs only — never on a source comment.
*/

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  baseCandidates,
  buildOverlayConfig,
  classifyDiagnostics,
  collectChangedTestPaths,
  compileProfilePackage,
  computeVerdict,
  deriveTestFileExclusions,
  isTestCodePath,
  parseTscDiagnostics,
  partitionCoverage,
  resolveChangedTestFiles,
  resolveComparisonBase,
  routeChangedFiles,
  VERDICT_BASE_UNRESOLVABLE,
  VERDICT_COVERAGE_DEGRADED,
  VERDICT_COVERED,
  workingTreePaths,
} from "../check-changed-test-types.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const validatorPath = path.join(repoRoot, "scripts", "check-changed-test-types.mjs");
const keepRequested = process.env.KEEP === "1";

/* Hermetic git environment for the whole module; the saved values are restored in `after`. */
const savedGitEnv = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  HOME: process.env.HOME,
};
const scratchHome = mkdtempSync(path.join(tmpdir(), "rufu-825-home-"));
const createdRoots = [];

before(() => {
  writeFileSync(path.join(scratchHome, "no-gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = path.join(scratchHome, "no-gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.HOME = scratchHome;
});

after(() => {
  rmSync(scratchHome, { recursive: true, force: true });
  if (!keepRequested) {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
  }
  for (const [key, value] of Object.entries(savedGitEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Create one throwaway repository, with committer identity set per command. */
function makeRepo(t, { prefix = "rufu-825-", branch = "main" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  createdRoots.push(root);
  t.diagnostic(`fixture repo: ${root}`);
  const git = (args) =>
    execFileSync(
      "git",
      [
        "-C",
        root,
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=rufu-825",
        "-c",
        "user.email=rufu825@example.invalid",
        ...args,
      ],
      { encoding: "utf8" },
    );
  git(["init", "-q", "--template=", `--initial-branch=${branch}`]);
  return {
    root,
    git,
    write(relPath, text) {
      const abs = path.join(root, relPath);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, text);
    },
    commit(message) {
      git(["add", "-A"]);
      git(["commit", "-q", "-m", message]);
      return git(["rev-parse", "HEAD"]).trim();
    },
  };
}

/**
 * A fixture package whose profile needs no installed dependencies. A real package's profile declares
 * `vitest/globals` in `types`, which a throwaway repository under tmp cannot resolve — so a
 * synthetic profile is injected rather than weakening the real one. Used by the compile-side tests
 * added with the overlay half of the validator.
 */
function fixtureProfile(overrides = {}) {
  return {
    dir: "packages/fixture",
    name: "@fixture/pkg",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["packages/fixture/src"],
    types: [],
    ...overrides,
  };
}

describe("isTestCodePath", () => {
  it("accepts the shapes the package tsconfig exclusion lists hide", () => {
    for (const relPath of [
      "packages/core/src/foo.test.ts",
      "packages/engine/src/__tests__/thing.test.ts",
      "packages/engine/src/__tests__/reliability-interactions/_helpers.ts",
      "packages/dashboard/app/components/Card.test.tsx",
      "packages/dashboard/src/lib/__tests__/bounded-ttl-cache.test.ts",
      "plugins/fusion-plugin-reports/src/__tests__/reports.test.ts",
    ]) {
      assert.equal(isTestCodePath(relPath), true, `${relPath} is test code a blocking gate must compile`);
    }
  });

  it("rejects what the blocking program already covers or cannot compile", () => {
    for (const relPath of [
      "packages/engine/src/runtimes/in-process-runtime.ts",
      "packages/engine/src/__tests__/fixture.json",
      "packages/dashboard/app/components/Card.tsx",
      "docs/testing.md",
      "",
      undefined,
    ]) {
      assert.equal(isTestCodePath(relPath), false, `${relPath} is not a compilable test file`);
    }
  });
});

describe("workingTreePaths", () => {
  it("keeps modified and untracked paths and resolves a rename to its new path", () => {
    const out = [
      " M packages/core/src/a.test.ts",
      "?? packages/engine/src/__tests__/b.test.ts",
      "R  packages/cli/src/old.test.ts -> packages/cli/src/new.test.ts",
      "M  packages/i18n/src/c.ts",
    ].join("\n");
    assert.deepEqual(workingTreePaths(out), [
      "packages/core/src/a.test.ts",
      "packages/engine/src/__tests__/b.test.ts",
      "packages/cli/src/new.test.ts",
      "packages/i18n/src/c.ts",
    ]);
  });

  it("drops deletions, because a removed path cannot be compiled", () => {
    const out = ["D  packages/core/src/gone.test.ts", " D packages/engine/src/__tests__/gone.test.ts", "M  packages/cli/src/kept.test.ts"].join("\n");
    assert.deepEqual(workingTreePaths(out), ["packages/cli/src/kept.test.ts"]);
  });

  it("decodes a path git escaped, so a non-ASCII test file is not silently dropped", (t) => {
    const fx = makeRepo(t);
    fx.write("packages/core/src/a.test.ts", "export const a = 1;\n");
    fx.commit("base");
    /*
    `é` is two UTF-8 bytes, so core.quotePath (on by default) prints this path quoted with octal
    escapes. A validator that strips the quotes without decoding the bytes, or that decodes them one
    character at a time, names a file that does not exist and the change is lost.
    */
    fx.write("packages/core/src/úloha.test.ts", "export const u = 2;\n");

    const result = resolveChangedTestFiles({ FUSION_CHANGED_TEST_TYPES_BASE_BRANCH: "no-such-base", FUSION_CHANGED_TEST_TYPES_BASE: "" }, fx.root, (args) => {
      if (args[0] === "merge-base") return null;
      if (args[0] === "status") return fx.git(["status", "--porcelain", "--untracked-files=all"]);
      return null;
    });
    assert.ok(
      result.changedTestPaths.includes("packages/core/src/úloha.test.ts"),
      `expected the decoded non-ASCII path in ${JSON.stringify(result.changedTestPaths)}`,
    );
  });

  it("unquotes a path git escaped, at the parsing seam itself", () => {
    const quoted = fxPorcelainQuoted();
    assert.deepEqual(workingTreePaths(quoted), ["packages/core/src/úloha.test.ts"]);
  });
});

/** One porcelain line for a two-byte name, exactly as git prints it with core.quotePath on. */
function fxPorcelainQuoted() {
  const bytes = Buffer.from("úloha", "utf8").toString("hex");
  const octal = bytes
    .match(/../g)
    .map((hex) => `\\${Number.parseInt(hex, 16).toString(8).padStart(3, "0")}`)
    .join("");
  // keep the byte order visible to a reader of this test
  return `?? "packages/core/src/${octal}.test.ts"`;
}

describe("collectChangedTestPaths", () => {
  const exists = (relPath) => !relPath.includes("gone");

  it("unions the diff with the working tree and keeps only existing test code", () => {
    const { paths, overridden } = collectChangedTestPaths({
      diffPaths: ["packages/core/src/a.test.ts", "packages/core/src/gone.test.ts", "packages/core/src/source.ts"],
      workingTree: ["packages/engine/src/__tests__/b.test.ts", "packages/core/src/a.test.ts", "README.md"],
      exists,
    });
    assert.deepEqual(paths, ["packages/core/src/a.test.ts", "packages/engine/src/__tests__/b.test.ts"]);
    assert.equal(overridden, false);
  });

  it("honours the deterministic override, so a run does not depend on the branch that runs it", () => {
    const { paths, overridden } = collectChangedTestPaths({
      diffPaths: ["packages/core/src/diff-only.test.ts"],
      workingTree: [],
      exists,
      override: " packages/engine/src/__tests__/x.test.ts , packages/engine/src/__tests__/gone.test.ts, docs/testing.md ",
    });
    assert.deepEqual(paths, ["packages/engine/src/__tests__/x.test.ts"]);
    assert.equal(overridden, true);
  });

  it("handles one change landing in two packages at once", () => {
    const { paths } = collectChangedTestPaths({
      diffPaths: ["packages/cli/src/__tests__/cmd.test.ts", "plugins/fusion-plugin-reports/src/__tests__/r.test.ts"],
      workingTree: [],
      exists,
    });
    assert.equal(paths.length, 2);
  });
});

describe("baseCandidates", () => {
  it("orders explicit override, pull-request payload, base ref, then the integration branch", () => {
    const candidates = baseCandidates(
      { FUSION_CHANGED_TEST_TYPES_BASE: "refs/heads/my-base", GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" },
      () => ({ pull_request: { base: { sha: "abc1234def5678" } } }),
    );
    assert.deepEqual(candidates, [
      "refs/heads/my-base",
      "abc1234def5678",
      "main",
      "origin/main",
      "master",
      "origin/master",
    ]);
  });

  it("ignores a payload sha outside a pull_request event and still ends on the integration branch", () => {
    assert.deepEqual(baseCandidates({}, () => ({ pull_request: { base: { sha: "deadbeef01" } } })), [
      "main",
      "master",
      "origin/main",
      "origin/master",
    ]);
  });

  it("tries a LOCAL trunk name before the remote-named one, because a name is not freshness", () => {
    /*
    The order is the whole point of this case. A diverged `origin/main` still answers `git merge-base`,
    so the merge-base proof cannot catch it: measured on this repo's host, local main holds 1556 commits
    that `origin/main` does not (publishing here is explicit configuration since RUFU-366), so a change
    set measured against `origin/main` names 5647 files -- other cards' work -- where local `main` names
    6. A CI checkout has no local `main`, so the probe falls through to `origin/main` by itself.
    */
    const candidates = baseCandidates({ GITHUB_BASE_REF: "trunk" }, () => null);
    assert.ok(candidates.indexOf("main") < candidates.indexOf("origin/main"));
    assert.ok(candidates.indexOf("trunk") < candidates.indexOf("origin/trunk"));
    assert.ok(candidates.indexOf("trunk") < candidates.indexOf("main"), "the declared base outranks the default trunk");
  });

  it("de-duplicates a base ref that IS the integration branch", () => {
    assert.deepEqual(baseCandidates({ GITHUB_BASE_REF: "main" }, () => null), [
      "main",
      "origin/main",
      "master",
      "origin/master",
    ]);
  });
});

describe("resolveComparisonBase", () => {
  it("skips a candidate with no merge base instead of trusting its name", () => {
    const asked = [];
    const resolved = resolveComparisonBase(["origin/main", "main"], (args) => {
      asked.push(args.at(-1));
      return args.at(-1) === "main" ? "cafef00d1234" : null;
    });
    assert.deepEqual(asked, ["origin/main", "main"], "every candidate is PROBED, never taken on its name");
    assert.equal(resolved?.candidate, "main");
    assert.equal(resolved?.baseSha, "cafef00d1234");
  });

  it("returns null when NO candidate can be proven, which is what makes the verdict meaningful", () => {
    assert.equal(resolveComparisonBase(["origin/main", "main"], () => null), null);
  });
});

describe("computeVerdict", () => {
  it("is covered only when a base resolved", () => {
    assert.equal(computeVerdict({ baseResolved: true, requireBase: true }), VERDICT_COVERED);
    assert.equal(computeVerdict({ baseResolved: true, requireBase: false }), VERDICT_COVERED);
  });

  it("separates a local degraded run from a CI refusal, so no path passes without a base", () => {
    assert.equal(computeVerdict({ baseResolved: false, requireBase: false }), VERDICT_COVERAGE_DEGRADED);
    assert.equal(computeVerdict({ baseResolved: false, requireBase: true }), VERDICT_BASE_UNRESOLVABLE);
  });
});

describe("resolveChangedTestFiles over real repositories", () => {
  it("uses the pull-request payload base sha when it can prove a merge base", (t) => {
    const fx = makeRepo(t);
    fx.write("packages/core/src/a.test.ts", "export const a = 1;\n");
    const baseSha = fx.commit("base");
    fx.write("packages/core/src/b.test.ts", "export const b = 2;\n");
    fx.commit("head");

    const eventFile = path.join(fx.root, "event.json");
    writeFileSync(eventFile, JSON.stringify({ pull_request: { base: { sha: baseSha } } }));

    const result = resolveChangedTestFiles({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile }, fx.root);
    assert.equal(result.resolved?.candidate, baseSha, "the payload sha is a candidate, never a guarantee");
    assert.equal(result.verdict, VERDICT_COVERED);
    assert.deepEqual(result.changedTestPaths, ["packages/core/src/b.test.ts"]);
  });

  it("skips a payload sha that has no merge base with HEAD", (t) => {
    const fx = makeRepo(t, { branch: "trunk" });
    fx.write("packages/core/src/a.test.ts", "export const a = 1;\n");
    fx.commit("base");

    const unrelated = execFileSync("git", ["-C", fx.root, "hash-object", "-w", "-t", "blob", "--stdin"], {
      input: "nothing to do with HEAD\n",
      encoding: "utf8",
    }).trim();
    const eventFile = path.join(fx.root, "event.json");
    writeFileSync(eventFile, JSON.stringify({ pull_request: { base: { sha: unrelated } } }));

    const result = resolveChangedTestFiles(
      { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile, FUSION_CHANGED_TEST_TYPES_BASE_BRANCH: "no-such-base" },
      fx.root,
    );
    assert.equal(result.resolved, null, "an unprovable candidate must never define the diff");
    assert.equal(result.verdict, VERDICT_COVERAGE_DEGRADED);
  });

  it("degrades loudly and refuses on request in a repository with no remote at all", (t) => {
    const fx = makeRepo(t, { branch: "trunk" });
    fx.write("packages/core/src/a.test.ts", "export const a = 1;\n");
    fx.commit("only commit");
    fx.write("packages/core/src/dirty.test.ts", "export const dirty = 2;\n");

    const local = resolveChangedTestFiles({}, fx.root);
    assert.equal(local.verdict, VERDICT_COVERAGE_DEGRADED);
    assert.deepEqual(local.changedTestPaths, ["packages/core/src/dirty.test.ts"], "the working tree is still proved");

    const required = resolveChangedTestFiles({ FUSION_CHANGED_TEST_TYPES_REQUIRE_BASE: "1" }, fx.root);
    assert.equal(required.verdict, VERDICT_BASE_UNRESOLVABLE);
  });

  it("degrades when the diff read fails even though a merge base answered", (t) => {
    const fx = makeRepo(t);
    fx.write("packages/core/src/a.test.ts", "export const a = 1;\n");
    fx.commit("base");

    const result = resolveChangedTestFiles({ FUSION_CHANGED_TEST_TYPES_BASE_BRANCH: "main" }, fx.root, (args) => {
      if (args[0] === "merge-base") return fx.git(["rev-parse", "HEAD"]).trim();
      if (args[0] === "status") return "";
      return null;
    });
    assert.equal(result.diffFailed, true);
    assert.equal(result.verdict, VERDICT_COVERAGE_DEGRADED, "a failed read is blindness, not an empty diff");
  });

  it("reports a clean covered run when the change touched no test file", (t) => {
    const fx = makeRepo(t);
    fx.write("packages/core/src/a.ts", "export const a = 1;\n");
    const base = fx.commit("base");
    fx.write("docs/notes.md", "docs only\n");
    fx.commit("docs");

    const result = resolveChangedTestFiles({ FUSION_CHANGED_TEST_TYPES_BASE: base }, fx.root);
    assert.equal(result.verdict, VERDICT_COVERED);
    assert.deepEqual(result.changedTestPaths, []);
  });
});

describe("the validator as a command", () => {
  function run(env, cwd, args = []) {
    return spawnSync(process.execPath, [validatorPath, ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  }

  it("refuses with base-unresolvable under REQUIRE_BASE instead of passing blind", (t) => {
    const fx = makeRepo(t, { branch: "trunk" });
    fx.write("packages/core/src/a.test.ts", "export const a = 1;\n");
    fx.commit("only commit");

    const out = run({ FUSION_PROJECT_DIR: fx.root, FUSION_CHANGED_TEST_TYPES_REQUIRE_BASE: "1" }, fx.root);
    assert.equal(out.status, 1, out.stderr);
    assert.match(out.stderr, /base-unresolvable/);
    assert.match(out.stderr, /fetch-depth/, "the refusal names the checkout depth as the thing to fix");
    /*
    It must also name WHAT it probed: "no base resolved" is unactionable when the reader cannot see
    whether the trunk name was ever tried (the card's remedy requirement for a refusal).
    */
    assert.match(out.stderr, /tried \([^)]*main/, `the refusal lists the candidates it probed: ${out.stderr}`);
  });

  it("names the candidates a refusal probed, including a declared base ref", (t) => {
    const fx = makeRepo(t, { branch: "trunk" });
    fx.write("packages/core/src/a.test.ts", "export const a = 1;\n");
    fx.commit("only commit");

    const out = run(
      { FUSION_PROJECT_DIR: fx.root, FUSION_CHANGED_TEST_TYPES_REQUIRE_BASE: "1", FUSION_CHANGED_TEST_TYPES_BASE_BRANCH: "refs/heads/declared-base" },
      fx.root,
    );
    assert.equal(out.status, 1, out.stderr);
    assert.match(out.stderr, /declared-base/, "an operator-declared base appears in the refusal it just refused");
  });

  it("prints the degraded verdict rather than a plain pass when no base resolves", (t) => {
    const fx = makeRepo(t, { branch: "trunk" });
    fx.write("packages/core/src/a.test.ts", "export const a = 1;\n");
    fx.commit("only commit");

    const out = run({ FUSION_PROJECT_DIR: fx.root }, fx.root);
    const text = `${out.stdout}${out.stderr}`;
    assert.match(text, /verdict=coverage-degraded/);
    assert.doesNotMatch(text, /verdict=covered/, "a run that saw no diff must not call itself covered");
    assert.ok(existsSync(path.join(fx.root, "packages", "core", "src", "a.test.ts")));
  });

  it("names only changed paths as blocking and identifies the package and config on refusal lines", (t) => {
    const fx = makeRepo(t);
    fx.write("package.json", JSON.stringify({ name: "@fixture/root", private: true }));
    fx.write("packages/fixture/package.json", JSON.stringify({ name: "@fixture/pkg" }));
    fx.write(
      "packages/fixture/tsconfig.json",
      JSON.stringify({ compilerOptions: { strict: true }, include: ["src"], exclude: ["src/**/*.test.ts"] }),
    );
    fx.write("packages/fixture/src/planted.test.ts", "export const planted = 1;\n");
    fx.write(
      "node_modules/typescript/bin/tsc",
      [
        "console.log(\"src/planted.test.ts(1,1): error TS2322: changed file red\");",
        "console.log(\"src/missing.ts(1,1): error TS18003: harness red\");",
        "console.log(\"src/other.ts(1,1): error TS2322: context red\");",
        "process.exit(1);",
        "",
      ].join("\n"),
    );
    fx.commit("fixture");
    const profilePath = path.join(fx.root, "profile.json");
    fx.write(
      "profile.json",
      JSON.stringify([
        {
          id: "fix",
          dir: "packages/fixture",
          name: "@fixture/pkg",
          baseConfig: "tsconfig.json",
          pathPrefixes: ["packages/fixture/src"],
        },
      ]),
    );
    const env = {
      FUSION_PROJECT_DIR: fx.root,
      FUSION_CHANGED_TEST_TYPES_PATHS: "packages/fixture/src/planted.test.ts",
      FUSION_CHANGED_TEST_TYPES_PROFILES: profilePath,
    };

    const jsonRun = run(env, fx.root, ["--json"]);
    assert.equal(jsonRun.status, 1, jsonRun.stderr);
    const report = JSON.parse(jsonRun.stdout);
    assert.deepEqual(report.changedTestFiles, ["packages/fixture/src/planted.test.ts"]);
    assert.equal(report.blocking.length, 1);
    assert.equal(report.blocking[0].file, "packages/fixture/src/planted.test.ts");
    assert.ok(report.changedTestFiles.includes(report.blocking[0].file));
    assert.equal(report.harness.length, 1);
    for (const row of [...report.blocking, ...report.harness, ...report.context]) {
      assert.equal(row.dir, "packages/fixture");
      assert.equal(row.profile, "fix");
      assert.equal(row.baseConfig, "packages/fixture/tsconfig.json");
      assert.equal(row.overlayConfig, ".tsconfig.test-check-changed.json");
    }

    const textRun = run(env, fx.root);
    assert.equal(textRun.status, 1, textRun.stderr);
    const origin = "packages/fixture profile fix extending packages/fixture/tsconfig.json via .tsconfig.test-check-changed.json";
    assert.ok(textRun.stderr.includes(origin), textRun.stderr);
    assert.ok(textRun.stderr.includes("packages/fixture/src/planted.test.ts"), textRun.stderr);
    const blockingSection = textRun.stderr.split("::error title=changed-test-types harness failure")[0];
    assert.doesNotMatch(blockingSection, /packages\/fixture\/src\/(missing|other)\.ts/);
    assert.match(textRun.stdout, /outside the change set/);
    assert.match(textRun.stdout, /did not fail this run/);
  });
});

describe("deriveTestFileExclusions", () => {
  it("returns the test-shaped exclude patterns a package hides behind", () => {
    const exclusions = deriveTestFileExclusions(
      JSON.stringify({ include: ["src"], exclude: ["dist", "src/**/*.test.ts", "src/__tests__/**", "node_modules"] }),
    );
    assert.deepEqual(exclusions, ["src/**/*.test.ts", "src/__tests__/**"]);
  });

  it("returns an empty list for a package that hides nothing, which is what makes it already-covered", () => {
    assert.deepEqual(deriveTestFileExclusions(JSON.stringify({ include: ["src"], exclude: ["dist"] })), []);
    assert.deepEqual(deriveTestFileExclusions(JSON.stringify({ include: ["src"] })), []);
  });

  it("returns null for a config it cannot read instead of guessing that nothing is excluded", () => {
    assert.equal(deriveTestFileExclusions(""), null);
    assert.equal(deriveTestFileExclusions("{ this is not json"), null);
    assert.equal(
      deriveTestFileExclusions(JSON.stringify({ exclude: "src/**/*.test.ts" })),
      null,
      "a malformed exclude is unknown, never the [] that would publish the package as already covered",
    );
  });
});

describe("partitionCoverage", () => {
  function fixtureTree(t) {
    const root = mkdtempSync(path.join(tmpdir(), "rufu-825-cov-"));
    createdRoots.push(root);
    const write = (relPath, text) => {
      const abs = path.join(root, relPath);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, text);
    };
    /*
    `discoverPackageDirs` only reports a directory the workspace recognises as a package, so every
    fixture package below carries its own package.json -- without one the whole tree would look like
    an empty workspace and the partition would name zero gaps for the wrong reason.
    */
    const pkg = (name) => JSON.stringify({ name: `@fixture/${name}` });
    write("package.json", JSON.stringify({ name: "@fixture/root", private: true }));
    // A package that hides its tests and HAS a profile.
    write("packages/hidex/package.json", pkg("hidex"));
    write("packages/hidex/tsconfig.json", JSON.stringify({ include: ["src"], exclude: ["src/**/*.test.ts"] }));
    write("packages/hidex/src/a.test.ts", "export const a = 1;\n");
    // A package that hides its tests and has NO profile: the named gap.
    write("packages/unprofiled/package.json", pkg("unprofiled"));
    write("packages/unprofiled/tsconfig.json", JSON.stringify({ include: ["src"], exclude: ["src/**/*.test.ts"] }));
    write("packages/unprofiled/src/a.test.ts", "export const a = 1;\n");
    // A package whose own program already includes test code: nothing to add here.
    write("packages/open/package.json", pkg("open"));
    write("packages/open/tsconfig.json", JSON.stringify({ include: ["src"], exclude: ["dist"] }));
    write("packages/open/src/a.test.ts", "export const a = 1;\n");
    // A package with an unreadable config: its exclusions are unknown, so it is not "covered".
    write("packages/broken/package.json", pkg("broken"));
    write("packages/broken/tsconfig.json", "{ this is not json ");
    write("packages/broken/src/a.test.ts", "export const a = 1;\n");
    // A package with a config and no test code at all: not a gap, nothing to compile.
    write("packages/notests/package.json", pkg("notests"));
    write("packages/notests/tsconfig.json", JSON.stringify({ include: ["src"], exclude: ["src/**/*.test.ts"] }));
    // A package with test code and no tsconfig at all: nobody type-checks it today.
    write("packages/noconfig/package.json", pkg("noconfig"));
    write("packages/noconfig/src/a.test.ts", "export const a = 1;\n");
    return root;
  }

  it("splits packages into profiled, already-inside, and NAMED gaps, and never guesses a gap away", (t) => {
    const root = fixtureTree(t);
    const profiles = [fixtureProfile({ dir: "packages/hidex", pathPrefixes: ["packages/hidex/src"] })];
    const coverage = partitionCoverage({ repoRoot: root, profiles, structural: [] });

    assert.deepEqual(
      coverage.covered.map((entry) => entry.dir),
      ["packages/hidex"],
    );
    assert.deepEqual(coverage.alreadyInside.map((entry) => entry.dir), ["packages/open"]);

    const gapDirs = coverage.notCovered.map((entry) => entry.dir).sort();
    assert.deepEqual(gapDirs, ["packages/broken", "packages/noconfig", "packages/unprofiled"], "every hidden-test package without a profile is named");
    assert.ok(
      !gapDirs.includes("packages/notests"),
      "a package with no test code is not a coverage gap",
    );
    const broken = coverage.notCovered.find((entry) => entry.dir === "packages/broken");
    assert.match(broken.reason, /parse|parsed/i, "an unreadable tsconfig says so rather than claiming zero exclusions");
  });

  it("records WHY each gap exists, because the remedy differs per reason", (t) => {
    const root = fixtureTree(t);
    const coverage = partitionCoverage({ repoRoot: root, profiles: [], structural: [{ dir: "packages/hidex", reason: "excluded from pnpm typecheck by project decision" }] });
    const structural = coverage.notCovered.find((entry) => entry.dir === "packages/hidex");
    assert.match(structural.reason, /project decision/);
    const unprofiled = coverage.notCovered.find((entry) => entry.dir === "packages/unprofiled");
    assert.match(unprofiled.reason, /profile/i);
    assert.notEqual(structural.reason, unprofiled.reason, "a project decision and a missing profile are different sentences");
  });

  it("honours a structural exclusion list so an excluded package is reported, never profiled", (t) => {
    const root = fixtureTree(t);
    const coverage = partitionCoverage({
      repoRoot: root,
      profiles: [fixtureProfile({ dir: "packages/hidex", pathPrefixes: ["packages/hidex/src"] })],
      structural: [{ dir: "packages/hidex", reason: "excluded from pnpm typecheck by project decision" }],
    });
    assert.ok(!coverage.covered.some((entry) => entry.dir === "packages/hidex"), "a structural exclusion outranks a hand-typed profile");
    assert.ok(coverage.notCovered.some((entry) => entry.dir === "packages/hidex"));
  });
});

describe("routeChangedFiles", () => {
  const coverage = {
    covered: [fixtureProfile({ id: "fix", dir: "packages/fixture", name: "@fixture/pkg", pathPrefixes: ["packages/fixture/src"] })],
    notCovered: [{ dir: "packages/unprofiled", reason: "no profile" }],
    alreadyInside: [{ dir: "packages/open", reason: "its own program includes test code" }],
  };

  it("buckets changed files into compiled, already-inside, and gap, and does not call an already-checked package a gap", () => {
    const routed = routeChangedFiles(
      [
        "packages/fixture/src/a.test.ts",
        "packages/open/src/b.test.ts",
        "packages/unprofiled/src/c.test.ts",
      ],
      coverage,
    );
    assert.deepEqual(routed.groups.map((group) => group.profile.id), ["fix"]);
    assert.deepEqual(routed.groups[0].files, ["packages/fixture/src/a.test.ts"]);
    assert.deepEqual(routed.alreadyCovered, ["packages/open/src/b.test.ts"]);
    assert.deepEqual(routed.uncovered, ["packages/unprofiled/src/c.test.ts"]);
  });

  it("reports nothing as already-covered when no package is inside, so a hole cannot be hidden by silence", () => {
    const routed = routeChangedFiles(["packages/open/src/b.test.ts"], { covered: [], notCovered: [], alreadyInside: [] });
    assert.deepEqual(routed.uncovered, ["packages/open/src/b.test.ts"]);
    assert.deepEqual(routed.alreadyCovered, []);
  });
});

describe("buildOverlayConfig", () => {
  const profile = fixtureProfile({ pathPrefixes: ["packages/fixture/src"] });

  it("turns the package's INCLUDE into an exact FILE list so the hidden tests cannot widen it back", () => {
    const config = buildOverlayConfig({
      profile,
      changedTestPaths: ["packages/fixture/src/b.test.ts", "packages/fixture/src/a.test.ts"],
      repoRoot: "/repo",
    });
    assert.deepEqual(config.include, [], "include must stay empty: its exclude list is what hid the tests");
    assert.deepEqual(config.exclude, []);
    assert.deepEqual(config.files, ["src/a.test.ts", "src/b.test.ts"], "paths are package-relative and sorted");
    assert.equal(config.compilerOptions.noEmit, true, "a diagnostic-only program emits nothing; tsc rejects --noEmit --declaration");
    assert.notEqual(config.compilerOptions.tsBuildInfoFile, "${configDir}/dist/.tsbuildinfo", "a distinct buildinfo cannot poison or inherit the package's own");
  });

  it("passes a measured profile's compilerOptions through and leaves `types` inherited unless measured", () => {
    const withOpts = buildOverlayConfig({
      profile: { ...profile, compilerOptions: { rootDir: "../../", moduleResolution: "bundler" } },
      changedTestPaths: ["packages/fixture/src/a.test.ts"],
      repoRoot: "/repo",
    });
    assert.equal(withOpts.compilerOptions.rootDir, "../../");
    assert.equal(withOpts.compilerOptions.moduleResolution, "bundler");
    assert.equal("types" in withOpts.compilerOptions, false, "types is inherited from the package config unless a profile measured a replacement");

    const withTypes = buildOverlayConfig({
      profile: { ...profile, types: [] },
      changedTestPaths: ["packages/fixture/src/a.test.ts"],
      repoRoot: "/repo",
    });
    assert.equal("types" in withTypes.compilerOptions, false, "an empty types list would silently delete the base program's types");
  });
});

describe("parseTscDiagnostics / classifyDiagnostics", () => {
  it("parses code, file, and position out of real tsc output", () => {
    const rows = parseTscDiagnostics(
      ["src/a.test.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.", "noise line"].join("\n"),
    );
    assert.deepEqual(rows.map((row) => [row.file, row.line, row.code]), [["src/a.test.ts", 12, "TS2322"]]);
  });

  it("blocks a diagnostic inside a changed file and holds an outside one as context", () => {
    const rows = [
      { file: "src/a.test.ts", line: 1, column: 1, code: "TS2322", message: "bad" },
      { file: "src/helper.ts", line: 2, column: 1, code: "TS2345", message: "elsewhere" },
    ];
    const { blocking, context, harness } = classifyDiagnostics({
      diagnostics: rows,
      changedFilePaths: ["packages/fixture/src/a.test.ts"],
      repoRoot: "/repo",
      packageDir: "/repo/packages/fixture",
      exitCode: 1,
      spawnFailed: false,
    });
    assert.deepEqual(blocking.map((row) => row.file), ["packages/fixture/src/a.test.ts"]);
    assert.deepEqual(context.map((row) => row.file), ["packages/fixture/src/helper.ts"]);
    assert.deepEqual(harness, []);
  });

  it("does not block a suffix collision between two different files", () => {
    const { blocking, context } = classifyDiagnostics({
      diagnostics: [{ file: "src/legacy-helper.ts", line: 1, column: 1, code: "TS2322", message: "red" }],
      changedFilePaths: ["packages/fixture/src/helper.ts"],
      repoRoot: "/repo",
      packageDir: "/repo/packages/fixture",
      exitCode: 1,
      spawnFailed: false,
    });
    assert.deepEqual(blocking, []);
    assert.deepEqual(context.map((row) => row.file), ["packages/fixture/src/legacy-helper.ts"]);
  });

  it("does not block a same-basename file in a sibling directory", () => {
    const { blocking, context } = classifyDiagnostics({
      diagnostics: [{ file: "src/other/helper.ts", line: 1, column: 1, code: "TS2322", message: "red" }],
      changedFilePaths: ["packages/fixture/src/helper.ts"],
      repoRoot: "/repo",
      packageDir: "/repo/packages/fixture",
      exitCode: 1,
      spawnFailed: false,
    });
    assert.deepEqual(blocking, []);
    assert.deepEqual(context.map((row) => row.file), ["packages/fixture/src/other/helper.ts"]);
  });

  it("normalizes cross-package and absolute paths before exact-path comparison", () => {
    const { blocking, context } = classifyDiagnostics({
      diagnostics: [
        { file: "../core/src/x.ts", line: 1, column: 1, code: "TS2322", message: "relative red" },
        { file: "/repo/packages/core/src/y.ts", line: 2, column: 1, code: "TS2322", message: "absolute red" },
        { file: "../core/src/z.ts", line: 3, column: 1, code: "TS2322", message: "outside red" },
      ],
      changedFilePaths: ["packages/core/src/x.ts", "packages/core/src/y.ts"],
      repoRoot: "/repo",
      packageDir: "/repo/packages/cli",
      exitCode: 1,
      spawnFailed: false,
    });
    assert.deepEqual(blocking.map((row) => row.file), ["packages/core/src/x.ts", "packages/core/src/y.ts"]);
    assert.deepEqual(context.map((row) => row.file), ["packages/core/src/z.ts"]);
  });

  it("keeps an unattributable diagnostic in the harness bucket instead of dropping or contextualizing it", () => {
    const { blocking, context, harness } = classifyDiagnostics({
      diagnostics: [
        { file: "", line: 1, column: 1, code: "TS2322", message: "no file" },
        { file: ".", line: 1, column: 1, code: "TS2322", message: "directory only" },
      ],
      changedFilePaths: [],
      repoRoot: "/repo",
      packageDir: "/repo/packages/fixture",
      exitCode: 1,
      spawnFailed: false,
    });
    assert.deepEqual(blocking, []);
    assert.deepEqual(context, []);
    assert.equal(harness.length, 2);
    assert.deepEqual(harness.map((row) => row.code), ["TS2322", "TS2322"]);
  });

  it("reports a compiler that died without diagnostics as harness trouble, never as a pass", () => {
    const { blocking, harness } = classifyDiagnostics({ diagnostics: [], changedFilePaths: [], exitCode: 2, spawnFailed: true });
    assert.deepEqual(blocking, [], "a crash is not evidence about the code under test");
    assert.ok(harness.length > 0, "and it must fail loudly instead of passing");
  });

  it("routes an unknown exit code to harness rather than treating it as green", () => {
    const { harness, blocking } = classifyDiagnostics({ diagnostics: [], changedFilePaths: [], exitCode: 7, spawnFailed: false });
    assert.deepEqual(blocking, []);
    assert.ok(harness.length > 0, "exit 2 is documented as 'no checks requested'; anything else this program never emits is a bug in THIS check");
  });
});

describe("compileProfilePackage over a throwaway package", () => {
  function compileFixture(t) {
    const root = mkdtempSync(path.join(tmpdir(), "rufu-825-tsc-"));
    createdRoots.push(root);
    const write = (relPath, text) => {
      const abs = path.join(root, relPath);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, text);
    };
    write(
      "packages/fixture/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          types: [],
          skipLibCheck: true,
          incremental: true,
          tsBuildInfoFile: "dist/.tsbuildinfo",
        },
        include: ["src"],
        exclude: ["src/**/*.test.ts", "dist"],
      }),
    );
    write("packages/fixture/src/lib.ts", "export const value: number = 2;\n");
    write("packages/fixture/src/red-helper.ts", "export const broken: string = 7;\n");
    write("packages/fixture/src/clean.test.ts", "import { value } from './lib';\nexport const doubled: number = value * 2;\n");
    write("packages/fixture/src/planted.test.ts", "import { value } from './lib';\nexport const oops: string = value;\n");
    write("packages/fixture/src/untouched.test.ts", "import { broken } from './red-helper';\nexport const also: string = broken;\n");
    write("packages/fixture/src/legacy-helper.test.ts", "export const broken: string = 7;\n");
    write("packages/fixture/src/helper.test.ts", "import { broken } from './legacy-helper.test';\nexport const also: string = broken;\n");
    return root;
  }

  const tscPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "node_modules",
    "typescript",
    "bin",
    "tsc",
  );

  it("compiles a clean changed test file green and leaves no artifacts behind", (t) => {
    const root = compileFixture(t);
    const run = compileProfilePackage({
      repoRoot: root,
      profile: fixtureProfile({ pathPrefixes: ["packages/fixture/src"] }),
      files: ["packages/fixture/src/clean.test.ts"],
      tscPath,
    });
    assert.deepEqual(run.blocking, [], JSON.stringify(run.blocking));
    assert.deepEqual(run.harness, [], "no TS6059/TS2688-class noise from the overlay itself");
    assert.equal(existsSync(path.join(root, "packages/fixture", ".tsconfig.test-check-changed.json")), false, "overlay config is removed on every exit path");
    assert.equal(existsSync(path.join(root, "packages/fixture", "dist", ".tsbuildinfo-test-check-changed")), false, "its buildinfo is removed too");
    assert.equal(existsSync(path.join(root, "packages/fixture", "dist", ".tsbuildinfo")), false, "it must not write the package's own buildinfo");
  });

  it("BLOCKS on a type error planted in a changed test file, which is the whole reason this gate exists", (t) => {
    const root = compileFixture(t);
    const run = compileProfilePackage({
      repoRoot: root,
      profile: fixtureProfile({ pathPrefixes: ["packages/fixture/src"] }),
      files: ["packages/fixture/src/planted.test.ts"],
      tscPath,
    });
    assert.equal(run.blocking.length, 1, JSON.stringify(run.blocking));
    assert.equal(run.blocking[0].code, "TS2322");
    assert.match(run.blocking[0].file, /planted\.test\.ts$/);
  });

  it("keeps a red file it did NOT touch as context, so an existing red file does not block every PR", (t) => {
    const root = compileFixture(t);
    const run = compileProfilePackage({
      repoRoot: root,
      profile: fixtureProfile({ pathPrefixes: ["packages/fixture/src"] }),
      files: ["packages/fixture/src/clean.test.ts"],
      tscPath,
    });
    /*
    clean.test.ts imports lib.ts only, so the repository's other red file (planted.test.ts) never
    enters this program at all: the diff-scoped rule is enforced by the file list itself, not by a
    later filter that could be removed.
    */
    assert.deepEqual(run.blocking, []);
    assert.deepEqual(
      run.context.filter((row) => /planted\.test\.ts$/.test(row.file)),
      [],
      "an untouched red test file is not even compiled",
    );
  });

  it("holds a type error in an untouched helper the changed file imports as context, not as a block", (t) => {
    const root = compileFixture(t);
    const run = compileProfilePackage({
      repoRoot: root,
      profile: fixtureProfile({ pathPrefixes: ["packages/fixture/src"] }),
      files: ["packages/fixture/src/untouched.test.ts"],
      tscPath,
    });
    /*
    red-helper.ts carries TS2322 and enters the program only because the changed file imports it. The
    rule under test is the card's own: an error INSIDE a changed test file blocks, an error elsewhere
    is reported. Keeping the helper's error as context is what stops one old red file from holding
    every PR hostage while RUFU-446 works through them.
    */
    assert.deepEqual(run.blocking, [], JSON.stringify(run.blocking));
    assert.ok(
      run.context.some((row) => /red-helper\.ts$/.test(row.file) && row.code === "TS2322"),
      JSON.stringify(run.context),
    );
  });

  it("holds a suffix-colliding red file as context in a real compiler run", (t) => {
    const root = compileFixture(t);
    const run = compileProfilePackage({
      repoRoot: root,
      profile: fixtureProfile({ pathPrefixes: ["packages/fixture/src"] }),
      files: ["packages/fixture/src/helper.test.ts"],
      tscPath,
    });
    assert.deepEqual(run.blocking, [], JSON.stringify(run.blocking));
    assert.ok(
      run.context.some((row) => row.file === "packages/fixture/src/legacy-helper.test.ts" && row.code === "TS2322"),
      JSON.stringify(run.context),
    );
  });

  it("skips loudly when the checkout has no compiler, instead of reporting a clean run", () => {
    const run = compileProfilePackage({
      repoRoot: "/nonexistent-rufu-825",
      profile: fixtureProfile({ pathPrefixes: ["packages/fixture/src"] }),
      files: ["packages/fixture/src/clean.test.ts"],
      tscPath: null,
    });
    assert.equal(run.skipped, "typescript-not-found");
    assert.equal(run.harness.length, 1, "a run that compiled nothing must never read as covered");
  });
});
