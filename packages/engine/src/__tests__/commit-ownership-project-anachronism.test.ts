/*
FNXC:CommitOwnership 2026-11-19-17:38 (RUFU-394):
The shared ownership anchor used to ask one question: "does this commit name the task id?" RUFU-394
measured three commits on `main` that answered yes and were not the cards they claimed: two carried
`Fusion-Task-Id: RUFU-391` 2h46m and 2h47m BEFORE that card's row was created (the allocator had not
reached 391 yet; the row was created at 12:03:28Z, the commits were stamped 09:17:14Z and 09:18:27Z),
and one carried no trailer at all and answered only to a `fix(RUFU-380):` subject naming a different,
live card. Every delivery proof that routed through the anchor - already-merged detection, workspace
landing, self-healing landed classification, the worktree rebind - inherited the same question with
no project and no clock, so RUFU-391 was credited with a delivery it never made and its checkout
lease, file-scope lease and branch were released as though its work had landed.

These tests pin the two refusals the anchor now makes, the bound they are measured against, and just
as importantly the unknowns it must NOT refuse on: a board with no configured project id, a card with
no creation time, and a commit whose committer time cannot be read all keep the legacy behavior,
because the toolchain's own history and every hand-authored commit predate this contract.
*/
import { describe, expect, it } from "vitest";

import { getCommitTaskOwnership } from "../merge/already-merged-detector.js";
import {
  COMMIT_BIRTH_CLOCK_SKEW_MS,
  FUSION_PROJECT_ID_TRAILER_KEY,
  buildFusionCommitTrailers,
  commitDeclaresForeignProject,
  commitPredatesTaskBirth,
  evaluateCommitOwnershipRefusal,
  parseCommitProjectId,
  taskBirthMs,
} from "../merge/commit-trailer-evidence.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The measured gap that a 24 h scan window would have waved through (`36a88363e2` vs `RUFU-391`). */
const MEASURED_INVENTION_GAP_MS = 2 * HOUR + 46 * MINUTE;

describe("commit project identity trailer grammar", () => {
  it("reads a project id only from its own trailer line", () => {
    expect(parseCommitProjectId("body\n\nFusion-Project-Id: proj_18b91890789b432f\n")).toBe("proj_18b91890789b432f");
    expect(parseCommitProjectId("notes\n\nmentions Fusion-Project-Id: proj_x in prose")).toBeNull();
    expect(parseCommitProjectId("")).toBeNull();
    expect(parseCommitProjectId(null)).toBeNull();
    expect(parseCommitProjectId(undefined)).toBeNull();
  });

  it("treats an empty-valued trailer as no identity rather than an empty identity", () => {
    expect(parseCommitProjectId("Fusion-Project-Id:   ")).toBeNull();
    // A blank key carries no more evidence than an absent one: never refuse on it.
    expect(commitDeclaresForeignProject("Fusion-Project-Id: ", "proj_us")).toBe(false);
  });

  it("refuses only a DIFFERENT non-empty project", () => {
    expect(commitDeclaresForeignProject("Fusion-Project-Id: proj_other", "proj_us")).toBe(true);
    expect(commitDeclaresForeignProject("Fusion-Project-Id: proj_us", "proj_us")).toBe(false);
    // Unknown on either side is unknown, not a refusal.
    expect(commitDeclaresForeignProject("Fusion-Project-Id: proj_other", null)).toBe(false);
    expect(commitDeclaresForeignProject("Fusion-Project-Id: proj_other", undefined)).toBe(false);
    expect(commitDeclaresForeignProject("no project trailer", "proj_us")).toBe(false);
  });

  it("builds no project trailer when identity is unknown", () => {
    expect(buildFusionCommitTrailers({ taskId: "FN-1", projectId: "proj_x" }))
      .toEqual(["Fusion-Task-Id: FN-1", "Fusion-Project-Id: proj_x"]);
    expect(buildFusionCommitTrailers({ taskId: "FN-1", projectId: "  " })).toEqual(["Fusion-Task-Id: FN-1"]);
    expect(buildFusionCommitTrailers({ taskId: "FN-1" })).toEqual(["Fusion-Task-Id: FN-1"]);
    expect(buildFusionCommitTrailers({ projectId: "proj_x" })).toEqual(["Fusion-Project-Id: proj_x"]);
    expect(buildFusionCommitTrailers({})).toEqual([]);
    expect(FUSION_PROJECT_ID_TRAILER_KEY).toBe("Fusion-Project-Id");
  });
});

