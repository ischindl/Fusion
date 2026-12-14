import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import i18next from "i18next";
import { translateRejection, translateRejectionKey } from "../Column";

/*
FNXC:BoardRejectionCopy 2026-11-18-07:25 (RUFU-726):
RUFU-718 shipped six reason-specific refusal sentences in this file and none of them ever reached a
catalog, so the copy a localized operator saw was decided by whichever fallback the code carried.
No existing test could see that: every dashboard test that touched these literals drove them with a
`t()` that answers from the code default, which is exactly what a missing key looks like in English.

These tests therefore drive `translateRejection`/`translateRejectionKey` with a `t()` that answers
ONLY from the catalog. Resolution that still returns the code default is the RUFU-718 state, so the
marker cases below are the regression pin the card's acceptance asks for ("real copy rather than keys
for all six reasons"), widened to every rejection key this component can be handed — the invariant,
not the single reported repro.
*/

/* Four levels up from this file's directory: __tests__ -> components -> app -> dashboard -> packages,
   which is where the catalogs live. Module-relative so a root-launched Vitest resolves them the same
   way a package-launched one does (see scripts/check-no-cwd-relative-dashboard-test-reads.mjs). */
const LOCALES_ROOT = resolve(__dirname, "../../../../", "i18n", "locales");

/*
FNXC:BoardRejectionCopy 2026-11-27-16:48 (RUFU-1083):
This table is the closed census of every refusal copy the board can be handed — 22 keys, not the 14 rows
RUFU-726 shipped. The eight release-admission rows are added because `translateRejectionKey` and the
`rejectionCopy` extractor anchor had already drifted from `translateRejection` in a way no existing guard
could see: the pre-check resolver was missing `gateEvidenceMissing` and fell into
`default: return t(messageKey, messageKey)`, which is FN-8471's defect shape, and the catalog-backed `t()`
fakes in this file resolved that default branch BY LOOKUP, so a catalog-backed test can never see it.
The invariant this table now enforces: every key one resolver or the anchor knows, all three know.
*/
/** Every message key `Column.tsx` can hand to `t()`, with the transition code that carries it. */
const REJECTION_CASES: { code: string; key: string }[] = [
  { code: "guard-rejected", key: "board.rejection.guardRejected" },
  { code: "capacity-exhausted", key: "board.rejection.capacityExhausted" },
  { code: "unknown-column", key: "board.rejection.unknownColumn" },
  { code: "workflow-mismatch", key: "board.rejection.workflowMismatch" },
  { code: "merge-blocked", key: "board.rejection.mergeBlocked" },
  { code: "gate-evidence-missing", key: "board.rejection.gateEvidenceMissing" },
  { code: "stale-move-precondition", key: "board.rejection.staleMovePrecondition" },
  { code: "unplanned-for-execution", key: "board.rejection.unplannedForExecution" },
  { code: "unplanned-for-execution", key: "board.rejection.unplannedForExecutionPlanReviewPending" },
  { code: "unplanned-for-execution", key: "board.rejection.unplannedForExecutionHumanApprovalPending" },
  { code: "unplanned-for-execution", key: "board.rejection.unplannedForExecutionPlanningInFlight" },
  { code: "unplanned-for-execution", key: "board.rejection.unplannedForExecutionNeedsReplan" },
  { code: "unplanned-for-execution", key: "board.rejection.unplannedForExecutionDuplicateRedirect" },
  { code: "unplanned-for-execution", key: "board.rejection.unplannedForExecutionSeedPrompt" },
  { code: "plan-premise-stale", key: "board.rejection.planPremiseStale" },
  { code: "plan-premise-invalid", key: "board.rejection.planPremiseInvalid" },
  { code: "plan-premise-unavailable", key: "board.rejection.planPremiseUnavailable" },
  { code: "plan-premise-exhausted", key: "board.rejection.planPremiseExhausted" },
  // FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975): the foreign-delivery refusal joins
  // the census; its catalog gap is declared in NOT_YET_IN_CATALOG below, like its premise siblings.
  { code: "plan-premise-foreign-delivery", key: "board.rejection.planPremiseForeignDelivery" },
  { code: "source-changed", key: "board.rejection.sourceChanged" },
  // `release-deferred` is the code; `releaseRefused` is what the door carries when it declines an
  // attempt without naming a refusal, so the key is reachable and belongs in the census.
  { code: "release-deferred", key: "board.rejection.releaseDeferred" },
  { code: "release-deferred", key: "board.rejection.releaseRefused" },
  // FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999): the promote route's guard-rejected fallback
  // carries this key in its messageKey. It shares the `guard-rejected` code with the generic move
  // refusal, so the census row exists to pin that BOTH sentences resolve — the resolver routes on the
  // carried key, and every `t()` literal the source grew must have a census row (the same-set guard).
  { code: "guard-rejected", key: "board.rejection.promoteRejected" },
];

