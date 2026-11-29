/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
ONE matrix, three consumers, one decision — or this file fails.

Clause 6 moved the claim-lapse decision out of a sweep that eventually resolves a claim and into the reads
that decide whether to act on a card at all: the armed partition (`hold-release.ts`), the in-transaction
idle re-check (two conditional seeds), the WIP-admission occupancy probe, and the release gate. The moment
one decision lives in more than one place, the failure mode stops being "nobody noticed the dead lease" and
becomes "two places disagree about one row" — the producer/consumer drift class this repo already named for
matchers (RUFU-466) and for role gates (`work-item-role-consumer-drift.test.ts`). This file is that same
guard for the claim-liveness decision.

What it pins:
 1. the engine classifier and the core row predicate answer the SAME way over one shared matrix;
 2. the policy numbers stay in the engine module that owns them (core holds none, so a core-side number
    appearing in this matrix means someone re-forked the policy into the store);
 3. every lease-aware read site passes the shared windows bag rather than restating a window, and no site
    grew a lease comparison of its own;
 4. an "unclaimed" answer is permission to act, never a verdict: the read's `last_error` token stays
    distinct from the reconciler's verified-proof token.

The executed three-way closure (SQL fragment vs the same matrix, against a real table) is the pg-lane
extension in `core/src/__tests__/postgres/work-item-claim-lease.pg.test.ts`; a unit test cannot run SQL.
*/
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isWorkItemClaimProvenNonLive, WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX } from "@fusion/core";
import {
  CLAIM_LIVENESS_MATRIX,
  CLAIM_MATRIX_FLOOR_MS,
  CLAIM_MATRIX_GRACE_MS,
  CLAIM_MATRIX_NOW,
  CLAIM_MATRIX_NOW_TEXT,
} from "../../../core/src/__test-utils__/claim-liveness-matrix.js";
import {
  WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
  WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
  WORK_ITEM_CLAIM_RETIREMENT_PREFIX,
  classifyWorkItemClaimLiveness,
  workItemClaimOccupancyWindows,
} from "../workflows/claim-liveness.js";

