/*
FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307):
A generation defect lets a model substitute a look-alike glyph from another script into the MIDDLE of a
Slovak word and leave the rest of the word intact. Measured 2026-09-22..2026-09-24 across two lanes and two
agents: seven cards carried Han code points in `title`/`description` (RUFU-266/269/270/285/295/297/298 — on
RUFU-295 `U+521B U+5EFA` replaced the "vytvara" stem while the "-uje" ending survived), and shared project
memory carried `U+8DDF U+8FDB`. Memory is loaded into every agent prompt, so damaged text re-entered later
sessions. No write path validated character content at all.

FNXC:AgentTextCharsetAgreement 2026-12-12-13:21 (RUFU-1020, Route A — the decision is recorded on the card,
not re-decided here): this module used to decide by an enumerated code-point roster (printable ASCII, the
newline pair, and a Slovak diacritic letter list), which disagreed with the repository's own tracked-text
gate `scripts/check-nonlatin-tracked-text.mjs` (the enforcement of the AGENTS.md rule "Tracked Text Carries
No Letter Outside The Latin Script"). The disagreement produced 90 percent of the guard's output as
self-generated noise: em dashes, arrows, and typographic quotes — glyphs AGENTS.md explicitly blesses as
non-violations, and which every mandated `PROMPT.md` heading requires — were warned about on every plan
write. The decision rule is now the SAME three-clause script test the sibling gate uses: printable ASCII and
the newline pair stay explicit; any Latin-script letter is allowed (Czech, Polish, and every other Latin
diacritic included — an accepted consequence recorded on the card); any Script=Common non-control character
is allowed (dashes, arrows, quotes, ellipsis, math symbols, emoji); every other true letter (Han, Hiragana,
Katakana, Hangul, Cyrillic, Greek, Hebrew, Arabic, Thai, Devanagari, ...) is refused exactly as before. The
pinned agreement corpus in both test files (`agent-text-charset.test.ts` and
`scripts/__tests__/check-nonlatin-tracked-text.test.mjs`) makes future drift a red build.

Two properties stay load-bearing:

1. The check is an INCLUSION test, never a deny-list ("everything except ..."). The enumerated Slovak roster
   survives only as the exported guaranteed-subset corpus `AGENT_TEXT_GUARANTEED_SLOVAK_ROSTER` that the
   roster test rebuilds itself from; it no longer decides anything (operator requirement 2: legitimate
   diacritics may never be erased by a widening).
2. The check is pure — no store, no I/O — so every surface that shows agent text to the operator can call
   the same predicate and cannot drift. Callers own their local refusal shape (tool `ERROR:` text, CLI
   `{ isError: true }`, or save-with-warning on the PROMPT.md lane).

Deliberate rejections worth naming, because each one has looked like over-reach: Tab (U+0009) and every
other control character except LF/CR are still rejected. This is a local hygiene extra with NO cross-gate
counterpart — the sibling gate has no control-character clause — and it stays because operator-visible
prose is single-run text and a stray tab is a paste artifact, not content. Non-Latin prose that must
survive is written as `U+XXXX` notation, which is exactly how the incident evidence above is written.
See docs/agents.md.
*/

/**
 * The Slovak diacritic letters the original enumerated roster allowed. They are now a GUARANTEED SUBSET of
 * the accepted set (the rule accepts every Latin-script letter), kept exported so the roster test rebuilds
 * itself from the source of truth instead of retyping letters, and so the widening of RUFU-1020 is provably
 * not a narrowing of what Slovak prose may carry (operator requirement 2).
 */
export const AGENT_TEXT_GUARANTEED_SLOVAK_ROSTER = {
  /** The lowercase diacritic letters. */
  lower: "áäčďéíĺľňóôŕšťúýž",
  /** The uppercase counterparts. */
  upper: "ÁÄČĎÉÍĹĽŇÓÔŔŠŤÚÝŽ",
} as const;

/*
FNXC:AgentTextCharsetAgreement 2026-12-12-13:21 (RUFU-1020):
The three clause regexes below mirror the sibling gate's NON_LATIN_LETTER contract. They are deliberately
NON-GLOBAL (no `g`/`y` flag): `RegExp.prototype.test` on a global regex is stateful (it advances lastIndex
between calls), which would silently skip characters on a shared module-level literal. Keep it that way.
*/

/** Clause 2: any Latin-script letter in any diacritic combination (Slovak, Czech, Polish, ...). */
const LATIN_SCRIPT_CLAUSE = /\p{Script_Extensions=Latin}/u;
/** Clause 3a: Script=Common — script-less letters, symbols, and decorations (dashes, arrows, emoji). */
const COMMON_SCRIPT_CLAUSE = /\p{Script=Common}/u;
/** Clause 3b exclusion: control characters stay refused except the newline pair (Tab is a paste artifact). */
const CONTROL_CHAR_CLAUSE = /\p{Cc}/u;
/** Fast path: any code point OUTSIDE printable ASCII plus CR/LF. One test over the whole text. */
const NON_ASCII_PRESENT = /[^ -~\n\r]/;

/** A disallowed code point found in agent text, plus where it first appeared. */
export interface AgentTextDisallowedChar {
  /** 0-based index of the FIRST occurrence of this code point (UTF-16 index, matching `indexOf`). */
  index: number;
  /** The offending code point in uppercase `U+XXXX` notation. Never the raw character. */
  codePoint: string;
}

/** Distinct disallowed code points enumerated in a rejection sentence before collapsing to a `+N more` tail. */
export const AGENT_TEXT_REJECTION_MAX_ENUMERATED = 12;

