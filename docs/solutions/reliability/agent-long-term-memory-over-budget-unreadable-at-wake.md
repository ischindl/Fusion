---
title: "An agent's long-term memory at 1288 % of budget made a learned rule unreadable at wake"
date: 2026-11-26
category: reliability
module: "@fusion/engine"
component: memory / long-term-memory-budget + clampMemoryKeepingNewest
problem_type: reliability
resolution_type: data_repair_case_record
severity: medium
applies_when:
  - "`fn_memory_append` reports a long-term `MEMORY.md` many times over `MEMORY_LONG_TERM_BYTE_BUDGET` and the wake header reports a large `omittedSections` count"
  - "A rule that is demonstrably written down keeps failing to prevent the error it names"
  - "Deciding whether a curation, a retention bound, or an author-side merge is the remedy for an over-budget memory file"
symptoms:
  - "The append tool answers `412.26 KB of 32 KB budget (1288 %, 302 entries)` at write time and nothing about the write fails."
  - "The wake header reports `Workspace memory: 49,782 of 416,098 characters kept; 260 of 301 older sections omitted` - 88 % of the agent's own durable lessons are absent from its own prompt."
  - "The same defect class the agent already recorded a rule against recurs (measured: a twelfth occurrence of a foreign-script letter spliced into a Slovak word)."
root_cause: long_term_memory_is_append_only_and_the_two_shipped_drains_are_loss_free_by_design_so_only_exact_duplicates_collapse_and_a_restated_corpus_never_shrinks_while_the_injection_clamp_keeps_only_a_newest_section_suffix
tags:
  - memory
  - long-term-memory
  - byte-budget
  - injection-clamp
  - cold-tier
  - curation
  - agent-ownership
  - regrowth
related_components:
  - packages/engine/src/memory/memory-budget.ts
  - packages/engine/src/memory/long-term-consolidation.ts
  - packages/engine/src/agents/agent-instructions.ts
  - packages/engine/src/__tests__/long-term-memory-curation.test.ts
  - RUFU-926
  - RUFU-512
  - RUFU-650
  - RUFU-665
  - RUFU-939
---

# An agent's long-term memory at 1288 % of budget made a learned rule unreadable at wake (RUFU-926)

This is a case record of one owner-side consolidation of `agent-bfca6568`'s private
`.fusion/agent-memory/agent-bfca6568/MEMORY.md`. It ships no product code. It is here because the
diagnosis that was available at intake - "maintenance never shortens the file, so the warning repeats
without repair" - was **half wrong**, and the half that was wrong is what made the card worth running.

## The symptom, in the product's own numbers

At the 2026-11-10 intake tick the append tool reported the file at **412.26 KB against a 32,768 B
budget (1288 %, 302 entries)**. The wake header of the same session reported
`Workspace memory: 49,782 of 416,098 characters kept; 260 of 301 older sections omitted (366,316 chars not in prompt)`.
The label matters: the per-agent long-term file is rendered as `workspaceMemory`
(`agent-instructions.ts`, notice label `Workspace memory`); `Inline agent memory:` is the agent's inline
`memory` **field**, a different source, and quoting its number proves nothing about this file.

The cost was not cosmetic. The agent had a written rule against splicing a foreign-script letter into a
Slovak word, and the same class of error then recurred for the twelfth time - because that rule sat inside
the 260 omitted sections. The lesson was not missing, it was **unrendered**.

## Why the loss-free maintenance pass cannot shorten this file - and why that is correct

`runLongTermMemoryMaintenance` (`packages/engine/src/memory/long-term-consolidation.ts`) is deterministic
and loss-free on purpose. It collapses **byte-identical** sections and it *counts* same-heading sections
with different bodies (`conflictsRetained`) without resolving them. Deciding which of two differently-worded
notes wins is an author's decision, not a sweep's. On this file the pass correctly measured
`exactDuplicateSections: 0`, `conflictsRetained: 0`: the corpus was not duplicates, it was **restatements** -
the same rule re-worded once per wake tick, which is precisely the shape a loss-free pass may never touch.

So "the maintenance pass will never fix this" is true, and it is also the wrong conclusion. The premise
missing at intake was that a seam *can* bring this shape under budget without discarding a byte: RUFU-512's
curation harness (`packages/engine/src/__tests__/long-term-memory-curation.test.ts`). `planMemoryCuration`
keeps newest-first sections until `MEMORY_LONG_TERM_BYTE_BUDGET` is spent; `curateMemory` writes everything
else **verbatim into past-dated daily files**, proves each moved section landed by hash, refuses the run-day
key (memory dreams replace the run-day file with a stub), refuses future keys and existing files, re-reads
under its own write and refuses on drift, and asserts the budget is met. Demotion, not deletion: the
destination is enumerated by `DAILY_MEMORY_RE` and served by `fn_memory_search` / `fn_memory_get`.

