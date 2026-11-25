---
title: A bare `process` read during module evaluation kills every dashboard browser page
date: 2026-11-25
category: docs/solutions/build-errors
module: core
problem_type: build_error
component: browser-bundle
symptoms:
  - "Browser spec reports only `waitForSelector` / `page.waitForFunction` timeout; the page never renders"
  - "Playwright `pageerror` event: `ReferenceError: process is not defined`"
  - "`pnpm lint`, `pnpm typecheck`, `pnpm build` and every non-browser lane stay green"
root_cause: code_defect
resolution_type: code_fix
severity: high
tags: [process, browser-bundle, vite, dashboard-browser-touch, core, merge-gate, module-evaluation]
---

# A bare `process` read during module evaluation kills every dashboard browser page

## Problem

`process` is not an import, it is a global. Vite dev serves `@fusion/core` source untransformed over
`@fs`, and that context defines no `process` binding, so any shared core module whose **module body**
touches `process` throws `ReferenceError: process is not defined` while the module is being evaluated.
The exception escapes during the import graph's own evaluation, so the bundle never reaches the app's
first render: the browser fixture page is blank, Playwright reports a `page.error` and then a
`waitForSelector` timeout, and the timeout is the only thing the spec's report shows.

Nothing else in the toolchain sees it. Lint, typecheck, build, and every Node lane are green, because on
Node the read is completely legal.

Receipt: the `FNXC:DashboardBrowserSafeCore 2026-11-09-10:42 (RUFU-492)` note in
`packages/core/src/workflows/workflow-ir-resolver.ts` records that **every** dashboard-browser-touch
fixture died at page load, including the shipped board-scroll spec, reached through
`TaskCard.tsx -> core/src/merge/task-merge -> required-pre-merge-steps -> workflow-ir-resolver`.

## Why the existing guard did not catch it

`packages/core/src/__tests__/core-types-browser-leaf.test.ts` (RUFU-615) refuses a browser-reachable core
module that **imports** a Node builtin (`NODE_ONLY = /^node:/` plus a `NODE_LEGACY` name set). That rule
is blind to this class in two independent ways:

1. `process` never appears in an import statement, so an import-edge scan cannot see it.
2. The walk started at one alias entry (`packages/core/src/types.ts`), while the dashboard also enters
   core through the individually-aliased subpaths and through plain relative imports that no alias
   mentions at all. `merge/task-merge.ts` is not reachable from `types.ts`.

## Resolution