const here = dirname(fileURLToPath(import.meta.url));
const source = (relative: string) => readFileSync(resolve(here, relative), "utf8");
/** Reads code, never documentation of code: a comment may mention a token, a call site may not fake one. */
function codeOnly(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

describe("claim lapse: the classifier and the store's row predicate answer one matrix the same way", () => {
  for (const shape of CLAIM_LIVENESS_MATRIX) {
    it(`${shape.name} → ${shape.expected}`, () => {
      const row = {
        state: shape.state,
        leaseExpiresAt: shape.leaseExpiresAt,
        updatedAt: shape.updatedAt,
        createdAt: shape.createdAt,
        leaseOwner: shape.leaseOwner,
      };
      const classified = classifyWorkItemClaimLiveness(row, { now: CLAIM_MATRIX_NOW });
      expect(classified).toBe(shape.expected);
      // The store answers a narrower question (is this PROVEN non-live), so it must agree exactly on the
      // two non-live verdicts and disagree with nothing: `live` is the only answer that occupies.
      expect(isWorkItemClaimProvenNonLive(row, workItemClaimOccupancyWindows(new Date(CLAIM_MATRIX_NOW_TEXT)))).toBe(
        shape.expected !== "live",
      );
    });
  }

  it("the shared matrix's windows still equal the pair the engine owns", () => {
    // The matrix lives in core, which holds no lease policy, so its fixture windows are its own. Equality
    // is what makes the shared matrix mean what it says: change a policy number and this fails loudly
    // instead of leaving the matrix describing a rule nobody applies.
    expect([CLAIM_MATRIX_GRACE_MS, CLAIM_MATRIX_FLOOR_MS]).toEqual([
      WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
      WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
    ]);
  });

  it("the windows bag a read receives carries exactly the three fields the decision consumes", () => {
    expect(workItemClaimOccupancyWindows(new Date(CLAIM_MATRIX_NOW_TEXT))).toEqual({
      now: CLAIM_MATRIX_NOW_TEXT,
      lapseGraceMs: WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
      unattributedFloorMs: WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
    });
  });
});

describe("claim lapse: no read site may grow its own clause or its own number", () => {
  /** Every engine site that asks "is this claim still held" while deciding whether to act on a card. */
  const READ_SITES = [
    "../execution/hold-release.ts",
    "../execution/wip-admission-park.ts",
    "../plan-review-continuation.ts",
    "../merge/workspace-review-reroute.ts",
    "../merge/pre-merge-gate-reseed.ts",
    "../merge/post-merge-gate-reseed.ts",
    "../merge/stale-content-review-reroute.ts",
  ];

  for (const file of READ_SITES) {
    it(`${file} asks the shared question with the shared windows`, () => {
      const text = codeOnly(source(file));
      expect(text).toContain("workItemClaimOccupancyWindows");
      // A read that hard-codes a window is a second policy; the windows bag is the only channel.
      expect(text).not.toMatch(/lapseGraceMs:|unattributedFloorMs:/);
    });
  }

  /*
  FNXC:WorkItemClaimReadLiveness 2026-11-28-07:23 (RUFU-1222 clause 6):
  What this guard forbids is a private answer to the OCCUPANCY question — a read that decides for itself
  that a lease has already lapsed (or gone unattributed) and therefore stops counting the row. That is the
  decision clause 6 puts in exactly one exported place, and a second copy of it in a read site is the drift
  this file exists to refuse.

  It deliberately does NOT forbid the opposite polarity. A lane that asks "is this lease still in the
  future?" to attribute a holder is a different question with a different fail direction — it can only ever
  be MORE conservative than the occupancy decision, never less — and three such lanes predate this card:
  `classifyContinuationHolderOwnership` (pre-merge-gate-reseed), `findStaleRunningGateContinuations`
  (post-merge-gate-reseed, own 2 h floor plus an in-process session proof), and the reconciler's own
  lease-age read for its audit metadata. Forbidding those would be a demand to delete other lanes' proofs;
  the case below pins that they stay forward-looking instead, so a silent flip to lapse polarity inside one
  of them is still caught here.
  */
  const LAPSE_POLARITY = /Date\.parse\([^)]*leaseExpiresAt[^)]*\)\s*[<=]|leaseExpiresAt\s*[<=]/;

  it("no lease-aware occupancy read computes a lapse for itself", () => {
    const offenders: string[] = [];
    for (const file of [...READ_SITES, "../self-healing/expired-claim-reconciliation.ts", "../executor/merge-rearm-candidate.ts"]) {
      const text = codeOnly(source(file));
      if (LAPSE_POLARITY.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("the three pre-existing lease questions stay forward-looking, so they cannot absorb the lapse decision", () => {
    const forwardLooking: Record<string, RegExp> = {
      "../merge/pre-merge-gate-reseed.ts": /Date\.parse\(holder\.leaseExpiresAt[^)]*\)\s*>\s*now/,
      "../merge/post-merge-gate-reseed.ts": /Date\.parse\(item\.leaseExpiresAt\)\s*>\s*nowMs/,
      "../self-healing/expired-claim-reconciliation.ts": /Date\.parse\(claim\.leaseExpiresAt[^)]*\)/,
    };
    for (const [file, pattern] of Object.entries(forwardLooking)) {
      const text = codeOnly(source(file));
      expect(text, file).toMatch(pattern);
      expect(LAPSE_POLARITY.test(text), `${file} must not hold the lapse decision`).toBe(false);
    }
  });

  it("the one pre-existing lane that asks a stricter question stays named, and does not widen", () => {
    /*
    `findStaleRunningGateContinuations` (post-merge-gate-reseed) asks an ADDITIONAL question an occupancy
    read does not: it requires an in-process session-liveness proof and carries its own floor. Leaving it
    alone is deliberate — it can only ever be MORE conservative than this decision, never less — but it is
    also the second owner of a lease comparison, so it must stay listed here rather than drift silently.
    */
    const text = codeOnly(source("../merge/post-merge-gate-reseed.ts"));
    expect(text).toContain("STALE_RUNNING_CONTINUATION_FLOOR_MS");
    expect(text).toContain("workItemClaimOccupancyWindows");
    // Its floor may not be shortened below the occupancy grace without a deliberate edit here.
    expect(text).toMatch(/STALE_RUNNING_CONTINUATION_FLOOR_MS\s*=\s*2 \* 60 \* 60_000/);
    expect(WORK_ITEM_CLAIM_LAPSE_GRACE_MS).toBeLessThan(2 * 60 * 60_000);
  });

  it("the store half carries no lease policy of its own", () => {
    const coreModule = codeOnly(source("../../../core/src/task-store/work-item-claim-liveness.ts"));
    expect(coreModule).toContain("export function workItemClaimProvenNonLiveSql");
    expect(coreModule).toContain("export function isWorkItemClaimProvenNonLive");
    expect(coreModule).not.toMatch(/\b300_?000\b|\b5_?400_?000\b|graceMs\s*=\s*\d|floorMs\s*=\s*\d/);
    // Armed by an option, never by default: the additive shape is what keeps existing call sites honest.
    // The windows arrive nullable/undefined, and `undefined`/`null` means "do not filter at all".
    expect(coreModule).toContain("WorkItemClaimLapseWindows | null | undefined");
    expect(coreModule).toContain("if (!resolved) return undefined;");
  });

  it("the occupancy read stays opt-in at the store surface", () => {
    const armedRead = codeOnly(source("../../../core/src/task-store/workflow-task-create-ops.ts"));
    expect(armedRead).toContain("workItemClaimOccupancyKeepSql");
    expect(armedRead).toMatch(/options: WorkItemClaimOccupancyReadOptions = \{\}/);
  });
});

describe("claim lapse: an unclaimed answer is permission, never a verdict", () => {
  it("the read's token cannot be mistaken for the reconciler's verified proof", () => {
    const readToken = `${WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX}seed-stranded-plan-review`;
    expect(WORK_ITEM_CLAIM_RETIREMENT_PREFIX).not.toBe(WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX);
    expect(readToken.startsWith(WORK_ITEM_CLAIM_RETIREMENT_PREFIX)).toBe(false);
    // Both prefixes exist so a reader can tell which lane dispositioned a row; neither may read as success.
    for (const prefix of [WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX, WORK_ITEM_CLAIM_RETIREMENT_PREFIX]) {
      expect(prefix).not.toContain("succeeded");
    }
  });

  it("the reconciler keeps retirement as its own write and the reads keep theirs", () => {
    const reconciliation = codeOnly(source("../self-healing/expired-claim-reconciliation.ts"));
    expect(reconciliation).toContain("workItemClaimRetirementError");
    expect(reconciliation).not.toContain("claim-read-unclaimed");
    // The reconciler is still a sweep with its own budget: clause 6 added reads, not a second reconciler.
    expect(reconciliation).toContain("WORK_ITEM_CLAIM_LAPSE_GRACE_MS");
  });

  it("retirement is a status transition, never a delete, in either lane", () => {
    // FN-8492's doctrine for this table: the merge gate blocks on a MISSING result, so a delete opens the
    // door it was meant to close. Both lanes must therefore write `failed`.
    const seeds = codeOnly(source("../../../core/src/task-store/async/async-workflow-workitems.ts"));
    const retireBody = seeds.slice(seeds.indexOf("async function retireUnclaimedContinuations"));
    expect(retireBody.slice(0, 1500)).toContain('"failed"');
    expect(retireBody.slice(0, 1500)).not.toMatch(/\bdelete\(/);
  });
});