/*
FNXC:BoardRejectionCopy 2026-11-27-16:48 (RUFU-1083):
Measured catalog debt, declared so it is countable and can only shrink: `Column.tsx`'s `rejectionCopy`
extractor anchor carries no entry for these eight keys, so the static extractor cannot harvest them and
NO locale catalog or `resources.d.ts` contains them (measured: `grep -rn "planPremiseStale|releaseRefused"
packages/i18n/` returns zero hits). Their copy therefore resolves off the code default in every locale.
That gap belongs to RUFU-727's release-copy family — closing it means an anchor entry, an extraction run,
and eight locale edits — and is deliberately NOT this card's work. The `if and only if` guard below is
what stops this set from silently absorbing anything else: a key may sit in here only while `en/app.json`
provably lacks it.
*/
const NOT_YET_IN_CATALOG: string[] = [
  "board.rejection.planPremiseStale",
  "board.rejection.planPremiseInvalid",
  "board.rejection.planPremiseUnavailable",
  "board.rejection.planPremiseExhausted",
  "board.rejection.planPremiseForeignDelivery",
  "board.rejection.sourceChanged",
  "board.rejection.releaseDeferred",
  "board.rejection.releaseRefused",
];

/** The six reason keys RUFU-718's `ExecutionAdmissionReason` enum emits (the generic key is excluded:
 *  it is the fallback these six are distinguished from). */
const REASON_KEYS = REJECTION_CASES.filter((entry) => entry.key !== "board.rejection.unplannedForExecution" && entry.code === "unplanned-for-execution").map(
  (entry) => entry.key,
);

function readAppCatalog(locale: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(LOCALES_ROOT, locale, "app.json"), "utf8")) as Record<string, unknown>;
}

/** Resolve a dotted key out of a parsed catalog, or `undefined` when the path does not exist. */
function catalogValue(catalog: Record<string, unknown>, key: string): string | undefined {
  const value = key
    .split(".")
    .reduce<unknown>(
      (node, segment) => (node && typeof node === "object" ? (node as Record<string, unknown>)[segment] : undefined),
      catalog,
    );
  return typeof value === "string" ? value : undefined;
}

/** Resolve a dotted key the way i18next does for a surface bound with `useTranslation("app")`.
 *  An unresolvable key yields the fallback the call site passed — and the rejection call sites pass
 *  either an English default (RUFU-718's fix) or, on the bare pre-check default branch, the key. */
function catalogBackedT(catalog: Record<string, unknown>) {
  return (key: string, fallback: string): string => {
    const value = key
      .split(".")
      .reduce<unknown>(
        (node, segment) => (node && typeof node === "object" ? (node as Record<string, unknown>)[segment] : undefined),
        catalog,
      );
    return typeof value === "string" && value.length > 0 ? value : fallback;
  };
}

/** A `t()` whose catalog answers `MARKER:<key>` for exactly `keys`, and nothing else. Resolution that
 *  comes back as anything else came from the code default, not from the catalog. */
function markerT(keys: string[]): ReturnType<typeof catalogBackedT> {
  const catalog: Record<string, unknown> = { board: { rejection: {} } };
  const group = catalog.board as { rejection: Record<string, unknown> };
  for (const key of keys) group.rejection[key.split(".").pop() as string] = `MARKER:${key}`;
  return catalogBackedT(catalog);
}

const enCatalog = readAppCatalog("en");
const enT = catalogBackedT(enCatalog);

function rejection(code: string, messageKey: string) {
  return { code, messageKey, retryable: false };
}

