// @vitest-environment node

import { describe, expect, it } from "vitest";

import {
  GENERATED_PATTERNS,
  LOCKFILE_PATTERNS,
  GLOB_CACHE_LIMIT,
  globCacheSize,
  globToRegExp,
  matchGlob,
} from "../merge/merger-glob.js";
import { matchGlob as healingMatchGlob, matchesScope } from "../healing/self-healing-path-utils.js";

/*
FNXC:ScopePatternCompileCache 2026-12-02-19:44 (RUFU-595):
`matchGlob` rebuilt its RegExp on every call, and it is called once per (file, scope pattern) pair during
merge file-scope work and again per self-healing path check -- so a 400-file task against 12 generated-file
patterns compiled thousands of identical automata. The fix memoizes compiled patterns, which is only safe if
the memo does not change what a pattern matches. These tests therefore hold three things: verdict parity
against the pre-memoize algorithm over a generated corpus, compile counts as the proof the memo is doing
work, and the cache bound. Nothing here reads a clock -- a timing assertion on a shared engine host would
measure whatever else that host was doing, not this function.

FNXC:ScopePatternCompileCache 2026-12-02-21:55 (RUFU-595):
This is the engine half of the compile-per-call class. The profiled instance that started it (`matchesScope`
at 7.2 % self-time) was the PLANNER matcher in `packages/core/src/planner/drift-report.ts`, already fixed by
`d1df7b7ed7 perf(RUFU-871)` which precompiles the scope once per `evaluateSpecDrift` and is guarded by
`packages/core/src/__tests__/planner/spec-drift-scope-cost.test.ts`. That file needs no re-opening: the two
engine copies here are the remaining half of the same profile finding.
*/

/**
 * The algorithm exactly as it stood before the memo (base 7db4dfe, `merger-glob.ts`), kept here as the
 * parity oracle. Parity is asserted against the real prior code rather than a hand-written expectation
 * table, because the behaviours worth protecting are the awkward ones (a `**` that must cross `/`, a
 * directory-only form that must not, a filename that is also tried against the whole path).
 */
function matchGlobBaseline(path: string, pattern: string): boolean {
  if (pattern.includes("**")) {
    const regexPattern = pattern
      .replace(/\./g, "\\.")
      .replace(/\*\*/g, "<<<DOUBLESTAR>>>")
      .replace(/\*/g, "[^/]*")
      .replace(/<<<DOUBLESTAR>>>/g, ".*");
    const regex = new RegExp(`^${regexPattern}$`);
    return regex.test(path);
  }

  const lastSlash = pattern.lastIndexOf("/");
  if (lastSlash !== -1) {
    const patternDir = pattern.slice(0, lastSlash);
    const patternFile = pattern.slice(lastSlash + 1);
    const pathDir = path.lastIndexOf("/") !== -1 ? path.slice(0, path.lastIndexOf("/")) : "";
    const pathFile = path.lastIndexOf("/") !== -1 ? path.slice(path.lastIndexOf("/")) : path;

    if (patternDir.includes("*")) {
      const dirRegex = new RegExp(`^${patternDir.replace(/\./g, "\\.").replace(/\*/g, "[^/]*")}$`);
      if (!dirRegex.test(pathDir)) return false;
    } else if (!pathDir.endsWith(patternDir) && patternDir !== pathDir) {
      return false;
    }

    return matchGlobBaseline(pathFile, patternFile);
  }

  const fileName = path.lastIndexOf("/") !== -1 ? path.slice(path.lastIndexOf("/") + 1) : path;
  const regexPattern = pattern.replace(/\./g, "\\.").replace(/\*/g, "[^/]*");
  const regex = new RegExp(`^${regexPattern}$`);
  return regex.test(fileName) || regex.test(path);
}

/**
 * Deterministic instrumentation: count RegExp CONSTRUCTIONS during a run.
 *
 * A regex LITERAL does not call this constructor (V8 caches a literal's boilerplate), so a nonzero count is
 * unambiguously a dynamically compiled pattern. Same counter shape as
 * `packages/core/src/__tests__/planner/spec-drift-scope-cost.test.ts`, which is the precedent for proving a
 * regex-memo change by compilations instead of duration.
 */
