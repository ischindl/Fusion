/*
 * RUFU-283: the vanished-work taxonomy.
 *
 * Every case here is a real observed state, not a synthetic branch: RUFU-225 is the
 * `row-missing-branch-unmerged` + approved-gate case, and the tombstone cases are the states
 * FN-6783's `id-exists-anywhere` skip passes over in silence. The classifier is pure, so these
 * assert the taxonomy itself — the engine sweep is covered separately with fake I/O.
 */

import { describe, expect, it } from "vitest";

import {
  buildVanishedTaskNotice,
  buildVanishedTaskNoticeTitle,
  classifyVanishedTaskDir,
  taskBranchRefFor,
  vanishedFindingRequiresOperatorNotice,
  type VanishedTaskDirInput,
  type VanishedTaskDirReason,
  type VanishedTaskGateRow,
} from "../task-store/vanished-task-detection.js";
import type { TaskIdPresence } from "../task-store/task-id-integrity.js";

const LIVE: TaskIdPresence = {
  rowExistsAnywhere: true,
  liveRowExists: true,
  tombstoned: false,
  tombstonedAt: null,
  inArchive: false,
};
const TOMBSTONE: TaskIdPresence = {
  rowExistsAnywhere: true,
  liveRowExists: false,
  tombstoned: true,
  tombstonedAt: "2026-09-17T14:08:16.277Z",
  inArchive: false,
};
const ARCHIVED: TaskIdPresence = {
  rowExistsAnywhere: true,
  liveRowExists: false,
  tombstoned: false,
  tombstonedAt: null,
  inArchive: true,
};

/** RUFU-225's persisted code-review row, copied from its disk mirror. */
const APPROVED_CODE_REVIEW: VanishedTaskGateRow = {
  workflowStepId: "code-review",
  status: "passed",
  reviewKind: "code",
  verdictRequired: true,
  remediationArchivedAt: undefined,
};

function input(overrides: Partial<VanishedTaskDirInput> = {}): VanishedTaskDirInput {
  return {
    taskId: "RUFU-225",
    mirrorMtimeMs: Date.parse("2026-09-17T14:08:16.294Z"),
    row: null,
    unmergedCommitCount: 3,
    mirror: { column: "in-review", status: "failed", workflowStepResults: [APPROVED_CODE_REVIEW] },
    ...overrides,
  };
}

