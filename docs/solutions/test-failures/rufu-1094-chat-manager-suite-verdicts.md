---
category: test-failures
module: "@fusion/dashboard"
date: 2026-11-27
component: "chat-manager-stream-fidelity.test.ts, resolve-chat-manager-plugin-runner.test.ts"
severity: medium
problem_type: defect
applies_when:
  - "A red suite is recorded as deliberately left alone, so it has a reason but no owner"
  - "A pure-function test fails at collection naming a workspace plugin package that has no dist"
  - "A byte-fidelity case goes red months after the change that legitimately altered its shape"
  - "A verdict must say whether the tree was bootstrapped, or it is not re-derivable"
tags:
  - RUFU-1094
  - RUFU-732
  - RUFU-618
  - RUFU-991
  - RUFU-234
  - RUFU-233
  - FN-431
  - stale-fixture
  - block-separator
  - workspace-bootstrap
  - test-maintenance
---

# The two name-adjacent chat-manager suites: one stale assertion, one cold-worktree bootstrap artifact

RUFU-732 closed four base-red suites and, in the same document, recorded two more red dashboard suites with
similar names under "Related findings left alone deliberately". Deliberate non-touch is legitimate inside a
card, but a bullet is not an owner, so those two failures crossed a merge with no standing-rule verdict - which
is the exact promise RUFU-732's own subject made. This card takes ownership of those two failures and nothing
else, classifies each under the standing rules in `AGENTS.md`, and records the measurement each verdict rests
on. Every claim below is a command that was run, with the tree SHA it ran at and the workspace bootstrap state
it ran in; a verdict without both is not evidence and none is offered.

The two verdicts are different classes, and neither is the class the intake guessed.

## Verdict table

Both baselines were taken at `7ecdf7b3c6868a67924caa070628ef222a077467` (`main` tip; the task branch sat 0
ahead / 0 behind with a clean tree), from `packages/dashboard/`, in the **unbootstrapped** state proven by a
filesystem probe: `ls plugins/fusion-plugin-antigravity-runtime/dist/index.js` answered "No such file or
directory". A gitignore-respecting search cannot answer that question - it reports nothing either way.

| Reported suite | Measured baseline (unbootstrapped, `7ecdf7b3c6`) | After `node scripts/ensure-test-artifacts.mjs` | Verdict | Change that landed | Re-derive it |
| --- | --- | --- | --- | --- | --- |
| `packages/dashboard/src/__tests__/chat-manager-stream-fidelity.test.ts` | 1 failed, 5 passed; `AssertionError: expected 'LongerFirst\n\nnotes/origin/using-39' to be 'LongerFirstnotes/origin/using-39'` at `:178` | still 1 failed, 5 passed - same assertion, same strings | **Stale test** (a behavior change owns the assertion; the contract itself is alive) | One expected string updated to the truth FN-431 produced, with the owning change named in an `FNXC:` comment. No product file changed. | `./node_modules/.bin/vitest run src/__tests__/chat-manager-stream-fidelity.test.ts --silent=passed-only` from `packages/dashboard/` |
| `packages/dashboard/src/__tests__/resolve-chat-manager-plugin-runner.test.ts` | collection failure: `Failed to resolve entry for package "@fusion-plugin-examples/antigravity-runtime"` reported at `packages/dashboard/src/runtime-provider-probes.ts:37:7`; `Test Files 1 failed`, `Tests no tests` | 3 passed, 3 - green | **Did not reproduce on `main`** - cold-worktree bootstrap artifact, owned elsewhere | Nothing. No fix, no quarantine, no `.skip`. | `node scripts/ensure-test-artifacts.mjs && cd packages/dashboard && ./node_modules/.bin/vitest run src/__tests__/resolve-chat-manager-plugin-runner.test.ts --silent=passed-only` |

No reported path in either measurement contained `.fusion/`, so neither run executed another card's worktree
copy and neither measurement is void under RUFU-618.

## Item 1: the glued pair the seam no longer produces

The failing case is `persists the intact reply byte-for-byte for the operator's leading-loss shape
(no-state runtime)`. Its fixture streams one assistant turn in which the *same* `partial` object is reused at
the *same* `contentIndex: 0`, with the block text mutated between the two `text_start` events - the
replacement shape, i.e. the next message's block arriving at a stale index. The case asserted that the
persisted chat row carried the two spans with nothing between them.

