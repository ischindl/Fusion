import { describe, expect, it } from "vitest";
import {
  AGENT_TEXT_GUARANTEED_SLOVAK_ROSTER,
  AGENT_TEXT_REJECTION_MAX_ENUMERATED,
  AgentTextCharsetError,
  assertAgentTextAllowed,
  describeAgentTextAllowlist,
  findDisallowedAgentTextChars,
  formatAgentTextCodePoint,
  formatAgentTextRejection,
  isAgentTextAllowed,
} from "../index.js";
import {
  AGENT_TEXT_GUARANTEED_SLOVAK_ROSTER as AgentTextGuaranteedSlovakRosterGate,
  AgentTextCharsetError as AgentTextCharsetErrorGate,
  assertAgentTextAllowed as assertAgentTextAllowedGate,
  describeAgentTextAllowlist as describeAgentTextAllowlistGate,
  findDisallowedAgentTextChars as findDisallowedAgentTextCharsGate,
  formatAgentTextRejection as formatAgentTextRejectionGate,
  isAgentTextAllowed as isAgentTextAllowedGate,
} from "../index.gate.js";

/*
FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307):
Every offender below is written as a `\uXXXX` escape, NOT as a raw letter. Two reasons, and both are
load-bearing: the repository's own gate (`scripts/check-nonlatin-tracked-text.mjs`, in pretest and the
blocking test:gate:static chain) refuses a tracked file holding a true non-Latin letter, and its documented
self-clean rule is "offenders are documented as U+XXXX escapes only". An escape still builds the REAL
character at runtime, so the assertion exercises the same code point the incident produced — the file bytes
just stay Latin-clean, which is how the incident evidence in AGENTS.md is written too.
*/

/** Build the incident string: `agent <U+521B><U+5EFA>uje proces` — the "-uje" ending survives, stem replaced. */
const incidentDescription = "agent \u521B\u5EFAuje proces";

