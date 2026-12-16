/*
FNXC:SpecShapeRepair 2026-12-16-17:40 (RUFU-752):
Unit coverage for `collapseDuplicateSpecSections`: the merge contract, the fence/required/empty
refusals, the re-bind-before-collapse ordering, and the byte-stable no-op guarantees. The
end-to-end symptom harness lives in the engine package (Step 6 of RUFU-752).
*/

import { describe, expect, it } from "vitest";
import { canonicalizePlan, SPEC_LOCK_SECTION_ALIASES } from "../../planner/spec-lock.js";
import { collapseDuplicateSpecSections } from "../../planner/spec-shape-repair.js";
import { demoteOriginalDescriptionHeadingLevels, ORIGINAL_DESCRIPTION_END_MARKER, ORIGINAL_DESCRIPTION_START_MARKER } from "../../tasks/original-description-policy.js";
import { inspectPromptDocument } from "../../tasks/prompt-document-integrity.js";
import { stripGeneratedOriginalDescription } from "../../tasks/original-description-region.js";
/*
FNXC:SpecShapeRepair 2026-12-16-19:05 (RUFU-752):
Barrel-parity imports (Step 6): the engine-core merge gate resolves `@fusion/core` through the REDUCED
gate barrel, so a symbol exported only from `index.ts` binds `undefined` inside the gate build and the
merge gate fails at bundle time instead of in the dev build. These two imports pin the identity across
BOTH core barrels for the three symbols RUFU-752 added to the public surface. Style precedent:
`agent-log-read-guard.test.ts` (the same both-barrels identity shape).
*/
import {
  collapseDuplicateSpecSections as collapseFromBarrel,
  demoteOriginalDescriptionHeadingLevels as demoteFromBarrel,
  SPEC_LOCK_SECTION_ALIASES as aliasesFromBarrel,
} from "../../index.js";
import {
  collapseDuplicateSpecSections as collapseFromGateBarrel,
  demoteOriginalDescriptionHeadingLevels as demoteFromGateBarrel,
  SPEC_LOCK_SECTION_ALIASES as aliasesFromGateBarrel,
} from "../../index.gate.js";

const HEALTHY_PLAN = [
  "# Task: RUFU-752",
  "",
  "## Mission",
  "",
  "Ship the repair.",
  "",
  "## File Scope",
  "",
  "- packages/core/src/planner/spec-shape-repair.ts",
  "",
  "## Steps",
  "",
  "### Step 1: First",
  "",
  "Do the thing.",
  "",
].join("\n");