describe("classifyVanishedTaskDir", () => {
  it("reports nothing for a live row — the card is on a lane the query did not show", () => {
    expect(classifyVanishedTaskDir(input({ row: LIVE }))).toBeNull();
  });

  it("reports nothing for an archive-only id — mirror and branch survive archived history by design", () => {
    expect(classifyVanishedTaskDir(input({ row: ARCHIVED, unmergedCommitCount: 7 }))).toBeNull();
  });

  it("classifies RUFU-225's shape: no row, branch holding commits, approved gate on disk", () => {
    const finding = classifyVanishedTaskDir(input());
    expect(finding).not.toBeNull();
    expect(finding!.reason).toBe("row-missing-branch-unmerged");
    expect(finding!.branchRef).toBe("fusion/rufu-225");
    expect(finding!.unmergedCommitCount).toBe(3);
    expect(finding!.gateApproved).toBe(true);
    expect(finding!.mirrorColumn).toBe("in-review");
    // The acceptance contract: the notice names the ref and the command, never asks a re-plan.
    expect(finding!.salvage.salvageTarget).toBe("fusion/rufu-225");
    expect(finding!.salvage.salvageCommand).toBe("git log main..fusion/rufu-225 --oneline");
    expect(finding!.salvage.hint).toContain("APPROVED");
    expect(finding!.salvage.hint).toContain("do not re-plan the work from scratch");
  });

  /*
  FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170): this case used to be titled "when the
  branch is gone too", because `unmergedCommitCount: 0` came from `rev-list --count` and meant either
  "the ref is an ancestor of main" or "the ref does not exist". The probe's existence guard answers
  `null` for a missing ref, so a `0` now asserts DELIVERY of a ref that exists, and the hint stopped
  claiming the branch was deleted. Both readings still select this reason, and the salvage target is
  unchanged: the card record is what is lost either way.
  */
  it("reports the nothing-at-risk class for a delivered-or-absent branch and keeps naming the ref", () => {
    const finding = classifyVanishedTaskDir(input({ unmergedCommitCount: 0 }))!;
    expect(finding.reason).toBe("row-missing-branch-missing");
    expect(finding.salvage.salvageTarget).toBe("fusion/rufu-225");
    expect(finding.salvage.hint).toContain("task.json");
    expect(finding.salvage.hint).toContain("reflog");
    // The hint no longer asserts the ref was deleted; it names what is actually unrecoverable.
    expect(finding.salvage.hint).toContain("No undelivered commit was found");
    expect(finding.salvage.hint).not.toContain("The branch is gone");
  });

  it("classifies a tombstoned row as vanished work while its id stays reserved", () => {
    const finding = classifyVanishedTaskDir(input({ row: TOMBSTONE }))!;
    expect(finding.reason).toBe("row-tombstoned-branch-unmerged");
    expect(finding.salvage.hint).toContain("allowResurrection");
  });

  /*
  FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437):
  A tombstone whose branch proves NOTHING is no longer a finding. The recorded delete is itself the
  explanation for the row, and the pre-fix classifier reported it unconditionally (`...-branch-missing`
  on a `0`, `...-branch-unprobed` on `null`), which is how a deleted card with a cleaned-up branch
  produced `task:vanished-approved-work` rows and alternating mailbox keys every pass for a record the
  tombstone already accounts for. The RUFU-225 net above (tombstone WITH unmerged commits) is untouched.
  */
  it("reports nothing for a tombstone whose branch proves nothing", () => {
    expect(classifyVanishedTaskDir(input({ row: TOMBSTONE, unmergedCommitCount: 0 }))).toBeNull();
    // Unmeasured is not evidence of loss either: an un-probeable tombstone branch stays silent.
    expect(classifyVanishedTaskDir(input({ row: TOMBSTONE, unmergedCommitCount: null }))).toBeNull();
  });

  /*
  FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437):
  The reproducing production shape: an archived card whose deletion also materialized a tombstone.
  Since the Step 1 presence fix the archive fact survives the tombstone, and an archived id is
  accounted-for inventory whose branch and mirror survive by design — normal archived history is not
  lost work, so nothing is reported whatever the branch holds unless it is a tombstone WITH commits
  (which the case above covers).
  */
  it("reports nothing for an archived id even when a tombstone coexists with the archive snapshot", () => {
    const archivedThenDeleted = {
      rowExistsAnywhere: true,
      liveRowExists: false,
      tombstoned: true,
      tombstonedAt: "2026-12-10T11:00:00.000Z",
      inArchive: true,
    } as const;
    expect(classifyVanishedTaskDir(input({ row: archivedThenDeleted, unmergedCommitCount: 0 }))).toBeNull();
    expect(classifyVanishedTaskDir(input({ row: archivedThenDeleted, unmergedCommitCount: null }))).toBeNull();
    expect(classifyVanishedTaskDir(input({ row: ARCHIVED, unmergedCommitCount: 3 }))).toBeNull();
  });

  it("keeps an unprobeable branch visible as state-unresolved rather than calling it lost", () => {
    // Non-vacuous: a probe failure must not be silently read as "0 unmerged commits".
    const finding = classifyVanishedTaskDir(input({ unmergedCommitCount: null }))!;
    expect(finding.reason).toBe("state-unresolved");
    expect(finding.salvage.hint).toContain("could not be probed");
  });

  describe("approved-gate predicate", () => {
    it("does not credit a verdict that a later remediation archived (FN-295 supersession)", () => {
      const superseded: VanishedTaskGateRow = {
        ...APPROVED_CODE_REVIEW,
        remediationArchivedAt: "2026-09-17T13:00:00.000Z",
      };
      // Same row, one field apart: proves the gate suppression, not an absent affordance.
      expect(classifyVanishedTaskDir(input())!.gateApproved).toBe(true);
      expect(classifyVanishedTaskDir(input({ mirror: { column: "in-review", workflowStepResults: [superseded] } }))!.gateApproved).toBe(false);
    });

    it("does not credit a passing row on a step that never required an authored verdict", () => {
      const noVerdictNeeded: VanishedTaskGateRow = {
        workflowStepId: "verification",
        status: "passed",
        reviewKind: undefined,
        verdictRequired: false,
        remediationArchivedAt: undefined,
      };
      const finding = classifyVanishedTaskDir(
        input({ mirror: { column: "in-review", workflowStepResults: [noVerdictNeeded] } }),
      )!;
      expect(finding.gateApproved).toBe(false);
      expect(finding.salvage.hint).toContain("no approving verdict was recorded");
    });

    it("does not credit a non-passing verdict", () => {
      const failed: VanishedTaskGateRow = { ...APPROVED_CODE_REVIEW, status: "failed" };
      const finding = classifyVanishedTaskDir(
        input({ mirror: { column: "in-review", workflowStepResults: [failed] } }),
      )!;
      expect(finding.gateApproved).toBe(false);
    });

    it("survives an unreadable mirror and still classifies on branch evidence", () => {
      const finding = classifyVanishedTaskDir(input({ mirror: null }))!;
      expect(finding.reason).toBe("row-missing-branch-unmerged");
      expect(finding.gateApproved).toBe(false);
      expect(finding.mirrorColumn).toBeNull();
    });
  });
});

