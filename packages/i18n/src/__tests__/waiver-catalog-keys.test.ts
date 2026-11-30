import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
FNXC:i18nParityGate 2026-11-30-20:39 (RUFU-1033):
These 11 keys are the ones RUFU-599 authored in `packages/i18n/locales/en/app.json` and never propagated, which
left main red on catalog parity: 11 keys x 6 secondary locales = 66 absent violations. `pnpm i18n:status`
reported them and the two package parity tests failed, but neither is in the merge gate, so the state became
permanent rather than being fixed at the card that caused it.

This file pins the specific keys rather than only the general rule, for the reason the parity suite does not
cover it: the general rule compares `en` against each locale, so if a key is deleted from `en` AND from every
secondary locale together, the general rule is perfectly satisfied while the copy has silently vanished from
the product. Every one of these keys is reached through `taskRetryCopy.ts`, which passes an inline English
default as `t()`'s second argument, so a missing key degrades to a hardcoded string at runtime and nothing
except a catalog assertion can notice.

Assert presence and interpolation placeholders. NEVER assert that a secondary value is non-empty: the
empty-string value is the documented untranslated state (runtime falls back to `en`) and a test demanding a
translation would itself be a false gate. `board-rejection-catalog.test.ts` records that same boundary.
*/

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const localesRoot = join(packageRoot, "locales");

const ALL_LOCALES = ["en", "es", "fr", "ko", "pt-BR", "zh-CN", "zh-TW"] as const;

/*
 * The 9 bypassReview keys plus the retry fallback and the workflow waiver label. Each is spelled as the full
 * dotted path inside the `app` namespace, which is the namespace the consuming components bind; a key parked
 * in `common` would not resolve for an `app`-bound call site.
 */
const WAIVER_AND_RETRY_KEYS = [
  "taskDetail.bypassReview.btnVerdictless",
  "taskDetail.bypassReview.promptMessageVerdictless",
  "taskDetail.bypassReview.successVerdictless",
  "taskDetail.bypassReview.btnPostMergeUnrun",
  "taskDetail.bypassReview.promptMessagePostMergeUnrun",
  "taskDetail.bypassReview.successPostMergeUnrun",
  "taskDetail.bypassReview.btnPostMergeVerdictless",
  "taskDetail.bypassReview.promptMessagePostMergeVerdictless",
  "taskDetail.bypassReview.successPostMergeVerdictless",
  "taskDetail.retry.refusalFallback",
  "workflow.statusWaived",
] as const;

function readAppCatalog(locale: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(localesRoot, locale, "app.json"), "utf8")) as Record<string, unknown>;
}

function lookup(catalog: Record<string, unknown>, dottedKey: string): { present: boolean; value?: unknown } {
  let cursor: unknown = catalog;
  for (const segment of dottedKey.split(".")) {
    if (typeof cursor !== "object" || cursor === null || !Object.hasOwn(cursor, segment)) return { present: false };
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return { present: true, value: cursor };
}

/*
 * Placeholder names, not whole expressions: `{{count, number}}` and `{{count}}` must compare equal, and a
 * translator is free to add a formatter but not to drop the variable.
 */
function placeholderNames(value: string): string[] {
  return [...value.matchAll(/\{\{\s*([\w.]+)/g)].map((match) => match[1] as string).sort();
}

describe("waiver and retry catalog keys", () => {
  it("keeps all 11 keys present in every locale app catalog", () => {
    const catalogs = Object.fromEntries(ALL_LOCALES.map((locale) => [locale, readAppCatalog(locale)]));

    for (const key of WAIVER_AND_RETRY_KEYS) {
      for (const locale of ALL_LOCALES) {
        const found = lookup(catalogs[locale] as Record<string, unknown>, key);
        // Presence only. The value is legitimately "" in every secondary locale until someone translates it.
        expect(found.present, `${key} missing from ${locale}/app.json`).toBe(true);
      }
    }
  });

  it("authors a non-empty English source for every one of the 11 keys", () => {
    const en = readAppCatalog("en");
    for (const key of WAIVER_AND_RETRY_KEYS) {
      const found = lookup(en, key);
      expect(typeof found.value, `${key} is not a leaf string in en`).toBe("string");
      expect((found.value as string).trim(), `${key} has no authored en copy`).not.toBe("");
    }
  });

  /*
   * The one assertion that is allowed to look at a secondary VALUE: if somebody translates a key, the
   * interpolation variables must survive. A translation that drops {{by}} renders a sentence with a hole in
   * it, and that is a real defect rather than unfinished work, so it is fair to gate it.
   */
  it("preserves the English interpolation placeholders in every translated secondary value", () => {
    const en = readAppCatalog("en");

    for (const key of WAIVER_AND_RETRY_KEYS) {
      const enPlaceholders = placeholderNames(lookup(en, key).value as string);

      for (const locale of ALL_LOCALES.filter((candidate) => candidate !== "en")) {
        const value = lookup(readAppCatalog(locale), key).value;
        expect(typeof value, `${key} in ${locale} is not a string`).toBe("string");
        if ((value as string).trim() === "") continue; // documented untranslated state
        expect(
          placeholderNames(value as string),
          `${key} in ${locale} changed the interpolation variables of its en source`,
        ).toEqual(enPlaceholders);
      }
    }
  });

  it("keeps the waiver and retry parents distinct so a key cannot land in the wrong group", () => {
    /*
     * These catalogs contain several same-named groups at different nesting depths, so inserting into the wrong
     * `workflow` or `retry` object produces an orphan violation while the absent one stays open. Resolving the
     * exact dotted path above already proves the location; this asserts the sibling keys that identify the
     * intended parents, so a future refactor that renames a parent fails with a legible message.
     */
    const en = readAppCatalog("en");
    expect(lookup(en, "taskDetail.bypassReview.btnUnrun").present).toBe(true);
    expect(lookup(en, "taskDetail.retry.confirmLabel").present).toBe(true);
    expect(lookup(en, "workflow.statusSkipped").present).toBe(true);
    expect(lookup(en, "workflow.stepProgressValue").present).toBe(true);
  });
});
