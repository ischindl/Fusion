#!/usr/bin/env node
/*
FNXC:i18n-ParityGate 2026-11-30-20:39 (RUFU-1033):
This is the BLOCKING half of the parity gate. `pnpm i18n:status` already computes the same verdict, but it
lives outside every required check: the merge gate is Lint, Typecheck, Build, and `pnpm test:gate`, and
`test:gate` composes the static validators plus engine `test:core`, core `test:pg-gate`, core `test:unit-gate`
and the CLI `test:ci-shape`. `@fusion/i18n` is in none of them, so `parity.test.ts` runs non-blocking on
push-to-main and a card carrying English-only keys merges with a green pipeline.

That gap was measured on the card that authored the keys, not inferred. RUFU-599 shipped 11 keys into
`packages/i18n/locales/en/app.json` and never propagated them: a blocking review note naming all 11 landed as
a History line at 04:36 UTC, the code-review gate answered APPROVE_WITH_NOTES at 04:44:10Z, and the merge ran
eight minutes later. A History line carries no gate authority, so the six secondary catalogs shipped with 11 x
6 = 66 absent violations and the red became main's permanent state. The same defect class had already been
closed once by hand (RUFU-152, precedent commit 5d895dd72b), which is the signature of a missing machine check
rather than an unlucky reviewer.

Why a NEW script instead of registering the existing one: `pnpm i18n:status` runs
`tsx --no-warnings packages/i18n/scripts/check-i18n-parity.mjs` because that file imports `../src/parity.ts`.
`scripts/run-static-gate-checks.mjs` spawns every validator as plain `node scripts/check-<name>.mjs` with no
TypeScript loader, and `extractLeadingStaticGateChecks` accepts ONLY that exact shape, so the existing script
literally cannot be registered: a `tsx` prefix or any flag ends the contiguous leading run and the validator is
defined but never executed. This file therefore re-implements the same computation self-contained, and
`packages/i18n/src/__tests__/parity-gate-wiring.test.ts` pins the two implementations against each other (real
catalogs plus a plural-suffix fixture, plus a shared negative control) so a divergence between them reddens a
test instead of quietly splitting the gate in two.

The invariant enforced is key STRUCTURE, never translation completeness. Secondary locales intentionally keep
untranslated entries as empty strings so runtime falls back to `en` without blocking incomplete translation
work, so a present empty value passes and only an absent key or a stale orphan key fails. A validator that
demanded non-empty secondary values would itself be a false gate; see
`packages/i18n/src/__tests__/board-rejection-catalog.test.ts` for that precedent.
*/

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const localesRoot = join(repoRoot, "packages", "i18n", "locales");
const primaryLocale = "en";

/*
 * Byte-mirrors PLURAL_SUFFIX_PATTERN in packages/i18n/src/parity.ts. Plural leaf keys such as
 * `one`/`few`/`other` suffixes are normalized away before comparison, so a locale that pluralizes
 * differently still reconciles against `en`. Changing it here without changing parity.ts is exactly the
 * divergence parity-gate-wiring.test.ts exists to catch.
 */
const PLURAL_SUFFIX_PATTERN = /_(zero|one|two|few|many|other)$/;

/** @param {string} key */
export function normalizePluralKey(key) {
  return key.replace(PLURAL_SUFFIX_PATTERN, "");
}

