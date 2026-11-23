---
category: workflow-learnings
module: packages/engine/src/agents/agent-heartbeat-prompts.ts
tags: [heartbeat, prompt-budget, instruction-surfaces, memory, ratchets, snapshots, false-green]
problem_type: measurement-hazard
applies_when: told an agent prompt mandates something, or told a snapshot guards prompt text
---

# Heartbeat instruction mandates are not in the engine prompt, and a snapshot cannot guard prompt text

Recorded 2026-11-23 on RUFU-705, for two measured lessons that both cost more than they should have.

## The incident shape

A heartbeat pulse that carried nothing but a timer — no new inbox message — spent several tool calls on
`ls`/`read`/`grep` sweeps over the project's gitignored task-state folder before its first decision. The
prompt floor grew from roughly 14.6k to 66,056 tokens across repeated pulses, and the run finally died on
model-fallback exhaustion (`all 6 attempts failed … 1 validation: (Line does not match)`) with zero of those
calls having landed anything useful. The cause was not the model. It was background: an instruction mandate
re-injected on every pulse, paid for out of the context window, for reads that could not have returned
anything.

They could not have returned anything for three independent reasons, and it is worth stating all three
because each one alone is a sufficient argument:

- **The folder does not exist where the pulse runs.** `.fusion` is gitignored, so an isolated task or
  heartbeat worktree has no task directory at all. The read is not slow, it is empty.
- **The board is PostgreSQL.** `TaskStore` is the authority for columns and status; the on-disk
  `.fusion/tasks/<id>/task.json` is a mirror, present only in the primary checkout.
- **The mirror is half-true even when present.** It omits keys for default-valued fields, so a "field is
  null" predicate evaluated over mirrors measures KEY ABSENCE, not task state (RUFU-318 measured this).

## Lesson 1: measure which surface carries an instruction before editing any prompt

The report said "heartbeat prompts tell the agent to read `.fusion/tasks/<id>`". Three greps disprove the
code half of that claim in under a minute, and the file paths cited in the original report did not even
exist (`heartbeat-prompt.ts` and `heartbeat-executor.ts` are not in the tree; the real module is
`packages/engine/src/agents/agent-heartbeat-prompts.ts` and run assembly lives in
`packages/engine/src/agent-heartbeat.ts`).

A heartbeat pulse assembles its instructions from **five** surfaces, and only one of them is code:

1. Code-owned prompt text — the system prompts, `HEARTBEAT_CRITICAL_RULES`, and the six procedure constants.
2. The per-agent procedure markdown file (`heartbeatProcedurePath`), which **fully replaces** the built-in
   procedure when set.
3. The agent's inline `instructionsText` and its `instructionsPath` markdown.
4. Durable long-term agent memory, inlined **in full** by `formatMemorySection()` on every pulse. Engine
   lanes pass no `memoryCapChars`, so the clamp is `MAX_MEMORY_LENGTH = 50_000` chars — a measured ~46 KB
   reload per tick.
5. Project memory guidance.

The mandate was in surface **4**, not surface 1. That has two consequences worth internalising:

- **You cannot fix it with a commit.** The remediation is agent data (PostgreSQL instruction rows and
  gitignored memory files), reachable only through the agent and memory tools. A card whose deliverable is
  "fix the prompt" can legitimately end with zero code changes.
- **Append-only memory drifts, so the code half is a ratchet, not the fix.** The durable code-owned answer
  is `HEARTBEAT_BOARD_STATE_RULE`, carried by `HEARTBEAT_CRITICAL_RULES` — which is injected even when an
  agent's own `HEARTBEAT.md` replaces the procedure — plus
  `packages/engine/src/__tests__/heartbeat-task-dir-instruction.test.ts` so the platform cannot re-learn the
  habit into its own text.

Because engine lanes inline memory uncapped, a single memory rule is a per-tick prompt-budget cost, not a
one-time note. Treat long-term memory as prompt surface, not as documentation.