describe("commit birth order against card creation", () => {
  const born = Date.UTC(2026, 9, 10, 12, 0, 0);

  it("refuses the measured invention gap, which a 24 h scan window would have accepted", () => {
    expect(COMMIT_BIRTH_CLOCK_SKEW_MS).toBeLessThan(MEASURED_INVENTION_GAP_MS);
    expect(commitPredatesTaskBirth(born - MEASURED_INVENTION_GAP_MS, born, COMMIT_BIRTH_CLOCK_SKEW_MS)).toBe(true);
    expect(commitPredatesTaskBirth(born - 2 * DAY, born, COMMIT_BIRTH_CLOCK_SKEW_MS)).toBe(true);
  });

  it("tolerates a skewed clock, so a slightly-early stamp is never a refusal", () => {
    expect(commitPredatesTaskBirth(born - 10 * MINUTE, born, COMMIT_BIRTH_CLOCK_SKEW_MS)).toBe(false);
    expect(commitPredatesTaskBirth(born + HOUR, born, COMMIT_BIRTH_CLOCK_SKEW_MS)).toBe(false);
  });

  it("skips when either clock is unknown", () => {
    expect(commitPredatesTaskBirth(null, born, COMMIT_BIRTH_CLOCK_SKEW_MS)).toBe(false);
    expect(commitPredatesTaskBirth(born - DAY, null, COMMIT_BIRTH_CLOCK_SKEW_MS)).toBe(false);
    expect(commitPredatesTaskBirth(born - DAY, Number.NaN, COMMIT_BIRTH_CLOCK_SKEW_MS)).toBe(false);
  });

  it("reads a card's birth without inventing one for a malformed createdAt", () => {
    expect(taskBirthMs({ createdAt: new Date(born).toISOString() })).toBe(born);
    expect(taskBirthMs({ createdAt: "not-a-date" })).toBeNull();
    expect(taskBirthMs({})).toBeNull();
    expect(taskBirthMs(null)).toBeNull();
  });

  it("names the two refusals separately and never refuses on unknowns", () => {
    expect(evaluateCommitOwnershipRefusal(
      { taskId: "RUFU-391", taskCreatedAtMs: null, projectNamespace: "proj_us" },
      { body: "Fusion-Project-Id: proj_other", committerEpochMs: null },
      COMMIT_BIRTH_CLOCK_SKEW_MS,
    )).toBe("foreign-project");
    expect(evaluateCommitOwnershipRefusal(
      { taskId: "RUFU-391", taskCreatedAtMs: born, projectNamespace: "proj_us" },
      { body: "", committerEpochMs: born - MEASURED_INVENTION_GAP_MS },
      COMMIT_BIRTH_CLOCK_SKEW_MS,
    )).toBe("anachronistic");
    // Project is decided before the clock: a commit from another board needs no second reason.
    expect(evaluateCommitOwnershipRefusal(
      { taskId: "RUFU-391", taskCreatedAtMs: born, projectNamespace: "proj_us" },
      { body: "Fusion-Project-Id: proj_other", committerEpochMs: born - 2 * DAY },
      COMMIT_BIRTH_CLOCK_SKEW_MS,
    )).toBe("foreign-project");
    expect(evaluateCommitOwnershipRefusal(
      { taskId: "RUFU-391", taskCreatedAtMs: null, projectNamespace: null },
      { body: "", committerEpochMs: null },
      COMMIT_BIRTH_CLOCK_SKEW_MS,
    )).toBeNull();
  });
});

