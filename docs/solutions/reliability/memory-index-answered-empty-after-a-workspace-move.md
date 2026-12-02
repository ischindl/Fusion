---
category: reliability
module: memory
tags: [memory, qmd, retrieval, workspace-move, collection, truthfulness, fn_memory_search, fn_memory_get]
problem_type: correctness
applies_when: Changing how the qmd project-memory lane registers, verifies, or reports an index, or how a memory read reports failure
---

# A moved workspace left the project memory index answering empty (RUFU-927)

## Symptom

On a workspace that had been moved or renamed, project memory looked like a project that remembered
nothing.

- An agent calling `fn_memory_search` on a project whose memory is full of relevant prose got `[]`, or got
  rows from the file/agent lanes with no hint that the project lane had failed.
- `fn_memory_get` answered `0 total lines` for a file that exists and had become unreadable.
- Settings → Memory reported the memory backend as healthy and `qmd` as installed. Nothing anywhere said
  the project index was the problem, so the diagnosis needed a database or a shell and a human.

The operator's own measurement, taken on the host that motivated the card:

```text
qmd collection list  ->  fusion-memory-fusion-80a31f060f1e   /home/schindler/fusion/.fusion/memory
live workspace roots ->  /home/schindler/git/Fusion   and   /home/schindler/git/Fusion/.fusion/worktrees/*
```

The registered path no longer existed. Every project-lane read that workspace made was pointed at it.

## Root cause

Two independent defects, one in the index and one in the reporting, and the second is why the first was
invisible for as long as it was.

**1. The collection name is keyed on the absolute workspace root.** `qmdMemoryCollectionName(absRoot)` is a
hash of the path, so a move or rename yields a *different name*, while the qmd registry still holds the
binding made from the old path. The engine registered a collection and never asked which directory qmd had
bound that name to. Three states were therefore indistinguishable from the engine's side, and all three
answered `[]`:

- no collection exists for this workspace;
- the collection exists but indexes the directory the workspace used to occupy;
- the collection answers, and the project genuinely has nothing relevant.

**2. One `catch` flattened a refusal, a fallback, and a real zero-row answer into the same `[]`.** The qmd
search lane wrapped the whole read in a single handler that swallowed every failure mode and returned an
empty list. `fn_memory_search` then rendered an empty list as "no memory found", so the sentence an agent
read was the exact opposite of what had happened: the project remembered plenty, Fusion had stopped being
able to ask it. `getProjectMemory`'s single `catch` did the same on the read side, which is why a
permissions failure printed `0 total lines`.

## Fix

**Ask the index which directory it binds to, before trusting it.** `probeQmdCollectionBinding` issues
`qmd collection show <name>` and evaluates the reported path against the live workspace's memory directory,
producing one verdict from a closed four-value set: `bound | drifted | absent | unknown`. A drifted binding
is refused rather than served, and the failure that used to vanish into `[]` is classified into
`collection-not-found | binary-missing | timeout | protocol-error`.

**Repair additively, never destructively.** `ensureQmdProjectMemoryCollection` issues `collection show`
(a read) and `collection add` (create-or-no-op) and nothing else. This is a safety invariant, not tidiness:
qmd answers `Collection '<name>' already exists.` and keeps the old path, so `add` *cannot* re-bind a name
the registry already holds, and the only commands that could are `drop`/`delete`/`remove`/`rename`/`clear`/
`wipe`/`prune`/`reset` — issuing any of them for a collection this engine did not create, on a workspace
whose move is half-finished, destroys an index nobody can rebuild. A drifted binding is therefore reported
to the operator, not "fixed" by force. The same predicate now guards agent-memory collection registration,
which used a loose `/already exists|exists/i` and so believed any failure that happened to contain the word
`exists`.

