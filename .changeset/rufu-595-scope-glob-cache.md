---
"@runfusion/fusion": patch
---

summary: File-scope glob matching compiles each pattern once instead of once per file per pattern.
category: performance
dev: `matchGlob` in `packages/engine/src/merge/merger-glob.ts` built a fresh `RegExp` on every call from every
  per-file scope loop (`merger-file-scope.ts` matches N files against K patterns), and the byte-equivalent clone
  in `packages/engine/src/healing/self-healing-path-utils.ts` paid it again. Pattern translation now goes through
  a memoized `globToRegExp` behind a bounded module-level cache (512 entries, clear-on-overflow, so no unbounded
  growth), with the recursive single-directory fallback hitting the same cache; the clone is a re-export of the
  canonical implementation, so one fix serves both callers. Branch semantics are preserved verbatim and proven by
  a compile-count test plus a verdict-parity table against the pre-cache matcher — never by timing. The two
  `matchesScope` scope loops stay deliberately separate: importing the merge one into the self-healing hot path
  would pull `@fusion/core`, `node:child_process`, and the logger into it. This is the engine half of the
  memoization RUFU-871 landed for the planner matcher.