The one guard file now encodes three rules, and it runs in a lane that can block a merge
(`packages/core`'s `test:unit-gate`, which root `pnpm test:gate` executes).

1. **Only an access the engine performs while evaluating the module body is a violation.** A read behind a
   call is fine: a browser that never makes the call never throws. Flagging call-time reads would
   disable every Node lane for a shape that cannot fail at load. The same reasoning declines a default
   parameter (`= process.env`), which JavaScript evaluates at call time, not at definition time.
2. **A module-scope call into a function declared in the same file IS evaluation time.** Without this hop
   the guard misses the shape it was written for: `let flag = readFlag();` at module scope with the bare
   read three lines inside the callee. The hop is followed transitively under a visited set, and IIFEs
   and static class blocks and static class fields count.
3. **Accepted forms are a closed list**, not a regex: `typeof process` as the operand of `typeof`; a
   reference inside the true branch of a conditional that tests `typeof process` (the repo's shipped
   shape, `types/agents/agents.ts` and `workflows/workflow-ir-resolver.ts`); and `globalThis.process?.`
   with optional chaining.

Classification is AST-based (`ts.createSourceFile`, no `Program`, no type resolution). A mention of the
word `process` in a comment or a string literal produces no identifier node at all, so no comment masking
is needed; core prompt files carry sentences like "no process narration" and a text-matching guard would
fire on them.

## The fix for a read the guard reports

Keep the read exactly where it is and wrap it. Do not hoist it, and do not delete the opt-out.

```ts
// before - throws in a browser, whether at load or at the first call
const raw = process.env.FUSION_DEBUG?.trim();

// after - Node is byte-identical, a browser resolves the documented off state
const raw = typeof process !== "undefined" ? process.env?.FUSION_DEBUG?.trim() : undefined;
```

Node behavior cannot change: `typeof process` is never `"undefined"` there and `process.env` always
exists. A browser has no environment, so it takes the same branch an **unset** variable takes on Node,
which is the documented default. That equivalence is the whole reason this shape is the repo standard.

## Non-obvious traps

- **Unreachable does not mean safe, and reachable does not mean broken.** `task-store/serialization.ts`
  reads `process.env.FUSION_JSONB_READ_PASSTHROUGH` from a function the module body calls immediately
  (`let jsonbReadPassthrough = readJsonbReadPassthrough();`), which is the eager shape; it is not
  reported only because the module is outside the browser-reachable set (it imports `node:crypto`, so the
  import rule already keeps it out). Conversely `process/logger.ts` and
  `process/log-severity-markers.ts` hold call-time reads, which the guard deliberately ignores, yet both
  modules ARE loaded by a dashboard page and `merge-policy.ts` constructs a logger in its own module body
  - so the first `log()`/`warn()`/`error()` a page made before any console capture was installed threw
  out of the log statement. Reachability and evaluation-time are two different axes; check both.
- **A catalogue name is a vocabulary key, not a path.** `scripts/lib/dashboard-browser-safe-core-modules.json`
  names 18 browser-safe modules and only 4 resolve as `src/<name>.ts`; 13 live in subdirectories
  (`merge/`, `chat/`, `config/`, `agents/`, `ai/`, `board/`, `duplicates/`, `tasks/`, `workflows/`), and
  `detect-content-language` exists both at the root (a pure re-export shim) and in `i18n/`, with
  `packages/dashboard/vite.config.ts` deciding which one the subpath means. Resolving `src/<name>.ts`
  would seed the wrong files silently. The guard resolves the formula, keeps a dated bridge for the rest,
  and prints a name it cannot resolve instead of reddening a blocking lane over vocabulary drift.
- **Two-segment relative imports are invisible to both catalogues.** A dashboard component importing
  `../../../core/src/tasks/recommendation-validation` matches neither the catalogue's name vocabulary nor
  a single-segment alias regex, so the leaf it reaches sits outside every alias-derived list.
- **Scratch measurement scripts break lint.** A `.mjs` scratch file left in the repo root fails
  `pnpm lint` with `'process' is not defined` / `'console' is not defined` because the flat config gives
  those files no Node env. Keep throwaway scripts out of the lint root, and delete them before the
  lint lane.
- **The vm harness must prove it can fail.** A `node:vm` leg that evaluates a fixture in a
  `vm.createContext({})` is only evidence if a control case first demonstrates the missing binding
  really throws `ReferenceError`. `vm.runInContext` runs a Script, not a Module, so an `export` keyword
  in the fixture source raises `SyntaxError` before anything else; strip the keyword or transpile to
  CommonJS. Never mutate or shadow the live worker's `process` to simulate a browser.

## How to reproduce the guard's own red

```
pnpm --filter @fusion/core exec vitest run src/__tests__/core-types-browser-leaf.test.ts \
  --silent=passed-only --reporter=dot
```

To see the blocking case redden on a real tree, hoist one guarded read to module scope, run the file,
then `git checkout --` the file. The failure names the entry-to-module chain, e.g.
`types.ts -> types/merge/merge-policy.ts -> process/logger.ts [module-scope at process/logger.ts:50]`,
and the message carries the remediation shape above.

Related: `docs/testing.md` (the merge-gate lanes), the `FNXC:DashboardBrowserSafeCore` notes in
`packages/core/src/workflows/workflow-ir-resolver.ts`, `packages/core/src/process/logger.ts`,
`packages/core/src/process/log-severity-markers.ts`, and
`packages/core/src/__tests__/core-types-browser-leaf.test.ts`.