describe("collapseDuplicateSpecSections", () => {
  it("never rewrites a healthy document (the Site A runs-on-every-finalize guard)", () => {
    const result = collapseDuplicateSpecSections(HEALTHY_PLAN, "Operator body.");
    expect(result.changed).toBe(false);
    expect(result.text).toBe(HEALTHY_PLAN);
    if (!result.changed) expect(result.reason).toBe("not-duplicated");
  });

  it("merges repeated exact File Scope aliases into the first occurrence, keeping both bodies", () => {
    const duplicated = [
      HEALTHY_PLAN,
      "",
      "## File Scope",
      "",
      "- a second scope line quoted by the planner",
      "",
    ].join("\n");
    expect(canonicalizePlan(duplicated).status).toBe("unavailable");

    const result = collapseDuplicateSpecSections(duplicated, "Operator body.");
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    expect(result.mergedSectionNames).toEqual(["file-scope"]);
    expect(result.regionRebound).toBe(false);
    // Both body lines survive, in document order, under the single heading.
    expect(result.text).toContain("- packages/core/src/planner/spec-shape-repair.ts");
    expect(result.text).toContain("- a second scope line quoted by the planner");
    expect(result.text.match(/^## File Scope$/gm)).toHaveLength(1);
    expect(canonicalizePlan(result.text).status).toBe("available");
    // Content-preserving: every non-heading body line of the input is still present.
    for (const line of duplicated.split("\n")) {
      if (/^##\s/.test(line)) continue;
      if (line.trim() === "") continue;
      expect(result.text).toContain(line);
    }
  });

  it("merges a repeated Mission heading but REFUSES when the merged body would be empty", () => {
    const emptyMission = [
      "# Task: RUFU-752",
      "",
      "## Mission",
      "",
      "## File Scope",
      "",
      "- a scope line",
      "",
      "## Steps",
      "",
      "### Step 1: First",
      "",
      "Do the thing.",
      "",
      "## Mission",
      "",
    ].join("\n");
    expect(canonicalizePlan(emptyMission).status).toBe("unavailable");

    const result = collapseDuplicateSpecSections(emptyMission, "Operator body.");
    expect(result.changed).toBe(false);
    if (!result.changed) {
      expect(result.outcome).toBe("refused");
      expect(result.reason).toBe("empty-required-section");
    }
    expect(result.text).toBe(emptyMission);
  });

  it("leaves a document whose only duplicate sits inside a fenced block untouched", () => {
    const fencedDuplicate = [
      HEALTHY_PLAN,
      "```text",
      "## File Scope",
      "",
      "- a scope line inside the fence",
      "```",
      "",
    ].join("\n");
    // canonicalizePlan has no fence test, so the lock still sees the duplicate...
    expect(canonicalizePlan(fencedDuplicate).status).toBe("unavailable");

    const result = collapseDuplicateSpecSections(fencedDuplicate, "Operator body.");
    expect(result.changed).toBe(false);
    expect(result.text).toBe(fencedDuplicate);
    if (!result.changed) expect(result.reason).toBe("no-mergeable-duplicate");
  });

  it("re-binds an unmarked region BEFORE collapsing, so a region-produced duplicate is fixed by the re-bind alone", () => {
    const operatorBody = "Operator context:\n\n## File Scope\n\n- the operator's own scope prose";
    const unmarkedRegionPlan = [
      "# Task: RUFU-752",
      "",
      "## Original Description",
      "",
      operatorBody,
      "",
      "## Mission",
      "",
      "Ship the repair.",
      "",
      "## File Scope",
      "",
      "- packages/core/src/planner/spec-shape-repair.ts",
      "",
      "## Steps",
      "",
      "### Step 1: First",
      "",
      "Do the thing.",
      "",
    ].join("\n");
    // The unmarked region is not stripped, so the copied heading counts as a second File Scope.
    expect(canonicalizePlan(unmarkedRegionPlan).status).toBe("unavailable");

    const result = collapseDuplicateSpecSections(unmarkedRegionPlan, operatorBody);
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    // The re-bind alone fixed it: no alias merge was needed.
    expect(result.mergedSectionNames).toEqual([]);
    expect(result.regionRebound).toBe(true);
    expect(result.text).toContain(ORIGINAL_DESCRIPTION_START_MARKER);
    expect(result.text).toContain(ORIGINAL_DESCRIPTION_END_MARKER);
    expect(canonicalizePlan(result.text).status).toBe("available");
    // The operator bytes are preserved inside the region, with the RUFU-752 heading demotion:
    // the copied `## File Scope` is stored as `### File Scope`, so it is inert to the lock.
    expect(result.text).toContain(demoteOriginalDescriptionHeadingLevels(operatorBody));
    // The copied heading is stored demoted ("### File Scope"), so the lock sees one File Scope.
    expect(result.text.match(/^## File Scope$/gm)).toHaveLength(1);
  });

  it("re-binds and then merges when both the region and an authored duplicate need repair", () => {
    const operatorBody = "Operator context:\n\n## File Scope\n\n- the operator's own scope prose";
    const bothShapes = [
      "# Task: RUFU-752",
      "",
      "## Original Description",
      "",
      operatorBody,
      "",
      "## Mission",
      "",
      "Ship the repair.",
      "",
      "## File Scope",
      "",
      "- packages/core/src/planner/spec-shape-repair.ts",
      "",
      "## Steps",
      "",
      "### Step 1: First",
      "",
      "Do the thing.",
      "",
      "## File Scope",
      "",
      "- an authored duplicate quoted later",
      "",
    ].join("\n");

    const result = collapseDuplicateSpecSections(bothShapes, operatorBody);
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    expect(result.regionRebound).toBe(true);
    expect(result.mergedSectionNames).toEqual(["file-scope"]);
    expect(result.text).toContain("- an authored duplicate quoted later");
    expect(result.text.match(/^## File Scope$/gm)).toHaveLength(1);
    expect(canonicalizePlan(result.text).status).toBe("available");
  });

  it("refuses the re-bind when the known body is empty (an empty body would erase the region)", () => {
    const unmarkedRegionPlan = [
      "# Task: RUFU-752",
      "",
      "## Original Description",
      "",
      "## Mission",
      "",
      "Ship the repair.",
      "",
      "## File Scope",
      "",
      "- packages/core/src/planner/spec-shape-repair.ts",
      "",
      "## Steps",
      "",
      "### Step 1: First",
      "",
      "Do the thing.",
      "",
      "## File Scope",
      "",
      "- a duplicate",
      "",
    ].join("\n");

    const result = collapseDuplicateSpecSections(unmarkedRegionPlan, "");
    expect(result.changed).toBe(false);
    if (!result.changed) {
      expect(result.outcome).toBe("refused");
      expect(result.reason).toBe("empty-operator-body");
    }
    expect(result.text).toBe(unmarkedRegionPlan);

    const withoutBody = collapseDuplicateSpecSections(unmarkedRegionPlan);
    expect(withoutBody.changed).toBe(false);
    if (!withoutBody.changed) expect(withoutBody.reason).toBe("no-known-body");
    expect(withoutBody.text).toBe(unmarkedRegionPlan);
  });

  it("reports a no-op on a redirect-only document (the RUFU-775 guard shape)", () => {
    const redirect = "DUPLICATE: RUFU-489";
    const result = collapseDuplicateSpecSections(redirect, "Operator body.");
    expect(result.changed).toBe(false);
    if (!result.changed) {
      expect(result.outcome).toBe("no-op");
      expect(result.reason).toBe("duplicate-redirect");
    }
    expect(result.text).toBe(redirect);
  });

  it("is idempotent: a second pass over repaired text reports not-duplicated", () => {
    const duplicated = [
      HEALTHY_PLAN,
      "",
      "## File Scope",
      "",
      "- a second scope line quoted by the planner",
      "",
    ].join("\n");
    const first = collapseDuplicateSpecSections(duplicated, "Operator body.");
    expect(first.changed).toBe(true);
    if (!first.changed) return;

    const second = collapseDuplicateSpecSections(first.text, "Operator body.");
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
    if (!second.changed) expect(second.reason).toBe("not-duplicated");
  });

  /*
  FNXC:SpecShapeRepair 2026-12-16-19:05 (RUFU-752):
  The Step 6 state bullet "Site B never overwrites an existing marked resolvable region", measured RED
  before the fix: a marked, RESOLVED region quoting `## File Scope` plus two authored copies used to
  collapse ALL THREE into the region's heading - the merge moved the planner bullets INTO the region
  and deleted the region's own copied heading line, overwriting the recorded operator bytes with
  planner content while both re-proofs still passed (both proofs resolve the region by its MARKERS
  alone, so the region's heading was invisible structure and nothing re-checked the region bytes).
  The resolved range is now protected: a heading inside it is never merged.
  */
  it("never overwrites a marked resolvable region: its heading is invisible to both proofs and never merged", () => {
    const operatorBody = "Operator context:\n\n## File Scope\n\n- the operator's own scope prose";
    const markedRegionPlan = [
      "# Task: RUFU-752", "", "## Mission", "", "Ship it.", "",
      "## Original Description", "",
      ORIGINAL_DESCRIPTION_START_MARKER,
      operatorBody,
      ORIGINAL_DESCRIPTION_END_MARKER, "",
      "## File Scope", "", "- first authored scope", "",
      "## Steps", "", "### Step 1: First", "", "Do it.", "",
      "## File Scope", "", "- second authored scope", "",
    ].join("\n");
    // The lock sees the two AUTHORED copies (the region is marker-stripped): duplicate class.
    expect(canonicalizePlan(markedRegionPlan).status).toBe("unavailable");

    const result = collapseDuplicateSpecSections(markedRegionPlan, operatorBody);
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    // Only the authored pair merged; the region was not a merge participant.
    expect(result.mergedSectionNames).toEqual(["file-scope"]);
    expect(result.regionRebound).toBe(false);
    // THE pin: the recorded region survives byte-verbatim - heading line, operator prose and all.
    expect(result.text).toContain(operatorBody);
    // Exactly one File Scope is VISIBLE structure once the marker-stripped view is taken.
    const visible = stripGeneratedOriginalDescription(result.text);
    expect(visible.match(/^## File Scope$/gm)).toHaveLength(1);
    expect(visible).toContain("- first authored scope");
    expect(visible).toContain("- second authored scope");
    expect(canonicalizePlan(result.text).status).toBe("available");
    expect(inspectPromptDocument(result.text).ok).toBe(true);
  });

  /*
  FNXC:SpecShapeRepair 2026-12-16-19:05 (RUFU-752):
  The Step 6 "unresolved-region case": a start marker WITHOUT an acceptable end is not a resolved
  region, so its bytes are not provably the recorded operator region and get NO protection (the
  no-guess rule runs the other way here: unprovable bytes are not operator-protected). The merge is
  then the only repair path, and it stays re-proof-gated: the operator's own prose line is never
  moved (it sits under the first occurrence), only the authored duplicate's heading line is deleted
  and its body moved under the surviving heading.
  */
  it("repairs an unresolved region by merging only, never moving the operator's own prose", () => {
    const operatorBody = "Operator context:\n\n## File Scope\n\n- the operator's own scope prose";
    const unresolvedRegionPlan = [
      "# Task: RUFU-752", "", "## Mission", "", "Ship it.", "",
      "## Original Description", "",
      ORIGINAL_DESCRIPTION_START_MARKER,
      operatorBody, "",
      "## File Scope", "", "- a scope line", "",
      "## Steps", "", "### Step 1: First", "", "Do it.", "",
    ].join("\n");
    // Unresolvable start marker: the copied heading is visible structure to the lock.
    expect(canonicalizePlan(unresolvedRegionPlan).status).toBe("unavailable");

    const result = collapseDuplicateSpecSections(unresolvedRegionPlan, operatorBody);
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    expect(result.mergedSectionNames).toEqual(["file-scope"]);
    // The operator's own prose line survives in place, and every input body line survives.
    expect(result.text).toContain("- the operator's own scope prose");
    expect(result.text).toContain("- a scope line");
    for (const line of unresolvedRegionPlan.split("\n")) {
      if (/^##\s/.test(line)) continue;
      if (line.trim() === "") continue;
      expect(result.text).toContain(line);
    }
    expect(canonicalizePlan(result.text).status).toBe("available");
    expect(inspectPromptDocument(result.text).ok).toBe(true);
  });

  /*
  FNXC:SpecShapeRepair 2026-12-16-19:05 (RUFU-752):
  The Step 6 "different aliases untouched" bullet: a repeated heading that is NOT a lock alias (the
  canonicalizer never scans it, the lock never refuses it) is left byte-identical. The merge only
  ever touches headings that resolve to a lock alias.
  */
  it("leaves a duplicated non-lock alias untouched", () => {
    const nonLockDuplicate = [
      HEALTHY_PLAN,
      "",
      "## What This Delivers",
      "",
      "First deliverable.",
      "",
      "## What This Delivers",
      "",
      "Second deliverable.",
      "",
    ].join("\n");
    // The lock does not scan the alias, so the document is already available...
    expect(canonicalizePlan(nonLockDuplicate).status).toBe("available");
    const result = collapseDuplicateSpecSections(nonLockDuplicate, "Operator body.");
    expect(result.changed).toBe(false);
    expect(result.text).toBe(nonLockDuplicate);
    if (!result.changed) expect(result.reason).toBe("not-duplicated");
  });

  /*
  FNXC:SpecShapeRepair 2026-12-16-19:05 (RUFU-752):
  Two copies of DIFFERENT lock aliases merge independently: each alias keeps its own first
  occurrence and every body line survives under it.
  */
  it("merges two copies of different lock aliases independently", () => {
    const twoAliasDuplicate = [
      "# Task: RUFU-752", "", "## Mission", "", "Ship it.", "",
      "## File Scope", "", "- first scope", "",
      "## Steps", "", "### Step 1: First", "", "Do it.", "",
      "## File Scope", "", "- second scope", "",
      "## Steps", "", "### Step 2: Second", "", "Do more.", "",
    ].join("\n");
    expect(canonicalizePlan(twoAliasDuplicate).status).toBe("unavailable");

    const result = collapseDuplicateSpecSections(twoAliasDuplicate, "Operator body.");
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    expect(result.mergedSectionNames).toEqual(["file-scope", "steps"]);
    expect(result.text.match(/^## File Scope$/gm)).toHaveLength(1);
    expect(result.text.match(/^## Steps$/gm)).toHaveLength(1);
    for (const line of ["- first scope", "- second scope", "### Step 1: First", "### Step 2: Second", "Do it.", "Do more."]) {
      expect(result.text).toContain(line);
    }
    expect(canonicalizePlan(result.text).status).toBe("available");
  });

  /*
  FNXC:SpecShapeRepair 2026-12-16-19:05 (RUFU-752):
  The Step 6 "empty-plus-populated merge" bullet: an EMPTY copy merged into a populated one keeps
  the populated body and does not trip the empty-required-section refusal (the refusal is for a
  merged body that would be blank, never for one copy being blank).
  */
  it("merges an empty copy into a populated copy without the empty-section refusal", () => {
    const emptyPlusPopulated = [
      "# Task: RUFU-752", "", "## Mission", "", "Ship it.", "",
      "## File Scope", "",
      "## File Scope", "", "- the populated scope line", "",
      "## Steps", "", "### Step 1: First", "", "Do it.", "",
    ].join("\n");
    expect(canonicalizePlan(emptyPlusPopulated).status).toBe("unavailable");

    const result = collapseDuplicateSpecSections(emptyPlusPopulated, "Operator body.");
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    expect(result.mergedSectionNames).toEqual(["file-scope"]);
    expect(result.text.match(/^## File Scope$/gm)).toHaveLength(1);
    expect(result.text).toContain("- the populated scope line");
    expect(canonicalizePlan(result.text).status).toBe("available");
  });

  it("never deletes a line when the merge cannot be proven (unavailable result keeps the input bytes)", () => {
    // A document whose duplicate repair would also break another lock section stays untouched:
    // the re-proof is the single gate, and the no-op path returns the ORIGINAL text.
    const missionMissingButDuplicated = [
      "# Task: RUFU-752",
      "",
      "## File Scope",
      "",
      "- packages/core/src/planner/spec-shape-repair.ts",
      "",
      "## Steps",
      "",
      "### Step 1: First",
      "",
      "Do the thing.",
      "",
      "## File Scope",
      "",
      "- a duplicate",
      "",
    ].join("\n");
    // mission-missing (not a duplicate class) but ALSO a file-scope duplicate; canonicalizePlan
    // reports the first unavailable section, which here is the duplicate-class reason.
    const plan = canonicalizePlan(missionMissingButDuplicated);
    expect(plan.status).toBe("unavailable");

    const result = collapseDuplicateSpecSections(missionMissingButDuplicated, "Operator body.");
    if (result.changed) {
      // If the duplicate was the reported reason and the merge fixes the lock, the result must
      // still be fully available; otherwise the helper must not have touched the bytes.
      expect(canonicalizePlan(result.text).status).toBe("available");
    } else {
      expect(result.text).toBe(missionMissingButDuplicated);
    }
  });
});

/*
FNXC:SpecShapeRepair 2026-12-16-19:05 (RUFU-752):
Barrel parity (Step 6): the three RUFU-752 public symbols must resolve IDENTICALLY through the main
barrel and the reduced gate barrel - the same function references and the same alias table object.
A symbol exported only from `index.ts` binds `undefined` inside the engine-core gate bundle, which
fails the merge gate at bundle time rather than in the dev build (the `index.gate.ts` mirror rule).
*/
describe("RUFU-752 public surface barrel parity", () => {
  it("resolves collapseDuplicateSpecSections, demoteOriginalDescriptionHeadingLevels and the alias table identically through both barrels", () => {
    expect(collapseFromBarrel).toBe(collapseDuplicateSpecSections);
    expect(collapseFromGateBarrel).toBe(collapseDuplicateSpecSections);
    expect(demoteFromBarrel).toBe(demoteOriginalDescriptionHeadingLevels);
    expect(demoteFromGateBarrel).toBe(demoteOriginalDescriptionHeadingLevels);
    expect(aliasesFromBarrel).toBe(SPEC_LOCK_SECTION_ALIASES);
    expect(aliasesFromGateBarrel).toBe(SPEC_LOCK_SECTION_ALIASES);
    // The table itself carries the lock keys the repair merges (non-empty, file-scope present).
    expect(aliasesFromGateBarrel.length).toBeGreaterThan(0);
    expect(aliasesFromGateBarrel.some((definition) => definition.key === "file-scope")).toBe(true);
  });
});