/*
FNXC:SpecHeaderOwnership 2026-12-10-22:55 (RUFU-910):
The `**Created:**` header of a generated PROMPT.md is a STORE-OWNED field: it must equal the
card row's own creation date, never a date the model authored. Measured 2026-11-08 census of
the whole board: 279 of 788 planned cards disagreed with their own task.json `createdAt`
(158 future-dated, largest +22 days), and the same wrong constant reappeared on cards created
days apart — the value travelled as shared template context, not as a per-card time read.
This module is the ONE deterministic renderer of the field: it copies the truth from the row
and is called at every seam that publishes PROMPT.md.

Three-case rule, applied only inside the HEADER REGION (the document prefix before the first
`## ` H2 heading, or the whole document when no H2 exists):
(a) a line matching `**Created:**` gets only its value rewritten to the row's UTC date;
(b) no Created line but a `**Size:** S|M|L` line present -> insert the Created line before it;
(c) every other document — including every bootstrap stub — is returned BYTE-IDENTICAL.

The header-region restriction is load-bearing for (c): `isBootstrapPromptStub` classifies
unplanned cards by byte-exact comparison, and imported GitHub issue bodies quote
`**Created:** ...` inside their `## Repro` sections (documented in task-store/comments.ts).
A whole-document regex would edit those stubs and silently mark unplanned cards as specified.

Never invent: an absent or unparseable `createdAt` returns the input unchanged. Never format
through local time: the value is the literal `YYYY-MM-DD` prefix of the ISO instant, matching
the existing `createdAt.split("T")[0]` convention the reference renderers already use.
*/

/**
 * Header fields whose truthful value is owned by the task row, not by the model that writes
 * the spec. `Created` is the only field stamped today; `Revised` and `Size` are deliberately
 * NOT in this set: `Size` flows prompt-to-row (triage.ts parses it back onto `task.size`), and
 * `Revised` has no code author and no truthful source yet — a future `Revised` stamp must
 * attach to this constant, not fork a second policy.
 */
export const STORE_OWNED_SPEC_HEADER_FIELDS = ["Created"] as const;

/** ISO instants are `YYYY-MM-DDTHH:mm:ss...`; the date prefix is already the UTC date. */
const ISO_STAMP_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})T/;

/**
 * Render the `YYYY-MM-DD` UTC date of a store `createdAt` instant. Pure string extraction:
 * no Date, no timezone conversion, so a 23:5xZ stamp can never roll to the local next day.
 * Returns null for absent or unparseable input — callers must then leave the document alone.
 */
export function utcDateOfStoreStamp(createdAt: string | null | undefined): string | null {
  if (typeof createdAt !== "string") return null;
  const match = ISO_STAMP_DATE_PREFIX.exec(createdAt);
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

const CREATED_LINE = /^\*\*Created:\*\*[ \t]*(.*)$/m;
const SIZE_LINE = /^\*\*Size:\*\*\s+(S|M|L)\b/m;

/** The header region ends at the first H2 heading; metadata lives above it in every real spec. */
function headerRegionEnd(promptMarkdown: string): number {
  const h2 = /^##\s/m.exec(promptMarkdown);
  return h2 ? h2.index : promptMarkdown.length;
}

/**
 * Stamp the `**Created:**` header of `promptMarkdown` with the store-owned date derived from
 * the card row's `createdAt`. Idempotent: applying it twice equals applying it once, and a
 * document with no Created/Size metadata shape is returned byte-identical.
 */
export function applySpecCreatedHeader(promptMarkdown: string, createdAt: string | null | undefined): string {
  const date = utcDateOfStoreStamp(createdAt);
  if (!date) return promptMarkdown;

  const regionEnd = headerRegionEnd(promptMarkdown);
  const region = promptMarkdown.slice(0, regionEnd);

  // (a) A Created line exists in the header region: rewrite only its value.
  const created = CREATED_LINE.exec(region);
  if (created) {
    const line = created[0];
    const value = (created[1] ?? "").trim();
    if (value === date) return promptMarkdown; // already truthful; keep bytes untouched
    const repaired = region.replace(line, `**Created:** ${date}`);
    return repaired + promptMarkdown.slice(regionEnd);
  }

  // (b) No Created line but a Size metadata line: insert Created before it.
  const size = SIZE_LINE.exec(region);
  if (size) {
    const inserted = region.replace(size[0], `**Created:** ${date}\n${size[0]}`);
    return inserted + promptMarkdown.slice(regionEnd);
  }

  // (c) No header metadata shape at all (bootstrap stubs, headerless seeds): byte-identical.
  return promptMarkdown;
}