/** Format a code point the way every surface reports it: `U+521B`, uppercase hex, minimum 4 digits. */
export function formatAgentTextCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** True when a single code point is on the allowlist. See the module FNXC block for the clause order. */
function isCodePointAllowed(codePoint: number): boolean {
  // Clause 1: printable ASCII (U+0020-U+007E) and the newline pair (U+000A/U+000D).
  if ((codePoint >= 0x0020 && codePoint <= 0x007e) || codePoint === 0x000a || codePoint === 0x000d) {
    return true;
  }
  const ch = String.fromCodePoint(codePoint);
  // Clause 2: any Latin-script letter. `Script_Extensions=Latin` covers composed and extended ranges.
  if (LATIN_SCRIPT_CLAUSE.test(ch)) return true;
  // Clause 3: Script=Common characters (script-less dashes, arrows, quotes, ellipsis, math, emoji) — but
  // never a control character: Tab and friends stay a deliberate local hygiene extra (see FNXC block).
  if (COMMON_SCRIPT_CLAUSE.test(ch) && !CONTROL_CHAR_CLAUSE.test(ch)) return true;
  return false;
}

/**
 * Find every disallowed code point in `text`, one entry per DISTINCT code point at its first index.
 *
 * Deduplicated because the useful signal for a rewriting agent is "these letters are wrong", not a 400-entry
 * list of the same Han letter repeated across a paragraph. The full list is never truncated here — the
 * formatter caps the enumeration and always reports the total count.
 *
 * Returns an empty array for `""` and for `undefined`/`null`: emptiness is upstream validation's job, and an
 * absent optional field must not be reported as a charset violation.
 */
export function findDisallowedAgentTextChars(
  text: string | null | undefined,
): AgentTextDisallowedChar[] {
  if (typeof text !== "string" || text.length === 0) return [];

  // Fast path (RUFU-1020): a pure-ASCII plan or summary costs one regex test, not three per code point.
  // Tab is NOT ASCII-printable here, so a tab-carrying text falls through to the full scan and is refused.
  if (!NON_ASCII_PRESENT.test(text)) return [];

  const firstSeen = new Map<number, number>();
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    if (!isCodePointAllowed(cp) && !firstSeen.has(cp)) firstSeen.set(cp, i);
    // Surrogate pair (emoji, rare CJK extensions): consume both UTF-16 units so the index stays aligned.
    i += cp > 0xffff ? 2 : 1;
  }

  // Emit ordered by first index so the rejection sentence reads in text order.
  return [...firstSeen.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([codePoint, index]) => ({ index, codePoint: formatAgentTextCodePoint(codePoint) }));
}

/** True when every code point in `text` is on the allowlist (empty/absent text is allowed). */
export function isAgentTextAllowed(text: string | null | undefined): boolean {
  return findDisallowedAgentTextChars(text).length === 0;
}

/**
 * The allowlist described for an agent that has to rewrite its text, without naming any file or symbol.
 * Plain ASCII only, so the sentence itself never trips the guard it describes.
 */
export function describeAgentTextAllowlist(): string {
  return "printable ASCII, the newline pair, any Latin-script letter with any diacritic, and script-less characters such as dashes, arrows, typographic quotes, ellipses, math symbols, and emoji (Tab and other control characters except newline stay rejected)";
}

/**
 * The rejection sentence every guarded surface reports, minus that surface's local prefix convention
 * (`ERROR: `, `REFUSED: `, or a `WARNING` suffix). Names at most
 * {@link AGENT_TEXT_REJECTION_MAX_ENUMERATED} distinct code points with their indices and always the total,
 * so an agent can locate and rewrite the offenders without the message scaling with document size.
 */
export function formatAgentTextRejection(field: string, findings: AgentTextDisallowedChar[]): string {
  const named = findings.slice(0, AGENT_TEXT_REJECTION_MAX_ENUMERATED);
  const rest = findings.length - named.length;
  const listed = named.map((f) => `${f.codePoint} (index ${f.index})`).join(", ");
  const tail = rest > 0 ? `, +${rest} more` : "";
  return `Agent text rejected: field "${field}" contains ${findings.length} disallowed code point(s): ${listed}${tail}. Allowed: ${describeAgentTextAllowlist()}. Rewrite with allowed characters and retry.`;
}

/**
 * Thrown by {@link assertAgentTextAllowed}. Exported so a route that reaches the assertion through a shared
 * chokepoint (the CLI's `fn_task_create`, which imports `createAgentTask` from `@fusion/engine`) can catch
 * this ONE type and convert it to its own tool-error result instead of letting an exception escape `execute`.
 */
export class AgentTextCharsetError extends Error {
  readonly field: string;
  readonly findings: AgentTextDisallowedChar[];
  readonly rejection: string;

  constructor(field: string, findings: AgentTextDisallowedChar[]) {
    const rejection = formatAgentTextRejection(field, findings);
    super(rejection);
    this.name = "AgentTextCharsetError";
    this.field = field;
    this.findings = findings;
    this.rejection = rejection;
  }
}

/**
 * Throw {@link AgentTextCharsetError} when `text` carries a disallowed code point.
 *
 * For lanes where rejection is the whole answer. The PROMPT.md lane deliberately does NOT use this — it
 * persists with a warning plus an audit row, because refusing a plan write dead-locks the card lifecycle.
 */
export function assertAgentTextAllowed(field: string, text: string | null | undefined): void {
  const findings = findDisallowedAgentTextChars(text);
  if (findings.length > 0) throw new AgentTextCharsetError(field, findings);
}