/*
FNXC:BoardRejectionCopy 2026-11-27-16:48 (RUFU-1083):
The census table above was a hand-maintained list with NOTHING checking it against the source, which is
how RUFU-1083's gap stayed invisible: `translateRejectionKey` never had a `gateEvidenceMissing` case, and
no test enumerated the keys either resolver can reach. This scan is that enumeration.

It reads the WHOLE file rather than a slice of one switch, because the copy is authored in four places:
`translateRejection` spells five keys inline, `unplannedRejectionCopy` and `releaseRejectionCopy` hold the
other fifteen, and the `rejectionCopy` anchor repeats a subset. An order-dependent scrape of one switch
was tried first and is unsound — it silently agreed with a wrong slice boundary and passed a control that
added an unlisted key. Comments are stripped first so prose naming a key (this file does, repeatedly)
cannot be mistaken for a call site.
*/
const COLUMN_SOURCE = readFileSync(resolve(__dirname, "../Column.tsx"), "utf8");
const RESOLVABLE_KEYS = [
  ...new Set(
    [...COLUMN_SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\bt\(\s*"(board\.rejection\.[A-Za-z]+)"/g)].map((m) => m[1]),
  ),
];

describe("board rejection copy is read from the catalog, not from the code default", () => {
  it("lists every refusal key Column.tsx can resolve, and no key it cannot", () => {
    const census = REJECTION_CASES.map((entry) => entry.key);
    expect(new Set(census).size, "the census carries no duplicate row").toBe(census.length);
    // Adding a `t("board.rejection.X")` call site anywhere in Column.tsx without a census row fails here,
    // and so does a census row for a key the source can no longer resolve.
    expect([...census].sort(), "the census and the source's resolvable keys are the same set").toEqual(
      [...RESOLVABLE_KEYS].sort(),
    );
  });
  it.each(REJECTION_CASES)("$key reaches the catalog from a transition code", ({ code, key }) => {
    expect(translateRejection(markerT([key]), rejection(code, key))).toBe(`MARKER:${key}`);
  });

  it.each(REJECTION_CASES.filter((entry) => !NOT_YET_IN_CATALOG.includes(entry.key)))(
    "$key resolves to the committed English copy, never to the key",
    ({ code, key }) => {
      const copy = translateRejection(enT, rejection(code, key));
      const committed = catalogValue(enCatalog, key);
      expect(typeof committed).toBe("string");
      expect(copy).toBe(committed);
      expect(copy).not.toContain("board.rejection");
    },
  );

  it("keeps the declared catalog gap exactly as large as the measured catalog gap", () => {
    /*
    The `if and only if` that makes the exclusion honest rather than convenient: a census row sits in
    `NOT_YET_IN_CATALOG` precisely while `en/app.json` has no non-empty string for it. Empty the set and
    the catalog-equality loop above silently loses rows; grow it and a key can hide its missing catalog
    entry behind an exclusion list nobody has to justify.
    */
    expect(NOT_YET_IN_CATALOG).toHaveLength(8);
    const censusKeys = new Set(REJECTION_CASES.map((entry) => entry.key));
    for (const key of NOT_YET_IN_CATALOG) {
      expect(censusKeys.has(key), `${key} must be a census row to be excludable`).toBe(true);
      expect(catalogValue(enCatalog, key) ?? "", `${key} must be absent from en/app.json`).toBe("");
    }
    for (const { key } of REJECTION_CASES) {
      const declared = NOT_YET_IN_CATALOG.includes(key);
      const inCatalog = (catalogValue(enCatalog, key) ?? "").length > 0;
      expect(inCatalog, `${key} is ${declared ? "" : "not "}declared, so en/app.json must ${declared ? "not " : ""}carry it`).toBe(!declared);
    }
  });

  it.each(["board.rejection.unplannedForExecution", ...REASON_KEYS])(
    "the R17 drag pre-check says the same sentence as the 409 for %s",
    (key) => {
      const markers = markerT([key]);
      expect(translateRejectionKey(markers, key)).toBe(`MARKER:${key}`);
      expect(translateRejectionKey(markers, key)).toBe(
        translateRejection(markers, rejection("unplanned-for-execution", key)),
      );
      expect(translateRejectionKey(enT, key)).toBe(translateRejection(enT, rejection("unplanned-for-execution", key)));
    },
  );

  it("answers an unrecognised reason key with the generic sentence rather than a raw key", () => {
    const unknown = rejection("unplanned-for-execution", "board.rejection.unplannedForExecutionSomeNewReason");
    expect(translateRejection(enT, unknown)).toBe(
      translateRejection(enT, rejection("unplanned-for-execution", "board.rejection.unplannedForExecution")),
    );
    expect(translateRejection(enT, unknown)).not.toContain("SomeNewReason");
  });

  /*
  FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
  The promote route's guard-rejected fallback shares ONE wire code with the generic move refusal and
  is told apart ONLY by its carried messageKey. This pins both directions: a refused release reads
  the release remedy (not the generic move refusal), and a guard rejection that carries no promote
  key keeps reading the generic move sentence — over-routing is as wrong as under-routing.
  */
  it("routes guard-rejected by its carried key, not by the code alone", () => {
    const release = translateRejection(enT, rejection("guard-rejected", "board.rejection.promoteRejected"));
    expect(release).toBe(catalogValue(enCatalog, "board.rejection.promoteRejected"));
    expect(release).not.toBe(catalogValue(enCatalog, "board.rejection.guardRejected"));
    const other = translateRejection(enT, rejection("guard-rejected", "board.rejection.guardRejected"));
    expect(other).toBe(catalogValue(enCatalog, "board.rejection.guardRejected"));
  });

  it("would have caught RUFU-718: with the catalog entry gone the copy stops coming from the catalog", () => {
    const marker = "MARKER:board.rejection.unplannedForExecutionNeedsReplan";
    const present = translateRejection(markerT([marker.slice(7)]), rejection("unplanned-for-execution", marker.slice(7)));
    const stripped = translateRejection(markerT([]), rejection("unplanned-for-execution", marker.slice(7)));

    expect(present).toBe(marker);
    // The stripped run is the state RUFU-718 shipped in: the call still renders, silently, off the
    // code default. A test that cannot tell these two apart is the test that let it through.
    expect(stripped).not.toBe(marker);
    expect(stripped).toContain("Replan");
  });
});

