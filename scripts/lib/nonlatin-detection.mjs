/*
FNXC:StoredTextCharset 2026-12-15-13:50 (RUFU-1098):
Thin accessor over the ONE rule file (packages/core/src/text-integrity/non-latin-rule.json). This path
is deliberately locked by RUFU-742's saved spec (board row retired, disk mirror on the execution host):
a revival of that inventory spec imports THIS module as its single-definition mirror, so no second
Unicode classification module is ever created. The accessor owns no rule text of its own — it parses
the same JSON the core module imports statically, and reads it from a path resolved off import.meta.url
because repo-root scripts cannot resolve @fusion/core and pretest runs before any build exists.

The rule file carries ASCII property names only, so it needs no allowlist entry and scans clean.
*/

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RULE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "packages",
  "core",
  "src",
  "text-integrity",
  "non-latin-rule.json",
);

/** The parsed rule: violation-class regex source/flags plus the script-name range table. */
export const NON_LATIN_RULE = JSON.parse(readFileSync(RULE_PATH, "utf8"));

/** The violation class as a RegExp, identical in construction to the core module's NON_LATIN_LETTER. */
export const NON_LATIN_LETTER = new RegExp(
  NON_LATIN_RULE.violationClass.source,
  NON_LATIN_RULE.violationClass.flags,
);

/** Human-readable script name for a code point (report text only; detection never consults it). */
export function scriptName(codePoint) {
  for (const range of NON_LATIN_RULE.scriptRanges) {
    const lo = parseInt(range.lo, 16);
    const hi = parseInt(range.hi, 16);
    if (codePoint >= lo && codePoint <= hi) return range.name;
  }
  return "non-Latin script";
}

/** Format a code point as `U+XXXX`, uppercase hex, minimum 4 digits. Never the raw character. */
export function formatNonLatinCodePoint(codePoint) {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

/**
 * Find every non-Latin letter in `text`, one entry per DISTINCT code point at its first index:
 * `{ index, codePoint: "U+XXXX", script }`. Surrogate pairs consume both UTF-16 units. Empty, null
 * and undefined text yields an empty array.
 */
export function findNonLatinLetters(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const firstSeen = new Map();
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    if (!firstSeen.has(cp) && NON_LATIN_LETTER.test(String.fromCodePoint(cp))) firstSeen.set(cp, i);
    i += cp > 0xffff ? 2 : 1;
  }
  return [...firstSeen.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([codePoint, index]) => ({
      index,
      codePoint: formatNonLatinCodePoint(codePoint),
      script: scriptName(codePoint),
    }));
}