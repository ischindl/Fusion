/*
FNXC:VitestCollectionScope 2026-11-21-00:52 (RUFU-618):
Vitest does NOT honor `.gitignore`, so a test run rooted at the repository collects the full-repository
copies Fusion itself keeps in ignored scratch trees: `.fusion/worktrees/**` (task worktrees),
`.fusion/recovery/worktrees/**` (whole-repo recovery copies), repo-root `.worktrees/**` task worktrees,
and `.tmp-fn-*` / `.tmp-kb-*` stray acquisition dirs. Measured 2026-10-10 on main `7a16814fe2`:
`packages/dashboard/node_modules/.bin/vitest run workspace-documentation --reporter=dot --silent=passed-only`
collected 26 files and reported 23 failures, EVERY one a stale copy under `.fusion/`, while the real file
on `main` passed — so "is this test red on main?" answered from the primary checkout returned a lie built
by another card's scratch copy. The copy population grows monotonically because task worktrees survive
merges (measured: 13 672 reachable `*.test.ts`/`*.test.tsx` under `.fusion/recovery/worktrees` alone).
Agents hitting this work nape green tests: the AGENTS.md "Flaky Tests Are Quarantined on Sight" deletion
ratchet tells them to quarantine or delete a test they see failing without a real bug.

Deleting the copies is NEVER the fix: `.fusion/recovery/worktrees/rufu-286-*`-style copies hold unmerged
card work and `.fusion/worktrees/rufu-*` belong to live cards (work-preservation rule). The fix is a
collection-level invariant: these globs are the single source of truth for ignored nested-working-copy
trees, every package Vitest config composes its test-level exclude through `withFusionTreeExcludes`, and
the repository-root `vitest.config.ts` covers the launch directories that own no config of their own.

FNXC:VitestCollectionScope 2026-11-24-04:15 (RUFU-618):
Config-discovery scope, measured on this repo (vitest 4.1.10 / vite 6.4.1) with a two-level fixture that
gave the parent and the child config each a disjoint `include`, because an earlier note here claimed the
root config "silently REPLACES package configs for per-package launches" and that claim is false for the
case that matters. Launch dir that HAS its own Vitest config -> its own config wins and the root config is
never consulted (child collected only its own `shallow/` file while the parent config restricted `deep/`);
launch dir that has NO config of its own -> discovery walks UP and the nearest ancestor config governs
(the child's default include yielded nothing while the parent's restrictive include applied). Every
`packages/*` and `plugins/*` lane owns a config, so the root config cannot hijack a package run, and the
dirs that own none — repository root and any scratch tree copied from it — are exactly the invocations the
measured false red came from. That is why the root config belongs to the wiring: it is the enforcement
point for root-cwd runs, and the census plus the real-collector fixture guard keep a package config from
un-wiring the same trees.
*/

/*
 * NOTE for future editors: writing a doublestar glob prefix inside a block comment embeds a
 * comment-closing two-character sequence mid-glob and ends the comment there (measured: esbuild
 * "Unexpected ." while bundling the repo-root vitest.config.ts). Write glob literals only in the
 * array below or in double-slash line comments; describe them in prose here.
 */
/**
 * Canonical Vitest `exclude` globs for ignored nested-working-copy trees, at any depth and at the
 * tree root. The bare (non-`**`-suffixed) entries match the directory entry itself so the
 * collector refuses to descend even when the tree is empty of nested matches.
 */
export const FUSION_TEST_EXCLUDE_GLOBS: readonly string[] = [
  "**/.fusion/**",
  "**/.fusion",
  "**/.worktrees/**",
  "**/.worktrees",
  "**/.tmp-fn-*/**",
  "**/.tmp-fn-*",
  "**/.tmp-kb-*/**",
  "**/.tmp-kb-*",
];

/**
 * Compose a package's existing `exclude` entries with the canonical Fusion scratch-tree globs.
 * Existing entries are preserved first and in order (curated quarantines and skiplists stay
 * untouched); the canonical globs are appended de-duplicated. Additive only — never drops,
 * reorders, or rewrites an existing entry, and never touches `include`.
 *
 * This helper deliberately imports NOTHING (no `vitest`, no `vite`, no Node builtins): it resolves
 * identically from every package config and from any scope, including a root-scope vitest
 * invocation that has no `vitest` dependency installed at the root.
 */
export function withFusionTreeExcludes(existing: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of [...existing, ...FUSION_TEST_EXCLUDE_GLOBS]) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}
