---
title: "A soft-deprecated merge door claimed test coverage its suite never exercised — and a fix landed while its card sat in todo"
date: 2026-12-08
category: architecture-patterns
problem_type: test-gap
module: "@fusion/engine"
component: merger / aiMergeTask legacy merge body
severity: low
applies_when:
  - "Reasoning about whether a soft-deprecated export is reachable from production"
  - "Auditing a test-file header coverage claim against the cases it actually runs"
  - "Deciding whether a card's board lane describes the state of HEAD"
resolution_type: evidence-record
tags:
  - reachability
  - static-gate
  - deprecated-path
  - fence-test
---

# The unexercised coverage claim

RUFU-805's Surface Enumeration flagged a non-workspace-aware `acquireTaskWorktree` call inside the
legacy `aiMergeTask` body (`packages/engine/src/merger.ts`) and deliberately excluded it from its
scope. Follow-up RUFU-815 was filed to decide ownership. Three reusable lessons came out of the
census, none of which the code alone would have told you:

## 1. A header claim is not coverage

`packages/engine/src/__tests__/workspace-merger.test.ts` opened with a coverage claim that
`store.mergeTask / aiMergeTask` with a workspace task "still throw WorkspaceTaskMergeError". Only
the helper and the `runAiMerge` door were actually exercised — no test drove `aiMergeTask` itself.
Deleting the body's `assertNotWorkspaceTaskMerge` guard would have kept the whole suite green.
The fix was two door-level cases inside the same describe block: a leg-carrying card rejects with
`WorkspaceTaskMergeError` **and** an `acquireTaskWorktree` namespace spy records zero entries (the
defective line is unreachable, not merely guarded by prose), plus a single-repo control asserting
the rejection is *not* the workspace error — the fence stays keyed to legs, not to project config.
When you audit a deprecation fence, drive the door itself; helper-level and sibling-door tests do
not cover it.

## 2. A CI identifier ratchet is stronger reachability evidence than a grep — and says nothing about prose

`scripts/check-prerebase-inert.mjs` runs in `pretest`, `pretest:full`, and `test:gate:static`. Its
general-file rules run on a comment- AND string-masked projection (`scripts/lib/source-projection.mjs`
`maskSource`), so a *code* reference to the symbol outside the two exempt paths — import/export
binding, destructuring, member access, call, bare occurrence, or quoted computed access — fails the
build, while comments and strings are invisible to it. The exempt pair (`merger.ts` declaration,
`index.ts` re-export) is pinned to exactly one comment-free occurrence each. Consequences:

- A new production caller is **gate-refusing**, not merely absent. If a census ever finds one, the
  gate has already been weakened — say so in the verdict.
- The gate proves nothing about prose mentions, so verdict prose scattered across files can drift
  from the gate's contract. Keep the durable verdict in one place (here: an FNXC block in
  `merger.ts`, where the count strips comments before matching).
- Describe the gate by what its code does (masked projection, closed identifier/specifier sets,
  `checkDocs()` limited to `settings-reference.md` + `architecture.md`), never as "any file
  mentioning the symbol fails".

A read-only runtime census corroborates but never decides: the live store showed 10,462 `merge:*`
audit rows and zero legacy-only events (`merge:auto-prerebase:*`, `merge:layer3:foreign-file-skipped`)
— absence is evidence of nothing on its own; the structural gate is the proof.

## 3. A fix can be on HEAD while its card still sits in todo

RUFU-805's heartbeat-side workspace arm is on HEAD (stamped `FNXC:Worktree 2026-10-29-11:28`, with
its own dedicated test) while the RUFU-805 card's column still reads `todo`. A card's lane says
where its automation stands, never what the code contains. Every durable statement about a
neighbouring seam was therefore measured from the checked-out tree in the same run, and the
verdict record names the measurement, not the lane.

## Residual limitation worth recording, not re-architecting

`assertNotWorkspaceTaskMerge` keys on `task.workspaceWorktrees` legs, not on the project's workspace
config. A leg-less card in a workspace project passes the fence — reaching the defective line from
that state still requires a caller of the dead body, which the gate refuses to create. The
limitation is recorded in the FNXC block at the call site so that anyone re-enabling the body knows
the fence has a named hole before they widen it.