describe("getCommitTaskOwnership refuses foreign project and anachronism", () => {
  const born = Date.UTC(2026, 9, 10, 12, 0, 0);
  const trailerBody = "Fusion-Task-Id: RUFU-391\n\nbody text";

  it("refuses a commit stamped before its card was created", () => {
    const verdict = getCommitTaskOwnership("RUFU-391", undefined, "fix(RUFU-391): a subject", trailerBody, {
      taskCreatedAtMs: born,
      committerEpochMs: born - MEASURED_INVENTION_GAP_MS,
    });
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBe("anachronistic");
    expect(verdict.ownerTaskId).toBe("RUFU-391");
  });

  it("refuses a commit whose declared project is another board", () => {
    const verdict = getCommitTaskOwnership("RUFU-391", undefined, "fix(RUFU-391): a subject", [
      trailerBody, "Fusion-Project-Id: proj_other",
    ].join("\n\n"), { taskCreatedAtMs: born, committerEpochMs: born + HOUR, projectNamespace: "proj_us" });
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBe("foreign-project");
  });

  it("refuses a subject-anchored commit the same way an id-bearing one is refused", () => {
    // `8340f30453` carried no task trailer at all; its only identity was the `fix(RUFU-380):` subject.
    const verdict = getCommitTaskOwnership("RUFU-380", undefined, "fix(RUFU-380): an engine stall park", "body", {
      taskCreatedAtMs: born, committerEpochMs: born - MEASURED_INVENTION_GAP_MS,
    });
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBe("anachronistic");
  });

  it("still owns the commit a card legitimately wrote", () => {
    const verdict = getCommitTaskOwnership("RUFU-391", undefined, "fix(RUFU-391): a subject", trailerBody, {
      taskCreatedAtMs: born, committerEpochMs: born + 5 * MINUTE, projectNamespace: "proj_us",
    });
    expect(verdict.owned).toBe(true);
    expect(verdict.proof).toBe("task-trailer");
    expect(verdict.rejectionReason).toBeUndefined();
  });

  it("keeps accepting commits and cards that carry no project identity at all", () => {
    const verdict = getCommitTaskOwnership("RUFU-391", undefined, "fix(RUFU-391): a subject", trailerBody, {
      taskCreatedAtMs: born, committerEpochMs: born + MINUTE, projectNamespace: null,
    });
    expect(verdict.owned).toBe(true);
  });

  it("keeps accepting a pre-existing commit whose committer time is unreadable", () => {
    const verdict = getCommitTaskOwnership("RUFU-391", undefined, "fix(RUFU-391): a subject", trailerBody, {
      taskCreatedAtMs: born, committerEpochMs: null,
    });
    expect(verdict.owned).toBe(true);
  });

  it("keeps accepting a card whose birth is unknown", () => {
    const verdict = getCommitTaskOwnership("RUFU-391", undefined, "fix(RUFU-391): a subject", trailerBody, {
      taskCreatedAtMs: null, committerEpochMs: born - 400 * DAY,
    });
    expect(verdict.owned).toBe(true);
  });

  it("leaves the no-evidence call signature identical to the old contract", () => {
    expect(getCommitTaskOwnership("RUFU-391", undefined, "s", trailerBody).owned).toBe(true);
    expect(getCommitTaskOwnership("RUFU-391", "lin-1", "s", "Fusion-Task-Lineage: lin-1").owned).toBe(true);
    expect(getCommitTaskOwnership("RUFU-391", undefined, "s", "Fusion-Task-Id: RUFU-388").rejectionReason).toBe("foreign-task");
  });
});

