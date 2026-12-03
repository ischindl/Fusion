/**
 * FNXC:CodeOrganization 2026-07-15-12:00:
 * Conflict path patterns and simple glob matching peeled from merger.ts.
 * Public path remains merger.ts via re-export for test import stability.
 */
/** Conflict type classification for merge conflict resolution */
export type ConflictType =
  | "lockfile-ours"
  | "generated-theirs"
  | "trivial-whitespace"
  | "complex";

/** Lock file patterns that should auto-resolve using "ours" (keep current branch's version) */
export const LOCKFILE_PATTERNS = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Gemfile.lock",
  "composer.lock",
  "poetry.lock",
  "bun.lockb",
  "go.sum",
];

/** Generated file patterns that should auto-resolve using "theirs" (keep branch's fresh generation) */
export const GENERATED_PATTERNS = [
  "*.gen.ts",
  "*.gen.js",
  "*.min.js",
  "*.min.css",
  "dist/*",
  "build/*",
  "coverage/*",
  ".next/*",
  ".nuxt/*",
  ".output/*",
  ".cache/*",
  "out/*",
  "__generated__/*",
  "generated/*",
];

/**
 * FNXC:ScopePatternCompileCache 2026-12-02-19:44 (RUFU-595):
 * A compiled pattern is cached by its final regex SOURCE string, not by the glob text. Three call sites turn
 * one glob into three different sources (the `**` form, a directory-only form, a filename-only form), so the
 * source is the only key that cannot return the wrong automaton for a pattern that appears in two of them.
 * The cap with clear-on-overflow keeps the cache bounded without an eviction policy: the population is
 * lockfile/generated-file lists plus per-task file-scope globs, so 512 distinct sources is far above ordinary
 * use, and a workload that really exceeds it pays one rebuild pass instead of unbounded growth. Sharing the
 * RegExp objects is safe because none of these patterns carries `g` or `y`, the only flags whose `lastIndex`
 * mutation would make a shared instance stateful across `test()` calls.
 *
 * FNXC:ScopePatternCompileCache 2026-12-02-21:55 (RUFU-595):
 * This is one of two engine copies of the compile-per-call hotspot; the other lived in
 * `healing/self-healing-path-utils.ts` and is now a re-export of this one, so a single cache serves the merge
 * and self-healing lanes alike. The class of waste was first measured and fixed in the planner matcher
 * (`core/src/planner/drift-report.ts`, commit `d1df7b7ed7 perf(RUFU-871)`), whose landed guard is
 * `core/src/__tests__/planner/spec-drift-scope-cost.test.ts` -- that file is a precedent, not remaining work.
 */
const GLOB_CACHE_CAP = 512;
const compiledGlobCache = new Map<string, RegExp>();

/** Compile once and memoize. Every dynamic compilation in this module passes through here. */
function anchoredRegExp(source: string): RegExp {
  const cached = compiledGlobCache.get(source);
  if (cached) return cached;
  const compiled = new RegExp(source);
  if (compiledGlobCache.size >= GLOB_CACHE_CAP) compiledGlobCache.clear();
  compiledGlobCache.set(source, compiled);
  return compiled;
}

/** Distinct compiled sources currently held; exported so the cache bound is observable, not assumed. */
export function globCacheSize(): number {
  return compiledGlobCache.size;
}

/** The cache cap, exported for the test that proves overflow clears instead of growing forever. */
export const GLOB_CACHE_LIMIT = GLOB_CACHE_CAP;

/** Build the anchored regex source for a glob: `**` crosses directories, `*` stops at a `/`. */
function globRegexSource(pattern: string): string {
  if (pattern.includes("**")) {
    return `^${pattern
      .replace(/\./g, "\\.")
      .replace(/\*\*/g, "<<<DOUBLESTAR>>>")
      .replace(/\*/g, "[^/]*")
      .replace(/<<<DOUBLESTAR>>>/g, ".*")}$`;
  }
  return `^${pattern.replace(/\./g, "\\.").replace(/\*/g, "[^/]*")}$`;
}

/**
 * Convert a glob pattern into its (memoized) anchored regex.
 *
 * Exported as the pure half of {@link matchGlob}: pattern-to-automaton with no path in sight, which is the
 * seam a test can count compilations at without mocking anything.
 */
export function globToRegExp(pattern: string): RegExp {
  return anchoredRegExp(globRegexSource(pattern));
}

/** Check if a path matches a glob pattern (simple glob support: * and **) */
export function matchGlob(path: string, pattern: string): boolean {
  // Handle ** which matches across directory boundaries (must do before single *)
  if (pattern.includes("**")) {
    return globToRegExp(pattern).test(path);
  }

  // Handle patterns with single directory wildcards (e.g., "src/*.ts")
  const lastSlash = pattern.lastIndexOf("/");
  if (lastSlash !== -1) {
    const patternDir = pattern.slice(0, lastSlash);
    const patternFile = pattern.slice(lastSlash + 1);
    const pathDir = path.lastIndexOf("/") !== -1 ? path.slice(0, path.lastIndexOf("/")) : "";
    const pathFile = path.lastIndexOf("/") !== -1 ? path.slice(path.lastIndexOf("/")) : path;

    // Check if directories match
    if (patternDir.includes("*")) {
      const dirRegex = anchoredRegExp(`^${patternDir.replace(/\./g, "\\.").replace(/\*/g, "[^/]*")}$`);
      if (!dirRegex.test(pathDir)) return false;
    } else if (!pathDir.endsWith(patternDir) && patternDir !== pathDir) {
      return false;
    }

    // Match filename pattern
    return matchGlob(pathFile, patternFile);
  }

  // Simple pattern without directory - match against filename only or full path
  const fileName = path.lastIndexOf("/") !== -1 ? path.slice(path.lastIndexOf("/") + 1) : path;

  const regex = globToRegExp(pattern);
  return regex.test(fileName) || regex.test(path);
}