/*
FNXC:BoardRejectionCopy 2026-11-27-16:48 (RUFU-1083):
RUFU-1083's own defect shape, which NOTHING above could see. `translateRejectionKey` — the bare drag
pre-check resolver — had no case for `board.rejection.gateEvidenceMissing` and fell into
`default: return t(messageKey, messageKey)`. Under `markerT`/`enT` that default branch RESOLVES, because a
catalog-backed `t()` answers the key by lookup and returns the shipped sentence. FN-8471's actual condition
is the opposite: the lookup does not supply the key, so the second argument is the whole of what the
operator sees, and `t(key, key)` prints the identifier. These cases therefore drive both resolvers with a
`t()` that answers from its second argument ONLY — the shape a catalog miss has — across the whole 21-key
census rather than only the family that was reported.
*/
/** FN-8471's condition as a fake: the catalog never answers, so the call site's second argument is the
 *  entire copy an operator can see. A missing `case` shows up here as the raw key. */
const defaultOnlyT = (_key: string, defaultValue: string) => defaultValue;

describe("board rejection copy survives a catalog miss on both resolvers (RUFU-1083)", () => {
  it.each(REJECTION_CASES)("$key is explained by the drag pre-check exactly as the 409 path explains it", ({ code, key }) => {
    const preCheck = translateRejectionKey(defaultOnlyT, key);
    const fromCode = translateRejection(defaultOnlyT, rejection(code, key));

    expect(preCheck, `${key} must not render its raw key on a bare drag pre-check`).not.toBe(key);
    expect(preCheck.trim().length, `${key} must render a non-empty sentence`).toBeGreaterThan(0);
    expect(preCheck, `${key} must read identically on the drag pre-check and the 409 path`).toBe(fromCode);
  });

  it("keeps the gate-evidence sentence about a gate and its verdict, on the pre-check path too", () => {
    const key = "board.rejection.gateEvidenceMissing";
    const preCheck = translateRejectionKey(defaultOnlyT, key);

    // Shape, not wording: an unrelated sentence must not be able to satisfy this row.
    expect(preCheck).toMatch(/gate/i);
    expect(preCheck).toMatch(/verdict/i);
    expect(preCheck).not.toBe(translateRejection(defaultOnlyT, rejection("merge-blocked", key)));
  });

  it("anchors every catalog-resident key in Column.tsx's extractor anchor and anchors nothing else", () => {
    /*
    Why a source scan is the honest seam: the i18next extractor is a static scanner that cannot follow `t`
    into the shared helpers, so key discoverability is a property of the code text and has no runtime
    behaviour to assert. Asserting the shipped copy instead would test the catalog, not the extractor.
    */
    const source = readFileSync(resolve(__dirname, "..", "Column.tsx"), "utf8");
    const start = source.indexOf("const rejectionCopy = useMemo");
    const end = source.indexOf("void rejectionCopy;");
    expect(start, "Column.tsx must keep its rejectionCopy extractor anchor").toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const anchor = source.slice(start, end);
    const anchored = new Set([...anchor.matchAll(/"board\.rejection\.[A-Za-z]+"/g)].map((m) => m[0].slice(1, -1)));

    for (const { key } of REJECTION_CASES) {
      const expected = !NOT_YET_IN_CATALOG.includes(key);
      expect(anchored.has(key), `${key} must ${expected ? "" : "not "}be anchored`).toBe(expected);
    }
    const census = new Set(REJECTION_CASES.map((entry) => entry.key));
    for (const key of anchored) {
      expect(census.has(key), `${key} is anchored but named by no census row`).toBe(true);
    }
  });
});