One honesty note that changed what shipped: before deleting a disk-read workaround, prove the tool seam
covers it. `fn_task_show`'s **text** projection renders `column` and `status` but not `userPaused`,
`pausedReason`, `error`, or `assignedAgentId`, even though all four are declared on the `Task` model, and an
agent turn is fed `content` rather than the `details.task` the pi result carries. Parity was therefore NOT
proven, so no rule was deleted on a claim this card could not verify; the residual gap is filed separately.
What does settle the mandate is the independent fact above — the mirror was never a working substitute in a
worktree in the first place.

## Lesson 2: a snapshot is not a durable carrier for a prompt-text invariant

The card arrived with a reviewer-verified delivery constraint: "no `.snap` baseline is tracked in this
repository, so the snapshot can be neither a deliverable nor evidence". The reasoning behind it was sound and
the fact was wrong. Re-measure both halves before trusting either.

What is true:

- `.gitignore:32` carries `*.snap` (from the desktop-packaging block) with **no negation anywhere**, so an
  untracked snapshot is ignored.
- `git check-ignore --no-index` still reports the tracked path, and `filterStagedGitignoredPaths` in
  `packages/engine/src/merger.ts` unstages every path that check reports on the squash and squash-restore
  finalize paths. A modification to a tracked snapshot can therefore be pulled out of the merge commit.
- A bare `toMatchSnapshot()` with no committed baseline **writes its own baseline and passes**. In a fresh
  checkout that guard is vacuous by construction.

What is also true, and is what the constraint missed: `git ls-files` returns
`packages/engine/src/__tests__/__snapshots__/agent-heartbeat-procedures.test.ts.snap` — a tracked blob at
`main`, committed before the ignore rule bit, because **gitignore never untracks a file once it exists**.
The file's history runs through RUFU-348 and FN-9480.

So the correct action was *both*, not either:

- The invariant is carried **entirely** by explicit assertions in the new test file. Proof it is not
  decorative: reverting the procedure text in the worktree turns 32 assertions red across all 15 enumerated
  surfaces; restoring turns them green. A guard that cannot fail proves nothing, so this check is worth the
  two minutes it costs.
- The tracked baseline still ships **updated**, by ordinary modification of an already-tracked path (no
  `-f`, nothing force-added). Measured directly: main's snapshot plus the reworded procedure text is 6 failed
  tests. Reword procedure text and leave that file alone and you put a red suite on `main`, which is the
  standing "a behavior change owns every test that asserts the old behavior" rule, not a flake to appease.

The general rule to take from this: **when you guard prompt or template text, assert it with literals in a
tracked file.** If a snapshot happens to be tracked and covers the same text, update it in the same commit —
and know that the ignore rule plus the merger's gitignored-path filter make it the weakest link, so it must
never be the thing your invariant rests on. Confirm a ratchet's non-vacuity by breaking the premise once, in
your own worktree, and reading which assertions fire.

## Surfaces that must survive this kind of cleanup

Removing task-directory reads from the heartbeat lane must not touch guidance that reads them on purpose, for
a *different* task ID. These are asserted as a keep-list in the ratchet test:

- the executor attachment and sibling-task-spec exceptions (`packages/engine/src/executor/execution-prompt.ts`,
  `packages/engine/src/executor/system-prompt.ts`, and two copies in `packages/core/src/agents/agent-prompts.ts`);
- the planner forensic / reconciliation guidance under `## Task Artifact Location for Forensic /
  Reconciliation Tasks`, which targets `{TARGET_ID}` — another card by construction;
- the spec-hygiene rule banning dangling task-directory references in specs.

Write the keep-list as per-literal presence assertions, never occurrence counts: several of those files
deliberately carry two copies of the same exception, and a count assertion will fail for reasons that have
nothing to do with the invariant.

## Also learned the cheap way

A census grep for a multi-word prompt phrase is a **false negative** when the source wraps that phrase across
a line break. `grep -rn "re-read its current description"` returned nothing here even before the change,
because the constant splits it as `re-read its current\n   description`. Assert the phrase with a whitespace
tolerant regular expression (`/re-?read its current\s+description/`) or the census silently passes on a
phrase that is present.