describe("taskBranchRefFor", () => {
  it("lowercases the id into the canonical task branch", () => {
    expect(taskBranchRefFor("RUFU-225")).toBe("fusion/rufu-225");
  });
});

describe("operator notice", () => {
  it("carries the taxonomy code, the ref, the salvage command and the commit count", () => {
    const finding = classifyVanishedTaskDir(input())!;
    const notice = buildVanishedTaskNotice(finding);
    expect(notice).toContain("RUFU-225");
    expect(notice).toContain("row-missing-branch-unmerged");
    expect(notice).toContain("`fusion/rufu-225`");
    expect(notice).toContain("git log main..fusion/rufu-225 --oneline");
    expect(notice).toContain("3 commit(s) not on main");
    expect(buildVanishedTaskNoticeTitle(finding)).toContain("3 unmerged commits");
  });

  it("says the state is unknown instead of reporting a fake count when the probe failed", () => {
    const finding = classifyVanishedTaskDir(input({ unmergedCommitCount: null }))!;
    expect(buildVanishedTaskNotice(finding)).toContain("unprobed");
    expect(buildVanishedTaskNoticeTitle(finding)).toContain("branch state unknown");
  });
});

/*
FNXC:VanishedWorkTombstoneTaxonomy 2026-10-15-21:50 (RUFU-690):
The reason ladder used to test the un-probeable branch first, so a soft-deleted card whose branch was
cleaned up got `state-unresolved` — the label reserved for a card unknown to every table — even though
`row.tombstoned` was already in the input. Measured: 891 `state-unresolved` rows over 229 cards in three
hours, 211 of them present in `project.tasks` as soft-delete tombstones (soft deletion stamps the
`archived` sentinel with `deletedAt` by design), against 11 cards with proven unmerged commits and 18
with no row at all. These cases pin that the unknown stays visible in BOTH shapes while the two labels
stay distinguishable, and that paging follows the distinction rather than the label count.
*/
describe("tombstone branch state (RUFU-690)", () => {
  it("reports nothing for a tombstone whose branch cannot be resolved (the RUFU-690 label is deleted)", () => {
    /*
    FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437): this exact
    shape WAS the `row-tombstoned-branch-unprobed` value and it was the loudest false alarm in the
    class — a tombstone is an explanation of the row, and an un-measured branch proves nothing, so the
    finding is withheld and no row, no notice, and no alarm follows. The value itself is deleted from
    the union; RUFU-690's ordering instinct (row evidence before branch evidence) is preserved by the
    classifier's tombstone-first ladder.
    */
    expect(classifyVanishedTaskDir(input({ row: TOMBSTONE, unmergedCommitCount: null }))).toBeNull();
  });

  it("keeps `state-unresolved` for the card no table accounts for", () => {
    // Same probe result, one input apart: the row evidence is the only difference.
    expect(classifyVanishedTaskDir(input({ row: null, unmergedCommitCount: null }))!.reason).toBe(
      "state-unresolved",
    );
  });

  it("still separates proven work from a branch that merely measured zero on a tombstone", () => {
    // FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555): the `0` half no longer classifies at
    // all — a tombstone with nothing proven on its branch is accounted-for inventory, not a finding.
    expect(classifyVanishedTaskDir(input({ row: TOMBSTONE, unmergedCommitCount: 4 }))!.reason).toBe(
      "row-tombstoned-branch-unmerged",
    );
    expect(classifyVanishedTaskDir(input({ row: TOMBSTONE, unmergedCommitCount: 0 }))).toBeNull();
  });
});

