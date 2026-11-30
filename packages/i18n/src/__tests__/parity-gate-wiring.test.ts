import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { findParityViolations, type NamespaceCatalogs } from "../parity.js";
import { readStaticGateChecks } from "../../../../scripts/run-static-gate-checks.mjs";
import {
  findParityViolations as findGateParityViolations,
  flattenCatalog,
  loadCatalogs,
  listPrimaryNamespaces,
  listSupportedLocales,
  normalizeKeyPath,
} from "../../../../scripts/check-i18n-parity-gate.mjs";

/*
FNXC:i18nParityGate 2026-11-30-20:39 (RUFU-1033):
Two programs now compute i18n catalog parity: the TypeScript `findParityViolations` behind `pnpm i18n:status`,
and `scripts/check-i18n-parity-gate.mjs`, the copy that runs in the blocking merge gate. The copy exists
because it has to: the gate spawns every validator as plain `node scripts/check-<name>.mjs` with no TypeScript
loader, so the tsx-only original cannot be registered at all.

Two implementations of one invariant is exactly the shape that rots quietly, so this file pins them against
each other rather than trusting either. Every assertion below compares the two, and the negative controls are
shared, so a change to one side that the other does not follow reddens a test here instead of splitting the
gate in two: the card would pass the blocking gate while `pnpm i18n:status` still refused it, which is the
same "two opinions about one rule" defect this card was written to remove.

The invariant being protected, measured on the card that authored it: RUFU-599 shipped 11 English-only keys,
a blocking review note naming them became a History line at 04:36 UTC, the code-review gate answered
APPROVE_WITH_NOTES at 04:44:10Z, and the merge ran eight minutes later. A History line has no gate authority,
so parity only had a non-blocking test to defend it, and main stayed red.
*/

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = join(packageRoot, "..", "..");
const GATE_VALIDATOR = "scripts/check-i18n-parity-gate.mjs";

function readManifestScript(name: string): string {
  const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  return manifest.scripts?.[name] ?? "";
}

/*
 * A fixture carrying plural-suffix leaves, because the plural normalization is the one part of the algorithm
 * that two independent reimplementations can disagree on while still agreeing on every flat key. Keys that
 * must survive normalization differently are what make the comparison mean something.
 */
const PLURAL_FIXTURE_EN: NamespaceCatalogs = {
  app: {
    inbox: { empty_one: "One message", empty_other: "{{count}} messages" },
    plainKey: "plain",
    nested: { deep: { leaf: "leaf" } },
  },
};
const PLURAL_FIXTURE_SECONDARY: NamespaceCatalogs = {
  app: {
    // Empty string values: present-but-untranslated is the documented passing state.
    inbox: { empty_one: "", empty_other: "" },
    plainKey: "",
    nested: { deep: { leaf: "" } },
  },
};