/** @param {string} keyPath */
export function normalizeKeyPath(keyPath) {
  return keyPath
    .split(".")
    .map((segment) => normalizePluralKey(segment))
    .join(".");
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Flatten a catalog into normalized dotted key paths plus the display paths each normalized key came from,
 * so a reported violation names a key a human can actually find in the file. Mirrors parity.ts: an
 * undefined/null value contributes NO key, and an array is a leaf value rather than a nested object.
 */
export function flattenCatalog(catalog, prefix = "") {
  const keys = new Set();
  const displayKeysByNormalizedKey = new Map();

  if (!catalog) return { keys, displayKeysByNormalizedKey };

  for (const [key, value] of Object.entries(catalog)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (value === undefined || value === null) continue;
    if (isRecord(value)) {
      const nested = flattenCatalog(value, keyPath);
      for (const nestedKey of nested.keys) keys.add(nestedKey);
      for (const [normalizedKey, displayKeys] of nested.displayKeysByNormalizedKey) {
        for (const displayKey of displayKeys) {
          const target = displayKeysByNormalizedKey.get(normalizedKey) ?? new Set();
          target.add(displayKey);
          displayKeysByNormalizedKey.set(normalizedKey, target);
        }
      }
      continue;
    }
    const normalizedKey = normalizeKeyPath(keyPath);
    keys.add(normalizedKey);
    const target = displayKeysByNormalizedKey.get(normalizedKey) ?? new Set();
    target.add(keyPath);
    displayKeysByNormalizedKey.set(normalizedKey, target);
  }

  return { keys, displayKeysByNormalizedKey };
}

function representativeKey(catalog, normalizedKey) {
  const displayKeys = catalog.displayKeysByNormalizedKey.get(normalizedKey);
  if (!displayKeys || displayKeys.size === 0) return normalizedKey;
  return [...displayKeys].sort()[0];
}

/**
 * Same name, same signature, same result as findParityViolations in packages/i18n/src/parity.ts. Empty
 * secondary VALUES are tolerated by construction: presence of the key path is the whole test.
 */
export function findParityViolations(enCatalogs, localeCatalogs, options) {
  const namespaces = [...new Set([...Object.keys(enCatalogs), ...Object.keys(localeCatalogs)])].sort();
  const violations = [];

  for (const namespace of namespaces) {
    const en = flattenCatalog(enCatalogs[namespace]);
    const locale = flattenCatalog(localeCatalogs[namespace]);

    for (const key of [...en.keys].sort()) {
      if (!locale.keys.has(key)) {
        violations.push({ locale: options.locale, namespace, kind: "absent", key: representativeKey(en, key) });
      }
    }
    for (const key of [...locale.keys].sort()) {
      if (!en.keys.has(key)) {
        violations.push({ locale: options.locale, namespace, kind: "orphan", key: representativeKey(locale, key) });
      }
    }
  }

  return violations;
}

/** Read the supported locale list out of i18next.config.ts as TEXT: importing the .ts here is what makes the tsx-only script unregisterable. */
export function listSupportedLocales() {
  const configText = readFileSync(join(repoRoot, "i18next.config.ts"), "utf8");
  const localesMatch = configText.match(/locales:\s*\[([^\]]+)\]/m);
  if (!localesMatch) {
    throw new Error("Unable to read locales from i18next.config.ts");
  }
  return [...localesMatch[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

/** @returns {string[]} */
export function listPrimaryNamespaces() {
  const primaryDir = join(localesRoot, primaryLocale);
  return readdirSync(primaryDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => basename(entry.name, ".json"))
    .sort();
}

export function loadCatalogs(locale, namespaces) {
  const catalogs = {};
  for (const namespace of namespaces) {
    const catalogPath = join(localesRoot, locale, `${namespace}.json`);
    if (existsSync(catalogPath)) catalogs[namespace] = JSON.parse(readFileSync(catalogPath, "utf8"));
  }
  return catalogs;
}

export function collectViolations() {
  const namespaces = listPrimaryNamespaces();
  const sourceCatalogs = loadCatalogs(primaryLocale, namespaces);
  const secondaryLocales = listSupportedLocales().filter((locale) => locale !== primaryLocale);
  const violations = [];
  for (const locale of secondaryLocales) {
    violations.push(...findParityViolations(sourceCatalogs, loadCatalogs(locale, namespaces), { locale }));
  }
  return { violations, namespaces, secondaryLocales };
}

function groupViolations(violations) {
  const grouped = new Map();
  for (const violation of violations) {
    const localeGroup = grouped.get(violation.locale) ?? new Map();
    const namespaceGroup = localeGroup.get(violation.namespace) ?? { absent: [], orphan: [] };
    namespaceGroup[violation.kind].push(violation.key);
    localeGroup.set(violation.namespace, namespaceGroup);
    grouped.set(violation.locale, localeGroup);
  }
  return grouped;
}

/*
 * Remediation is written to match what docs/i18n-contributing.md actually measures, because the previous
 * wording pointed only at `pnpm i18n:sync` and RUFU-1033 is the second card to be told that while the
 * sanctioned procedure for THIS card's shape was a hand-edited insertion. The manual route is named first:
 * it is the smallest reviewable change and the one that closed RUFU-152. `i18n:sync` is described accurately
 * as sanctioned and non-destructive (measured 504 churn lines, zero keys lost), and `i18n:extract` is
 * labelled destructive so nobody reaches for the command that deletes 910 keys per locale.
 */
function printRemediation() {
  console.error("\nRemediation:");
  console.error("  - Preferred, smallest reviewable change: add each absent key to every secondary-locale");
  console.error("    catalog with an EMPTY STRING value (\"\") inside the same parent object it has in en.");
  console.error('    "" is the documented untranslated placeholder and runtime falls back to en, so presence');
  console.error("    is the requirement and a translation is not. This is how RUFU-152 was closed.");
  console.error("  - `pnpm i18n:sync` also propagates the en key structure and is sanctioned (measured churn");
  console.error("    with zero keys lost), but it reformats unrelated lines, so review its whole diff.");
  console.error("  - NEVER fix parity with `pnpm i18n:extract`: it is destructive, deletes keys no scanner");
  console.error("    can bind, and its output must not be committed. See docs/i18n-contributing.md.");
  console.error("  - Remove or reconcile stale secondary-locale keys for orphan-key violations.");
}

export function main() {
  const startedAt = Date.now();
  let collected;
  try {
    collected = collectViolations();
  } catch (error) {
    console.error(`[check-i18n-parity-gate] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const { violations, namespaces, secondaryLocales } = collected;

  if (violations.length === 0) {
    console.log(
      `[check-i18n-parity-gate] ok (${secondaryLocales.length} secondary locale(s) x ${namespaces.length} namespace(s), 0 violations in ${Date.now() - startedAt}ms)`,
    );
    return 0;
  }

  console.error(`[check-i18n-parity-gate] i18n key parity violations detected (${violations.length} total).`);
  console.error("\nSecondary locale catalogs must match the authored en catalog key structure.");
  console.error("A card may not merge English-only interface keys: this check runs in the blocking gate.");

  for (const [locale, namespacesByLocale] of groupViolations(violations)) {
    console.error(`\n${locale}:`);
    for (const [namespace, byKind] of namespacesByLocale) {
      if (byKind.absent.length > 0) {
        console.error(`  [${namespace}] ${byKind.absent.length} absent key(s):`);
        console.error(byKind.absent.sort().map((key) => `    - ${key}`).join("\n"));
      }
      if (byKind.orphan.length > 0) {
        console.error(`  [${namespace}] ${byKind.orphan.length} orphan key(s):`);
        console.error(byKind.orphan.sort().map((key) => `    - ${key}`).join("\n"));
      }
    }
  }

  printRemediation();
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
