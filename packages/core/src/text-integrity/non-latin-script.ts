/*
FNXC:StoredTextCharset 2026-12-15-13:50 (RUFU-1098):
One rule, one file, three consumers. The tracked-file sentinel
(scripts/check-nonlatin-tracked-text.mjs, RUFU-324) owned the violation class inline; the stored-text
guard and the report-only census in this card consume the SAME classification extracted here, so the
repository gate, the runtime guard and the census cannot drift apart. The rule is DATA
(non-latin-rule.json beside this module): a three-clause violation regex (a true letter, NOT
Script_Extensions=Latin, NOT Script=Common) plus a script-name range table used for reporting only.

The three-clause contract is inherited verbatim from RUFU-324 and must not be widened or narrowed
here: script-less decorative letterlike glyphs (information source, math alphanumeric blocks) are
Script=Common and stay clean; emoji, arrows, checkmarks and digits are not letters and are never
violations; Slovak/Czech/French/Vietnamese/Turkish diacritics are Latin and stay clean. There is
deliberately NO global CJK ban — legitimate other-language content is expressed through reasoned
allowlists at each consumer (the sentinel's ALLOWLIST, the census's source allowlist), never by
banning a script outright.

This module is pure: no store, no fs, no I/O. The rule JSON is imported statically (bundlers inline
it; tsconfig resolveJsonModule makes tsc emit it beside the output) — core must NEVER read it by
runtime path, because the published CLI bundles core and cannot resolve a source path.
*/

/*
FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098):
The import attribute is load-bearing twice over: tsc under NodeNext refuses a JSON import without it,
and Node's own ESM loader refuses the emitted import without it too. The bundler (tsup/esbuild)
inlines the JSON, so the published CLI never resolves this path at runtime — only scripts/*.mjs read
the rule file from source, via scripts/lib/nonlatin-detection.mjs.
*/
import rule from "./non-latin-rule.json" with { type: "json" };

/**
 * The violation class: a true letter whose Script_Extensions exclude Latin and which carries a real
 * script (not Script=Common decorative letterlike/math glyphs). Built from the rule file so the
 * sentinel, this guard and the census share ONE literal. NON-GLOBAL on purpose: `RegExp.prototype.test`
 * on a global regex is stateful and a shared module-level literal would silently skip characters.
 */
export const NON_LATIN_LETTER: RegExp = new RegExp(rule.violationClass.source, rule.violationClass.flags);

/** A non-Latin letter found in text: one entry per DISTINCT code point at its first index. */
export interface NonLatinFinding {
  /** 0-based UTF-16 index of the FIRST occurrence of this code point (matches `indexOf` semantics). */
  index: number;
  /** The offending code point in uppercase `U+XXXX` notation. Never the raw character. */
  codePoint: string;
  /** Human-readable script name for the report (e.g. "Han", "Cyrillic"); "non-Latin script" if unmapped. */
  script: string;
}

/** Distinct code points enumerated in a rejection/notice sentence before collapsing to a total. */
export const MAX_REPORTED_NON_LATIN_FINDINGS = 20;

interface ScriptRange {
  lo: number;
  hi: number;
  name: string;
}

const SCRIPT_RANGES: ScriptRange[] = rule.scriptRanges.map((range) => ({
  lo: parseInt(range.lo, 16),
  hi: parseInt(range.hi, 16),
  name: range.name,
}));

/** Human-readable script name for a code point (report text only; detection never consults it). */
export function nonLatinScriptName(codePoint: number): string {
  for (const { lo, hi, name } of SCRIPT_RANGES) {
    if (codePoint >= lo && codePoint <= hi) return name;
  }
  return "non-Latin script";
}

/** Format a code point the way every surface reports it: `U+4F9D`, uppercase hex, minimum 4 digits. */
export function formatNonLatinCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

/**
 * Find every non-Latin letter in `text`, one entry per DISTINCT code point at its first index, ordered
 * by first appearance. Surrogate pairs (astral Han extensions, emoji) consume both UTF-16 units so the
 * reported index stays aligned with `indexOf`.
 *
 * Returns an empty array for `""` and for `undefined`/`null`: emptiness is upstream validation's job,
 * and an absent optional field must not be reported as a charset violation.
 */
export function findNonLatinLetters(text: string | null | undefined): NonLatinFinding[] {
  if (typeof text !== "string" || text.length === 0) return [];

  const firstSeen = new Map<number, number>();
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    // One RegExp test per candidate code point; the fast path (whole-text test) belongs to callers
    // that scan large documents, this seam is per-write and its inputs are single messages.
    if (!firstSeen.has(cp) && NON_LATIN_LETTER.test(String.fromCodePoint(cp))) firstSeen.set(cp, i);
    i += cp > 0xffff ? 2 : 1;
  }

  return [...firstSeen.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([codePoint, index]) => ({
      index,
      codePoint: formatNonLatinCodePoint(codePoint),
      script: nonLatinScriptName(codePoint),
    }));
}

/** True when `text` carries no non-Latin letter (empty/absent text is clean). */
export function isNonLatinFree(text: string | null | undefined): boolean {
  return findNonLatinLetters(text).length === 0;
}

/**
 * The rejection sentence every guarded surface reports, minus the surface's local prefix convention.
 * Names the offending field, at most {@link MAX_REPORTED_NON_LATIN_FINDINGS} distinct code points with
 * their index and script, and always the total, so an operator or a rewriting agent can locate and
 * rewrite the offenders without the message scaling with text size. The sentence NEVER contains a raw
 * offending character — only `U+XXXX` notation — so the refusal itself stays inside the rule.
 */
export function formatNonLatinRejection(
  field: string,
  findings: NonLatinFinding[],
  prefix = "Text rejected",
): string {
  const named = findings.slice(0, MAX_REPORTED_NON_LATIN_FINDINGS);
  const rest = findings.length - named.length;
  const listed = named.map((f) => `${f.codePoint} (index ${f.index}, ${f.script})`).join(", ");
  const tail = rest > 0 ? `, +${rest} more` : "";
  return `${prefix}: field "${field}" contains ${findings.length} non-Latin letter(s): ${listed}${tail}. Every Latin-script letter with any diacritic and every script-less character (dashes, arrows, quotes, ellipsis, math symbols, emoji) is allowed. Rewrite the wording and retry.`;
}