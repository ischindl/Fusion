---
category: test-failures
module: "@fusion/engine"
date: 2026-11-23
problem_type: defect
component: test-fixtures
severity: medium
applies_when:
  - "An engine test file is red on `main` and no gate ever reported it"
  - "A hand-rolled deps bag is handed to the free `executeWorkflowStep` or `runImplementation`"
  - "Every case in a file fails on `Test timed out in 30000ms` with no assertion diff"
  - "`TypeError: deps.<member> is not a function` from a workflow-step or merge test"
  - "A fixture's `vi.mock` list looks complete but production gained a new awaited import"
  - "`tsc` and lint are both green on a change that is obviously missing an object member"
tags:
  - test-fixtures
  - deps-bag
  - execute-workflow-step
  - anyfn-type-hole
  - lint-global-ignore
  - gate-allow-list
  - false-green
  - vitest
  - fixture-drift
---

# The executor deps bag that never grew the parts seam: a red no gate can see

`RUFU-934` closed the last instance of a fixture defect that three separate cards had to chase across
four engine test files. The class is not interesting because of the missing member. It is interesting
because **three independent detection layers each had a structural hole through exactly this defect**, so
it sat red on `main` for two months while lint, `tsc`, and the merge gate all stayed green.

## The symptom

`executeWorkflowStep`'s `runOnce` opens with an unguarded await of the parts-form instruction seam:

```ts
// packages/engine/src/executor/execute-workflow-step.ts:1105
const stepInstructionParts = await deps.resolveInstructionPartsForRole("executor", settings);
```

It is the first statement after the abort check, before any session exists. A hand-rolled
`ExecuteWorkflowStepDeps` literal that carries only the pre-RUFU-267 collapsed seam therefore dies there:

```
TypeError: deps.resolveInstructionPartsForRole is not a function
```

**The TypeError is not the only shape this defect takes, and the rarer shape is the more expensive one.**
Two measured surfaces:

| File shape | Surfaced as | Why |
|---|---|---|
| Case reaches `runOnce` and awaits the step result | the `TypeError` above | the throw propagates to the awaiting assertion |
| Case blocks on a harness gate for a session that is never created | `Error: Test timed out in 30000ms.` | the throw is absorbed by the graph's error handling around the injected callback, and vitest's own test timeout is the first thing that speaks |

`workflow-step-timeout-retry.test.ts` was the second shape: all 13 of its cases reported a 30 s timeout,
390 s of wall clock, and the string `resolveInstructionPartsForRole is not a function` appeared **zero**
times in the reporter output. The tell is the shape of the failure, not its text: **every case in a file
failing identically at ~30.0 s with no assertion diff means something threw before the harness reached its
first `await`, not that the code under test is slow.** A single-case re-run (`-t "<case name>"`) that
reproduces the same timeout alone rules out an inter-case leak.

## Why it hid: three blind spots, each independently fatal

1. **`tsc` cannot see it.** The member is declared `resolveInstructionPartsForRole: AnyFn;` in
   `ExecuteWorkflowStepDeps` (`execute-workflow-step.ts:245`). An `AnyFn` member is satisfied by absence
   from an object literal that is cast `as never` / `as any` on the way in, which is how every one of these
   harnesses passes its bag. The in-source note at `execute-workflow-step.ts:1125` documents the same type
   hole from the other direction (a `.trim()` on `string | undefined` that typechecks for the same reason).
2. **Lint cannot see it.** `eslint.config.mjs:295-299` globally ignores `packages/!(dashboard)/**/*.test.ts`
   and `packages/!(dashboard)/**/__tests__/**`. So no rule runs on these files at all. The one that matters
   most here is `no-dupe-keys`: a duplicated key inside one of these literals also compiles and builds
   clean, and **last-write-wins silently changes which value the production await reads.** After editing a
   bag, count the key's occurrences per literal by hand (`grep -c 'resolveInstructionPartsForRole:'`), do
   not trust the build to tell you.