/*
FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170):
The gate gained a second argument, and these cases are why it needed one. The reason list alone cannot
say "nothing is at risk": a card with no row anywhere whose branch was PROVABLY delivered moves from
`row-missing-branch-unmerged` to `row-missing-branch-missing`, a class the reason list has never
suppressed, so without the count clause the delivered card keeps paging under a new label. `null` stays
alarming — an unmeasured branch is the RUFU-690 unknown, not an all-clear — and a positive keeps paging
for both row shapes, so this is not a mute button.
*/
describe("vanishedFindingRequiresOperatorNotice", () => {
  it("pages for proven work and for a card with no row anywhere", () => {
    // A positive count is the alarm's whole meaning: commits not proven delivered.
    expect(vanishedFindingRequiresOperatorNotice("row-missing-branch-unmerged", 3)).toBe(true);
    expect(vanishedFindingRequiresOperatorNotice("row-missing-branch-missing", 3)).toBe(true);
    expect(vanishedFindingRequiresOperatorNotice("state-unresolved", 3)).toBe(true);
    expect(vanishedFindingRequiresOperatorNotice("row-tombstoned-branch-unmerged", 3)).toBe(true);
  });

  it("holds the alarm only on proven delivery — the named suppression list is now empty", () => {
    // FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437): with the
    // two tombstone-negative classes deleted, the count clause carries every suppression. A surviving
    // reason class is never quiet on its own name; only a proven delivery (0) quiets the notice, and
    // the tombstone shapes that used to be named here never reach the gate at all.
    expect(vanishedFindingRequiresOperatorNotice("row-tombstoned-branch-unmerged", 2)).toBe(true);
    expect(vanishedFindingRequiresOperatorNotice("row-tombstoned-branch-unmerged", null)).toBe(true);
    expect(vanishedFindingRequiresOperatorNotice("row-tombstoned-branch-unmerged", 0)).toBe(false);
  });

  it("never pages for a branch whose delivery was PROVEN, in any reason class", () => {
    // `0` is only reachable from a ref that exists and was measured as delivered, so it may quiet the
    // notice in EVERY class — including the two `row-missing-*` values the reason list never suppressed.
    const all: VanishedTaskDirReason[] = [
      "row-missing-branch-unmerged",
      "row-missing-branch-missing",
      "row-tombstoned-branch-unmerged",
      "state-unresolved",
    ];
    for (const reason of all) {
      expect(vanishedFindingRequiresOperatorNotice(reason, 0)).toBe(false);
    }
  });

  it("keeps the unmeasured branch alarming, and never reads null as zero", () => {
    // The RUFU-555 narrowing: the tombstone-negative classes are gone, so the tri-state alarm list is
    // the surviving classes only.
    expect(vanishedFindingRequiresOperatorNotice("state-unresolved", null)).toBe(true);
    // ...and for the row-missing shape, an un-probeable branch is still the RUFU-225 alarm.
    expect(vanishedFindingRequiresOperatorNotice("row-missing-branch-missing", null)).toBe(true);
    expect(vanishedFindingRequiresOperatorNotice("row-missing-branch-unmerged", null)).toBe(true);
  });

  it("covers every reason in the taxonomy, so a new class cannot default to alarming", () => {
    /*
    FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170): the expectation table is a `Record`
    over the reason union, which is what makes "a new class must be classified here" a COMPILE-TIME
    requirement: add a value to `VanishedTaskDirReason` and this literal fails typecheck on the missing
    key. The previous shape filtered a hand-listed array by `typeof === "boolean"`, which every reason
    passes whether or not anyone decided its alarm. Each class is asked both a positive and an unknown
    count, because the gate now reads both.
    */
    const expectation: Record<VanishedTaskDirReason, { positiveCount: boolean; unprobed: boolean }> = {
      // No row anywhere: the RUFU-225 shape, alarming on both row halves.
      "row-missing-branch-unmerged": { positiveCount: true, unprobed: true },
      "row-missing-branch-missing": { positiveCount: true, unprobed: true },
      // A tombstone with unmerged commits is the RUFU-225 net and pages; the tombstone-negative
      // classes are deleted from the union, so the count clause is the ONLY suppression left.
      "row-tombstoned-branch-unmerged": { positiveCount: true, unprobed: true },
      // ...unless nothing accounts for the row at all, which is the unknown that must page.
      "state-unresolved": { positiveCount: true, unprobed: true },
    };
    const reasons = Object.keys(expectation) as VanishedTaskDirReason[];
    expect(reasons).toHaveLength(4);
    for (const reason of reasons) {
      expect(vanishedFindingRequiresOperatorNotice(reason, 2)).toBe(expectation[reason].positiveCount);
      expect(vanishedFindingRequiresOperatorNotice(reason, null)).toBe(expectation[reason].unprobed);
      // A proven delivery is the one answer that quiets every class, including the alarming ones.
      expect(vanishedFindingRequiresOperatorNotice(reason, 0)).toBe(false);
    }
  });
});
