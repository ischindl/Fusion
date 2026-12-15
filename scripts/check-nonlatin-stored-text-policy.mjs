#!/usr/bin/env node
/*
FNXC:StoredTextCharset 2026-12-15-14:50 (RUFU-1098):
Blocking static-gate member for the stored-text charset policy. The three invariants it checks are
structural facts a prose test cannot hold, and each one has a measured failure mode behind it:

1. `STORED_TEXT_CHARSET_POLICY` (the locked Guard Policy Table) stays TOTAL and ENUMERATED: unique
   ids, a non-empty reason per surface, and a mode inside the closed vocabulary
   {refuse, report, census-only}. A surface that drifts to "unclassified" would silently lose its
   disposition, and the guard's safe default would answer for it without an authored reason.
2. The census module (`packages/core/src/text-integrity/stored-text-census.ts`) contains NO write
   primitive. The census is report-only by contract: it reads local filesystem truth through
   injected readers and must never gain the capability to mutate or delete a stored record, because
   remediation of already-stored text is an operator decision (the RUFU-294 append-only corrective
   shape), not a probe's side effect. Comments are stripped before the token scan, so a module may
   legitimately SAY "never deletes" while its code stays free of `delete`.
3. No locale in the supported locale set is flagged as a violation by the shared rule. The locale
   list is read from the config source chain (`packages/i18n/src/config.ts` -> the
   `SUPPORTED_LOCALES` literal in core), so a rule edit that flags French or any other legitimate
   locale breaks i18n fails HERE, offline, before a board ever renders a false contamination.

The check is cheap and offline by construction: one core-dist import through the sanctioned
`importCore()` seam, two small source reads, no database, no network, no whole-DOM scan.
*/

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { importCore } from "./lib/backend-db.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const POLICY_SOURCE = resolve(REPO_ROOT, "packages/core/src/text-integrity/stored-text-charset.ts");
const CENSUS_SOURCE = resolve(REPO_ROOT, "packages/core/src/text-integrity/stored-text-census.ts");
const I18N_CONFIG_SOURCE = resolve(REPO_ROOT, "packages/i18n/src/config.ts");
const LOCALES_SOURCE = resolve(REPO_ROOT, "packages/core/src/types/ui/execution-and-ui.ts");

/** The closed mode vocabulary. "unclassified" is deliberately NOT a member: it is the guard's
 * synthetic fallback id for an unknown surface, never an authored disposition. */
const LEGAL_MODES = new Set(["refuse", "report", "census-only"]);

/** Write primitives the census must never contain, as bare identifiers (word-boundary matched). */
const CENSUS_WRITE_PRIMITIVES = [
  "appendFile",
  "writeFile",
  "writeFileSync",
  "createWriteStream",
  "rm",
  "rmdir",
  "unlink",
  "truncate",
  "delete",
];

/**
 * Strip JS comments AND string/template literal contents from a source text, keeping only code
 * tokens. The census may legitimately document "never deletes" in prose; the gate asks whether the
 * CODE can write, not whether the prose mentions it. A minimal state machine is enough here: the
 * census module has no template-literal interpolation and no escaped-quote nesting to model.
 */
export function stripCommentsAndLiterals(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\") i += 1; // skip the escaped character
        i += 1;
      }
      i += 1; // closing quote
      out += " "; // keep the token boundary so identifiers cannot fuse across a removed literal
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Parse `export const SUPPORTED_LOCALES = ["en", ...] as const;` into its string list. */
export function parseSupportedLocales(source) {
  const match = source.match(/SUPPORTED_LOCALES\s*=\s*\[([^\]]*)\]/);
  if (!match) return null;
  const items = [];
  const itemPattern = /"([^"]+)"|'([^']+)'/g;
  let item;
  while ((item = itemPattern.exec(match[1])) !== null) {
    items.push(item[1] ?? item[2]);
  }
  return items;
}

/**
 * Read the locale list the i18n config actually consumes: config.ts imports SUPPORTED_LOCALES
 * from @fusion/core, so the literal lives in core. Both reads fail closed with a named reason.
 */
export function readLocaleSet() {
  const configSource = readFileSync(I18N_CONFIG_SOURCE, "utf-8");
  if (!/SUPPORTED_LOCALES/.test(configSource)) {
    return { locales: null, reason: "packages/i18n/src/config.ts no longer references SUPPORTED_LOCALES" };
  }
  const localesSource = readFileSync(LOCALES_SOURCE, "utf-8");
  const locales = parseSupportedLocales(localesSource);
  if (!locales || locales.length === 0) {
    return { locales: null, reason: "could not parse the SUPPORTED_LOCALES literal from packages/core/src/types/ui/execution-and-ui.ts" };
  }
  return { locales, reason: null };
}