/*
FNXC:BoardRejectionCopy 2026-11-27-16:48 (RUFU-1083):
The other direction of the same contract: untranslated keys are backfilled as "" placeholders across the
secondary catalogs, so a refusal whose copy comes from a placeholder would render BLANK. With
`returnEmptyString: false` (`packages/i18n/src/config.ts:106`) an empty value falls through the fallback
chain to `en`. Harness shape borrowed from `ActiveAgentsPanel.test.tsx`, including restoring the option.
*/
const SECONDARY_LOCALES = ["ko", "zh-CN", "zh-TW", "fr", "es", "pt-BR"];
const CATALOG_RESIDENT_KEYS = REJECTION_CASES.map((entry) => entry.key).filter((key) => !NOT_YET_IN_CATALOG.includes(key));

async function realI18nT(locale: string) {
  // Deep merge WITHOUT overwrite so the plurals `vitest.setup.ts` seeded into the shared instance survive;
  // the board.rejection family this case reads is not among them.
  i18next.addResourceBundle("en", "app", readAppCatalog("en"), true, false);
  i18next.addResourceBundle(locale, "app", readAppCatalog(locale), true, true);
  await i18next.changeLanguage(locale);
  return (key: string, defaultValue: string) => String(i18next.t(key, { ns: "app", defaultValue }));
}

describe("board rejection copy stays non-blank in a secondary locale", () => {
  afterEach(async () => {
    // Only the secondary bundles are removed: the merged-in real `en` catalog is a superset of what
    // vitest.setup.ts seeded, and `board.rejection.*` in it is committed truth, not test scratch.
    for (const locale of SECONDARY_LOCALES) {
      if (i18next.hasResourceBundle(locale, "app")) i18next.removeResourceBundle(locale, "app");
    }
    await i18next.changeLanguage("en");
    // i18next's own default; restored so no later test in this file can inherit the placeholder rule.
    i18next.options.returnEmptyString = true;
  });

  // ONE test that loops the locales, exactly the shape ActiveAgentsPanel.test.tsx uses. A per-locale `it`
  // with a per-locale teardown was tried first and measured WRONG: after the first teardown, zh-CN and
  // zh-TW answered with the raw key for every refusal key (not just the one under test), because removing
  // a bundle marks that language's namespace unloaded on the shared singleton. That would have been a
  // verdict about the harness's load state rather than about the catalogs.
  it("renders real sentences for every catalog-resident refusal key in every secondary locale", async () => {
    i18next.options.returnEmptyString = false;
    const failures: string[] = [];

    for (const locale of SECONDARY_LOCALES) {
      const t = await realI18nT(locale);
      for (const key of CATALOG_RESIDENT_KEYS) {
        const copy = translateRejectionKey(t, key);
        if (copy === "" || copy === key) {
          failures.push(`${locale}: ${key} rendered ${copy === "" ? "blank" : "its raw key"}`);
        }
      }
    }

    expect(failures).toEqual([]);
  });
});
