---
title: "Workspace build skips every package and certifies a stale dist as current"
date: 2026-10-15
category: docs/solutions/build-errors
module: scripts
problem_type: build_error
component: build-workspace
symptoms:
  - "`pnpm build` exits 0 and prints `[build-workspace] planned builds: (none)` right after a merge that changed hundreds of files"
  - "`packages/cli/dist/bin.js` keeps the mtime of a days-old deploy build and markers that exist only in the merged code are absent from it"
  - "`.fusion/cache/plugin-build-cache.json` holds many entries with ONE distinct `sourceHash`, all `d337ddb8105f…`"
  - "`[build-workspace] skipped unchanged packages: @runfusion/fusion, @fusion/dashboard, …` names packages whose sources just changed"
root_cause: silent_failure_swallowed
resolution_type: code_fix
severity: high
tags: [build-cache, content-hash, spawnSync, maxBuffer, ENOBUFS, deploy, stale-dist]
---

## What happened

Two production deploys restarted from a stale `dist` while every signal was green. The build
wrapper had planned zero packages because its content-hash cache reported every package
`unchanged`.

## Measured root cause

`scripts/lib/content-hash.mjs` runs git through `spawnSync` **without `maxBuffer`**, whose Node
default is 1,024,000 bytes. This repository's `git ls-files -s` is now **1,101,325 bytes across
10,007 files**, so the repo-wide snapshot spawn died:

```
raw spawnSync: status=null signal=SIGTERM error=ENOBUFS stdoutBytes=1064960
defaultGitRunner(["ls-files","-s"], root) -> NULL
createRepoContentSnapshot(...) -> { trackedByPath: 0, dirty: 0, untracked: 0 }
```

`defaultGitRunner` maps any non-zero status to `null`, and `parseLsFiles(null)` returns an empty
list, so "the scan failed" and "the tree has no files" were the same value. Every package then
hashed the empty set:

```
versionPrefix package-build-v2, zero files -> d337ddb8105f4b9307d12a8114833182ac95a95da262628d9807b3a024b02567
packages/core, packages/engine, packages/cli, packages/dashboard -> all four identical
```

`evaluatePackageBuild` skips when required outputs exist AND `entry.sourceHash === sourceHash`, so
once the poisoned constant was *written*, it matched forever and nothing ever rebuilt again. The
`--force` path was not the writer's bug: it records `computePackageSourceHash`, i.e. the same
constant, which is why the 2026-10-15 RUFU-682 deploy rebuilt the artifact correctly and
re-armed the trap in the same minute (`30 entries, distinct hashes = 1, builtAt
2026-10-15T18:51:07Z`).

Why one checkout looked healthy and another did not: the primary checkout's cache held 29
*distinct real* hashes, so a poisoned run computed the constant, mismatched, and rebuilt
everything — slow but correct. Only a checkout whose cache was **written** by a poisoned run
gets the silent-stale behavior. The timeline also matches: the same two packages hashed
distinctly on 2026-10-05, before the index listing crossed 1 MB.

## The fix

1. `defaultGitRunner` passes `GIT_OUTPUT_MAX_BUFFER` (64 MB); `content-hash.test.mjs` ratchets the
   cap above the repository's real `git ls-files -s` size, so raising the repo past the cap is a
   test failure rather than a stale deploy.
2. The load-bearing change: **an unusable scan is unknown, not empty.**
   `createRepoContentSnapshot` reports `scanFailed`; `computeContentHash` returns `null` for it;
   `computePackageSourceHash` propagates `null`; `evaluatePackageBuild` plans a build with reason
   `git-scan-failed`; and `null` hashes are never persisted. Fail-slow is acceptable, fail-green
   is not.
3. A tripwire for the poisoning signature: if the scan succeeded but every skip shares the
   zero-file digest, `pnpm build` exits 1 with `skip cache is poisoned`
   (`FUSION_BUILD_ALLOW_POISONED_CACHE=1` opts out). Distinct packages have distinct input sets, so
   a real content hash is never shared between two of them.

Legacy poisoned entries self-heal — the first working scan computes a real hash, which mismatches
the stored constant and rebuilds. To clear one by hand:

```bash
rm .fusion/cache/plugin-build-cache.json   # regenerable, ignored build cache
node scripts/build-workspace.mjs --force   # or rebuild once, ignoring the cache
```

## What the delivery added (RUFU-565)

`BUILD_EXIT=0` is not evidence that an artifact is current. The manual form of that check - grep for a
marker that exists only in the code being deployed - is what turned "deploy succeeded" into "deploy would
have shipped a three-day-old build" on 2026-10-15, both before and after the `--force` rebuild:

```bash
grep -c "capability-declined" packages/dashboard/dist/… packages/cli/dist/bin.js   # a stale artifact answers 0
```

That check is now shipped, because a rule that lives in prose is a rule that gets forgotten on the day it
matters:

```bash
pnpm verify:build-output --package @runfusion/fusion --marker NEW_ROUTE_ONLY_IN_THIS_RELEASE
pnpm build --verify-marker NEW_ROUTE_ONLY_IN_THIS_RELEASE
```

Three layers, each with a different failure it exists to catch:

1. **`.fusion/cache/last-build.json` records what the build saw** - outputs, source hash, whether that
   hash was the degenerate zero-file digest, and `zeroEmit` / `writeProven` (`this-build`, `prior-build`,
   `unknown`) for whether this build actually wrote bytes. Nothing may derive a skip from it; that is the
   self-approving loop from the incident. Its `version` is deliberately independent of the skip cache's
   `BUILD_CACHE_VERSION` - they answer different questions and the file must survive the cache being
   deleted to regenerate.
2. **`pnpm verify:build-output` checks the artifact**, in three independently-green classes: `artifact-truth`
   (outputs exist, are files, the tree is not empty, the hash is not the zero-file digest), `marker`, and
   `freshness`. Exit `1` on a violation, `2` on a usage error or a selection that matched no package - a
   deploy that verified nothing must not exit 0. Its flags, selection rule, and exit-code contract are
   documented for lookup in [CLI reference → `verify-build-output`](../../cli-reference.md#verify-build-output--repository-artifact-guard);
   `pnpm verify:fast`'s `build-output` step is its non-test caller, and RUFU-1174 is the card that gave it
   one - a check with no caller cannot fail loudly, which is how its selection and exit-code defects reached
   `main` while this write-up was being trusted.
3. **Boot refuses what it cannot load.** `pnpm dev`, `pnpm start`, `pnpm local` and `pnpm smoke:boot` check
   the recorded outputs after their prebuild and before spawning (`FUSION_SKIP_BUILD_ARTIFACT_CHECK=1`
   downgrades it to a warning, `FUSION_BUILD_VERIFY_REBUILD=1` repairs once instead).

Two lessons that only running the guard against the real tree taught, both fixed before this landed, both
the same shape as the defect they were guarding - a green answer that was not evidence:

- **Freshness has to distinguish "this build wrote the bytes" from "this build ran".** `tsc --incremental`
  rewrites zero files for a package whose own sources did not move; stamping that run's start over outputs
  it never wrote made the next healthy build report `older-than-recorded-build` - eight packages on one
  green run. A no-emit build now carries the earlier claim forward, and freshness refuses only where two
  independent records (`last-build.json` plus the build cache) contradict the file, or an explicit
  `--since` says so. With one record the answer is `unverified`, because a healthy incremental tree and a
  swapped-in old `dist` are indistinguishable by mtime.
- **A heuristic that never stops firing is worse than the hole it covers.** The mtime skip signal replanned
  `@fusion/core` on three consecutive builds after a `touch`, because incremental emit left the output mtime
  permanently behind a source mtime nothing was going to change. An input older than a *recorded* build can
  no longer prove that build left a stale output. One extra rebuild per touch is that signal's price; an
  unbounded rebuild loop is a cache people delete, and a deleted cache is the incident again.

## Related

- `docs/testing.md` → "An unreadable scan is unknown, never empty (RUFU-565)" and "A built artifact is proven, not assumed (RUFU-565)"
- Cards: RUFU-565 (root cause), RUFU-683 (duplicate intake from the 2026-10-15 deploy)
