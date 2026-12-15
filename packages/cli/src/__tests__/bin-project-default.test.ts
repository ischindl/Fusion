/**
 * Structural wiring guard for `fn project clear-default` (RUFU-571).
 *
 * FNXC:ProjectDefaultClear 2026-12-15-17:17:
 * bin.ts wires a command at FOUR sites, not one: the lazy `await import` destructure,
 * the two command registration lists, and the dispatch switch. Editing only the switch
 * leaves the command unreachable from whatever the registration lists feed, and the
 * suite in bin.test.ts would not notice because its mock factory names the symbol
 * regardless. This guard pins all five wiring points at once, in the source-pin style
 * of bin-pr-router.test.ts: the new case exists, its `clear` alias exists, the
 * pre-existing `set-default` dispatch is UNCHANGED (the guard proves an addition, not a
 * replacement), the usage block and the `Try:` hint both name the command, and the
 * clear symbol is named at least as often as the setter symbol across the file - which
 * is what catches a half-wired command.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("bin project clear-default wiring", () => {
  const source = readFileSync(resolve(__dirname, "../bin.ts"), "utf8");

  function countOccurrences(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
  }

  it("dispatches fn project clear-default (with the clear alias) to runProjectClearDefault", () => {
    expect(source).toContain('case "clear-default":');
    expect(source).toContain('case "clear":');
    expect(source).toContain("await runProjectClearDefault();");
  });

  it("keeps the pre-existing set-default dispatch intact", () => {
    // The clear is an ADDITION next to the setter, never a replacement of it.
    expect(source).toContain('case "set-default":');
    expect(source).toContain("await runProjectSetDefault(name);");
  });

  it("names the command in the usage block and the Try: hint", () => {
    expect(source).toContain("fn project clear-default | clear");
    expect(source).toContain("set-default | clear-default");
  });

  it("names runProjectClearDefault at every site that names runProjectSetDefault", () => {
    /*
    The setter is named 4 times: the lazy import destructure, both registration
    lists, and the dispatch call. A switch-only edit would leave the clear named
    once. The counts must be equal-or-greater for the clear, which is the shape
    that catches the half-wired command.
    */
    const setterSites = countOccurrences(source, "runProjectSetDefault");
    const clearSites = countOccurrences(source, "runProjectClearDefault");
    expect(setterSites).toBeGreaterThanOrEqual(4);
    expect(clearSites).toBeGreaterThanOrEqual(setterSites);
    // Every wiring site is a distinct construct, pinned individually so a future
    // refactor cannot satisfy the count with duplicate mentions in one place.
    expect(source).toContain('runProjectSetDefault, runProjectClearDefault, runProjectSetNode');
    expect(source).toMatch(/runProjectSetDefault,\s*\n\s*runProjectClearDefault,/);
  });
});