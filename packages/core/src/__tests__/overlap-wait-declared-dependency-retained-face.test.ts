/*
FNXC:OverlapWaitRelease 2026-12-06-16:01 (CEO, declared-dependency retention):

This file's project header has stated the requirement since 2026-09-17 — "Explicit task.dependencies remain
operator intent; only stale scheduling indicators are cleared" — while the single clear site exempted only the
`reset` face. The `vacant` face (RUFU-1043: holder in a lane that cannot deliver, no checkout, no live work
item) therefore erased a DECLARED dependency the same way it erases a stale file-scope lease.

Measured on RunFusion (proj_9326d74a133b421a) 2026-12-06: twelve cards stuck since 2026-09-28 (RUFU-399/407/
409/440/458/550/574/577/589/590/611/961) churned one period per pass. RUFU-577's own History:
`11:28:27 Cleared obsolete overlap/dependency indicators (RUFU-559)` → `14:29:14 [recovery] workflow continuation
re-queued — plan-review was stranded in 'held' (stale-dependency-hold)` → `20:11:38 queued — unmet dependencies:
RUFU-559`. The clear is the author of the loop: the reclaim's staleness proof compares the row's
`dependency:<id>` reason against `task.blockedBy`, which the clear just nulled, while the executor dependency
gate re-authors `blockedBy` moments later because `task.dependencies` still names the idle holder.

These cases pin the FACE axis of the shared predicate; the pg sibling
`postgres/overlap-wait-declared-dependency-vacant-holder.pg.test.ts` pins the write at the store seam.
*/

import { describe, expect, it } from "vitest";
import {
  OVERLAP_DECLARED_DEPENDENCY_RETAINED_FACES,
  declaredDependencyIndicatorIsOwed,
  type OverlapPredecessorRelease,
} from "../tasks/overlap-wait-release.js";

const ALL_FACES: OverlapPredecessorRelease[] = ["reset", "deleted", "complete", "missing", "delivered", "vacant"];

describe("a declared dependency survives every release face that does not satisfy it", () => {
  it("retains the blockedBy indicator for the faces that prove no satisfaction (reset, vacant)", () => {
    for (const face of ["reset", "vacant"] as const) {
      expect(declaredDependencyIndicatorIsOwed({ key: "blockedBy", face, declared: true }), face).toBe(true);
    }
    // The exported set is what the single clear site consumes, so it cannot drift from the verdicts above.
    expect([...OVERLAP_DECLARED_DEPENDENCY_RETAINED_FACES].sort()).toEqual(["reset", "vacant"]);
  });

  it("releases the indicator for the faces that DO answer the obligation", () => {
    // complete/deleted/missing are terminal (nothing further is owed); delivered carries concrete proof.
    for (const face of ["complete", "deleted", "missing", "delivered"] as const) {
      expect(declaredDependencyIndicatorIsOwed({ key: "blockedBy", face, declared: true }), face).toBe(false);
    }
  });

  it("is narrow on the key: the file-scope indicator answers a lease premise, not an obligation", () => {
    // RUFU-1043's `vacant` face must keep releasing `overlapBlockedBy` — a vacant holder owns no files.
    for (const face of ALL_FACES) {
      expect(declaredDependencyIndicatorIsOwed({ key: "overlapBlockedBy", face, declared: true }), face).toBe(false);
    }
  });

  it("is narrow on the declaration: an indicator nobody declared stays a stale indicator", () => {
    for (const face of ALL_FACES) {
      expect(declaredDependencyIndicatorIsOwed({ key: "blockedBy", face, declared: false }), face).toBe(false);
    }
  });

  it("abstains when no face answered, claiming neither retention nor release", () => {
    expect(declaredDependencyIndicatorIsOwed({ key: "blockedBy", face: undefined, declared: true })).toBe(false);
  });
});