function countRegExpCompilations<T>(fn: () => T): { value: T; compilations: number } {
  const original = globalThis.RegExp;
  let compilations = 0;
  const patched = new Proxy(original, {
    construct(target, args, newTarget) {
      compilations += 1;
      return Reflect.construct(target as unknown as new (...a: unknown[]) => unknown, args, newTarget);
    },
  });
  globalThis.RegExp = patched as unknown as RegExpConstructor;
  try {
    return { value: fn(), compilations };
  } finally {
    globalThis.RegExp = original;
  }
}

const PATTERNS = [
  ...LOCKFILE_PATTERNS,
  ...GENERATED_PATTERNS,
  "src/*.ts",
  "packages/*/src/**/*.ts",
  "**/*.test.ts",
  "**",
  "*",
  "docs/**",
  "packages/engine/src/merge/merger-glob.ts",
  "*.ts",
  "a/**/b/*.{js,ts}",
];

const PATHS = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "src/package-lock.json",
  "apps/web/package-lock.json",
  "dist/app.js",
  "dist/nested/app.js",
  "build/index.js",
  "coverage/lcov.info",
  ".next/static/chunks/main.js",
  "src/app.ts",
  "src/nested/app.ts",
  "src/app.test.ts",
  "packages/engine/src/merge/merger-glob.ts",
  "packages/pkg-0/src/mod-0/file-1.ts",
  "a/b/c.ts",
  "a/x/y/b/z.js",
  "README.md",
  "out",
  "out/app.js",
  "generated/schema.ts",
];

describe("matchGlob verdict parity with the pre-memoize algorithm", () => {
  it("agrees with the baseline on every (path, pattern) pair in the corpus", () => {
    for (const pattern of PATTERNS) {
      for (const path of PATHS) {
        expect([path, pattern, matchGlob(path, pattern)], `${path} vs ${pattern}`).toEqual([
          path,
          pattern,
          matchGlobBaseline(path, pattern),
        ]);
      }
    }
  });

  it("keeps the two documented wildcard boundaries", () => {
    // `**` crosses directory boundaries; a single `*` must not.
    expect(matchGlob("src/deep/dir/app.ts", "**/app.ts")).toBe(true);
    expect(matchGlob("src/dir/app.ts", "src/*.ts")).toBe(false);
    expect(matchGlob("src/app.ts", "src/*.ts")).toBe(true);
    // The filename-only fallback also tries the whole path, which the baseline does too.
    expect(matchGlob("a/b/c.ts", "*.ts")).toBe(matchGlobBaseline("a/b/c.ts", "*.ts"));
  });

  it("does not let a shared cached automaton leak state between calls", () => {
    // The patterns compiled here carry no `g`/`y`, so `test()` never advances `lastIndex`. Prove it by
    // asking the same cached pattern the same question twice and interleaving a different path.
    const pattern = "**/*.gen.ts";
    const first = matchGlob("src/a.gen.ts", pattern);
    const other = matchGlob("src/b.gen.js", pattern);
    const again = matchGlob("src/a.gen.ts", pattern);
    expect(first).toBe(true);
    expect(other).toBe(false);
    expect(again).toBe(first);
    expect(globToRegExp(pattern).lastIndex).toBe(0);
  });
});

describe("documented scope-verdict parity table", () => {
  /*
  The twelve verdict cells from the task contract. Each expectation was MEASURED against the shipped matcher
  and the pre-memoize baseline (both printed the same value for all eleven path/pattern cells) before being
  written down here, because a parity table whose expectations are invented guards nothing.
  */
  const TABLE: Array<{ path: string; pattern: string; expected: boolean }> = [
    { path: "packages/core/src/x.ts", pattern: "packages/core/**", expected: true },
    { path: "src/a/widget.ts", pattern: "src/*", expected: false },
    { path: "src/widget.ts", pattern: "src/*", expected: true },
    { path: "dist/app.min.js", pattern: "*.min.js", expected: true },
    { path: "pnpm-lock.yaml", pattern: "pnpm-lock.yaml", expected: true },
    { path: "src/ats", pattern: "src/a.ts", expected: false },
    { path: "src/a.ts", pattern: "src/a.ts", expected: true },
    { path: "src/a/b/c.ts", pattern: "src/*/c.ts", expected: false },
    { path: "src/a/c.ts", pattern: "src/a/c.ts", expected: true },
    { path: "src/a/b/c.ts", pattern: "src/**/c.ts", expected: true },
    { path: "src/utils/helpers.ts", pattern: "src/utils/*", expected: true },
  ];

  it.each(TABLE)("$path vs $pattern -> $expected", ({ path, pattern, expected }) => {
    expect(matchGlob(path, pattern)).toBe(expected);
    // The memo must not be the only thing agreeing with itself: the pre-memoize algorithm answers the same.
    expect(matchGlobBaseline(path, pattern)).toBe(expected);
  });

  it("matches nothing for an empty scope list", () => {
    expect(matchesScope("src/app.ts", [])).toBe(false);
  });
});

