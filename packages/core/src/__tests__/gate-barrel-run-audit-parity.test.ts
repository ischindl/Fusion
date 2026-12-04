import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/*
FNXC:RunAuditSink 2026-11-03-05:55 (RUFU-453):
`index.gate.ts` is the barrel the `engine-core` merge-gate project aliases `@fusion/core` to, and its maintenance rule
is that ordinary barrel changes are mirrored there. When RUFU-453 added `submitRunAuditToSinkWriter` to `index.ts`
only, the engine seam's module-scope import bound `undefined` inside `engine-core`, the seam's synchronous hand-off
threw, and best-effort callers swallowed it — 55 assertions in `merger-merge-lifecycle.test.ts` reported
`recordRunAuditEvent` called 0 times and nothing named the cause. A gap between two barrels is invisible until a
gate file happens to reach the symbol, so the parity is checked here instead of by the next unlucky task.

This is a code-construct guard, not a prose assertion: it compares the export lists the two barrels actually declare.

FNXC:WorkItemClaimReadLiveness 2026-11-28-09:58 (RUFU-1222 clause 6, code-review P0):
The guard above was scoped to `./run-audit/*` specifiers, so it could not see the gap RUFU-1222 actually hit:
`workItemClaimOccupancyKeepSql` / `isWorkItemClaimProvenNonLive` were added to `index.ts` only, while
`execution/hold-release.ts` and `execution/wip-admission-park.ts` import that decision from `@fusion/core` by name,
`hold-release.ts` is reached from `scheduler.ts`, and `hold-release.test.ts` sits in the curated `engine-core`
`include` list this alias exists to serve. `tsc`, lint, build and every scoped suite stayed green: the named import
simply binds to `undefined` under the alias, and the predicate is only called on paths a given gate file may never
take — the RUFU-453 shape again, one family later. The family list below is therefore a registry: a new module
whose exports engine gate-lane production code imports by name joins it here.

It stays family-scoped deliberately, and the measurement is the reason. A whole-barrel parity assertion is not
implementable on this tree. Measured 2026-11-28T11:19Z through this file's own scan: `index.ts` re-exports 426
module specifiers over 4,276 names, `index.gate.ts` carries 337 over 3,384 — 92 specifiers and 948 names the gate
barrel does not carry. That is legitimate in the overwhelming majority, because most of those modules sit outside
the curated gate closure. A general assertion would therefore be red on arrival with hundreds of entries and would
get switched off, which is worse than a narrow guard that actually runs. A module joins this registry when engine
gate-lane production code imports its exports by name.
*/

const FULL_BARREL = { url: new URL("../index.ts", import.meta.url), name: "src/index.ts" } as const;
const GATE_BARREL = { url: new URL("../index.gate.ts", import.meta.url), name: "src/index.gate.ts" } as const;

/** Every `export [type] { … } from "./…"` declaration in a barrel, whatever its specifier. */
const EXPORT_FROM = /export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"(\.[^"]+)"/g;
/** Every `export * [as ns] from "./…"` — a wildcard would make a name-by-name scan silently incomplete. */
const EXPORT_WILDCARD_FROM = /export\s+\*\s*(?:as\s+\w+\s+)?from\s*"(\.[^"]+)"/g;

/**
 * A barrel-parity family: the module specifiers it owns, plus symbols that prove a barrel carrying the family was
 * really scanned — an empty scan would otherwise satisfy every parity assertion vacuously.
 */
interface BarrelParityFamily {
  label: string;
  /** Matched against the whole specifier, never interpolated into another pattern: an embedded `^` would then
   * never match, which is how the first draft of this generalization silently scanned nothing. */
  matches: (specifier: string) => boolean;
  witnesses: string[];
}