/**
 * Return every write primitive that appears as a bare code token in the given (already
 * comment-and-literal-stripped-or-not) source. Pure so the test can run synthetic negatives.
 */
export function findCensusWritePrimitives(source) {
  const code = stripCommentsAndLiterals(source);
  const found = [];
  for (const primitive of CENSUS_WRITE_PRIMITIVES) {
    const pattern = new RegExp(`\\b${primitive}\\b`);
    if (pattern.test(code)) found.push(primitive);
  }
  return found;
}

/**
 * Return every failure of the policy-table invariants for one policy array. Pure so the test can
 * run synthetic negatives without touching the core dist.
 */
export function findPolicyFailures(policy) {
  const failures = [];
  if (!Array.isArray(policy) || policy.length === 0) {
    failures.push("STORED_TEXT_CHARSET_POLICY is missing or empty; the Guard Policy Table must enumerate every stored-text surface");
    return failures;
  }
  const seenIds = new Set();
  for (const entry of policy) {
    const id = typeof entry?.id === "string" ? entry.id : "<missing id>";
    if (seenIds.has(id)) {
      failures.push(`STORED_TEXT_CHARSET_POLICY has a duplicate id "${id}"; ids must be unique so one surface never carries two dispositions`);
    }
    seenIds.add(id);
    if (typeof entry?.reason !== "string" || entry.reason.trim().length === 0) {
      failures.push(`STORED_TEXT_CHARSET_POLICY entry "${id}" has no authored reason; every surface names why it holds its mode`);
    }
    if (!LEGAL_MODES.has(entry?.mode)) {
      failures.push(`STORED_TEXT_CHARSET_POLICY entry "${id}" has mode "${String(entry?.mode)}" outside the closed vocabulary {refuse, report, census-only}; "unclassified" is the guard's synthetic fallback, never an authored disposition`);
    }
  }
  const proseSurfaces = policy.filter((entry) => typeof entry?.surface === "string" && entry.surface.length > 0);
  if (proseSurfaces.length === 0) {
    failures.push("STORED_TEXT_CHARSET_POLICY carries no surface entries; the guard would classify everything through its synthetic fallback");
  }
  return failures;
}

/**
 * Return every failure of the locale invariant for one classifier + locale list. Pure.
 */
export function findLocaleFailures(findNonLatinLetters, locales, reason) {
  const failures = [];
  if (locales === null || locales === undefined) {
    failures.push(`locale set unreadable: ${reason ?? "no reader supplied"}`);
    return failures;
  }
  if (typeof findNonLatinLetters !== "function") {
    failures.push("core does not export findNonLatinLetters; the shared rule must stay reachable from the sanctioned dist seam");
    return failures;
  }
  for (const locale of locales) {
    const findings = findNonLatinLetters(locale);
    if (findings.length > 0) {
      failures.push(`locale "${locale}" is flagged as a violation by the shared rule; a rule that flags a supported locale breaks i18n (every Latin letter and script-less Common glyph stays legal)`);
    }
  }
  const joined = locales.join(" ");
  if (findNonLatinLetters(joined).length > 0) {
    failures.push(`the joined locale set is flagged as a violation; the rule must not carry a global non-Latin ban`);
  }
  return failures;
}

/**
 * Collect every failure as a human sentence. Returns [] when the policy is intact.
 */
export async function collectPolicyFailures() {
  const failures = [];
  const core = await importCore();

  // 1. The policy table: total, enumerated, every reason authored.
  failures.push(...findPolicyFailures(core.STORED_TEXT_CHARSET_POLICY));

  // 2. The census module holds no write primitive.
  const censusSource = readFileSync(CENSUS_SOURCE, "utf-8");
  for (const primitive of findCensusWritePrimitives(censusSource)) {
    failures.push(`the census module uses write primitive "${primitive}"; the census is report-only and must never gain mutation capability (the check runs on code, comments are stripped)`);
  }

  // 3. No supported locale is flagged as a violation by the shared rule.
  const { locales, reason } = readLocaleSet();
  failures.push(...findLocaleFailures(core.findNonLatinLetters, locales, reason));

  return failures;
}

export function main() {
  return collectPolicyFailures().then((failures) => {
    if (failures.length === 0) {
      console.log("stored-text policy gate: PASS (policy table total and enumerated; census holds no write primitive; every supported locale is legal under the shared rule)");
      return 0;
    }
    console.error("stored-text policy gate: FAIL");
    for (const failure of failures) {
      console.error(`- ${failure}`);
    }
    return 1;
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => {
    process.exitCode = code;
  });
}