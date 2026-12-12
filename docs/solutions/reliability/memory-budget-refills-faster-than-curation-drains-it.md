---
category: reliability
module: memory
tags: [memory, budget, long-term, retention, curation, cold-tier, dreams, append-writer]
problem_type: reliability
applies_when: Changing the long-term memory byte budget, its drains, or any writer that appends to a long-term MEMORY.md
---

# The long-term memory budget refills faster than curation drains it (RUFU-939)

RUFU-512 proved the budget was breached and shipped a measuring instrument. This card re-ran that
instrument against the live tree and found the breach is not a historical accident that a curation repairs:
**for some file shapes the budget is unenforceable by any shipped seam, and for every shape the append side
has no size bound at all.** A curation is an event; growth is a process. This document is the retention half
that RUFU-512's diagnosis called for.

## What RUFU-512 actually left behind (so the pointer here resolves)

RUFU-512 landed exactly one tracked file: `207abffe73 RUFU-512: add a long-term memory curation harness for
the 32 KiB budget`, `packages/engine/src/__tests__/long-term-memory-curation.test.ts`, 1 file changed, 1792
insertions. **It shipped no solutions document**, so this document cannot point at one and deliberately does
not link a path that does not exist. Its durable evidence is on disk and in the harness instead:

| Artifact | Where |
| --- | --- |
| The harness and its opt-in tokens | `packages/engine/src/__tests__/long-term-memory-curation.test.ts`, `RUFU_512_ROOT`, `_SCOPE`, `_AGENT`, `_APPLY`, `_CONFIRM`, `_VERIFY_APPLIED`, `_OUTDIR`, `_CENSUS` |
| The applied curation's snapshot | `.fusion/memory/.bak-MEMORY-2026-11-10T16-10-19-358Z-RUFU-512.md` (35,431 B) and two siblings at 35,431 B and 1,131,404 B |
| The 3,099 B it moved | `.fusion/memory/2026-09-19.md`, whose header names `MEMORY.md` as the source; the same provenance header also appears in `2026-07-31.md`, `2026-08-30.md`, `2026-09-20.md`, `2026-10-26.md` from later passes |

The intake carried commit `5f9d1c6e` for the applied curation. That revision does not exist in this
repository; `207abffe73` is the one on `main`.

## Measured state, 2026-11-23

Constants: `MEMORY_LONG_TERM_BYTE_BUDGET` = 32,768 B (`packages/engine/src/memory/memory-budget.ts:28`),
`MEMORY_LONG_TERM_HOT_TARGET_BYTES` = 24,576 B (`:72`), `MEMORY_LONG_TERM_MAINTENANCE_MAX_BYTES` = 8 MiB
(`:39`). All code-owned (invariant 6): no settings surface, no project or global override.

| Scope | Bytes | Sections | Budget | Hot-target headroom to the shipped target |
| --- | --- | --- | --- | --- |
| `.fusion/memory/MEMORY.md` | 61,264 | 29 | 187 % | 8,192 B |
| `.fusion/agent-memory/agent-5683bf15/MEMORY.md` | 166,817 | **1** | 509 % | none; one section alone is 146,384 B |

Two refill measurements, both needed, neither standing in for the other:

- **Net refill (from a durable baseline).** RUFU-512's own snapshot gives a byte-exact baseline: 32,330 B at
  2026-11-10T16:10Z. The file measured 61,264 B at 2026-11-23T05:48:51Z. Over 12.5686 days that is
  **+2,302 B/day net**. The intake's `+8.75 kB/day` came from a 13.8-hour window and overstates the
  multi-day rate by roughly four times; a 13.8-hour window is also too short to contain a maintenance pass,
  so it measures arrival without any drain.