const BARREL_PARITY_FAMILIES: BarrelParityFamily[] = [
  {
    label: "run-audit",
    matches: (specifier) => specifier.startsWith("./run-audit/"),
    witnesses: ["emitBoundedRunAudit", "submitRunAuditToSinkWriter"],
  },
  {
    label: "claim-liveness",
    matches: (specifier) => specifier === "./task-store/work-item-claim-liveness.js",
    witnesses: ["isWorkItemClaimProvenNonLive", "workItemClaimOccupancyKeepSql"],
  },
  /*
  FNXC:DeadPlanContinuationRetry 2026-12-03-13:30 (RUFU-1255):
  `packages/engine/src/agent-tools.ts` is the chat-tool Retry surface, sits in the curated `engine-core`
  gate closure, and reaches `readTaskPlanningContinuations` / `classifyPlanningStrandedRetry` by name
  through `fusionCore`. That is exactly the admission rule this registry states, so the family joins here on
  the same grounds as RUFU-1222's claim-liveness pair: a one-sided barrel addition would bind the reader to
  `undefined` inside the gate project while `tsc`, lint, build and every scoped suite stayed green.
  */
  {
    label: "planning-stranded-retry",
    matches: (specifier) => specifier === "./tasks/planning-stranded-retry.js",
    witnesses: ["classifyPlanningStrandedRetry", "readTaskPlanningContinuations"],
  },
];

/**
 * Strip comments from one brace-list's text before reading names out of it.
 *
 * FNXC:BarrelParityScan 2026-12-03-16:15 (RUFU-1255, measured on this file's own output):
 * An `export { … }` brace list legitimately carries FNXC comments between specifiers — RUFU-1315 documented
 * `occupiesTaskContinuationSlot` that way in `index.ts`. The scanner read the brace text verbatim, so the
 * comment prose glued itself onto the next identifier and became a FAKE exported name: the guard then reported
 * `src/index.ts exports "// FNXC:TaskContinuationSlotScope … live continuation.\n  occupiesTaskContinuationSlot"`
 * as a missing mirror. A name-by-name guard whose own output invents names cannot be trusted to name a real gap,
 * and the only way to satisfy the fake was to copy the comment byte-for-byte into the other barrel — a comment
 * returned to shipped source to appease a test. Comments are not names: strip them first, then split.
 * Safe here because a brace list holds only identifiers, `type`, `as`, and commas; no strings to confuse.
 */
function stripBarrelComments(braceText: string): string {
  return braceText.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/** Exported symbol names per module specifier of one family, read from a barrel's own export declarations. */
function familyExports(barrel: { url: URL; name: string }, family: BarrelParityFamily): Map<string, Set<string>> {
  const text = readFileSync(barrel.url, "utf8");
  const byModule = new Map<string, Set<string>>();
  for (const match of text.matchAll(EXPORT_FROM)) {
    const specifier = match[2] ?? "";
    if (!family.matches(specifier)) continue;
    const names = stripBarrelComments(match[1] ?? "")
      .split(",")
      .map((entry) => entry.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim() ?? "")
      .filter((name) => name.length > 0);
    const existing = byModule.get(specifier) ?? new Set<string>();
    for (const name of names) existing.add(name);
    byModule.set(specifier, existing);
  }
  // A wildcard re-export inside a family would make this scan silently incomplete: refuse instead of under-report.
  const wildcards = [...text.matchAll(EXPORT_WILDCARD_FROM)].map((match) => match[2] ?? "").filter(family.matches);
  expect(wildcards, `${barrel.name} wildcard-re-exports a ${family.label} module, which the scan cannot enumerate`).toEqual([]);
  return byModule;
}

describe.each(BARREL_PARITY_FAMILIES)("$label exports are present in both core barrels", (family) => {
  const full = familyExports(FULL_BARREL, family);
  const gate = familyExports(GATE_BARREL, family);

  it("scans something real (a barrel with no exports for the family proves nothing)", () => {
    expect(full.size).toBeGreaterThan(0);
    const fullNames = [...full.values()].flatMap((set) => [...set]);
    for (const witness of family.witnesses) {
      // Each witness is a symbol whose absence caused a green-build/red-gate run that named no cause.
      expect(fullNames).toContain(witness);
    }
  });

  it("mirrors every symbol the full barrel exports", () => {
    for (const [specifier, names] of full) {
      if (!gate.has(specifier)) {
        expect(
          [...names],
          `module "${specifier}" is re-exported by ${FULL_BARREL.name} but not by ${GATE_BARREL.name}; `
          + "the engine-core merge-gate project would bind these imports to undefined",
        ).toEqual([]);
        continue;
      }
      const gateNames = gate.get(specifier)!;
      const missing = [...names].filter((name) => !gateNames.has(name));
      expect(
        missing,
        `${FULL_BARREL.name} exports ${missing.join(", ")} from "${specifier}" but ${GATE_BARREL.name} does not`,
      ).toEqual([]);
    }
  });
});