describe("agent text charset allowlist", () => {
  it("accepts plain ASCII prose", () => {
    expect(isAgentTextAllowed("Fix lockfile drift in plugin workspaces")).toBe(true);
  });

  it("accepts LF and CRLF newlines", () => {
    expect(isAgentTextAllowed("line one\nline two")).toBe(true);
    expect(isAgentTextAllowed("line one\r\nline two")).toBe(true);
    expect(findDisallowedAgentTextChars("a\r\nb")).toEqual([]);
  });

  it("accepts a Slovak sentence carrying every allowed diacritic letter, lower and upper", () => {
    // Rebuilt from the exported guaranteed-subset roster constant (RUFU-1020), so a letter dropped from
    // the source of truth fails here rather than silently narrowing what agents may write (operator
    // requirement 2: the widening must never be a narrowing of Slovak prose).
    const { lower, upper } = AGENT_TEXT_GUARANTEED_SLOVAK_ROSTER;
    for (const ch of lower) expect(isAgentTextAllowed(`písmeno ${ch}`)).toBe(true);
    for (const ch of upper) expect(isAgentTextAllowed(`${ch} na zaciatku`)).toBe(true);

    const sentence = "Príliš žlutosťouký kôň ugŕŤa buchty; ódnym deň uvidíš šťastnú dúhu.";
    expect(isAgentTextAllowed(sentence + lower + upper)).toBe(true);
    // Guards a real incident shape: legitimate Slovak prose must survive the fix unchanged.
    expect(findDisallowedAgentTextChars("Agent vytvára proces na karte")).toEqual([]);
  });

  it("rejects the incident Han code points that replaced a Slovak verb stem", () => {
    expect(isAgentTextAllowed(incidentDescription)).toBe(false);
    expect(findDisallowedAgentTextChars(incidentDescription).map((f) => f.codePoint))
      .toEqual(["U+521B", "U+5EFA"]);
  });

  it("rejects the Cyrillic homoglyph buried inside a Latin word", () => {
    // The self-generated evidence from the incident report: `kody` contaminated mid-word with U+044B.
    expect(isAgentTextAllowed("zapis s kody\u044B mimo latinky")).toBe(false);
    expect(findDisallowedAgentTextChars("kody\u044B")).toEqual([
      { index: 4, codePoint: "U+044B" },
    ]);
  });

  it("rejects the remaining code points named in the incident evidence", () => {
    // The two code points measured on the shared-memory line that feeds every agent prompt. Polish U+0105
    // used to sit here as a refusal; RUFU-1020 (Route A) accepts it as a Latin-script letter, exactly as
    // AGENTS.md's tracked-text rule always did.
    expect(isAgentTextAllowed("z\u0105kaz")).toBe(true);
    expect(findDisallowedAgentTextChars("stopa \u8DDF\u8FDB").map((f) => f.codePoint))
      .toEqual(["U+8DDF", "U+8FDB"]);
  });

  it("accepts em dash and emoji while still refusing tab and control characters", () => {
    // RUFU-1020 (Route A): em dash, typographic quotes, and emoji are Script=Common and AGENTS.md blesses
    // them; the warning noise they produced was 90 percent of the guard's output. Tab stays a deliberate
    // local hygiene extra with no cross-gate counterpart: a paste artifact, not content.
    expect(findDisallowedAgentTextChars("lomivena \u2014 ciarka")).toEqual([]);
    expect(findDisallowedAgentTextChars("hotovo \u{1F44D}")).toEqual([]);
    expect(findDisallowedAgentTextChars("tab\u0009marker")).toEqual([
      { index: 3, codePoint: "U+0009" },
    ]);
    expect(findDisallowedAgentTextChars("nul\u0000")).toEqual([
      { index: 3, codePoint: "U+0000" },
    ]);
  });

  it("reports 0-based first-occurrence indices and one finding per distinct code point", () => {
    const findings = findDisallowedAgentTextChars("ab\u521Bcd\u521Be\u5EFA");
    expect(findings).toEqual([
      { index: 2, codePoint: "U+521B" },
      { index: 7, codePoint: "U+5EFA" },
    ]);
  });

  it("keeps UTF-16 indices aligned across a surrogate pair", () => {
    // A BMP offender AFTER a surrogate pair must report the UTF-16 index, which is what `indexOf`
    // returns. The prefix is a plane-2 Han ideograph (still refused), not an emoji: RUFU-1020 made
    // emoji allowed, and an allowed prefix would no longer exercise the alignment of a refusal.
    const findings = findDisallowedAgentTextChars("\u{20000}\u521B");
    expect(findings).toEqual([
      { index: 0, codePoint: "U+20000" },
      { index: 2, codePoint: "U+521B" },
    ]);
  });

  it("allows the empty string and an absent field", () => {
    expect(isAgentTextAllowed("")).toBe(true);
    expect(findDisallowedAgentTextChars("")).toEqual([]);
    expect(findDisallowedAgentTextChars(undefined)).toEqual([]);
    expect(findDisallowedAgentTextChars(null)).toEqual([]);
  });

  it("formats a rejection that names the offenders, counts them, and describes the allowlist", () => {
    const findings = findDisallowedAgentTextChars(incidentDescription);
    const text = formatAgentTextRejection("description", findings);
    expect(text).toContain('field "description"');
    expect(text).toContain("contains 2 disallowed code point(s): U+521B (index 6), U+5EFA (index 7)");
    expect(text).toContain(`Allowed: ${describeAgentTextAllowlist()}.`);
    expect(text).toContain("Rewrite with allowed characters and retry.");
    // The raw offending character never appears in the message an operator or agent reads.
    expect(text).not.toContain("\u521B");
  });

  it("caps the enumeration at 12 code points while still reporting the full total", () => {
    // 14 distinct disallowed code points, all in the CJK plane-1 extension block area.
    const many = Array.from({ length: 14 }, (_, i) => String.fromCodePoint(0x20000 + i)).join("x");
    const findings = findDisallowedAgentTextChars(many);
    expect(findings).toHaveLength(14);

    const text = formatAgentTextRejection("content", findings);
    expect(text).toContain("contains 14 disallowed code point(s)");
    expect(text).toContain(`+${14 - AGENT_TEXT_REJECTION_MAX_ENUMERATED} more`);
    const enumerated = (text.match(/U\+[0-9A-F]{4,5} \(index /g) ?? []).length;
    expect(enumerated).toBe(AGENT_TEXT_REJECTION_MAX_ENUMERATED);
  });

  it("throws AgentTextCharsetError from the assert helper and keeps it catchable by name", () => {
    expect(() => assertAgentTextAllowed("title", "karty \u5361")).toThrow(AgentTextCharsetError);
    try {
      assertAgentTextAllowed("title", "karty \u5361");
      throw new Error("assertAgentTextAllowed should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(AgentTextCharsetError);
      const rejection = error as AgentTextCharsetError;
      expect(rejection.field).toBe("title");
      expect(rejection.rejection).toBe(formatAgentTextRejection("title", rejection.findings));
      expect(rejection.findings.map((f) => f.codePoint)).toEqual(["U+5361"]);
    }
    expect(() => assertAgentTextAllowed("title", "cista karta")).not.toThrow();
    expect(() => assertAgentTextAllowed("title", undefined)).not.toThrow();
  });

  it("exposes the same functions from BOTH barrels (index + index.gate stay in sync)", () => {
    // The engine-core vitest project resolves @fusion/core through index.gate.ts, so a gate-barrel
    // omission is a TypeError inside the merge gate that local lint/typecheck/build never see.
    expect(findDisallowedAgentTextCharsGate).toBe(findDisallowedAgentTextChars);
    expect(isAgentTextAllowedGate).toBe(isAgentTextAllowed);
    expect(formatAgentTextRejectionGate).toBe(formatAgentTextRejection);
    expect(assertAgentTextAllowedGate).toBe(assertAgentTextAllowed);
    expect(describeAgentTextAllowlistGate).toBe(describeAgentTextAllowlist);
    expect(AgentTextCharsetErrorGate).toBe(AgentTextCharsetError);
    expect(AgentTextGuaranteedSlovakRosterGate).toBe(AGENT_TEXT_GUARANTEED_SLOVAK_ROSTER);
    expect(findDisallowedAgentTextCharsGate(incidentDescription).length).toBe(2);
    expect(describeAgentTextAllowlistGate()).toBe(describeAgentTextAllowlist());
  });
});

/*
FNXC:AgentTextCharsetAgreement 2026-12-12-14:30 (RUFU-1020):
The probe table below is DELIBERATELY DUPLICATED in scripts/__tests__/check-nonlatin-tracked-text.test.mjs
instead of imported: a `scripts/*.mjs` test cannot import @fusion/core TypeScript, and `pretest` must run
before any build produces the artifact. Do not "fix" the duplication into a broken import. Both copies
assert the same verdicts, so drift between the two gates fails a build on one side or the other.

Every offender is a `\uXXXX` escape, never a raw glyph: this file is itself scanned by the tracked-text
gate, whose self-clean rule is escapes only.

`agent` is the expected agent-text verdict; `tracked` is the expected tracked-text verdict. The two may
differ for exactly ONE class: control characters (Tab), which the agent-text guard refuses as a deliberate
local hygiene extra with no cross-gate counterpart. Every other row must agree on both sides.
*/
const AGREEMENT_PROBES: ReadonlyArray<{
  codePoint: number;
  label: string;
  agent: "allowed" | "refused";
  tracked: "allowed" | "refused";
}> = [
  // Clause 1 adjacency + guaranteed-subset corpus: Slovak, then the non-Slovak Latin letters Route A accepts.
  { codePoint: 0x00e1, label: "Slovak a-acute", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x017d, label: "Slovak Z-caron", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x011b, label: "Czech e-caron", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x0105, label: "Polish a-ogonek", agent: "allowed", tracked: "allowed" },
  // Script=Common, non-control: every glyph class the old roster warned about and AGENTS.md blesses.
  { codePoint: 0x2014, label: "em dash", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x2013, label: "en dash", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x201c, label: "left double quote", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x201e, label: "double low-9 quote", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x2026, label: "ellipsis", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x2192, label: "rightwards arrow (mandated PROMPT.md heading)", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x00d7, label: "multiplication sign", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x2264, label: "less-than or equal", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x00a9, label: "copyright sign", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x2713, label: "check mark", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x00bd, label: "vulgar one half", agent: "allowed", tracked: "allowed" },
  { codePoint: 0x1f44d, label: "thumbs-up emoji", agent: "allowed", tracked: "allowed" },
  // The one deliberate divergence: a control character the agent-text guard refuses with no cross-gate counterpart.
  { codePoint: 0x0009, label: "tab (control char, local hygiene extra)", agent: "refused", tracked: "allowed" },
  // The still-refused letter class: one letter each from the scripts the guard exists to catch.
  { codePoint: 0x4e0d, label: "Han", agent: "refused", tracked: "refused" },
  { codePoint: 0x3042, label: "Hiragana", agent: "refused", tracked: "refused" },
  { codePoint: 0x30a2, label: "Katakana", agent: "refused", tracked: "refused" },
  { codePoint: 0xd55c, label: "Hangul", agent: "refused", tracked: "refused" },
  { codePoint: 0x043d, label: "Cyrillic", agent: "refused", tracked: "refused" },
  { codePoint: 0x03a3, label: "Greek", agent: "refused", tracked: "refused" },
  { codePoint: 0x05d0, label: "Hebrew", agent: "refused", tracked: "refused" },
  { codePoint: 0x0627, label: "Arabic", agent: "refused", tracked: "refused" },
  { codePoint: 0x0905, label: "Devanagari", agent: "refused", tracked: "refused" },
];

describe("agent text charset agreement corpus (RUFU-1020, agent-text side)", () => {
  it("every probe gets its expected agent-text verdict", () => {
    for (const probe of AGREEMENT_PROBES) {
      const text = `pred ${String.fromCodePoint(probe.codePoint)} po`;
      if (probe.agent === "allowed") {
        expect(isAgentTextAllowed(text), `${probe.label} must be allowed`).toBe(true);
      } else {
        const findings = findDisallowedAgentTextChars(text);
        expect(findings.map((f) => f.codePoint), `${probe.label} must be refused`).toContain(
          formatAgentTextCodePoint(probe.codePoint),
        );
      }
    }
  });

  it("the two gates agree on every probe except the documented control-character extra", () => {
    for (const probe of AGREEMENT_PROBES) {
      if (probe.codePoint === 0x0009) continue; // the one divergence, named in the table comment above
      expect(probe.agent, probe.label).toBe(probe.tracked);
    }
  });
});