**Report the lane alongside the rows, on its own axis.** `searchWithQmd` returns rows *and* a verdict. The
verdict travels on `MemorySearchOptions.onProjectLaneDegradation` — an out-param, so an untouched caller is
byte-identical — and `fn_memory_search` prepends one sentence naming the refused lane and its remedy. It is
deliberately *not* a fourth `MemorySearchEmptyReason` code: the empty-reason vocabulary (RUFU-1012) describes
why a search that ran found nothing, and a lane that never answered is a different fact that must survive a
page that has rows. The motivating screen is exactly that: file/agent rows on screen while the project index
refused.

**Make a failed read say it failed.** `getProjectMemory` now separates what the backend *said*: `NOT_FOUND`
keeps the empty window (an absent path is not a failure, and the `readonly` contract is byte-identical), a
plain unstructured throw keeps it (RUFU-068's unreachable-remote contract, whose witness is landed), and any
other structured refusal travels as a refusal. `0 total lines` is now a measurement of a file, never a
description of a failure.

**Give the operator the same verdict the lane has.** `getQmdProjectMemoryIndexStatus` is a separate export
from the ensure path because a page that reports must not create: it issues the collection read only, never
an add, so polling cannot mutate an index someone is about to inspect. It carries the verdict, both directory
paths, the classified failure code, and `fromCache`. Settings → Memory renders it beside the existing "qmd is
not installed" line, which stays a separate fact.

## Commands the engine is allowed to issue to qmd

| Command | Why it is legal |
|---|---|
| `qmd collection show <name>` | a pure read; the verification this card is built on |
| `qmd collection add <dir> --name <name>` | additive; create-or-no-op; safe on a correct install |
| `qmd query …` | the read itself |

Everything else is out of bounds for this card's code, enforced by test rather than by convention: the
destructive set is asserted absent from every recorded argv in
`packages/core/src/__tests__/qmd-project-lane-degradation.test.ts`.

## Reproduce it

Point a collection name at a directory that is not the live root, then read:

```bash
# A collection bound to a directory the workspace no longer occupies.
mkdir -p /tmp/moved-away/.fusion/memory
qmd collection add /tmp/moved-away/.fusion/memory --name fusion-memory-$(printf %s "$PWD" | sha256sum | cut -c1-12)
```

Before this card the search lane returned `[]` and the tool said the project had nothing. Now the probe
classifies `drifted`, the read is refused with both paths named, and
`getQmdProjectMemoryIndexStatus` answers `drifted` with `reportedPath` and `memoryDir` differing.

The witnesses are
`packages/core/src/__tests__/qmd-project-lane-degradation.test.ts` (lane → tool, plus the pure-read
property of the status function),
`packages/engine/src/__tests__/memory-retrieval-degradation-surfaced.test.ts` (the tool reports a lane that
did not answer, on a page that also has rows),
`packages/engine/src/__tests__/memory-get-read-failure-surfaced.test.ts` (a failed read refuses; an empty
file still measures), and
`packages/dashboard/src/routes/__tests__/register-settings-memory-qmd-index.test.ts` (the operator surface
carries both paths and issues no repair).

## Generalize

- **A name derived from a mutable path is a stale pointer waiting to happen.** Anything keyed on an absolute
  path must either verify the binding at read time or be re-keyed on something that survives the move.
  Verifying is usually cheaper than reasoning about every rename.
- **A catch that returns the empty value is an epistemology, not an error handler.** If "found nothing" and
  "could not look" share a return value, the product will tell users the first when it means the second.
  The fix is a verdict the caller cannot lose, not a louder log line.
- **An extra axis beats a new enum member** when the two facts are orthogonal. Folding "the lane refused"
  into the empty-reason vocabulary would have been laundered by the first row the fallback returned.
- **A status surface must not mutate what it reports.** The read-only status function exists precisely
  because the mutating ensure-path was the only thing available; a dashboard poll that quietly registered an
  index would manufacture the state it claims to observe.
- **`available: true` is about a binary, never about a lane.** Capabilities and installation flags answer
  different questions than binding, and the UI had to grow the second answer to stop implying the first.
