/*
FNXC:VitestCollectionScope 2026-11-21-01:05 (RUFU-618):
Repository-root Vitest config. Before this file existed, any Vitest invocation with cwd = the
repository root and no `--config` (typical for ad-hoc agent diagnosis such as the measured
`packages/dashboard/node_modules/.bin/vitest run workspace-documentation --reporter=dot
--silent=passed-only`) fell back to Vitest's DEFAULT include/exclude, and Vitest does not honor
`.gitignore`. That run collected 26 files and reported 23 failures, every one a stale whole-repo
copy under an ignored scratch tree (`.fusion/worktrees/**`, `.fusion/recovery/worktrees/**`,
`.worktrees/**`), while the primary-checkout file passed on `main`.

This config is the enforcement point for root-cwd invocations: `test.exclude` applies the canonical
ignored-nested-working-copy globs so collection can never execute another checkout's files.
Deliberately minimal — no environment, setup files, projects, or package-specific settings live
here; each package's own config owns its lane. It uses a plain default-exported object instead of
`defineConfig` because the repo root has no `vitest` dependency to resolve an import from.
*/
import { withFusionTreeExcludes } from "./packages/core/src/__test-utils__/vitest-collection-exclude.ts";

export default {
  test: {
    /*
    FNXC:VitestCollectionScope 2026-11-21-01:15 (RUFU-618):
    Setting test.exclude REPLACES Vitest's defaults, so the two stock entries (vitest 4.1.10
    configDefaults.exclude: node_modules and .git) are restated here before the canonical
    scratch-tree globs are appended — otherwise a root-cwd run collects the pnpm workspace-linked
    copies of package test files under node_modules/. (Glob literals stay out of block comments:
    a doublestar prefix embeds a comment-closing sequence mid-glob.)
    */
    exclude: withFusionTreeExcludes(["**/node_modules/**", "**/.git/**"]),
  },
};
