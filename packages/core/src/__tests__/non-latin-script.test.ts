/*
FNXC:StoredTextCharset 2026-12-15-13:50 (RUFU-1098):
Behavioral contract for the shared non-Latin classification module. The rule is DATA
(non-latin-rule.json); this test pins that the data reproduces the RUFU-324 verdicts exactly:
Slovak/Czech diacritics, IPA, script-less Common glyphs, and empty/absent text are clean, and
every named script is a violation. Every offender is written as a `\u` escape (or
String.fromCodePoint of an escape) so this file itself stays inside the tracked-file gate's
self-clean rule — the same discipline scripts/__tests__/check-nonlatin-tracked-text.test.mjs uses.

The astral-plane case (U+20000, CJK Extension B) pins surrogate-pair index stepping: a scanner that
advanced one UTF-16 unit per code point would report a wrong index or skip the pair's low surrogate.
*/

import { describe, it, expect } from "vitest";

import {
  NON_LATIN_LETTER,
  findNonLatinLetters,
  isNonLatinFree,
  nonLatinScriptName,
  formatNonLatinCodePoint,
  formatNonLatinRejection,
  MAX_REPORTED_NON_LATIN_FINDINGS,
} from "../text-integrity/non-latin-script.js";

describe("non-latin-script shared rule", () => {
  it("cleans Slovak and Czech diacritics, IPA, and Latin-script content", () => {
    // Slovak/Czech/French/Vietnamese/Turkish letters are Latin in any diacritic combination.
    const clean = [
      "Príkaz príšerne Ľď ščř ů ä ö ü ę ğ ı ść",
      "Příkaz příšerně Ľď ščř ů ä ö ü ę ğ ı ść",
      "café naïve résumé über straße",
    ].join("\n");
    expect(findNonLatinLetters(clean)).toEqual([]);
    expect(isNonLatinFree(clean)).toBe(true);
  });

  it("cleans script-less Common glyphs: arrows, check marks, ellipsis, dashes, fractions, emoji", () => {
    const clean = "shipping \u2191 done \u2713 pending \u2026 \u00a9 \u2116 3 \u00d7 4 \u2014 \u2013 \u201cquote\u201e \u00bd \u{1f44d} \u2139 \u{1d400} \u2460";
    expect(findNonLatinLetters(clean)).toEqual([]);
    expect(isNonLatinFree(clean)).toBe(true);
  });

  it("treats empty, null and undefined text as clean", () => {
    expect(findNonLatinLetters("")).toEqual([]);
    expect(findNonLatinLetters(null)).toEqual([]);
    expect(findNonLatinLetters(undefined)).toEqual([]);
    expect(isNonLatinFree("")).toBe(true);
  });

  it("refuses one violation per named script with its script name", () => {
    const samples: Array<[string, number, string]> = [
      ["Han", 0x4e0d, "Han"],
      ["Hiragana", 0x3042, "Hiragana"],
      ["Katakana", 0x30a2, "Katakana"],
      ["Hangul", 0xd55c, "Hangul"],
      ["Cyrillic", 0x043d, "Cyrillic"],
      ["Greek", 0x03a3, "Greek"],
      ["Hebrew", 0x05d0, "Hebrew"],
      ["Arabic", 0x0627, "Arabic"],
      ["Thai", 0x0e01, "Thai"],
      ["Devanagari", 0x0905, "Devanagari"],
      ["Georgian", 0x10d0, "Georgian"],
      ["Armenian", 0x0531, "Armenian"],
    ];
    for (const [label, codePoint, script] of samples) {
      const text = `pred${String.fromCodePoint(codePoint)}po`;
      const findings = findNonLatinLetters(text);
      expect(findings, `${label} must be flagged`).toHaveLength(1);
      expect(findings[0].codePoint).toBe(`U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`);
      expect(findings[0].script).toBe(script);
      expect(nonLatinScriptName(codePoint)).toBe(script);
      expect(isNonLatinFree(text)).toBe(false);
    }
  });

  it("steps surrogate pairs correctly for an astral-plane Han extension code point", () => {
    // U+20000 (CJK Extension B, Script=Han) lives outside the BMP: one UTF-16 surrogate pair.
    const astral = 0x20000;
    const text = `prefix ${String.fromCodePoint(astral)} suffix`;
    const findings = findNonLatinLetters(text);
    expect(findings).toHaveLength(1);
    expect(findings[0].codePoint).toBe("U+20000");
    expect(findings[0].script).toBe("Han");
    // The index must be the UTF-16 index of the pair's FIRST unit, matching indexOf semantics.
    expect(text.indexOf(String.fromCodePoint(astral))).toBe(findings[0].index);
    // And the scanner must not resurface the low surrogate as a second finding.
    expect(findings[0].index).toBe(7);
  });

  it("reports one entry per DISTINCT code point at its first index, ordered by first appearance", () => {
    const findings = findNonLatinLetters(`\u4e0d a \u043d \u4e0d \u03a3`);
    expect(findings.map((f) => f.codePoint)).toEqual(["U+4E0D", "U+043D", "U+03A3"]);
    expect(findings.map((f) => f.index)).toEqual([0, 4, 8]);
  });

  it("formats code points as U+XXXX uppercase hex with a 4-digit minimum", () => {
    expect(formatNonLatinCodePoint(0x4e).toUpperCase()).toBe("U+004E");
    expect(formatNonLatinCodePoint(0x4e0d)).toBe("U+4E0D");
    expect(formatNonLatinCodePoint(0x20000)).toBe("U+20000");
  });

  it("the rejection sentence names code point, index and script, caps the enumeration, and never carries a raw offender", () => {
    const many = Array.from({ length: MAX_REPORTED_NON_LATIN_FINDINGS + 5 }, (_, i) => ({
      index: i,
      codePoint: formatNonLatinCodePoint(0x4e00 + i),
      script: "Han",
    }));
    const sentence = formatNonLatinRejection("text", many);
    expect(sentence).toContain(`field "text"`);
    expect(sentence).toContain(`${many.length} non-Latin letter(s)`);
    expect(sentence).toContain(`U+4E00 (index 0, Han)`);
    expect(sentence).toContain(`+5 more`);
    // Cap boundary: entry MAX_REPORTED_NON_LATIN_FINDINGS - 1 is named, the next one is not.
    expect(sentence).toContain(`U+${(0x4e00 + MAX_REPORTED_NON_LATIN_FINDINGS - 1).toString(16).toUpperCase().padStart(4, "0")}`);
    expect(sentence).not.toContain(`U+${(0x4e00 + MAX_REPORTED_NON_LATIN_FINDINGS).toString(16).toUpperCase().padStart(4, "0")}`);
    // The sentence must never reproduce a raw offending character.
    for (const f of many) {
      const raw = String.fromCodePoint(parseInt(f.codePoint.slice(2), 16));
      expect(sentence).not.toContain(raw);
    }
    // A custom prefix lets a caller keep its local convention without restating the rule.
    expect(formatNonLatinRejection("title", [], "Comment rejected")).toContain("Comment rejected");
  });

  it("the rule regex is non-global so a shared literal cannot carry lastIndex state", () => {
    expect(NON_LATIN_LETTER.global).toBe(false);
    expect(NON_LATIN_LETTER.test("\u4e0d")).toBe(true);
    expect(NON_LATIN_LETTER.test("\u4e0d")).toBe(true); // stateful test() would flip this to false
  });
});