**The contract this suite witnesses is alive, which is what ruled out a deletion verdict.** The byte-fidelity
invariant is stated in `packages/engine/src/execution/assistant-text-capture.ts` (the `RUFU-234 byte-fidelity
invariant` block, and the branch table that separates a REVISION from a REPLACEMENT), and the Verification list
of `docs/solutions/logic-errors/stream-capture-trusted-delta-against-stale-block-snapshot.md` still names this
exact file as the persisted-row witness, alongside `assistant-text-capture-fidelity.test.ts`,
`chat-stream-buffer-fidelity.test.ts`, and the executor and heartbeat fidelity suites. Deleting the file would
have destroyed the only end-to-end proof of that lane, on the strength of an intake guess.

**The shape difference has a named owner.** When the case was written (2026-09-13) the boundary predicate in
the seam compared the block object's identity:

```
if (sawText && (partial !== lastTextPartial || index !== lastTextIndex)) sinks.onTextBlockBoundary?.();
```

Read that against the fixture: one reused object, one index, so the predicate never fired and the two spans
were glued. `git show 0ec8f63ce4^1:packages/engine/src/execution/assistant-text-capture.ts` still shows that
line. FN-431 (`250911cc78`, "fix duplicated assistant stream prefix by tracking per-block raw cursors", which
reached `main` through the merge `0ec8f63ce4`, PR #3620, on 2026-09-16) deleted the identity test on purpose - a
copied-snapshot provider changes block identity on every delta, and the identity test re-handed the
already-delivered prefix each event - and moved the decision to content. RUFU-233 (`2db92868d3`, 2026-11-04)
then sharpened it: `startAnnouncesReplacement()` makes a `${kind}_start` that finds a populated ledger at its
index deliver its text whole, and `handOff` signals a block boundary for it. `chat.ts`'s `onTextBlockBoundary`
sink is the only writer of block-separator whitespace, so the persisted row now carries `"\n\n"` between those
two blocks.

That is the correct output, not a loss: the two spans are different messages' blocks, and gluing them is the
signature this very suite names as the regression to prevent (`healthyin-review`). The stale expectation
encoded the pre-FN-431 glue; the fix records the new truth in the same assertion. The case's subject - neither
block may be sliced (`notes` -> `otes`) nor dropped - is asserted exactly as before, and
`expect(liveLane).toBe("LongerFirstnotes/origin/using-39")` still passes unchanged, because the raw capture lane
receives only what `onText` handed out while the separator belongs to the sink. Delivered state: **6 passed of
6** at the same command, in both bootstrap states.

**The updated assertion was falsified, not assumed.** With `|| restarted` removed from the seam's boundary
condition and the product file restored immediately afterward, the updated case goes red again (1 failed, 5
passed) while the rest of the suite stays green. An assertion that cannot fail is not a guard, and this one
still pins the behavior.

## Item 2: an unbuilt workspace package is not a red test

The collection error is real in a cold tree and disappears when the artifacts exist, and the mechanism is the
one `scripts/ensure-test-artifacts.mjs` documents for itself ("Dashboard runtime-provider probes import these at
module load. Build and content-hash both public exports before shards start so a cold checkout cannot fail
unrelated tests with an unresolved runtime-plugin entry"). The import chain, read rather than assumed:

1. `resolve-chat-manager-plugin-runner.test.ts:2` imports `../server.js`, because `resolveChatManagerPluginRunner`
   is exported from `packages/dashboard/src/server.ts:1318` and the case is a guard on that function's
   preference order.
2. `server.ts:41` imports `createApiRoutes` from `./routes.js`, and `routes.ts:95` + `:1443` mount
   `registerRuntimeProviderRoutes`.
3. `routes/register-runtime-provider-routes.ts:14` imports from `../runtime-provider-probes.js`.
4. `runtime-provider-probes.ts:28-38` imports from `@fusion-plugin-examples/antigravity-runtime`, whose nine
   required `dist/*` artifacts are listed at `scripts/ensure-test-artifacts.mjs:85-97`.

A guard on a pure function therefore collects only as far as the whole server route graph, and a cold tree with
no built plugin `dist` cannot resolve it. Nothing about the guard's own logic is implicated: after
`node scripts/ensure-test-artifacts.mjs` (exit 0, 272.2 s on this host) the same command reports **3 passed of
3**. Bootstrapping a cold tree is not a flake and not a defect in the suite, so quarantining it would have
retired a green test - and the 272 s against `PRE_GATE_STAGE_BUDGET_MS = 30_000` (`scripts/test-changed.mjs:24`)
is precisely the gap RUFU-991 exists to close.

**Owners, checked on the board and in `main`'s history rather than from memory:**

- **RUFU-991** - `test-artifact-preparation` shares the 30 s fast-stage budget, so a cold worktree cannot finish
  it. Still `Todo`, 0 of 6 steps, `PRE_GATE_STAGE_BUDGET_MS` unchanged on `main`, no commit naming it in
  `git log main`. This is the card that owns item 2's failure mode, and this card changed no bootstrap code.
- **RUFU-618** - Vitest collecting test copies from ignored scratch trees. Landed on `main` as `1dd483c480`, and
  its fix is visible: every package vitest config imports `withFusionTreeExcludes`. It matters here as the rule
  that makes a reported path containing `.fusion/` a void measurement, which is checked above and did not
  apply - both failures reproduced honestly at `main` tip.
- **RUFU-869 / RUFU-1000** - not relevant to either item, recorded only so the next author stops pairing them by
  name shape: RUFU-869 removed PG-dependent tests through a ratchet (a different class - no PostgreSQL seam is
  involved here) and RUFU-1000 is a different "ledger" test. Neither was touched.

## Which suite the parent report meant

RUFU-732's reviewer demanded that the ambiguity be settled rather than remembered: `chat-manager-relocation-unowned`
asked which of the two name-adjacent suites was item 3 of the original report. Answered from RUFU-732's own
verdict table: **neither**. Item 3 was the plain `chat-manager` suite, reported as
`packages/engine/src/__tests__/chat-manager.test.ts` - a path that does not exist, verified again here - while
the real file is `packages/dashboard/src/__tests__/chat-manager.test.ts`, measured at 159 passed there, verdict
"Did not reproduce". Item 1 here is `chat-manager-stream-fidelity.test.ts` and item 2 is
`resolve-chat-manager-plugin-runner.test.ts`; both are distinct files from item 3's suite.

Ten files match `chat-manager*.test.ts` in `packages/dashboard/src/__tests__/`:

`chat-manager.test.ts` (item 3's real suite) · `chat-manager-stream-fidelity.test.ts` (this card, item 1) ·
`resolve-chat-manager-plugin-runner.test.ts` (this card, item 2) · and eight others untouched by this card -
`chat-manager-auto-retry`, `chat-manager-budget-exhaustion`, `chat-manager-cli-send`,
`chat-manager-context-guard`, `chat-manager-ghost-join`, `chat-manager-rewind-session`,
`chat-manager-user-message-event`, `chat-manager-user-persisted`.

Two more suites are name-adjacent to item 1's contract without matching that prefix and must not be confused
with it: `chat-stream-buffer-fidelity.test.ts` (the live-overlay falsification record) and
`chat-stream-prefix.test.ts`.

## What deliberately did not land

- **No quarantine, in either direction.** Neither failure is load-dependent: item 1 failed deterministically in
  both bootstrap states, and item 2 is green on a bootstrapped tree. `scripts/lib/test-quarantine.json` and
  `quarantinedDashboardTests` in `packages/dashboard/vitest.config.ts` were both left untouched, so their
  lockstep stays exactly as measured: `pnpm check:quarantine-ledger --strict` reports `lockstep=0` before this
  card and after it, and names neither file.
- **No deletion, so no residue to sweep.** `scripts/test-timings.json:1954` keeps its row for
  `resolve-chat-manager-plugin-runner.test.ts` because the file still runs; nothing else referenced either
  suite's identifiers, describe blocks, or case names.
- **No appeasement.** No timeout widened, no retry added, no assertion loosened or `.skip`-ed, no
  product file edited to satisfy a fixture. The one changed expectation gained the two characters the product
  legitimately writes, and the falsification run above proves it still fails when that behavior is removed.
- **No bootstrap or collection-hygiene change**, which belong to RUFU-991 and RUFU-618 respectively.
- **No UI surface** is added, removed, or restyled: no CSS, component, route, or indicator is touched, so there
  is nothing to screenshot and no artifact to register.

## Pre-existing debt recorded, not absorbed

`pnpm check:quarantine-ledger --strict` exits 1 at `7ecdf7b3c6` with `total=3 expired=3 near=0 healthy=0
unknown=0 lockstep=0`: `AgentDetailView.core.test.tsx` and `TaskPlannerChatTab.virtualization.test.tsx` (67 days
past their deletion clock each) and `executor-prompt.test.ts` (39 days). None of the three is either suite here,
and this card neither inherits nor hides them - the counts are unchanged from the pre-work baseline. The
deletion ratchet says expired means deleted unless rescued with evidence, which is that ratchet's work, not a
verdict update's. No card on this board owns their discharge (the RUFU-796 that a re-plan of this card cited as
having done it is not an issued task id - `fn_task_show` returns "not found", and no commit names it on `main`),
so the discharge is left as an explicit follow-up recommendation rather than absorbed here.
