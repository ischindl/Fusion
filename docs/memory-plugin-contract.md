# Fusion Memory Plugin Contract

[← Docs index](./README.md)

This document is the source-of-truth contract for Fusion memory backend behavior after the FN-2087 migration series.

---

## Table of Contents

1. [Current Fusion Memory Baseline](#1-current-fusion-memory-baseline)
2. [OpenClaw Research Findings](#2-openclaw-research-findings)
3. [Fusion Memory Plugin Contract](#3-fusion-memory-plugin-contract)
4. [Migration Strategy + Compatibility Guardrails](#4-migration-strategy--compatibility-guardrails)
5. [Downstream Task Alignment](#5-downstream-task-alignment)

---

## 1. Current Fusion Memory Baseline

### 1.1 Two Memory Systems (Distinct Responsibilities)

Fusion currently has two related but distinct memory systems:

1. **Layered memory backend system** (`memory-backend.ts` + `project-memory.ts`)
   - Handles agent-facing read/write/get/search for project memory
   - Canonical layered workspace under `.fusion/memory/`
   - Uses pluggable backends (`file`, `qmd`, `readonly`, custom)
2. **Insight extraction system** (`memory-insights.ts`)
   - Runs scheduled extraction and pruning workflows
   - Reads working memory and writes extracted insights/audit artifacts
   - Independent automation lifecycle and settings

### 1.2 Canonical Constants and Paths

| Constant | Value | Source Module |
|---|---|---|
| `MEMORY_WORKSPACE_PATH` | `.fusion/memory` | `memory-backend.ts` |
| `MEMORY_LONG_TERM_FILENAME` | `MEMORY.md` | `memory-backend.ts` |
| `MEMORY_DREAMS_FILENAME` | `DREAMS.md` | `memory-backend.ts` |
| `DEFAULT_MEMORY_BACKEND` | `qmd` | `memory-backend.ts` |
| `MEMORY_WORKING_PATH` | `.fusion/memory/MEMORY.md` | `memory-insights.ts` |
| `MEMORY_INSIGHTS_PATH` | `.fusion/memory/memory-insights.md` | `memory-insights.ts` |
| `MEMORY_AUDIT_PATH` | `.fusion/memory/memory-audit.md` | `memory-insights.ts` |
| `MEMORY_LONG_TERM_BYTE_BUDGET` | `32768` (32 KiB) | `packages/engine/src/memory/memory-budget.ts` |
| `MEMORY_LONG_TERM_HOT_TARGET_BYTES` | `24576` (24 KiB, `floor(budget * 0.75)`) — the drain's landing size: the roll-up retires the oldest whole `## ` sections into `ARCHIVE-YYYY-MM-DD.md` until the hot file sits under this target, so a re-run cannot immediately re-breach the budget | `packages/engine/src/memory/memory-budget.ts` |
| `MEMORY_LONG_TERM_WRITE_CEILING_BYTES` | `49152` (48 KiB, `floor(budget * 1.5)`) — the **write** ceiling: past it, `fn_memory_append` refuses a long-term append loss-free (RUFU-965, invariant 7) | `packages/engine/src/memory/memory-budget.ts` |
| `MEMORY_LONG_TERM_MAINTENANCE_MAX_BYTES` | `8388608` (8 MiB) — above this the sweep switches to the bounded streamed retirement path (RUFU-1163): a size-independent streaming scan retires at most this many bytes of whole sections per pass into `ARCHIVE-YYYY-MM-DD.md`, continuing across passes until the file descends under the bound | `packages/engine/src/memory/memory-budget.ts` |
| `MEMORY_BACKUP_RETENTION_MAX_BYTES` | `1073741824` (1 GiB) — the retained-snapshot-set byte ceiling that acts beside the copy-count retention floor (RUFU-1162, invariant 7): a set over this size evicts oldest-first by byte weight, and a projection that cannot fit even after eviction refuses by name | `packages/core/src/memory/memory-backup-capacity.ts` |
| `MEMORY_BACKUP_MIN_FREE_BYTES` | `536870912` (512 MiB) — free-space floor on the volume hosting the backup root, preflighted BEFORE any snapshot copy; an unmeasurable `statfs` refuses rather than passing | `packages/core/src/memory/memory-backup-capacity.ts` |
| `MEMORY_BACKUP_REFUSAL_TOKEN` | `memory-backup-refused-disk-space` — the one exported literal the refusal error, the automation output, the CLI output, and the tests all consume, so no second copy of the sentence can drift | `packages/core/src/memory/memory-backup-capacity.ts` |
| `MEMORY_BACKUP_PROJECTION_SAFETY_PERCENT` | `10` — headroom percent applied to the retention projection, so an under-estimate becomes a refusal rather than a full disk | `packages/core/src/memory/memory-backup-capacity.ts` |
| `MAX_MEMORY_LENGTH` | `50000` characters (UTF-16 code units, not bytes) | `packages/engine/src/agents/memory-limits.ts` (re-exported from `packages/engine/src/agents/agent-instructions.ts`; also imported by `packages/engine/src/agent-tools.ts`) |
| `MAX_INDEX_BYTES` | `800` bytes (UTF-8) for the joined agent+project index | `packages/engine/src/agents/agent-memory-index.ts` |
| `PROJECT_MEMORY_INDEX_BUDGET_BYTES` | `512` bytes (UTF-8), the named single-section project-index floor | `packages/engine/src/memory/long-term-consolidation.ts` |
| `MAX_MEMORY_SNIPPET_CHARS` | `700` characters (UTF-16 code units) for file/qmd search snippets | `packages/core/src/memory/memory-backend.ts` |
| `STASH_WIKI_RECALL_SNIPPET_CHARS` | `600` characters for the auto-recall excerpt | `packages/core/src/memory/project-memory.ts` |
| `PER_TURN_RECALL_CUE_MAX_CHARS` | `800` characters for the complete per-turn recall cue | `packages/core/src/memory/recall/per-turn-recall.ts` |
| `PER_TURN_RECALL_SNIPPET_MAX_CHARS` | `160` characters per recalled hit snippet | `packages/core/src/memory/recall/per-turn-recall.ts` |
| `PER_TURN_RECALL_TOPIC_MAX_CHARS` | `80` characters for the caller's query phrase in the cue header | `packages/core/src/memory/recall/per-turn-recall.ts` |

### 1.3 Exported Surface (Post-Migration)

#### `project-memory.ts` exports

| Export | Purpose |
|---|---|
| `getDefaultMemoryScaffold()` | Default long-term scaffold content |
| `ensureMemoryFile()` | Filesystem bootstrap for canonical memory |
| `ensureMemoryFileWithBackend()` | Backend-aware bootstrap |
| `readProjectMemoryWithBackend()` | Backend-aware read helper |
| `searchProjectMemory()`, `getProjectMemory()` | Backend-aware search/get wrappers |
| `resolveMemoryInstructionContext()` | Backend-aware instruction context |
| Planning instruction builder | Planning prompt memory instructions |
| `buildExecutionMemoryInstructions()` | Executor prompt memory instructions |
| `buildReviewerMemoryInstructions()` | Reviewer prompt memory instructions |
| `readProjectMemory()` | Direct canonical long-term file read |

#### `memory-backend.ts` key exports

| Export | Purpose |
|---|---|
| `MemoryBackend`, `MemoryBackendCapabilities` | Runtime backend contract |
| `MemoryBackendError`, `MemoryBackendErrorCode` | Typed backend error model |
| `FileMemoryBackend`, `QmdMemoryBackend`, `ReadOnlyMemoryBackend` | Built-in backend implementations |
| `registerMemoryBackend()`, `getMemoryBackend()`, `listMemoryBackendTypes()` | Function-based registry API |
| `resolveMemoryBackend()` | Backend resolution from settings |
| `memoryWorkspacePath()`, `memoryLongTermPath()`, `dailyMemoryPath()`, `memoryDreamsPath()` | Canonical layered path helpers |
| `ensureOpenClawMemoryFiles()` | Layered file bootstrap |
| `listProjectMemoryFiles()`, `readProjectMemoryFile()`, `writeProjectMemoryFile()` | Validated layered file operations |

### 1.4 Settings Baseline

`ProjectSettings` fields that govern memory behavior:

- `memoryEnabled?: boolean` (default `true`)
- `memoryBackendType?: string` (default `"qmd"`)
- `insightExtractionEnabled?: boolean` (default `false`)
- `insightExtractionSchedule?: string` (default `"0 2 * * *"`)
- `insightExtractionMinIntervalMs?: number` (default `86400000`)

Runtime backend resolution uses an internal `MemorySettings` shape with `memoryBackendType` and optional additional keys.

### 1.5 Key Invariants

1. Canonical layered long-term memory file is **`.fusion/memory/MEMORY.md`**.
2. Runtime memory APIs only read/write canonical layered files under `.fusion/memory/`.
3. Default backend is **`qmd`** (`DEFAULT_MEMORY_BACKEND`).
4. Backend selection key is **`memoryBackendType`**.
5. Prompt instruction context is backend-aware (`file` path hint vs `qmd`/`readonly` behavior).
6. Dashboard `/api/memory` routes are backend-aware; layered file routes validate requests against allowed memory workspace files.
7. The long-term `MEMORY.md` byte budget is **code-owned**, not a settings knob. `MEMORY_LONG_TERM_BYTE_BUDGET`
   is the single number both the write path (`fn_memory_append`) and the maintenance path
   (`reconcile-long-term-memory-budget`) compare against, so the append report and the sweep can never
   disagree about what "over budget" means. **Over budget still succeeds**, up to a point: the confirmation
   message reports measured bytes, budget, percentage, and entry count instead of refusing to record the
   lesson. Past `MEMORY_LONG_TERM_WRITE_CEILING_BYTES` — or for a single long-term entry bigger than
   `MEMORY_LONG_TERM_HOT_TARGET_BYTES`, the one shape the roll-up can never retire without emptying the
   file — the append is **refused** (RUFU-965): the budgeted file is left byte-identical and the caller's
   markdown is written verbatim into the **previous calendar day's** dated daily file of the same scope,
   preceded by a provenance line naming the run day, which guard fired, and the three remedies
   (consolidate, split, archive). The refusal is loss-free by construction, and the landing spot is never
   the run-day file, because `memory-dreams.ts` replaces that one with a processed stub. The refusal
   measures with a `stat()` size only — it never reads or parses the budgeted file, so a multi-megabyte
   notebook costs one syscall to check.
   The ceiling is a **constant for the same reason the budget is**: a knob would hand the escape hatch back
   to the writer that just proved it cannot self-limit. Daily-layer files keep their original unmeasured
   confirmation wording and are never budget-checked, because the budget is a long-term working-set bound
   and daily files are rolling dated logs. "Over budget" is a write-time and
   maintenance statement only — what actually reaches a model is decided by the injection clamp,
   invariant 9.
8. Long-term memory maintenance is **default-on and loss-free**. It runs from self-healing (startup
   recovery plus maintenance batch 1) rather than from the optional `Memory Keeper` runtime lane, which
   built-in provisioning seeds disabled. It collapses only `## ` sections that are exact duplicates,
   counts same-heading/different-body conflicts instead of choosing between them, and refuses every write
   unless a memory backup covering that file succeeded in the same pass after the bytes were read.
   Within-budget files are never rewritten. The backup that protects a rewrite is **per file, not per tree**
   (RUFU-1162): coverage is proven per file with content identity, a pass that rewrites nothing writes no
   snapshot, and a genuinely rewriting pass takes a targeted snapshot of exactly the files it rewrites.
   Retention is bound by copy count AND the code-owned byte ceiling `MEMORY_BACKUP_RETENTION_MAX_BYTES`
   (invariant 7's rule applies to it too: not a settings knob), every snapshot is preflighted against
   `MEMORY_BACKUP_MIN_FREE_BYTES` and refuses by the named `disk-space` stage and
   `MEMORY_BACKUP_REFUSAL_TOKEN` when free space is below the reserve or unmeasurable, and retention
   declares its scan roots (`retentionScanRoots()`, built from the RESOLVED backup dir): memory-shaped
   copies outside those roots, and non-snapshot files inside the managed backup root, are reported by path
   as named findings and are **never deleted** by the census. See `docs/run-audit.md` → *Long-term memory
   budget maintenance* for the `memory:long-term-*` rows this emits.
9. **The budget, the write ceiling, the injection clamp, and the session cap are four different numbers on four different surfaces.**
   `MEMORY_LONG_TERM_BYTE_BUDGET` (32 KiB) is the **write-time** working-set budget: `fn_memory_append`
   reports against it and `reconcile-long-term-memory-budget` consolidates against it. `MAX_MEMORY_LENGTH`
   (50,000 characters, `packages/engine/src/agents/memory-limits.ts`, re-exported from
   `agents/agent-instructions.ts` and imported by `agent-tools.ts`) is the **injection-time** clamp
   that decides what actually enters a prompt. Neither implies the other: a file can sit under budget and
   still be clamped, and "over budget" must never be read as "everything is in the prompt". The clamp is
   measured in **characters**, not bytes, so multi-byte memory costs more context than the number suggests.
   Since RUFU-443 the full-render clamp is order-aware — it keeps the file preamble plus the **newest**
   `## ` sections that fit (a heading-less input keeps its tail, never its head, because `fn_memory_append`
   writes at the end) — and every omission is announced inside the rendered `## Agent Memory` section with
   the omitted section and character counts plus the `fn_memory_search` / `fn_memory_get` retrieval path.
   Loss was previously visible only as a server-side `log.warn`, so an agent could not tell that the
   lessons it had just written were absent from its own context. Since RUFU-824 that telemetry reports the
   **retained** character count with the budget stated as its own number, in the same sentence shape as the
   agent-visible notice, because whole sections are kept and never split and the log used to quote the
   budget as if it were the answer.
   A **third**, session-level number (`memoryCapChars`, `CHAT_MEMORY_CAP_CHARS` = 8,000 chars on the chat
   path) selects a self-announcing bounded-index branch instead of a full render, and that branch has its
   own decided heading-order contract since RUFU-824. It builds the index from the **same newest-kept
   window** the full render shows, not from the head of the file: the index quotes `## ` titles precisely so
   an agent can decide *what* to retrieve, so an oldest-first enumeration of an appended-to file answers
   "what did I learn recently?" with a false negative. Two truncation layers exist and only the first is
   recency-aware, deliberately:
   - **Layer 1 — which 50,000 characters feed the index.** The newest-kept window. For a source over the
     clamp this is where recency is honoured; for a source under it the clamp is a pass-through and the
     index is byte-identical to what it always was.
   - **Layer 2 — the index's own byte clamp.** `buildMemoryHeadingIndex` emits headings in source order and
     keeps a contiguous prefix that fits `maxBytes`; the joined `buildMemoryIndex` uses the same fit against
     its single 800-byte budget. Over budget the announcement is reserved inside that budget and names the
     kept/total heading counts, the byte budget, the `fn_memory_search` / `fn_memory_get` retrieval path,
     and any offered section whose whole heading list vanished. Within budget the render is byte-identical
     and emits no notice. The fit describes the existing cut rather than moving it: RUFU-824's newest-window
     input and source ordering stay unchanged, so "newest window" still does not mean "newest headings always
     visible".
   RUFU-822 adds the fourth no-silent-cut rule: **every memory cut names itself**. The index surfaces announce
   omitted headings; file, qmd and Stash search snippets and the auto-recall excerpt announce omitted
   characters inside their existing bounds; the per-turn recall cue announces both a cut 160-character
   snippet and whole dropped entries inside its 800-character budget. The over-budget
   `memory:long-term-over-budget` row now carries the render-truth counts from the same fit the agent-visible
   render uses, including the joined per-agent index measurement. The header topic clamp is a deliberate
   exclusion below because it elides the caller's query phrase, not stored memory.
   One consequence of a newest-kept input is contract, not defect: a file whose single newest section is
   itself over 50,000 characters yields a window with no `## ` line at all, so the index renders its
   `(no headings; use fn_memory_search / fn_memory_get to read)` pointer and lists no title (no window that
   honours recency can hold a heading for that shape). RUFU-824 changed no
   constant either: 50,000 characters is roughly 14K tokens, which is what a 64K-context chat model can afford inline
   (`FNXC:ChatContextBudget 2026-08-20-11:56`).
   Since RUFU-1142 the branch's **inline** slice obeys the same recency rule as its index, so one rendered
   section no longer carries two opposite ones: the slice keeps the **newest** bytes of the newest-kept
   window — the clamp input is the window (`inlineClamp.text`), never the head slice, whose tail is the
   character at the 50,000 mark rather than the newest content — marks the dropped head with a
   **leading** cut marker, and announces the omission in-prompt with byte figures and the
   `fn_memory_search` / `fn_memory_get` retrieval path. The slice budget is measured in **bytes** while
   the full-render clamp stays in **characters**, and a byte cut does not respect `## ` boundaries, so the
   capped notice reports bytes only and its omitted figure counts every byte left out across both layers,
   including what the upstream `MAX_MEMORY_LENGTH` window dropped. The budget arithmetic is an equation,
   not a literal: `MIN_KEPT_INLINE_BYTES` (256) is a floor on **kept** inline content, and the block floor
   is that minimum plus the notice ceiling plus the newline-and-ellipsis overhead (256 + 320 + 4 = 580),
   with the kept budget subtracting the **ceiling** — never the notice's rendered length, which would tie
   the bound to how many digits the notice printed — so the notice and a real slice always fit at every
   cap. Both costs are disclosed: wherever bytes are dropped the kept slice gives up to 324 bytes of
   content, and wherever the derived floor decides the share the block grows. What stays unchanged:
   the index side's own byte floor stays 256, the project-memory index floor stays 512, layer 2 is
   unchanged, and the 3:1 index/inline ratio is unchanged.
   One deliberate exclusion from the no-silent-cut rule (RUFU-822): the recall cue's **header topic
   clamp** (`PER_TURN_RECALL_TOPIC_MAX_CHARS` = 80 characters, applied to the caller's own query
   phrase) keeps its existing bare ellipsis. It elides the caller's own query phrase, not stored
   memory, and nothing retrievable sits behind the cut - the invariant binds content that came from a
   memory file, and the cue's stored-memory surfaces (per-entry snippets, whole-entry drops) announce
   their omissions with kept/omitted counts and the `fn_memory_search` / `fn_memory_get` retrieval
   path, inside their own budgets.
   The Stash backend's 500-character hygiene-probe input is also deliberately unmarked: it feeds ranking
   and junk/dedup classification, not agent delivery. Appending boilerplate would contaminate that judgment;
   the delivered keyword and semantic rows carry the omission marker instead.
   RUFU-965 adds a **fourth** number, the write ceiling, and it sits *between* two of the three above, which is
   the whole point of its value: `MEMORY_LONG_TERM_HOT_TARGET_BYTES` (24,576) < `MEMORY_LONG_TERM_BYTE_BUDGET`
   (32,768) < `MEMORY_LONG_TERM_WRITE_CEILING_BYTES` (49,152) <= `MAX_MEMORY_LENGTH` expressed in bytes (50,000).
   Each strict inequality owns a claim. Above the hot target, so every file the write path accepts is still
   inside the population `planLongTermMemoryRollup` can retire from. Below the clamp, and the arithmetic that
   makes that comparison legal is that a UTF-8 **byte** count is never fewer than the decoded UTF-16
   **character** count (a 4-byte code point decodes to at most 2 code units, a 2- or 3-byte one to exactly 1),
   so content of at most 49,152 bytes has at most 49,152 characters and can never be clipped by
   `clampMemoryKeepingNewest` — "accepted" really means "injected whole at wake". A ceiling set at, say, 2x the
   budget would have landed *above* the clamp and re-created the silent-degradation symptom at a lower
   percentage. **When durable memory no longer fits either bound**, the agent's move is to write to the daily
   layer, which is not budget-checked and is searchable, and leave the budgeted file to an operator: past the
   ceiling the append is refused, so consolidating, splitting, or archiving is no longer the writer's job to
   improvise (invariant 7).
10. **The long-term budget is enforced at the drain only, so a size limit has to be decided at the write seam
    (RUFU-939).** Two automation writers touch a long-term `MEMORY.md`. **One is now bounded and one is not**
    (RUFU-965 closed the append half; the dreams half is the named residual under R4 below):
    `fn_memory_append`'s long-term branch used to measure *after* the bytes were on disk
    (`memoryAppendConfirmation` ->
    `measureLongTermMemory` -> `formatLongTermMemoryAppendReport`, `packages/engine/src/agents/agent-tools.ts:5888`,
    `:5899`, `:5904`) and render a report instead of refusing; since RUFU-965 it `stat()`s the target first and
    refuses at the ceiling before writing (invariant 7), while the report below the ceiling is still the contract,
    and
    `maybeRunDreams` appends its own `## Dream Updates <dateKey>` block at `memory-dreams.ts:156` (project) and
    `:219` (agent) with no budget read, after an LLM output whose length nothing bounds. The seam that does exist,
    `reconcile-long-term-memory-budget`, is a **mover of whole, unedited sections**, and that single property
    decides everything downstream: `planMemoryCuration` always retains the newest section, and
    `planLongTermMemoryRollup` returns `noop(false)` for `parts.sections.length <= 1`
    (`packages/engine/src/memory/long-term-consolidation.ts:265`). **A file with 0 or 1 sections is therefore
    permanently undrainable**, and the bound that follows is on the *unit a writer may create*, not on how often
    it may write - measured on `agent-5683bf15`: 166,817 B in 1 section of 146,384 B plus a 20,431 B
    heading-less preamble, **0 bytes movable**, with the opt-in census showing 8 of 10 live targets over budget
    and every one of them reporting `exactDuplicateSections: 0`. Invariant 8's "collapses only exact duplicates"
    is true but under-describes this: since RUFU-665 the same pass also retires oldest sections to the cold tier
    and can still stop non-converged, and `stillOverBudget: true` is a legitimate steady state, not a bug
    indicator. Measured refill, which is the number a budget is actually up against: **+2,302 B/day net** against
    RUFU-512's byte-exact 32,330 B baseline of 2026-11-10T16:10Z, and **146,228 B/day gross** from the cold tier's
    own output (281,794 B retired in 1.927 d); report one of these two explicitly, never a bare "kB/day".
    Decided limits, one seam and one owner each, in R-numbered form in
    `docs/solutions/reliability/memory-budget-refills-faster-than-curation-drains-it.md`: **R1** 4,096 B per
    long-term append and 8,192 B per new section, refused *before* the write inside `createMemoryAppendTool` -
    today only a convention plus a measurement, because the seam reports; **R1 is partly product code since
    RUFU-965** - the seam now refuses before the write, on total file size against the ceiling and on one
    incoming section against the hot target, landing the refused markdown loss-free in the previous day's
    daily file - while the two per-unit sizes above stay a convention and R1's shape is otherwise unchanged;
    **R2** keep >= 2 sections and none over
    the hot target, product code in `long-term-consolidation.ts`, because only a drain can split or move the
    newest unit; **R3** demotion writes solely into a free past `YYYY-MM-DD.md` key, already enforced
    (`assertSafeDemotionDateKeys`, `DAILY_MEMORY_RE` in `memory-backend.ts:55`, and the two shipped classes proving
    a past-dated target survives a real dreams run byte-identical while `memory-dreams.ts:158` replaces only the
    run-day file); **R4** a dreams append capped at the hot-target headroom the last drain left, ordered after it
    - today the only knob is `memoryDreamsEnabled: false` (`settings-schema.ts:1102`), which is why that writer
    measures 0 B here; **R5** the budget bounds the hot tier and never total storage, so the cold tier grows
    without bound by design. Ownership, stated so no one reaches for a knob that does not exist: **operator today**
    = the dreams flag, `memoryBackupRetention`/`memoryBackupScope`, and the maintenance cadence, none of which is
    a size limit, and none of the five size constants (`MEMORY_LONG_TERM_BYTE_BUDGET`,
    `MEMORY_LONG_TERM_HOT_TARGET_BYTES`, `MEMORY_LONG_TERM_WRITE_CEILING_BYTES`, `MAX_INDEX_BYTES`,
    `MAX_MEMORY_LENGTH`) is a settings surface; **harness
    only** = running a curation, censusing the population, measuring refill against a durable baseline, and
    proving the retrieval surface - it cannot bound a write, covers two agent trees per run where the sweep covers
    every `agent-*` directory, and its conservation ledger still cannot see the cold tier
    (`long-term-memory-curation.test.ts:1174-1175` versus `memory-backend.ts:820`); **needs product code** = R1,
    R2 and R4's caps and R4's ordering, owned by `long-term-consolidation.ts` and its callers. That file's author
    card, RUFU-665, **landed** on 2026-11-20 (`bb3b54af96`), so those are amendments to a delivered mechanism and
    not work waiting on an unbuilt one.

**Stash result hygiene and the score's honesty label (RUFU-1088).** A Stash page is cleaned on its way to
the caller — one event per slot, one row per session (`STASH_MAX_ROWS_PER_SESSION`), and no row whose text
is empty or a single bare token (a tool name, a mode label) unless its event type is on the prose
allowlist (`STASH_PROSE_EVENT_TYPES`). The rule that matters for this contract is the second half: a row's
`score` may not be printed as relevance unless it IS relevance. When a page arrives with one score value
on every row — the build deployed 2026-11-18 returns a constant `0.18558138608932495` for every keyword
hit — the row carries `rankingSource: "positional"` (the server's returned order, magnitudes untouched) or
`"server-rank-fallback"` (the server sent no usable score but distinct `rank` values, so the magnitude
becomes the rank tier). A consumer that sees `rankingSource` must describe the order or stay silent; it
must not print the number as a match score. Pages with genuine distinct scores stay exactly as they were —
unlabelled, original magnitudes, no note. See
`packages/core/src/memory/stash-result-hygiene.ts`.

---

## 2. OpenClaw Research Findings

Fusion adopted OpenClaw-style layered memory while keeping a concrete TypeScript runtime contract.

### 2.1 What Was Adopted

- Layered workspace (`MEMORY.md`, daily files, `DREAMS.md`)
- Backend abstraction with explicit capability declarations
- Search over layered files with bounded snippets
- Migration safety via strict canonical path validation for layered files

### 2.2 Implications Table

| OpenClaw Concept | Fusion Current State | Contract Implication |
|---|---|---|
| Layered memory files | Implemented under `.fusion/memory/` | Canonical source-of-truth is workspace-based, not single-file |
| Path abstraction | Implemented via backend methods that receive `rootDir` (`read(rootDir)`, `write(rootDir, ...)`, etc.) | Backends must resolve paths relative to project root; no global hardcoded absolute paths |
| Pluggable backends | Implemented (`file`, `qmd`, `readonly`, custom) | Contract must document `MemoryBackend` exactly as shipped |
| Capability negotiation | Implemented via boolean-struct `capabilities` | No enum or lifecycle-based capability API |
| Search | Implemented through optional `search(rootDir, options)` hooks | Results are bounded snippets, not full-document dumps |
| Path migration completion | Legacy top-level path support removed from runtime APIs | Canonical source-of-truth is `.fusion/memory/` only |

---

## 3. Fusion Memory Plugin Contract

### 3.1 Runtime Interface (Canonical)

```ts
export interface MemoryBackendCapabilities {
  readable: boolean;
  writable: boolean;
  supportsAtomicWrite: boolean;
  hasConflictResolution: boolean;
  persistent: boolean;
}

export interface MemoryBackend {
  readonly type: string;
  readonly name: string;
  readonly capabilities: MemoryBackendCapabilities;
  read(rootDir: string): Promise<MemoryReadResult>;
  write(rootDir: string, content: string): Promise<MemoryWriteResult>;
  get?(rootDir: string, options: MemoryGetOptions): Promise<MemoryGetResult>;
  search?(rootDir: string, options: MemorySearchOptions): Promise<MemorySearchResult[]>;
  exists?(rootDir: string): Promise<boolean>;
}

export interface MemoryBackendConfig {
  type: string;
  options?: Record<string, unknown>;
}
```

This is the active contract. The following are **not** part of current runtime semantics: `initialize()`, `hasCapability()`, `flush()`, `shutdown()`, class-based registry APIs, or lifecycle interfaces.

### 3.2 Error Contract

```ts
export type MemoryBackendErrorCode =
  | "NOT_FOUND"
  | "READ_ONLY"
  | "READ_FAILED"
  | "WRITE_FAILED"
  | "UNSUPPORTED"
  | "CONFLICT"
  | "QUOTA_EXCEEDED"
  | "BACKEND_UNAVAILABLE";

export class MemoryBackendError extends Error {
  readonly code: MemoryBackendErrorCode;
  readonly backend: string;
}
```

### 3.3 Built-In Backends

| Backend Class | Type | Current Behavior |
|---|---|---|
| `FileMemoryBackend` | `file` | Reads/writes canonical `.fusion/memory/MEMORY.md`; supports `exists/get/search`; atomic writes via temp file rename |
| `QmdMemoryBackend` | `qmd` | Delegates read/write to file backend; schedules qmd refresh; uses qmd search first, local layered search fallback |
| `ReadOnlyMemoryBackend` | `readonly` | Read-only; `write()` throws `MemoryBackendError("READ_ONLY", ...)`; `search()` returns empty |
| `StashMemoryBackend` | `stash` | Read/search/write via the Stash REST API (Bearer auth, injectable transport seam); keyword scoring per §3.3.2; opt-in vector search per §3.3.1 |

#### 3.3.1 Stash vector/semantic search (RUFU-126)

`StashMemoryBackend` supports an **opt-in vector (semantic) recall path** for
multi-word queries, layered in front of the RUFU-121 keyword path. Decision
provenance D1–D5: `docs/research/stash-vector-search-evaluation.md`.

**Endpoint contract.** `GET /api/v1/me/sessions/events/semantic-search` with
`q=<raw trimmed query, capped at 200 chars>` (NOT RUFU-121-normalized — the
embedder tokenizes on its own) and `limit=<same 1..20 clamp as the keyword
path>`. Response: the standard `HistoryEventListResponse` envelope
(`{ events: [...], has_more }`); each event carries `id`, `session_id`,
`content`/`snippet`, and a `rank` (cosine similarity, 0..1) from Stash.

**Flag (schema default off).** Per-project `stashVectorSearch` boolean, default `false`. It has a
Settings control since RUFU-1313 (2026-12-03): Settings → Memory → "Stash semantic recall", rendered
only when the backend is Stash. `stashUrl` also has a row; `stashApiKey` still has none (its primary
value lives in the global secrets store). Threaded
through `resolveMemoryBackend` into the materialized backend; the shared
registry default instance always stays off. Default-off = zero behavior
change until an operator enables it.

**Multi-word-only rule (D2).** The vector attempt runs only when the flag is
on AND the trimmed raw query has ≥2 whitespace-separated tokens. Single-word
queries stay keyword-only (exact-token FTS is the best single-token baseline).

**Fallback + negative-cache semantics.** On ANY vector failure — network
error/timeout, non-2xx, malformed body, or an empty vector result list —
`search()` falls through to the RUFU-121 keyword path **byte-identical**
(normalized `q`, legacy empty-query URL, limit cap, fail-closed `[]`). A
per-process negative capability cache (baseUrl-keyed, TTL 1h, test seam
`__resetVectorCapabilityCacheForTests`) suppresses further vector attempts
only after *definitive* refusals — 404 (unpatched server), 405, 501,
503 (embedder unconfigured), and since RUFU-994 also 401/403 (a refused or
absent credential: repeating it each turn produced 2 334 x 401 from one
process while reading as an empty memory store); 422/500 and network errors
are never cached, so the vector path retries on the next call. The keyword
path is never suppressed by this cache, so keyword recall still runs every
turn and recovers immediately once a key resolves — only the vector attempt
waits for the window to expire.

**Score-scale caveat (D5).** Vector `score` = response `rank` (cosine
similarity, 0..1; missing/non-finite → 1.0). The keyword path no longer
keeps positional scores when the server supplies rank/score: it maps to a
comparable 0..1 scale (see §3.3.2), so keyword and vector hits share one
scale and the RUFU-120 single-threshold min-score filter can rank both.
The residual scale difference is the positional fallback (2.0 first hit,
1.0 thereafter) only — exercised by undeployed servers that supply neither
field.

**Upstream dependency.** The semantic-search endpoint is deployed and
answering, as measured 2026-12-03/04: an unauthenticated probe through the
frontend proxy answered `HTTP 401 (route exists, auth-gated)`, and
authenticated semantic-search queries answered `200` on 18/18 attributed
queries (banner 2026-12-03/04, RUFU-1313/RUFU-1337 lineage, in
`docs/research/stash-vector-search-evaluation.md`). What is NOT verified from
this repository: whether the upstream Stash branch
`fusion-rufu-126-sessions-semantic-search` (plus `sentence-transformers` in
requirements and a history-event embedding backfill task) has been merged
upstream — the measurement covers the deployed route's answering behavior, not
its source. Against an unpatched server the vector path 404s and falls back
transparently (once negatively cached per process); that sentence stays true as
a conditional. Operator rollout steps (image rebuild with the embedder,
backfill, verification, flag enablement) are checklist form in
`docs/research/stash-vector-search-evaluation.md`.

<!--
FNXC:MemoryPluginContract 2026-12-16-03:37:
RUFU-1494 corrected this section's blanket present-tense claim "not yet merged or deployed" for the semantic-search branch. It was falsified by the authenticated 2026-12-03/04 probes (401 route-exists on the unauthenticated leg, 200 on 18/18 attributed authenticated queries). The old sentence is kept as labelled history below, per the RUFU-1350 discipline: a present-tense deployment claim is only ever as true as the probe that measured it, and "not measured" must be written as "not measured", never guessed in either direction.

History (pre-2026-12-16 wording): "The endpoint ships in a local Stash branch (fusion-rufu-126-sessions-semantic-search, plus sentence-transformers in requirements and a history-event embedding backfill task) — **not yet merged or deployed**." -->

#### 3.3.2 Stash keyword-search scoring (RUFU-133)

`StashMemoryBackend.search` maps every keyword hit to a **comparable 0..1
relevance score** — the D5 companion to the §3.3.1 vector path, so the
RUFU-120 client-side min-score filter can rank weak keyword hits against
weak vector hits (cosine similarity, 0..1) with one threshold.

**Three-tier mapping.** Per hit, in precedence order:

1. **Server score** — the response item's `score` field when present and
   usable (finite number, or a numeric string), clamped into [0,1]. A
   server score beats `rank` on the same item.
2. **Rank normalized** — otherwise the raw FTS `rank` (Stash `ts_rank`)
   divided by the max usable rank across the WHOLE result set (top hit =
   exactly 1.0; ts_rank is only meaningful relative to the result set),
   clamped into [0,1].
3. **Positional fallback** — otherwise the pre-RUFU-133 positional scores
   (2.0 first hit, 1.0 thereafter), for servers that supply neither field.

`maxRank == 0` (all ranks zero or missing) forces tier 3 with no
divide-by-zero; out-of-range values are clamped into [0,1] at every tier.

**Undeployed server shape is byte-identical.** Until the score field ships
in a deployed Stash image, responses carry neither `rank` nor `score` and
tier 3 applies — behavior is byte-identical to the pre-RUFU-133 positional
mapping (pinned by the RUFU-121 URL-contract and RUFU-133 test blocks in
`packages/core/src/memory/__tests__/memory-backend-stash.test.ts`).

**Upstream dependency.** The additive `score` field (normalized ts_rank,
response-model-only — no DB column, no migration) ships on the upstream Stash
branch `fusion-rufu-133-keyword-score` (handoff note: RUFU-133 task doc
`stash-handoff`). The Fusion side of this feature — the three-tier 0..1
mapping above — is merged into Fusion `main` (changeset
`.changeset/rufu-133-stash-keyword-score.md`). Deliberately NOT claimed here:
whether the branch has been merged upstream, and whether the deployed Stash
image carries the additive `score`/`rank` fields — neither was measured from
this repository (both are "not measured", not "not shipped"). Once a deployed
image supplies the fields, `search()` automatically uses tiers 1/2 — no
Fusion change required.

<!--
FNXC:MemoryPluginContract 2026-12-16-03:37:
RUFU-1494 corrected this section's blanket present-tense claim "not yet merged or deployed" for the keyword-score branch. Measured state as of 2026-12-16: the Fusion-side three-tier mapping is merged into main (changeset + shipped code); the upstream merge state and the deployed image's field presence are UNMEASURED, and the correction says so instead of guessing. The conditional "Once an image built from that branch is deployed..." stays true as a conditional and was kept.

History (pre-2026-12-16 wording): "The additive score field ... ships on the local Stash branch fusion-rufu-133-keyword-score — **not yet merged or deployed** (handoff note: RUFU-133 task doc stash-handoff)." -->

### 3.4 Registry Contract (Function-Based)

```ts
registerMemoryBackend(backend: MemoryBackend): void
getMemoryBackend(type: string): MemoryBackend | undefined
listMemoryBackendTypes(): string[]
```

Backends are stored in a module-level `Map<string, MemoryBackend>`. Built-ins are registered at module load.

### 3.5 Resolution Contract

```ts
export const MEMORY_BACKEND_SETTINGS_KEYS = {
  MEMORY_BACKEND_TYPE: "memoryBackendType",
} as const;

export const DEFAULT_MEMORY_BACKEND = "qmd";

export function resolveMemoryBackend(settings?: { memoryBackendType?: string }): MemoryBackend
```

Resolution chain:
1. Configured `memoryBackendType` (if registered)
2. `DEFAULT_MEMORY_BACKEND` (`"qmd"`)

### 3.6 Layered Memory Operations

The layered memory workspace helpers in `memory-backend.ts` provide:

- Workspace bootstrap: `ensureOpenClawMemoryFiles()`
- File listing: `listProjectMemoryFiles()`
- Validated file access: `readProjectMemoryFile()`, `writeProjectMemoryFile()`
- Path helpers: `memoryLongTermPath()`, `dailyMemoryPath()`, `memoryDreamsPath()`

Allowed workspace files are constrained to:

- `.fusion/memory/MEMORY.md`
- `.fusion/memory/DREAMS.md`
- `.fusion/memory/YYYY-MM-DD.md`
- `.fusion/memory/ARCHIVE-YYYY-MM-DD.md` — **readable, never writable** (RUFU-665). This is the cold tier
  budget maintenance retires the oldest whole `## ` sections into, verbatim. Every read path accepts it
  (listing, get, search, including the `qmd` hit-normalization lane); every write path refuses it, so a
  plugin cannot rewrite the verbatim record. Budget maintenance is the only writer and it writes the file
  directly rather than through this contract.

### 3.7 Prompt Instruction Context Contract

`resolveMemoryInstructionContext(settings?)` in `project-memory.ts` currently resolves as:

| Condition | `backendType` | `instructionPathHint` | Behavior |
|---|---|---|---|
| `memoryEnabled === false` | `disabled` | `null` | No memory instructions |
| `memoryBackendType === "file"` | `file` | `.fusion/memory/MEMORY.md` | Explicit path-aware read/write instructions |
| `memoryBackendType === "readonly"` | `readonly` | `null` | Read-only instruction set |
| `memoryBackendType === "qmd"` or unknown | `qmd` | `null` | Backend-aware generic instructions |

### 3.8 File Compatibility & Source-of-Truth Semantics

#### 3.8.1 Canonical source-of-truth

- Canonical layered workspace: `.fusion/memory/`
- Canonical long-term file: `.fusion/memory/MEMORY.md`
- Cold tier for retired long-term sections: `.fusion/memory/ARCHIVE-YYYY-MM-DD.md` (flat sibling, one file
  per retirement day, appended by later sweeps). It reports the `long-term` layer — it is retired
  long-term content — and is never itself a maintenance target, so the byte budget cannot be relocated
  onto the archive (RUFU-665).
- Runtime path validation rejects non-layered legacy requests

#### 3.8.2 QMD stale-index normalization scope

QMD search result normalization may remap stale indexed paths to canonical layered paths so search results remain consumable. This normalization does not re-enable legacy read/write APIs.

#### 3.8.3 Dashboard and API path constraints

Dashboard memory routes must remain rooted in project-scoped memory APIs:

- `/api/memory` uses backend-aware read/write (`readMemory`, `writeMemory`)
- `/api/memory/file` uses validated layered file operations (`MEMORY.md`, `DREAMS.md`, daily files)
- Read-only backends must reject writes with `READ_ONLY`

#### 3.8.4 Prompt compatibility matrix

| Backend | Read behavior | Write behavior | Instruction style |
|---|---|---|---|
| `qmd` (default) | Delegated file read | Delegated file write + qmd refresh schedule | Generic backend-aware instructions, no fixed path hint |
| `file` | Direct canonical file read | Direct canonical file write | Explicit `.fusion/memory/MEMORY.md` path hint |
| `readonly` | Empty/non-throw read semantics | Throws `READ_ONLY` | Read-only instructions only |

#### 3.8.5 Insight extraction relationship

Insight extraction is a separate subsystem that currently uses:

- Working source: `.fusion/memory/MEMORY.md`
- Insight output: `.fusion/memory/memory-insights.md`
- Audit output: `.fusion/memory/memory-audit.md`

It is related to, but not equivalent to, backend selection and prompt instruction logic.

---

## 4. Migration Strategy + Compatibility Guardrails

### 4.1 Migration Phase Status

| Phase | Task(s) | Status |
|---|---|---|
| Core backend contract + built-ins | FN-1418 | Complete |
| Engine backend-aware prompt integration | FN-1419 | Complete |
| Dashboard backend-aware memory integration | FN-1420 | Complete |
| Path/backend reconciliation umbrella | FN-2087 | Complete |
| Reconciliation implementation slices | FN-2131, FN-2132, FN-2133, FN-2134 | Complete |

### 4.2 Must-Not-Break Invariants

1. Canonical long-term layered memory remains `.fusion/memory/MEMORY.md`.
2. Legacy top-level memory requests are not part of the runtime API contract.
3. Runtime backend selection remains keyed by `memoryBackendType`.
4. `DEFAULT_MEMORY_BACKEND` remains `"qmd"` unless explicitly changed in code + docs.
5. Prompt instruction behavior remains backend-dependent via `resolveMemoryInstructionContext()`.
6. Missing working-memory reads degrade gracefully to empty string where contract requires.

### 4.3 Resolution Fallback Chain

1. Use configured backend type if registered.
2. Otherwise fall back to `DEFAULT_MEMORY_BACKEND` (`"qmd"`).
3. For `qmd` search failures/unavailability, fall back to local layered file search.

### 4.4 Compatibility Matrix

| Concern | Required Behavior |
|---|---|
| Settings persistence | Unknown `memoryBackendType` may be persisted, but runtime still falls back safely |
| Read-only backend | Writes fail with typed `READ_ONLY` error |
| Legacy upgrades | Runtime memory APIs ignore legacy top-level paths and operate on layered files only |
| Memory file APIs | Must enforce workspace-relative path validation and project root boundaries |
| Prompt generation | Must honor `memoryEnabled` toggle and backend-aware instruction context |

### 4.5 Test Coverage Verification Checklist

Contract-critical behavior is covered by:

- `packages/core/src/memory-backend.test.ts`
  - built-in backends (`file`, `qmd`, `readonly`)
  - registry helpers and `resolveMemoryBackend()` default/fallback behavior
  - layered workspace helpers (`ensureOpenClawMemoryFiles`, list/get/write, path validation)
- `packages/core/src/project-memory.test.ts`
  - canonical long-term path bootstrap/read behavior
  - `resolveMemoryInstructionContext()` branching
  - planning/execution/reviewer instruction generation per backend
- `packages/core/src/store.test.ts`
  - memory bootstrap behavior when memory is enabled/disabled and toggled
- Engine planning and executor tests
  - memory instruction injection behavior by settings/backend

---

## 5. Downstream Task Alignment

This contract should remain aligned with:

- [Architecture](./architecture.md)
- [Contributing](./contributing.md)
- [Settings Reference](./settings-reference.md)
- [Docs README](./README.md)

If backend contract behavior changes in source, update these docs in the same change.

---

*Last updated: 2026-04-19*

## Recall layer

The project-scoped recall store records durable `decision`, `preference`, and `solution` entries with content, tags, source provenance (`taskId`, `agentId`, `sessionId`, and origin), timestamps, and optional knowledge-graph node ids. `appendRecall` normalizes content (trim/lowercase/whitespace collapse/trailing punctuation removal) and rejects an exact normalized hash or Jaccard token similarity of at least `0.9` among the 200 most-recent same-kind records. That candidate window is intentionally bounded: an older exact twin is not visible to the in-memory classifier.

Writes hold a transaction advisory lock keyed by `(project, kind)` across candidate lookup and insert, which serializes the read-then-write near-duplicate decision without contending unrelated kinds or projects. The named `(project_id, kind, content_hash)` constraint is only an exact-hash backstop: `ON CONFLICT DO NOTHING` keeps the transaction usable for its in-transaction re-read when an exact twin is outside the bounded window (or a bypassing importer races the write). A raising unique insert would abort the transaction, and the constraint cannot catch near duplicates.

`searchRecall` uses deterministic keyword scoring and one shared `clampRecallSearchLimit` (default 10, maximum 50) for keyword, vector, degradation, and list paths. A caller may supply a per-call `RecallVectorSearchProvider` to rank—never fetch, write, or filter—the already project-scoped, kind/tag-filtered candidate set. There is no provider registry, setting, default implementation, or embedding dependency. `mode: "vector"` is returned only for a successful provider result containing a resolvable candidate; missing, throwing, empty, or unknown-only providers degrade to keyword mode while `capabilities.vector` remains true when a provider was supplied. Provider limits are advisory: the store discards unknown ids, keeps each duplicate id's highest score, ranks, then applies the same clamped limit after ranking.

Prompt builders may append a `### Recalled Context` section capped at 800 UTF-8 bytes; the budget includes its separator, heading, lines, and trailing newline, and never truncates pre-existing instructions. This task adds no MCP/tool surface, automatic capture, consolidation, agent pre-steering, or knowledge-graph integration; those remain later work.