describe("matchGlob compiles each pattern once", () => {
  it("compiles nothing on a repeat call for the same pattern", () => {
    const pattern = "packages/memoize-proof-*/src/**/*.ts";
    // Warm the memo outside the counter, then measure the repeat.
    matchGlob("packages/memoize-proof-a/src/a/b/c.ts", pattern);

    const { value, compilations } = countRegExpCompilations(() =>
      Array.from({ length: 50 }, (_unused, i) => matchGlob(`packages/memoize-proof-a/src/a/b/file-${i}.ts`, pattern)),
    );

    expect(value.every((verdict) => verdict === true)).toBe(true);
    expect(compilations).toBe(0);
  });

  it("compiles exactly one automaton for a hundred files against one pattern", () => {
    const pattern = "**/memoize-proof/**/file-*.ts";
    const { compilations } = countRegExpCompilations(() => {
      for (let i = 0; i < 100; i += 1) matchGlob(`packages/deep/path/file-${i}.ts`, pattern);
    });

    expect(compilations).toBe(1);
  });

  it("compiles per distinct pattern, not per call", () => {
    const patterns = ["**/memoize-a/*.ts", "**/memoize-b/*.ts", "**/memoize-c/*.ts"];
    const { compilations } = countRegExpCompilations(() => {
      for (let round = 0; round < 4; round += 1) {
        for (const pattern of patterns) matchGlob(`packages/${"memoize-x"}/file.ts`, pattern);
      }
    });

    expect(compilations).toBe(patterns.length);
  });
});

describe("the healing lane shares the one glob implementation", () => {
  it("re-exports the identical function object instead of holding a clone", () => {
    /*
    `healing/self-healing-path-utils.ts` carried a byte-for-byte copy of this function, which is how a fix to
    one lane leaves the other recompiling. Object identity is the assertion that makes the copy permanent
    collateral damage to prevent: any re-added clone fails here even if its verdicts agree.
    */
    expect(healingMatchGlob).toBe(matchGlob);
  });

  it("recompiles nothing when a path is matched through the healing entry point", () => {
    const pattern = "**/healing-entry/*.ts";
    // Warm through the healing lane's own scope helper, then measure its glob directly.
    expect(matchesScope("src/healing-entry/a.ts", [pattern])).toBe(true);

    const { value, compilations } = countRegExpCompilations(() => healingMatchGlob("src/healing-entry/b.ts", pattern));

    expect(value).toBe(true);
    expect(compilations).toBe(0);
  });
});

describe("compiled-glob cache is bounded", () => {
  it("clears at the cap instead of growing without bound", () => {
    const overCap = GLOB_CACHE_LIMIT + 90;
    for (let i = 0; i < overCap; i += 1) {
      globToRegExp(`**/cache-bound-${i}/file.ts`);
    }

    expect(globCacheSize()).toBeLessThanOrEqual(GLOB_CACHE_LIMIT);
  });

  it("rebuilds a pattern that the overflow evicted rather than dropping it silently", () => {
    // Clear-on-overflow means an early pattern is compiled again afterwards. A silent-drop policy would
    // report the same cache size while quietly never reusing anything, so this is what distinguishes them.
    const pattern = "**/cache-bound-oldest/file.ts";
    globToRegExp(pattern);
    expect(countRegExpCompilations(() => globToRegExp(pattern)).compilations).toBe(0);

    for (let i = 0; i < GLOB_CACHE_LIMIT + 5; i += 1) {
      globToRegExp(`**/cache-bound-drain-${i}/file.ts`);
    }

    const { value, compilations } = countRegExpCompilations(() => globToRegExp(pattern));
    expect(compilations).toBe(1);
    expect(value.source).toBe(globToRegExp(pattern).source);
    // And the rebuild is itself cached, so a third call is free again.
    expect(countRegExpCompilations(() => globToRegExp(pattern)).compilations).toBe(0);
  });
});
