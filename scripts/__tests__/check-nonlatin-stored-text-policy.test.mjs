/*
FNXC:StoredTextCharset 2026-12-15-15:00 (RUFU-1098):
Tests for the stored-text policy gate. The live-tree run is the integration case (the gate passes on
the real policy table, the real census module and the real locale set); the synthetic negatives pin
each invariant's failure sentence so a future reshuffle that drops the gate cannot also drop its
teeth. Offenders in fixtures are \u escapes only: this file stays inside the tracked-file gate.
*/

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  collectPolicyFailures,
  findPolicyFailures,
  findLocaleFailures,
  findCensusWritePrimitives,
  stripCommentsAndLiterals,
  parseSupportedLocales,
  readLocaleSet,
} from "../check-nonlatin-stored-text-policy.mjs";

test("the live tree passes every invariant", async () => {
  const failures = await collectPolicyFailures();
  assert.deepEqual(failures, []);
});

test("stripCommentsAndLiterals removes comment and literal bodies, keeps code tokens", () => {
  const source = [
    "/* a block comment mentioning delete and writeFile */",
    "import { join } from \"node:path\";",
    "// a line comment mentioning unlink",
    "const label = \"never deletes\";",
    "export const ok = join(a, b);",
  ].join("\n");
  const stripped = stripCommentsAndLiterals(source);
  assert.ok(!/\bdelete\b|\bwriteFile\b|\bunlink\b/.test(stripped), "comment and literal bodies must not read as code");
  assert.match(stripped, /\bjoin\b/, "real code tokens survive the strip");
});

test("findCensusWritePrimitives flags code but never prose", () => {
  const proseOnly = [
    "/*",
    " * This module never mutates or deletes an existing record. It holds no write capability:",
    " * no appendFile, no writeFile, no unlink, no rm, no truncate.",
    " */",
    "export const readers = { readFile, listDir };",
  ].join("\n");
  assert.deepEqual(findCensusWritePrimitives(proseOnly), []);

  const codeWithDelete = [
    "/* prose may say delete */",
    "export function teardown(store) {",
    "  store.delete(id);",
    "}",
  ].join("\n");
  assert.deepEqual(findCensusWritePrimitives(codeWithDelete), ["delete"]);

  const codeWithFs = [
    "import { rm } from \"node:fs/promises\";",
    "rm(path);",
  ].join("\n");
  assert.deepEqual(findCensusWritePrimitives(codeWithFs), ["rm"]);
});

test("findPolicyFailures rejects unclassified, duplicate, and reasonless entries", () => {
  const good = [
    { id: "task-comment-text", surface: "task-comment", mode: "refuse", reason: "Authored new comment text is refused." },
    { id: "task-history-lines", surface: "task-history", mode: "census-only", reason: "History lines are census-reported, never refused." },
  ];
  assert.deepEqual(findPolicyFailures(good), []);

  const unclassified = findPolicyFailures([
    { id: "x", surface: "task-comment", mode: "unclassified", reason: "drifted" },
  ]);
  assert.equal(unclassified.length, 1);
  assert.match(unclassified[0], /outside the closed vocabulary/);

  const duplicate = findPolicyFailures([
    { id: "dup", surface: "a", mode: "refuse", reason: "r" },
    { id: "dup", surface: "b", mode: "report", reason: "r" },
  ]);
  assert.equal(duplicate.length, 1);
  assert.match(duplicate[0], /duplicate id/);

  const reasonless = findPolicyFailures([
    { id: "nr", surface: "a", mode: "report", reason: "   " },
  ]);
  assert.equal(reasonless.length, 1);
  assert.match(reasonless[0], /no authored reason/);

  const empty = findPolicyFailures([]);
  assert.equal(empty.length, 1);
  assert.match(empty[0], /missing or empty/);
});

test("findLocaleFailures flags a rule that would break i18n", () => {
  const cleanClassifier = () => [];
  assert.deepEqual(findLocaleFailures(cleanClassifier, ["en", "fr", "zh-CN", "pt-BR"], null), []);

  // A hypothetical rule that flags French content: the classifier reports a finding for the exact
  // "fr" locale only, so the joined set stays clean and exactly one failure names the locale.
  const frenchFlagging = (text) => (text === "fr" ? [{ codePoint: "U+0000" }] : []);
  const failures = findLocaleFailures(frenchFlagging, ["en", "fr"], null);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /breaks i18n/);

  // An unreadable locale set is a named failure, never a silent pass.
  const unreadable = findLocaleFailures(cleanClassifier, null, "SUPPORTED_LOCALES literal moved");
  assert.equal(unreadable.length, 1);
  assert.match(unreadable[0], /locale set unreadable/);
});

test("parseSupportedLocales reads the real literal and refuses garbage", () => {
  const real = parseSupportedLocales(
    'export const SUPPORTED_LOCALES = ["en", "zh-CN", "zh-TW", "fr", "es", "ko", "pt-BR"] as const;',
  );
  assert.deepEqual(real, ["en", "zh-CN", "zh-TW", "fr", "es", "ko", "pt-BR"]);
  assert.equal(parseSupportedLocales("const x = 1;"), null);
});

test("readLocaleSet resolves the config-to-core chain", () => {
  const { locales, reason } = readLocaleSet();
  assert.equal(reason, null);
  assert.ok(Array.isArray(locales));
  assert.ok(locales.includes("fr"), "the French locale is a supported locale by contract");
});