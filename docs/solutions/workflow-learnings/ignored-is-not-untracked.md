---
category: workflow-learnings
module: packages/engine/src/merger.ts
tags: [gitignore, check-ignore, merge-lane, squash-finalize, tracked-files, snapshots, silent-work-loss]
problem_type: guard-semantics
applies_when: a guard asks git whether a path is ignorable, or a tracked file seems to violate an ignore rule
---

# Ignored is not untracked: `git check-ignore --no-index` answers a different question than the merge guard asks

## The four states of a path

For any path in a repository, there are four distinct states, and tools conflate them constantly:

1. **Untracked, not ignored** - ordinary new file. `git add` works without `-f`.
2. **Untracked, ignored** - matches an ignore rule and has never been committed. `git add` refuses; `git add -f` is the deliberate override. This is the state the gitignore guard exists for: agents force-adding task artifacts under `.fusion/`.
3. **Tracked, ignored** - matches an ignore rule BUT was committed (historically via `-f`, or before the rule existed). Gitignore governs untracked paths only; it never untracks a committed file. The file stays tracked, modifications stage with plain `git add`, and `git ls-files` returns it.
4. **Tracked, not ignored** - the ordinary committed file.

## The conflation

`git check-ignore --no-index` answers: *does an ignore rule match this path shape?* That is a question about state 1-vs-2 shape matching, and for a state-3 path it answers "ignored" even though the path is committed. `filterStagedGitignoredPaths` in `packages/engine/src/merger.ts` used that answer to decide *is it safe to drop this staged path?* - a question about the index and the landing base. For a committed test baseline like `packages/engine/src/__tests__/__snapshots__/agent-heartbeat-procedures.test.ts.snap` (matched by the `*.snap` Desktop-packaging rule, `.gitignore` line 32), the two answers disagreed, and the guard ran `git reset HEAD -- <path>`, silently discarding a staged modification out of the squash commit. The merge still succeeded: the card delivered reworded prompt constants with a stale baseline, and six `toMatchSnapshot()` cases went red on main with no signal.

Measured reproduction (RUFU-1179 Step 1): a temp repo with `*.snap` ignored, `baseline.snap` committed (needs `git add -f` at FIRST add), then modified and staged with plain `git add`. Before the guard the index held `baseline.snap`; after it, the index was empty and the guard reported `unstaged: ["baseline.snap"]`.

Note the two check-ignore invocation forms behave differently on negated paths: WITHOUT `-v`, ignored paths are listed and a negated path is absent (exit 1); WITH `-v`, git prints the matching negation rule itself prefixed `!` and exits 0 - that is a decision line, not an ignored-path listing. Assert on the plain form when testing "not ignored".

## The fix has two halves, and only one is the mechanism

- **Scoped ignore negation** (`.gitignore`): `!packages/engine/src/__tests__/__snapshots__/*.snap` makes the real-tree path answer exit 1. Deliberately scoped: a global `!**/__snapshots__/*.snap` would make every freshly generated vitest snapshot an untracked-and-committable file - a new drift surface.
- **The general rule in the guard**: a staged path that exists in the landing base (`git diff --cached --name-only -z --diff-filter=MDT`; M, D, T all mean a blob exists at HEAD; A and U do not) is NEVER unstaged by the gitignore guard. Dropping a new ignored *addition* is the guard's purpose; dropping a *modification or deletion* of a committed file is silent work loss - including the junk-removal deletions RUFU-1159 and RUFU-1002 want to land. The guard fails closed: if the protection query throws, it falls back to unstaging, because a guard that cannot prove a path is tracked must not newly commit it.

The negation is defense in depth for one path; the guard rule is what makes the invariant general.

## Recipe: adding a NEW tracked file that sits under an ignored pattern

1. Add it once with `git add -f -- <path>` (the first add is untracked-and-ignored; git refuses plain `git add`).
2. Add a SCOPED negation line directly after the rule it negates (later rules win): `!<dir>/<pattern>` - never a global `**/` negation.
3. After that, plain `git add` works for modifications, and `git check-ignore --no-index` (plain form) answers exit 1 for the path.
4. Pin it: a read-only test asserting `check-ignore --no-index` exits 1 for the path and `git ls-files --error-unmatch` succeeds, so a future ignore edit cannot silently re-arm the defect.

## Anti-pattern

Before accepting "path X is gitignored, therefore X is untracked / not deliverable / safe to drop", run `git ls-files -- <path>`. Ignored-and-tracked is a real fourth state, and every guard that asks only the shape question will misclassify it.