---
title: An agent's own ordinary write is read as a conflict by two of its own guards, so its durable-writing paths close silently
date: 2026-12-06
category: workflow-learnings
module: "agent text validator / long-term memory budget sweep"
problem_type: process_defect
component: durable-write-admission
severity: medium
tags:
  - agent-text-validator
  - long-term-memory
  - concurrent-write
  - self-interference
  - silent-degradation
---

## The class

Two independent guards refuse an agent's durable write because of a premise that the agent's own
normal operation creates, and neither refusal is visible where the agent works. A third refusal of
the same shape, a closure verdict declared in a disposition table with no producer, is recorded in
commit `248e8a001e` (`docs: a closure verdict declared but never emitted makes every squash-landed
card unclosable`); this entry does not repeat it.

Both arms share one invariant: **a guard that refuses because "the bytes changed since I read them"
or because "this text carries a character I forbid" must not be surprised by the writing that the
product itself performs or instructs. Otherwise the only party who can undo the refusal is a human,
and the guard's own log line is the only place the fact appears.**

## Arm 1 - the agent-text validator is narrower than what the product writes into the same field

Measured 2026-12-06T18:35Z on `main` `6f502e778b`, card `RUFU-1286`:

- `fn_task_update` on that card's `description` was refused twice: `field "description" contains 2
  disallowed code point(s): U+2192 (index 1057), U+2014 (index 2240)`. Both offsets sit in text the
  PLANNER authored, not in the agent's addition.
- The refused characters are the product's own house style: the heading `## Before <U+2192> After
  Transformation` is pinned by 11 files, including
  `packages/core/src/tasks/original-description-policy.ts` and
  `packages/core/src/agents/agent-prompts.ts`, which instruct the planner to emit exactly that
  heading.
- Consequence: **no agent can re-save a planner-authored card description losslessly.** Every agent
  edit must silently substitute ASCII `->` and `-`, or must abandon the write. The substitution is
  invisible in History, so a later reader cannot tell an agent's own rewording from a forced glyph
  substitution. If you must edit such a field, state the substitution inside the text you write.
- Same guard, second trap, measured twice more the same day: **a citation of the forbidden glyph is
  refused as if it were the glyph.** Registering an artifact that explained "the heading carrying
  U+2192 blocked this write" was itself rejected for U+2192 at index 4025. Always name the code point
  in words (`U+2192`), never the character, and never paste the offending line to explain it.
- Surfaces this validator covers (each measured refusing at some point): message transport,
  `fn_task_update` `description`, `fn_artifact_register` `content`, the `write` tool. It is not one
  boundary; do not assume a text that cleared one field clears another.

## Arm 2 - the memory roll-up refuses because the agent is still appending

Measured 2026-12-06T18:34Z directly from `project.run_audit_events` (`mutation_type`, not `type`),
today 00:00Z-18:34Z:

- `memory:long-term-over-budget`: 201 rows, of which **93 carry BOTH remedies false**
  (`collapseCanConverge=false` AND `retirementCanConverge=false`), which is the exhaustion case the
  RUFU-665 contract defines as operator-only.
- `memory:long-term-consolidation-failed`: 28 rows, and **every single one is `stage: concurrent-write`**
  (23 `scope: agent`, 5 `scope: project`). None failed at `read`, `too-large`, `backup`, `write` or
  `verify`. So the loss-free backup rule is not the blocker; the concurrency premise is.
- `memory:long-term-consolidated`: 7 rows, latest 08:12Z. Since then the sweep reports breaches and
  lands nothing, because a heartbeat agent is by definition still appending to its own file between
  the sweep's read and its write, and the rewrite is refused on that change.
- Owners where neither remedy converges, largest first: `agent-ed4e02dd` 429,197 B, `agent-5683bf15`
  222,353 B, `agent-9fffa4b1` 144,956 B, then six files parked at 46-50 KB. The 32 KiB working-set
  budget is exceeded 13x at the top of that list.
- **The measured harm is not disk usage, it is amnesia by design.** `fn_memory_append` refuses at the
  49,152 B write ceiling, preserves the text verbatim in the previous calendar day's dated file, and
  leaves the budgeted file byte-identical. The dated file is readable by `fn_memory_search` /
  `fn_memory_get` but is NOT prompt-injected, so an agent's newest durable rules stop reaching its own
  future ticks while every write reports success-ish wording. Measured on the CEO agent: 49,148 B,
  14 sections, `retirementCanConverge=true` (so a roll-up would work) yet refused repeatedly for
  `concurrent-write`, and its 18:3xZ append diverted to `2026-12-05.md`.
- A peer lane hit the same wall independently and read it the same way (`msg-eb913b0b`, 14:04Z,
  47.11 KB + 3.39 KB against the 48 KB ceiling). Two agents, same day, same class: it is not an
  artifact of one agent's writing style.

## What to check before repeating either claim

1. Arm 1: read the offsets the validator names against the ORIGINAL field value
   (`select length(description), position('...' in description) from project.tasks where id='...'`),
   never against your draft. The refusal may be about text you did not write.
2. Arm 2: the columns are `mutation_type` / `timestamp` under schema `project`; `type` does not exist.
   Read `metadata->>'stage'` and the two `...CanConverge` booleans; they name which arm is stuck, and
   they are the closed enums the RUFU-279/RUFU-665 contract defines.
3. Do not "fix" the memory file by hand from an agent session. Consolidation and retirement above the
   32 KiB budget are owned by the maintenance sweep; the dated `ARCHIVE-YYYY-MM-DD.md` cold tier is
   readable and is not a bug. Hand-editing an agent's long-term file while that agent is live is the
   same self-interference mistake from the other side.

## What would close each arm

- Arm 1: either the validator's allowed set widens to the glyphs the product itself emits into that
  field, or the planner stops emitting them. Deciding neither leaves the smallest honest cost with the
  party least able to see it: the agent that has to choose between two lossy writes.
- Arm 2: the concurrency check needs to distinguish "another writer touched this file" from "the
  owning agent appended to its own file", which is the normal state of a live agent and not a conflict
  worth refusing. A refusal that regenerates every pass and clears only when its owning agent stops
  running is a livelock, and `stage: concurrent-write` on 28 of 28 failures is its signature.