3. **The merge gate cannot fail on it.** `pnpm test:gate` runs the explicit `engine-core` `include`
   allow-list (`packages/engine/vitest.config.ts:235-368`). `workflow-step-timeout-retry.test.ts` appears
   in it **zero times** (`grep -c` returns `0`). The file does run in `engine-default`
   (`include: ["src/**/*.test.ts"]`), which is non-blocking. CI blocks on Lint, Typecheck, Build, and Gate
   only, so an `engine-default`-only red is information, not a stopper, and nobody is told.

Consequence: a red in an `engine-default`-only file is discovered only by someone who happens to run it
file-scoped. Treat "I ran the gate and it is green" as no evidence at all about these files.

## The fix: production's own neutral value, with two byte-preservation proofs

Add the one missing declared member, matching the literal's own idiom:

```ts
resolveInstructionPartsForRole: vi.fn(async () => ({ configTime: "", memorySection: "", performanceFeedback: "" })),
```

Three empty parts is not an invention; it is what production itself returns for a role with no configured
agent:

```ts
// packages/engine/src/executor/resolve-instructions-for-role.ts:33-34
const empty: AgentInstructionParts = { configTime: "", memorySection: "", performanceFeedback: "" };
if (!deps.agentStore) return empty;
```

These fixtures model exactly that state (`options.agentStore = { getAgent: vi.fn(async () => null) }` or
no `agentStore` at all), so the neutral value is the faithful one. Two proofs that it changes no prompt
byte the fixture was already asserting:

1. The value **is** production's no-agent return, quoted above, not a fabricated stub shape.
2. The collapsed form the bag already returned is *defined* as the join of the parts
   (`resolve-instructions-for-role.ts:62-64`: non-empty parts joined with `\n\n`). Three empty parts
   collapse to `""`, which is the value `resolveInstructionsForRole: vi.fn(async () => "")` already
   returned. The swap is byte-neutral by construction, so no fixture's prompt identity can drift.

That second proof is why the change is safe in a suite whose subject is prompt or prompt-cache behaviour,
and it is the check to redo before reusing this recipe anywhere else.

## Keep the collapsed seam

Do not "modernise" the bag by replacing `resolveInstructionsForRole` with the parts form. The collapsed
form is still live production API: `create-spawn-agent-tool.ts:259` awaits
`deps.resolveInstructionsForRole("executor", settings)` for spawned children, and the custom-node steps
read it too. A bag that drops it trades a fixed red for a new one. The rule is **add the missing declared
member, keep the one that still has a consumer**.

## When the hang clears, look at what is standing underneath

The residual file's 13 timeouts cleared to **5 fast failures** after the single added key, not to green.
Those 5 were a *second*, unrelated fixture gap that the hang had been hiding:

```
Review approval refused: could not verify the source checkout is clean at /tmp/.../singular-worktree.
Restore access to the task checkout and rerun review; approval must cover committed content.   (review-checkout-not-committed)
```

`probeReviewCheckout` (`packages/engine/src/worktree/review-checkout-clean.ts`) shells
`git status --porcelain` at the step's worktree and `executeWorkflowStep` refuses any non-`clean` verdict
as a fail-closed `REVISE` (`execute-workflow-step.ts:710`). This harness builds a plain temp dir, never a
repository, so the probe answers `unavailable` and production's refusal is **correct**. The suite's subject
is the timeout-and-retry lifecycle, not checkout cleanliness, and no case asserts the refusal path, so the
probe is pinned to `clean` in the idiom `review-input-proof-fail-closed.test.ts:43` already establishes for
the same module.

The transferable point: this file already mocks seven sibling modules, including the two nearest members
of that same review-proof family (`resolveContentReviewInputProof`, `readHeadSha`). Production gained an
awaited module and nobody added the eighth mock, because **nothing in the toolchain tells you a hand-rolled
harness has an un-stubbed new dependency.** When you repair one awaited seam and cases still fail, expect
a second un-stubbed module rather than concluding your repair was wrong, and fix it by pinning the same way
the file already pins its neighbours, never by touching an assertion.

The forbidden resolutions, all of which make this class worse: quarantine, `.skip`, a vitest `exclude`, a
raised `testTimeout` (the 30 s timeouts here were the symptom, and widening them buys silence), and any
weakened or deleted assertion.

## Repair history: three cards, one class, four files