## What the card actually did, and what actually drained the bytes

1. The owner mirrored the file byte-exactly into a task document (46,113 B / 11 sections, sha256
   `5f50fc0f82be0b08e12895e8b13fb569d9bb710808f95ab0096ce05cda9ff672`), read it back, and only then wrote. The single corpus write the card made was one
   **survivor** section: ten tick sections' rules quoted verbatim under `[RUFU-xxx]` provenance tags
   (33 quotations, each proved an exact substring of both its source section and the retained render),
   placed at the newest position so the suffix-keeping clamp cannot bury it.
2. **The bulk drain was performed by the product, not by the card.** Between the mirror and the final
   measurement, the shipped RUFU-665 cold tier retired 9 sections (33,671 B) into
   `ARCHIVE-2026-11-23.md` (57,681 B, mtime `2026-11-23T06:52:58.420Z`). The 412 KB era had already been
   cold-tiered on 2026-11-20/21/22 (1,172,509 B, 161,942 B, 90,566 B), which is the only reason the
   412 KB -> 46 KB step looks mysterious.
3. **The gated `RUFU_512_APPLY=1` run was therefore executed zero times**, from source rather than from
   caution: `curateMemory` with `write: true` always reaches
   `writeFileSync(input.target.path, plan.keptContent)`, so against a file already at 32,250 B of 32,768 B
   it reclaims **0 bytes**, costs a full memory-tree backup through `createMemoryBackupManager`
   (sibling card RUFU-939 measured one such backup at 1,702,536,630 B / 1,842 entries), and leaves a
   `.bak-MEMORY-*-RUFU-512.md` byte-equal to the live file - which the harness's own note says destroys the
   evidence `newestLiveSnapshot()` reads. A curation that cannot move bytes is not a repair.

| | intake (2026-11-10) | pre-edit mirror (2026-11-23T05:55Z) | after merge + cold tier (2026-11-23T11:0xZ) |
| --- | --- | --- | --- |
| bytes | 412.26 KB | 46,113 B (141 %) | **32,250 B (98 %, under budget)** |
| `## ` sections | 302 | 11 | **7** |
| clamp chars of 50,000 | 416,098 (kept 49,782) | not clamped | **31,175, whole trimmed file kept** |
| sections omitted at wake | 260 of 301 | 0 | **0** |

Conservation was proved in the four bands `buildSurvivalLedger` names, each reported under its own name:
byte-identical 2 (8,592 B), separator-only 9 (33,671 B - body identical, differing only in section-separating
trailing whitespace), heading-only-with-edited-body 0, **gone 0**. Every pre-edit heading is accounted for.
Note for the next author: RUFU-939's invariant 10 says that ledger "cannot see the cold tier"; a ledger that
omitted `ARCHIVE-*.md` as a destination would have reported 33,671 B lost that in fact survive verbatim and
searchable. A ledger's destination set is part of its honesty.

## Presence in the file is not the invariant; presence in the render is

`clampMemoryKeepingNewest` keeps a section **suffix**: a correct rule that lands in the older region is
omitted and stays unreadable no matter what the bytes say. So the acceptance assertion is made on the render,
and the two bounds must not be conflated:

- `MEMORY_LONG_TERM_BYTE_BUDGET` = **32,768 B** is the *write-time / maintenance* bound.
- `MAX_MEMORY_LENGTH` = **50,000 characters** (now in `packages/engine/src/agents/memory-limits.ts`,
  re-exported from `agent-instructions.ts`) is the *injection* bound.

UTF-8 never stores fewer bytes than characters, so a file at or under 32,768 B cannot exceed a 50,000-char
clamp, and `clampMemoryKeepingNewest` takes its early return with `omittedSections: 0, omittedChars: 0` -
which is the only condition under which the notice is *not* emitted. The corollary is uncomfortable and
useful: **the two thresholds are about 17 KB apart, so a file can be over budget and still fully readable.**
At close this card measured the file again at **47,472 B / 19 sections / 145 %** (read-only census class,
live root, 2026-11-26T22:04Z) and the wake header of the session writing this record carried **no
`Workspace memory:` omission line** - 47,472 B bounds its character count under the clamp. "Over budget" is
the maintenance alarm; "unreadable at wake" begins at the clamp. They are two different failures and the
product reports them from two different places.

## Three numbers govern this file, and only two of them are alarms

A re-measure at 2026-11-27T00:34Z read the file unchanged from the close measurement above - **47,472 B /
19 sections / 145 %**, read-only census class against the live root, the file's own last modification still
`2026-11-26T10:36:02.788Z`. Three shipped bounds describe this one file and they answer three different
questions:

| Bound | Value | What it actually governs | This file at 47,472 B |
| --- | --- | --- | --- |
| `MEMORY_LONG_TERM_BYTE_BUDGET` | 32,768 B | write-time / maintenance bound | over by 14,704 B - **the alarm** |
| `MEMORY_LONG_TERM_WRITE_CEILING_BYTES` | 49,152 B (`floor(budget * 1.5)`) | hard refusal inside `fn_memory_append` | **1,680 B of headroom left** |
| `MAX_MEMORY_LENGTH` | 50,000 characters | injection clamp that emits the omission notice | **at least 2,528 chars of slack - nothing omitted** |

The middle row is the fact the 2026-11-10 intake could not have known, and it is what makes "the warning
repeats forever with no repair" no longer the whole truth: since 2026-11-23 the append tool itself refuses
past 49,152 B (`evaluateLongTermMemoryWrite`, wired at `agent-tools.ts:6310`), and a refusal is not a
discard - the refused markdown is written verbatim into the previous calendar day's dated daily file while
the budgeted file stays byte-identical. Ordinary appends can no longer produce the 412 KB shape at all.

## Why this card declined to run the curation it was written to run

The gated apply would now pass its own assertion (`bytesAfter <= 32,768`), and it would still be the wrong
action. Its dry run on a copy of the live corpus names its own victims: the 6 **oldest** sections,
15,111 B - `RUFU-931`'s wrapper-exit-code lesson, `RUFU-931`'s code-review remediation, `RUFU-1200`,
`RUFU-792`'s boundary-guard note, the `RUFU-943` executor pitfalls, and the `RUFU-792` verification-honesty
list, leaving 13 sections and 32,355 B. Those six are exactly the class of note this card exists to keep
readable: each one was written because a real error had already happened. Demoting them would move the file
from "145 % over the maintenance budget, 100 % of it rendered" to "within budget, 13 of 19 rendered" - the
same failure the card was filed against, just one bound further along.

That is the invariant this case record exists to carry: **curating to silence a byte counter at the price of
the rules that stop real errors is the appeasement the card forbids, not its completion.** So the final
disposition is no second write and the alarm left standing deliberately, with its owner named: RUFU-965's
refusal 1,680 B away and the cold tier that has already drained this file twice bound it from here, and the
bound that would stop the refill is RUFU-939's retention work, which needs product code this card may not
write.

## The regrowth arithmetic, stated plainly

The card bought hours, not permanence. Re-derived on live bytes rather than on the intake series (which
describes the pre-cold-tier era):

- 32,250 B / 7 sections / 98 % (first measured 2026-11-23T10:44Z) -> **47,472 B / 19 sections / 145 %**,
  read at 2026-11-26T22:0xZ with the census reporting the file's own last modification at
  `2026-11-26T10:36:02.788Z`. Net refill: 15,222 B across 71 h 53 m = **~5.1 kB/day** against a hot tier
  whose whole budget is 32,768 B.
- Gross is worse than net: one heartbeat append measured **+3,982 B in a single tick**
  (`2026-11-23T10:42:41Z` against a read taken 30 s earlier), and ticks run 5-8 a day.
- The survivor section itself was cold-tiered within three days; the file's oldest heading at close is
  2026-11-24T22:20Z. Nothing in this card slows a writer.

What holds the line today is the shipped cold tier, and it demonstrably does. The automatic convergence
mechanism is **RUFU-665**'s; the retention bound that would actually stop the refill is **RUFU-939**'s
(4,096 B per long-term append, 8,192 B per new section, dreams capped at the drain's headroom - all of them
needing product code, none of them authored here). Raising `MEMORY_LONG_TERM_BYTE_BUDGET` or
`MAX_MEMORY_LENGTH` was explicitly rejected by that family and is not a fix here either: the budget is the
working-set bound, and the clamp is the chat-window-safe number.

## What to carry from this case

- **Ownership is load-bearing.** The file is one agent's private corpus; the harness applies live only to
  the scopes it names and defers every other agent's file "left to its owning agent". The gap was never a
  missing mechanism - it was that nobody owning the file ever ran it.
- **Measure before curating.** If a shipped drain already converged the file, the honest outcome is
  `NO-OP` with the drain named, not another write. Check for the harness's own
  `.bak-MEMORY-*-RUFU-512.md` snapshot before claiming a curation ran.
- **The harness's free-demotion-key list is derived from the *project* directory.** It is not valid for an
  agent scope; list that agent's own dated layer or `assertSafeDemotionDateKeys` refuses the run.
- A closing "what I learned" memory append was deliberately skipped: at 98 % with 518 B of headroom and a
  ~4 kB tick, appending would have breached the very budget the acceptance criterion asserts.
  Consolidate rather than append is the rule; here the honest third option was neither.