describe("i18n parity gate validator wiring", () => {
  it("reports zero violations for the real catalogs", () => {
    const namespaces = listPrimaryNamespaces();
    const secondaryLocales = listSupportedLocales().filter((locale) => locale !== "en");
    const enCatalogs = loadCatalogs("en", namespaces);

    expect(secondaryLocales.length).toBeGreaterThan(0);
    expect(namespaces).toEqual(["app", "cli", "common", "errors"]);

    for (const locale of secondaryLocales) {
      expect(findGateParityViolations(enCatalogs, loadCatalogs(locale, namespaces), { locale })).toEqual([]);
    }
  });

  it("agrees with the TypeScript implementation over every real catalog", () => {
    const namespaces = listPrimaryNamespaces();
    const enCatalogs = loadCatalogs("en", namespaces);

    for (const locale of listSupportedLocales().filter((locale) => locale !== "en")) {
      const localeCatalogs = loadCatalogs(locale, namespaces);
      expect(findGateParityViolations(enCatalogs, localeCatalogs, { locale })).toEqual(
        findParityViolations(enCatalogs, localeCatalogs, { locale }),
      );
    }
  });

  it("agrees with the TypeScript implementation on a plural-suffix fixture", () => {
    expect(findGateParityViolations(PLURAL_FIXTURE_EN, PLURAL_FIXTURE_SECONDARY, { locale: "es" })).toEqual(
      findParityViolations(PLURAL_FIXTURE_EN, PLURAL_FIXTURE_SECONDARY, { locale: "es" }),
    );
    // The fixture is only evidence if normalization actually happened: plural suffixes must be gone.
    const flat = flattenCatalog(PLURAL_FIXTURE_EN.app);
    expect([...flat.keys].sort()).toEqual(["inbox.empty", "nested.deep.leaf", "plainKey"]);
    expect(normalizeKeyPath("inbox.empty_other")).toBe("inbox.empty");
    expect(normalizeKeyPath("count_few.and_other")).toBe("count.and");
    /*
     * The underscore is part of the contract, and it is the part a reimplementation is most likely to drop:
     * PLURAL_SUFFIX_PATTERN is `_(zero|one|two|few|many|other)$`, so a bare `other` segment is a real author
     * key and must survive untouched. Silently stripping it would collapse unrelated keys onto each other.
     */
    expect(normalizeKeyPath("a.other.b.few")).toBe("a.other.b.few");
  });

  /*
   * The negative control is the load-bearing case. A validator whose red state has never been observed is
   * decoration, and this is the only place in the repo where an en-only key and a secondary-only key are
   * asserted to produce exactly one violation each, from both implementations, on inputs nobody can
   * accidentally make parity-perfect.
   */
  it("each implementation reports an en-only key as one absent violation", () => {
    const enCatalogs: NamespaceCatalogs = { app: { grp: { onlyInEnglish: "authored" } } };
    const secondaryCatalogs: NamespaceCatalogs = { app: { grp: {} } };

    const gate = findGateParityViolations(enCatalogs, secondaryCatalogs, { locale: "ko" });
    const ts = findParityViolations(enCatalogs, secondaryCatalogs, { locale: "ko" });

    expect(gate).toEqual([{ locale: "ko", namespace: "app", kind: "absent", key: "grp.onlyInEnglish" }]);
    expect(ts).toEqual(gate);
  });

  it("each implementation reports a secondary-only key as one orphan violation", () => {
    const enCatalogs: NamespaceCatalogs = { app: { grp: { shared: "authored" } } };
    const secondaryCatalogs: NamespaceCatalogs = { app: { grp: { shared: "", staleLeftover: "" } } };

    const gate = findGateParityViolations(enCatalogs, secondaryCatalogs, { locale: "fr" });
    const ts = findParityViolations(enCatalogs, secondaryCatalogs, { locale: "fr" });

    expect(gate).toEqual([{ locale: "fr", namespace: "app", kind: "orphan", key: "grp.staleLeftover" }]);
    expect(ts).toEqual(gate);
  });

  it("tolerates an empty secondary value and rejects only a missing key", () => {
    // The whole reason the gate is structural: demanding a translation here would be a false gate.
    const enCatalogs: NamespaceCatalogs = { app: { k: "authored" } };
    expect(findGateParityViolations(enCatalogs, { app: { k: "" } }, { locale: "es" })).toEqual([]);
    expect(findGateParityViolations(enCatalogs, { app: {} }, { locale: "es" })).toHaveLength(1);
  });

  /*
   * Membership asserted as behaviour through the same reader the gate runner uses, not as a grep of
   * package.json. `readStaticGateChecks` resolves its own manifest path, so this cannot pass by accident of
   * cwd, and it reads only the CONTIGUOUS leading run, so a registration placed after a non-matching command
   * (which would mean the validator is declared but never spawned) fails here.
   */
  it("runs in the blocking merge gate, not only in a non-blocking package test", () => {
    expect(readStaticGateChecks()).toContain(GATE_VALIDATOR);
  });

  it("is registered in pretest and pretest:full with the exact spawnable command shape", () => {
    // verify-fast.mjs throws at module load unless every pretest command is exactly `node scripts/check-<name>.mjs`,
    // so the command string is asserted verbatim: any added flag or tsx prefix would take the whole chain down.
    expect(readManifestScript("pretest")).toContain(`node ${GATE_VALIDATOR}`);
    expect(readManifestScript("pretest:full")).toContain(`node ${GATE_VALIDATOR}`);
  });
});