| Card | File repaired | Landed |
|---|---|---|
| RUFU-267 | introduced the unguarded parts await (`12ab8913f7`) and updated no test bag | - |
| RUFU-522 | `run-audit-sink-health-review-recapture.test.ts` | `45a9e62869` |
| RUFU-521 | `review-inline-fix-fingerprint-recapture.real-git.test.ts` (two bags) and `review-input-proof-fail-closed.test.ts` | `a4e4eb1919` |
| RUFU-934 | `workflow-step-timeout-retry.test.ts`, two months after the seam landed | this card |

RUFU-522 found its file while verifying its own merge and wrote the intake for the siblings. RUFU-521
repaired two more. RUFU-934 found the last one. **Each card fixed only what its own measurement happened to
touch, which is what a repair-only loop does:** the population is defined by a grep (`-r
"resolveInstructionPartsForRole" packages/engine/src/__tests__`), not by a test that can fail, so progress
is invisible and the census has to be re-run on the current tree every time rather than inherited from the
last card's numbers. Re-running the census is also what revealed that a card's own intake text can go stale
while it sits open: RUFU-934's intake said "three files still lack it", and by the time the card was
planned two of the three had already been repaired upstream, making the real residual exactly one bag.

## Census and diagnostic recipe

```bash
# 1. Which files declare the parts seam, and which only the collapsed one?
grep -rn "resolveInstructionPartsForRole" packages/engine/src/__tests__
grep -rln '"../executor/execute-workflow-step.js"' packages/engine/src/__tests__

# 2. Is the file in the blocking gate at all? 0 means the gate can never fail on it.
grep -c "<file-basename>" packages/engine/vitest.config.ts

# 3. Has the seam ever existed in this file, or only in production?
git log -S resolveInstructionPartsForRole -- packages/engine/src/__tests__/<file>.test.ts

# 4. Measure file-scoped BEFORE editing, and record the tally.
pnpm --filter @fusion/engine exec vitest run src/__tests__/<file>.test.ts --silent=passed-only --reporter=dot
```

A file that reaches the lane through a **real `TaskExecutor` instance**
(`(executor as any).executeWorkflowStep(...)`) is not a target: it inherits the member from the class
facade in `executor/task-executor-session-facades.ts` via `deps-bags.ts`. A file whose
`executeWorkflowStep` is a bare `vi.fn` callback is not a target either: there is no deps literal to
repair. Only a hand-rolled bag literal handed to the free function is.

## Follow-up: the mechanical guard, and who owns it

This card is deliberately repair-only. The guard that would make the class unmergeable belongs elsewhere,
and naming it here is the hand-off so the board does not author a third overlapping check:

- **RUFU-1081** is the likely host: a static guard over `packages/engine/src/__tests__/**`, deciding between
  Option A (a targeted ESLint override that lifts the global test ignore for a rule set) and Option B (a
  called-vs-offered inventory: every deps member production awaits vs every member a literal offers). Its
  own intake already measures the two blind spots recorded above. **Widening it to `ExecuteWorkflowStepDeps`
  literals is the natural extension of this class and should be proposed there, not folded into a repair
  card.**
- **RUFU-919** owns the sibling surface: hand-rolled STORE literals handed to `runAiMerge` / `aiMergeTask` /
  `SelfHealingManager`. Different object, different entry point, same failure mechanism. A guard for one is
  not a guard for the other, and neither is a substitute for the other's admission evidence.

## Related

- `docs/solutions/test-failures/store-fake-defects-that-masquerade-as-production-bugs.md` — the store-fake
  analogue, including the "fake is missing a method so a branch silently does not run" shape.
- `docs/solutions/test-failures/optional-flags-seam-hides-unconverted-column-guards.md` — the mirror image:
  a complete fake whose omitted optional argument keeps the suite green through a broken conversion.
- `docs/solutions/logic-errors/prompt-composition-assumes-operator-language-directive.md` — documents the
  same `AnyFn` type hole from the production side (a prompt section that typechecks while being `undefined`).
- `docs/testing.md` — merge-gate admission and why an `engine-default`-only red is invisible to CI.
- `packages/engine/src/executor/resolve-instructions-for-role.ts` — the single production source of both
  instruction forms, and the neutral value this recipe copies.
