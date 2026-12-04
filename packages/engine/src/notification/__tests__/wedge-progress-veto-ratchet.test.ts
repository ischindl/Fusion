import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

/*
FNXC:WithheldAdmissionVeto 2026-12-03-11:05 (RUFU-1203 Step 3); incident named 2026-12-03-12:10:
RUFU-408 proved the per-card surfaces are structurally unable to notice a board-wide admission wait, and the
reason is countable: FOUR independent expressions inside NotificationService answer "has this card already
progressed", and any one of them resolved the wedge episode or dropped the descriptor before a human saw
anything. RUFU-575 already lost one card that way through two of those legs and wrote the rule that a progress
leg may not key on a lane or a status word.

A leg added later is the failure this file exists for, and behavior tests cannot catch it: a new
`|| task.something` leg inside one of these expressions passes every existing case, because those cases assert
outcomes for the cards they build, and a fresh leg fires on a population nobody built a card for. So this is a
structural scan over the one thing that must stay true - every progress-bearing expression in this file is
guarded by the withheld-admission veto - written as call-site COUNTS so it reports the number it found rather
than a boolean that hides an empty scan.

This is a code-construct guard, never a comment assertion: it reads expressions and counts, not prose.
*/

const SERVICE = readFileSync(resolve(__dirname, "../notification-service.ts"), "utf8");
const WEDGE = readFileSync(resolve(__dirname, "../task-wedge-notification.ts"), "utf8");

/** Strips block and line comments so a note quoting an expression can never satisfy the ratchet itself. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/[^\n]*/g, "$1");
}

const CODE = codeOnly(SERVICE);
const WEDGE_CODE = codeOnly(WEDGE);

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("withheld-admission veto ratchet - no progress leg may cancel a wedge unguarded", () => {
  it("declares exactly ONE veto helper and consults it at every progress decision", () => {
    expect(countOccurrences(CODE, "export function withheldAdmissionVetoesResolution(")).toBe(1);
    expect(countOccurrences(CODE, "const withheldVeto = withheldAdmissionVetoesResolution(")).toBe(2);
  });

  it("guards EVERY isTaskProgressing call site (leg-C of the census)", () => {
    const callSites = countOccurrences(CODE, "isTaskProgressing(");
    const guarded = countOccurrences(CODE, "!withheldVeto && isTaskProgressing(");
    expect(callSites).toBeGreaterThan(0);
    expect(guarded).toBe(callSites);
  });

  it("guards EVERY progressedLanes progress expression (legs A and B fire on the held and starved cards)", () => {
    const declarations = countOccurrences(CODE, "const hasProgressed =");
    const guarded = countOccurrences(CODE, "const hasProgressed = !withheldVeto && (");
    expect(declarations).toBe(2);
    expect(guarded).toBe(declarations);
    // Each still evaluates the lane membership it started with: the veto gates the legs, it does not delete
    // them, which is what keeps every unrelated wedge's behavior byte-for-byte.
    expect(countOccurrences(CODE, "progressedLanes.has(")).toBe(2);
  });

  it("keeps the three operator-hold legs OUTSIDE the veto (an operator hold must still suppress)", () => {
    const gates = CODE.match(/liveTask\.paused === true \|\| liveTask\.userPaused === true \|\| liveTask\.autoMerge === false/g) ?? [];
    const revalidationGates = CODE.match(/task\.paused === true \|\| task\.userPaused === true \|\| task\.autoMerge === false/g) ?? [];
    expect(gates.length + revalidationGates.length).toBeGreaterThanOrEqual(2);
  });

  it("reads liveness from the ONE core predicate instead of restating a freshness bound", () => {
    expect(CODE).toContain("liveWithheldAdmissionEpisode(task.sourceMetadata");
    expect(WEDGE_CODE).toContain("liveWithheldAdmissionEpisode(task.sourceMetadata");
    // No second copy of the floor and no episode-shape reader of its own anywhere: either would drift from
    // the predicate the aggregate premise uses, splitting one wait into two answers.
    expect(CODE).not.toMatch(/LIVENESS_FLOOR_MS\s*=\s*\d/);
    expect(WEDGE_CODE).not.toMatch(/LIVENESS_FLOOR_MS\s*=\s*\d/);
    expect(WEDGE_CODE).not.toMatch(/sourceMetadata\[(WIP_ADMISSION_STALL_METADATA_KEY|PLAN_ADMISSION_STALL_METADATA_KEY|HOLD_RELEASE_STARVATION_METADATA_KEY)\]/);
  });

  it("gates the descriptor on the caller's proof and keeps it OUT of the discovery composition", () => {
    /*
    The class is alertable only where board-wide evidence exists, so its producer's first statements are the
    caller's `enabled` argument and the operator-hold suppression, and `describeTaskWedgeWithStall` stays a
    two-pass composition. A steady discovery pass that classified one held card as a stalled board would
    announce a false aggregate alert from ordinary capacity pressure - the storm the superseded FNXC notes
    were written to prevent, and the reason the setting ships inert.
    */
    const producer = WEDGE_CODE.slice(WEDGE_CODE.indexOf("export function describeWithheldAdmissionWedge"));
    const body = producer.slice(0, producer.indexOf("\n}"));
    expect(body).toContain("if (!options.enabled) return null;");
    expect(body).toContain("task.paused === true || task.userPaused === true || task.autoMerge === false");

    const composed = WEDGE_CODE.slice(WEDGE_CODE.indexOf("export function describeTaskWedgeWithStall"));
    const composedBody = composed.slice(0, composed.indexOf("\n}"));
    expect(composedBody).not.toContain("describeWithheldAdmissionWedge");
  });

  it("keys the wedge reasonKey on a private prefix that cannot collide with stall: or a legacy key", () => {
    expect(WEDGE).toMatch(/WITHHELD_ADMISSION_WEDGE_REASON_PREFIX = "withheld-admission:"/);
    expect(WEDGE).toMatch(/reasonKey: `\$\{WITHHELD_ADMISSION_WEDGE_REASON_PREFIX\}\$\{episode\.kind\}`/);
  });
});