/*
FNXC:CommitAttribution 2026-12-14-14:53 (RUFU-1329):
The swapped-id family. A structural marker must name THIS card's own full id, and the proof has to
name all three marker states instead of shrugging at one: the marker is mine (owned), it names
another canonical id (foreign-subject for the subject scope - the shape that used to fall through
as a bare `{ owned: false }` with no reason - and foreign-task for the trailer, unchanged), or its
value is not an id at all (unknown-task-id). Both directions are asserted: the correct pair is
owned, the swapped pair is refused with a NAMED state, and the absence control stays unrefused.
Historical `FN-` ids follow the same rule in BOTH directions - an `FN-` id naming this card is
owned, a foreign `FN-` id is the same refusal class as a foreign live id, because the question is
"does the marker name this card's own id", never "does it carry a live prefix".
*/
describe("getCommitTaskOwnership names the marker states (RUFU-1329 swapped-id family)", () => {
  const CARD = "RUFU-1255";
  const FOREIGN = "RUFU-9999";

  it("owns the correct pair: own subject AND own trailer", () => {
    const verdict = getCommitTaskOwnership(CARD, undefined, `feat(${CARD}): complete Step 2`, `Fusion-Task-Id: ${CARD}`);
    expect(verdict.owned).toBe(true);
    expect(verdict.proof).toBe("task-trailer");
    expect(verdict.rejectionReason).toBeUndefined();
  });

  it("owns the correct pair on the subject alone, unchanged", () => {
    const verdict = getCommitTaskOwnership(CARD, undefined, `feat(${CARD}): subject-only work`, "body prose");
    expect(verdict.owned).toBe(true);
    expect(verdict.proof).toBe("subject-anchor");
  });

  it("refuses a foreign id in the SUBJECT with the named subject state", () => {
    const verdict = getCommitTaskOwnership(CARD, undefined, `feat(${FOREIGN}): add the admission`, "body prose");
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBe("foreign-subject");
    expect(verdict.markerSite).toBe("subject");
    expect(verdict.ownerTaskId).toBe(FOREIGN);
  });

  it("refuses a foreign id in the subject HEAD the same way", () => {
    const verdict = getCommitTaskOwnership(CARD, undefined, `${FOREIGN}: merge main into the branch`, "");
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBe("foreign-subject");
    expect(verdict.markerSite).toBe("subject");
    expect(verdict.ownerTaskId).toBe(FOREIGN);
  });

  it("keeps refusing a foreign id in the TRAILER as foreign-task, now naming the site", () => {
    const verdict = getCommitTaskOwnership(CARD, undefined, "feat: subject without marker", `Fusion-Task-Id: ${FOREIGN}`);
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBe("foreign-task");
    expect(verdict.markerSite).toBe("trailer");
    expect(verdict.ownerTaskId).toBe(FOREIGN);
  });

  it("refuses a trailer marker whose value is not an id at all", () => {
    // The bare-number shape the stale docs template invited: the marker is present but names no card.
    const verdict = getCommitTaskOwnership(CARD, undefined, "feat: subject without marker", "Fusion-Task-Id: 1255");
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBe("unknown-task-id");
    expect(verdict.markerSite).toBe("trailer");
    expect(verdict.ownerTaskId).toBe("1255");
  });

  it("keeps non-canonical non-digit trailer garbage on the pre-existing foreign-task verdict", () => {
    // RUFU-396 reclaim admits ONLY foreign-task/foreign-lineage: a garbage-trailer population
    // (a value that is not an id and does not even look like an attempted one) must not silently
    // lose reclaim authority to the new observation label. Measured on the existing
    // self-healing-already-merged fixture `Fusion-Task-Id: FN-OTHER`.
    const verdict = getCommitTaskOwnership(CARD, undefined, "feat: subject without marker", "Fusion-Task-Id: FN-OTHER");
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBe("foreign-task");
    expect(verdict.markerSite).toBe("trailer");
    expect(verdict.ownerTaskId).toBe("FN-OTHER");
  });

  it("refuses a subject scope whose value is not an id at all", () => {
    const verdict = getCommitTaskOwnership(CARD, undefined, "feat(123abc): attempted id without prefix", "");
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBe("unknown-task-id");
    expect(verdict.markerSite).toBe("subject");
  });

  it("owns the precedence shape: own trailer wins over a foreign subject", () => {
    // Exactly the shape pr-conflict-resolver.ts produced before RUFU-1329: a foreign subject with
    // the correct trailer must stay owned, never newly refused.
    const verdict = getCommitTaskOwnership(CARD, undefined, `fix(RUFU-5949): merge main into ${CARD}`, `Fusion-Task-Id: ${CARD}`);
    expect(verdict.owned).toBe(true);
    expect(verdict.proof).toBe("task-trailer");
  });

  it("owns a historical FN- id when it IS this card's own id", () => {
    const verdict = getCommitTaskOwnership("FN-1255", undefined, "feat(FN-1255): legacy card work", "Fusion-Task-Id: FN-1255");
    expect(verdict.owned).toBe(true);
  });

  it("refuses a historical FN- id naming ANOTHER card the same class as a foreign live id", () => {
    const trailer = getCommitTaskOwnership(CARD, undefined, "feat: work", "Fusion-Task-Id: FN-1255");
    expect(trailer.owned).toBe(false);
    expect(trailer.rejectionReason).toBe("foreign-task");
    const subject = getCommitTaskOwnership(CARD, undefined, "feat(FN-1255): legacy card work", "");
    expect(subject.owned).toBe(false);
    expect(subject.rejectionReason).toBe("foreign-subject");
  });

  it("skips the absent marker: no marker is never a refusal", () => {
    const verdict = getCommitTaskOwnership(CARD, undefined, "feat: a generic subject", "body mentions RUFU-9999 in prose only");
    expect(verdict.owned).toBe(false);
    expect(verdict.rejectionReason).toBeUndefined();
    expect(verdict.markerSite).toBeUndefined();
  });

  it("reads the attribution trailer from the configured names, not one hardcoded key", () => {
    const configured = { attributionTrailerNames: ["Project-Task"] };
    // The configured key is the marker: owned.
    expect(getCommitTaskOwnership(CARD, undefined, "feat: work", "Project-Task: RUFU-1255", configured).owned).toBe(true);
    // The default key is NOT a marker on a project that renamed it: unowned, and - absence is
    // skipped - never a refusal.
    const renamed = getCommitTaskOwnership(CARD, undefined, "feat: work", "Fusion-Task-Id: RUFU-1255", configured);
    expect(renamed.owned).toBe(false);
    expect(renamed.rejectionReason).toBeUndefined();
    // A foreign id under the configured key still refuses with the existing vocabulary.
    const foreignRenamed = getCommitTaskOwnership(CARD, undefined, "feat: work", "Project-Task: RUFU-9999", configured);
    expect(foreignRenamed.rejectionReason).toBe("foreign-task");
    expect(foreignRenamed.markerSite).toBe("trailer");
  });

  it("keeps the RUFU-396 reclaim vocabulary closed: a foreign-subject commit never answers foreign-task", () => {
    // self-healing-git-evidence.ts's reclaim gate admits ONLY foreign-task/foreign-lineage; the new
    // observation labels must stay out of it, or an observation would silently become reclaim authority.
    const verdict = getCommitTaskOwnership(CARD, undefined, `feat(${FOREIGN}): work`, "");
    expect(verdict.rejectionReason).not.toBe("foreign-task");
    expect(verdict.rejectionReason).not.toBe("foreign-lineage");
  });
});
