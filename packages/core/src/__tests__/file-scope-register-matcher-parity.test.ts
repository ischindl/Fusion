import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  isAppendOnlyRegisterOnlyMatch,
  isSharedBarrelOnlyMatch,
} from "../index.js";
import {
  isAppendOnlyRegisterOnlyMatch as isAppendOnlyRegisterOnlyMatchGate,
  isSharedBarrelOnlyMatch as isSharedBarrelOnlyMatchGate,
} from "../index.gate.js";

/*
FNXC:OverlapScheduling 2026-12-18-20:10 (RUFU-1150):
The repair matcher in store.ts is the second copy of the pairwise overlap rule. This file pins that
it consumes the SAME core predicate the engine matcher consumes, so the queue-facing repair can never
report `scopes-still-overlap` for a docs-only pair admission already cleared. The engine-side seam
agreement lives in packages/engine/src/__tests__/file-scope-register-overlap-parity.test.ts; the two
guards together are the one-predicate contract for both matcher copies.
*/

describe("core repair matcher consumes the append-only register predicate", () => {
  it("resolves the register predicate identically from BOTH barrels", () => {
    expect(isAppendOnlyRegisterOnlyMatchGate).toBe(isAppendOnlyRegisterOnlyMatch);
    // The barrel block this mirrors (RUFU-226) resolved identically too; keep both in parity.
    expect(isSharedBarrelOnlyMatchGate).toBe(isSharedBarrelOnlyMatch);
    expect(isAppendOnlyRegisterOnlyMatch("docs/run-audit.md", "docs/run-audit.md")).toBe(true);
    expect(isAppendOnlyRegisterOnlyMatchGate("docs/*", "docs/run-audit.md")).toBe(false);
  });

  it("repairScopesOverlap calls isAppendOnlyRegisterOnlyMatch by name in its own body", () => {
    // Code-construct guard (never an assertion on a comment or FNXC stamp): the private repair
    // matcher's body must carry the SAME predicate call beside the barrel skip, or the two
    // matcher copies can drift on register-only pairs.
    const storeSource = readFileSync(
      fileURLToPath(new URL("../store.ts", import.meta.url)),
      "utf8",
    );
    const bodyStart = storeSource.indexOf("function repairScopesOverlap(");
    expect(bodyStart, "repairScopesOverlap must exist in store.ts").toBeGreaterThan(-1);
    // Slice from the declaration to the next top-level function declaration.
    const nextDecl = storeSource.indexOf("\nfunction ", bodyStart + 1);
    const body = storeSource.slice(bodyStart, nextDecl === -1 ? undefined : nextDecl);
    expect(
      body,
      "repairScopesOverlap must skip register-only pairs via the shared predicate",
    ).toContain("isAppendOnlyRegisterOnlyMatch(rawA, rawB)");
    expect(
      body,
      "repairScopesOverlap must keep the barrel skip beside the register skip",
    ).toContain("isSharedBarrelOnlyMatch(rawA, rawB)");
    // store.ts imports the predicate from its own module, not by reimplementing it.
    const importBlock = storeSource.slice(0, bodyStart);
    expect(
      importBlock,
      "store.ts must value-import isAppendOnlyRegisterOnlyMatch",
    ).toContain("isAppendOnlyRegisterOnlyMatch,");
  });

  it("the predicate the repair matcher consumes stays strict on every rejected shape", () => {
    // These are the shapes the repair matcher must fall through to its equality/prefix arms for.
    expect(isAppendOnlyRegisterOnlyMatch("docs/", "docs/run-audit.md")).toBe(false);
    expect(isAppendOnlyRegisterOnlyMatch("docs/run-audit.md", "docs/*")).toBe(false);
    expect(isAppendOnlyRegisterOnlyMatch("docs/run-audit.md", "docs/architecture.md")).toBe(false);
    expect(isAppendOnlyRegisterOnlyMatch("packages/core/src/store.ts", "packages/core/src/store.ts")).toBe(false);
    // The exempt shape itself.
    expect(isAppendOnlyRegisterOnlyMatch("docs/run-audit.md", "docs/run-audit.md")).toBe(true);
  });
});