- **Gross arrival (from the drain's own output).** The project cold tier holds 222,265 B
  (`ARCHIVE-2026-11-20.md`), 47,060 B (`ARCHIVE-2026-11-21.md`), and 12,469 B (`ARCHIVE-2026-11-22.md`)
  = **281,794 B retired in 1.927 days = 146,228 B/day gross**. The net figure understates arrival by about
  sixty-four times precisely because maintenance kept draining the file inside the same window. Any future
  rate must be reported as one of these two, never as a single number.
- **Append shape.** The agent file grew +5,128 B in about 4.5 minutes and then sat byte-identical for 21
  minutes. Growth is a burst per tool call, not a trickle, which is why the limits below are expressed per
  write and not per day.

The harness's own `bytesPerDay` fields must not be used for this: `measureMemoryHistory()` divides *current*
long-term bytes by the *dated* layer's span (`longTermBytesPerDay = longTerm.size / spanDays`), so the named
agent's printed 1,545 B/day is exactly 166,817 / 108 days of existence, and `datedBytes` excludes
`ARCHIVE-*.md`. It is an average level, not a growth rate.

## Why the budget cannot hold, ordered by how hard each cause bites

### 1. A file whose newest section is over budget has no legal rewrite, at all

This is the dominant cause and it was not in the original diagnosis. Both drains move **whole, unedited
sections** and refuse to split one:

- `planMemoryCuration` always retains the newest section and reports `fitsBudget: false` rather than
  amputate it.
- `planLongTermMemoryRollup` returns `noop(false)` when `parts.sections.length <= 1`
  (`packages/engine/src/memory/long-term-consolidation.ts:265`), and the shipped planner's own comment says a
  preamble-only file "has no author entry to move, so it is reported not-converged, never rewritten".

A 1-section file is therefore **permanently undrainable**. Measured on the named agent: the single section is
146,384 B, which alone exceeds the budget by 4.5x, and the 166,817 B file decomposes into that section plus a
20,431 B heading-less preamble. Running the harness's live-application leg against a copy of those exact
bytes moved **0 bytes**, and the harness's own always-on class reports that as
`AssertionError: expected 0 to be greater than 0`. The same harness run against a different over-budget agent
with 22 sections goes fully green and moves 22,495 B, so the mechanism is sound and the corpus is the
obstacle.

This is not one bad file. The harness's opt-in census over all 10 discoverable targets found 8 over budget,
**every one reporting `exactDuplicateSections: 0`**, plus two files undrainable by shape (this one with 1
section, `agent-ed4e02dd` with 0 sections and 429,197 B of preamble) and one above the 8 MiB maintenance
ceiling (`agent-ce645ede`, 19,032,759 B). RUFU-279's duplicate collapse reclaims zero bytes across that entire
population, which is why RUFU-665 added the roll-up; the roll-up then stops at the same whole-section bound.

The practical rule that follows, and the one most likely to be gotten wrong again: **a retention bound has to
limit the size of the unit a writer may create, because every drain downstream is a mover of whole units.**
Bounding how often an agent may append does not help if one append may be arbitrarily large. Agents naturally
consolidate their notes into one big section; that habit alone makes a file immune to both drains.

### 2. The append seam measures and never refuses

`fn_memory_append` (`createMemoryAppendTool`, `packages/engine/src/agents/agent-tools.ts:5914`) routes a
long-term append through `memoryAppendConfirmation` (`:5888`), which calls `measureLongTermMemory` (`:5899`)
*after* the bytes are already on disk and hands the numbers to
`formatLongTermMemoryReport`/`formatLongTermMemoryAppendReport` (`:5904`) to render a sentence. That is the
contract, not an oversight: invariant 7 states that "an append that breaches it still succeeds ... instead of
refusing to record the lesson". A single tool call can therefore add more bytes than the whole budget, and one
call can create the mega-section that cause 1 makes undrainable.

### 3. The dreams writer is the same shape, but is switched off

`maybeRunDreams` appends its own `## Dream Updates <dateKey>` block into the long-term file at
`memory-dreams.ts:156` (project) and `:219` (agent). Neither append consults a budget, and the write happens
after a `runAgent()` whose output length is not bounded by anything here. It also *replaces* the run-day daily
file wholesale (`memory-dreams.ts:158`), which is why demotion destinations must never be the run-day key.

Measured today this writer contributes **0 B**: `memoryDreamsEnabled` defaults to `false`
(`settings-schema.ts:1102`) and the census reports `dreamUpdateSectionsAcrossAllTargets: 0`, with
`dreamUpdateSections: 0` on all ten targets. Invariant 8's paragraph records the opposite experiment - the
three projects with dreams enabled all sit over budget (361 KiB, 113 KiB, 33 KiB) while all three disabled
projects sit under (1.2 KiB, 0.3 KiB, 6.6 KiB) - and correctly labels it an inference rather than a measured
cause. Treat it the same way: the writer is unbounded, and on this tree it is also idle.

### 4. The harness that could prove a curation cannot audit the live tree it is aimed at

Two findings from re-running RUFU-512's instrument, both relevant before anyone reaches for it again:

- **It is pinned to one agent.** `RUFU_512_AGENT` overrides the agent half, so at most two agent trees can be
  inspected per run, while the shipped drain runs over every `agent-*` directory. Eight of ten live targets
  are over budget and the harness can name two.
- **Its conservation ledger predates the cold tier.** `buildSurvivalLedger` builds destinations with
  `.filter((name) => DAILY_MEMORY_FILE_RE.test(name))` (`long-term-memory-curation.test.ts:1174-1175`), so
  `ARCHIVE-*.md` is never a candidate. Run against the largest surviving snapshot it reported 14 sections /
  27,158 B "lost"; re-deriving the same 568 headings shows 554 in the dated layer, 14 in `ARCHIVE-*.md`, and
  **0 nowhere**. The shipped retrieval path does serve archives (`memory-backend.ts:820` admits
  `isArchiveMemoryFileName`, and `:711`/`:726` report its layer as `long-term`), so the ledger reports loss
  where there is only a layer it does not know. A byte-size-only baseline rule cannot tell "precedes a
  curation" from "belongs to an abandoned attempt" either: it selected a 13-day-old 1.13 MB corpus and
  printed `retainedSections: 0`.

## The self-contradiction, restated against the current contract text

The contradiction the intake quoted has since been reworded out of the documents: there is no
`memory-plugin-contract.md` §1.6, and neither the "Automatic consolidation only collapses exact duplicate
`## ` sections" sentence nor the `docs/agents.md` "consolidation never shortens or deletes an entry" line
still exists. What remains is a three-way mismatch inside §1.5 that is worse than a wording clash, because
each half is individually true:

- **Invariant 6** makes the budget a hard, code-owned number.
- **Invariant 7** mandates that the write path never refuses, and reports instead.
- **Invariant 8** describes the drain as collapsing *only exact duplicate sections*, which under-describes it:
  since RUFU-665 the same pass also retires whole oldest sections into the cold tier (`:385`, `:408`,
  `docs/architecture.md:878-929`), and neither statement says the thing that matters operationally, that the
  drain **cannot** converge on a file whose movable units are too large or too few.

So the contract guarantees a writer that always accepts, describes a drain that sometimes cannot move, and
declares a number that neither of them can be relied on to hold - with no owner for the gap. Invariant 10 now
closes it by naming the gap, the writers, the limits, and the tiers.

## Retention rules decided here

Each rule names one limit, the seam that enforces it (today's seam if that is all there is), the owner, and
what it costs a legitimate append. "RUFU-665's file" means `packages/engine/src/memory/long-term-consolidation.ts`
and its callers - the file that owns the drain, which is why the write-side bound belongs beside it.

### R1 - Bound the size of one long-term append

| | |
| --- | --- |
| Limit | One `fn_memory_append` call adds at most **4,096 B** to the long-term layer; no new `## ` section may exceed **8,192 B**. |
| Enforced today | Nowhere. `agent-tools.ts:5888` measures after `appendFile` and returns prose. Today this is an operator-facing convention plus a measuring instrument. |
| Enforcement seam when code is allowed | Refuse inside `createMemoryAppendTool` before the write, in the same pre-side-effect shape `assertSafeDemotionDateKeys()` already uses. |
| Owner | Harness-only measurement today; product code in RUFU-665's file. |
| Cost to a legitimate append | A long note is written as several `## ` sections. That is also the only way to keep it drainable, so the cost and the benefit are the same act. |

### R2 - Never let the long-term layer shrink to one movable unit

| | |
| --- | --- |
| Limit | A long-term file keeps at least **2** sections, and no section may exceed the hot target (24,576 B). |
| Enforced today | Partially and only at drain time: `planLongTermMemoryRollup` returns `noop(false)` for `<= 1` section (`long-term-consolidation.ts:265`); `planMemoryCuration` retains the newest section. Neither can split an oversized section, which is the half that fails. |
| Owner | Product code in RUFU-665's file. This is the cause-1 gap and no harness change can reach it, because fixing it means changing what a drain may do to a section. |
| Cost to a legitimate append | None, if R1 already holds. It forbids precisely the mega-section shape. |

### R3 - Demotion keeps writing into dated files, never into the run-day file

| | |
| --- | --- |
| Limit | A demotion destination is a past `YYYY-MM-DD.md` key that does not exist yet. |
| Enforced today | Already enforced, and this is the one rule with a working seam: `assertSafeDemotionDateKeys()` refuses run-day, future, non-date-shaped, and already-existing keys before any caller side effect; `DAILY_MEMORY_RE` (`memory-backend.ts:55`) enumerates the layer; `memory-dreams.ts:158` replaces only the run-day file; the two shipped classes at `:888` and `:913` prove a past-dated target is byte-identical across a real dreams run. |
| Owner | Shipped: harness for the curation path, product code for the sweep. |
| Cost to a legitimate append | None. |

### R4 - The dreams writer appends inside the headroom the last drain left

| | |
| --- | --- |
| Limit | A `## Dream Updates` append is capped at the bytes left below the hot target after the most recent maintenance pass, and runs after that pass in the same window rather than on `0 4 * * *`. |
| Enforced today | Only the on/off knob: `memoryDreamsEnabled: false` (`settings-schema.ts:1102`) removes the writer entirely, which is why it measures 0 B here. |
| Owner | Operator knob today; product code in RUFU-665's file for the size bound and the ordering. |
| Cost to a legitimate append | A dreams pass that would overflow writes a shorter digest. Dreaming is a summariser, so a shorter digest is inside its own purpose. |

### R5 - The budget bounds the hot tier, never total storage

| | |
| --- | --- |
| Limit | `MEMORY_LONG_TERM_BYTE_BUDGET` governs `MEMORY.md` only. The cold tier is append-only and grows without bound by design (3,891,150 B in one agent's single archive; 281,794 B across three project archives). |
| Enforced today | `memory-budget.ts:28` (budget), `:72` (hot target), `:39` (8 MiB maintenance ceiling, which makes the sweep *refuse* a 19 MB file rather than slow down). Disk: 117 G free of 1.8 T on the host measured here. |
| Owner | Code-owned constants; the operator's real knobs are cadence and backup retention. |
| Cost to a legitimate append | Disk and a longer `fn_memory_search` corpus. Raising the budget to relieve this would move the failure from disk to every prompt, because the injection clamp reads the same file (invariant 9). |

## What an operator can enforce today: three tiers

1. **Operator knob, today.** `memoryDreamsEnabled` off removes one of the two automated writers outright.
   `memoryBackupRetention` (14) and `memoryBackupScope` (`all`) bound what the drain's backup precondition
   costs. (RUFU-1162 correction: the precondition is now a per-file targeted snapshot of exactly the files a
   rewriting pass will rewrite, and its cost is bounded by the copy count AND a code-owned 1 GiB retained-set
   ceiling plus a free-space preflight - the operator knobs bound the retained set, not the per-pass copy.)
   `maintenanceIntervalMs` (300,000) bounds how often the drain runs. Nothing here is a size limit, and
   none of the four constants that would be size limits (`MEMORY_LONG_TERM_BYTE_BUDGET`,
   `MEMORY_LONG_TERM_HOT_TARGET_BYTES`, `MAX_INDEX_BYTES` = 800, `MAX_MEMORY_LENGTH` = 50,000 chars) is a
   settings surface.
2. **Harness-only, no product code needed.** Running a curation (`RUFU_512_APPLY=1` with the typed
   confirmation, which is the only way bytes leave these files by hand besides the shipped sweep), censusing
   the population (`RUFU_512_CENSUS=1`), measuring refill against a durable baseline, and proving the retrieval
   surface. It cannot bound a write, cannot split a section, cannot cover more than two agent trees per run,
   and its conservation ledger cannot see the cold tier.
3. **Needs product code; owned by RUFU-665's file.** R1's write-time unit bound, R2's split-or-demote-the-newest
   capability, R4's cap and ordering, making `buildSurvivalLedger` cold-tier aware, and a demotion target below
   the budget for a sub-budget hot target. One correction to the intake's framing: **RUFU-665 is not open.**
   It landed on 2026-11-20 as `bb3b54af96 feat(RUFU-665): converge over-budget memory into a searchable cold
   tier` and is done, and it already shipped the hot target, the roll-up, and the cold tier. This card must not
   implement in that file, so these five items are follow-up work against a *delivered* mechanism, not features
   waiting on an unbuilt one.

## How to re-measure

```bash
# current state (the two numbers that matter are bytes and section count)
stat -c '%s %y' .fusion/memory/MEMORY.md .fusion/agent-memory/<agentId>/MEMORY.md
grep -c '^## ' .fusion/memory/MEMORY.md

# the whole population, including agents a two-target harness cannot see
RUFU_512_ROOT=/absolute/path/to/project RUFU_512_CENSUS=1 \
  pnpm --filter @fusion/engine exec vitest run \
  src/__tests__/long-term-memory-curation.test.ts --test-name-pattern=census

# is a specific file drainable at all? a section count of 0 or 1 answers it
grep -c '^## ' .fusion/agent-memory/<agentId>/MEMORY.md

# refill since a durable baseline (a .bak-MEMORY-*-RUFU-512.md file or a dated archive),
# reported as net (file bytes) and gross (archive bytes retired) separately

# reachability of demoted content, from a session scoped to the owning agent
# fn_memory_search on a phrase from a demoted heading, then fn_memory_get on the dated path
```

Expect on a healthy tree: section count well above 1, `exactDuplicateSections: 0` with bytes under the hot
target, and gross arrival the number that predicts when the budget is re-crossed (at 146,228 B/day gross, the
project file re-crosses 32,768 B in well under a day if the drain stops). Expect on an undrainable shape: 0 B
moved and `expected 0 to be greater than 0` from the live-application leg.

## Deliberately not claimed, and not done here

- No product code changed, so R1, R2 and R4 are decisions with named owners, not shipped behaviour.
- No live-memory write happened on this card and no file grew or shrank as a result of it.
- The project half of the earlier run is not redone: its durable artifacts (the snapshot beside the file, the
  dated destination carrying its provenance header) are the proof, never a byte count that has since been
  overwritten by appends.
- The dreams correlation (enabled projects over budget, disabled under) is repeated as the observation
  invariant 8 already labels it. It is not measured further here because the flag is off on this tree.
- No constant was raised, no assertion widened, and no skipped leg was made to pass: the two red legs found
  here are properties of the corpus, reproduced with the harness byte-identical to `main`.
- `docs/solutions/reliability/` now holds this file beside `memory-retrieval-unicode-tokenizer-and-window-geometry.md`
  (RUFU-1012/RUFU-665, the retrieval and cold-tier side). There is no RUFU-512 document to sit beside.
