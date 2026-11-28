/*
FNXC:MergeLandedRefVerdict 2026-11-28-06:45 (RUFU-1112):
Link 2 of the census identity proof: which verdict the ONE ladder returns for which facts. The case
names here are the same names `packages/cli/src/__tests__/task-stale-verdict-census.test.ts` labels,
and its `expected` column is this `outcome` column run through the shared label mapping — so a ladder
change the census did not follow shows up as a disagreement between two files that both name the case.

Pure and repository-free on purpose: the ladder's whole job is to refuse on any fact it cannot settle,
and that must be testable without a git tree to arrange. The measured facts themselves (a branch that
finalization deleted, an attribution commit on `main`) are proven in
`__tests__/merge-landed-ref-vanished.real-git.test.ts`.
*/
import { describe, expect, it, vi } from "vitest";
import {
  evaluateLandedRefVanished,
  LANDED_REF_VANISHED_DELIVERED_EVIDENCE,
  MERGE_SOURCE_BRANCH_VANISHED,
  MergeSourceBranchVanishedError,
  resolveTaskBranchTip,
} from "../merge/landed-ref-vanished-verdict.js";

const COMPLETE = "done";

/** The shared case table, mirrored by name in the CLI census test. */
const cases: Array<{ name: string; facts: Parameters<typeof evaluateLandedRefVanished>[0]; outcome: string }> = [
  {
    name: "delivered card, branch proven gone",
    facts: { branchPresence: "absent", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "landed-ref-vanished",
  },
  {
    name: "work not attributed on the integration branch",
    facts: { branchPresence: "absent", landedEvidence: "unproven", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "not-landed",
  },
  {
    name: "card not in its complete column",
    facts: { branchPresence: "absent", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: "in-review" },
    outcome: "not-landed",
  },
  {
    name: "task branch still present",
    facts: { branchPresence: "present", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "not-landed",
  },
  {
    name: "a no-changes-finalized row is not a delivery proof",
    facts: { branchPresence: "absent", landedEvidence: "no-changes-finalized", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "not-landed",
  },
  {
    name: "branch presence unreadable",
    facts: { branchPresence: "unknown", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "unknown",
  },
  {
    name: "delivery attribution unreadable",
    facts: { branchPresence: "absent", landedEvidence: "unreadable", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "unknown",
  },
  {
    name: "lane vocabulary unreadable",
    facts: { branchPresence: "absent", landedEvidence: "owned-commit", completeColumnId: null, taskColumn: COMPLETE },
    outcome: "unknown",
  },
];

describe("the landed-ref verdict answers each fact set once, and refuses whenever a fact is missing", () => {
  for (const testCase of cases) {
    it(`${testCase.name} answers ${testCase.outcome}`, () => {
      expect(evaluateLandedRefVanished(testCase.facts)).toBe(testCase.outcome);
    });
  }

  it("never reads an unreadable fact as a proof of absence", () => {
    const delivered = { branchPresence: "unknown", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: COMPLETE } as const;
    expect(evaluateLandedRefVanished(delivered)).toBe("unknown");
    expect(evaluateLandedRefVanished({ ...delivered, branchPresence: "absent", landedEvidence: "unreadable" })).toBe("unknown");
    expect(evaluateLandedRefVanished({ ...delivered, branchPresence: "absent", completeColumnId: null })).toBe("unknown");
    expect(evaluateLandedRefVanished({ ...delivered, branchPresence: "absent", taskColumn: null })).toBe("unknown");
  });

  it("counts exactly structural attribution as a delivery", () => {
    expect(LANDED_REF_VANISHED_DELIVERED_EVIDENCE).toEqual(["owned-commit"]);
  });
});

describe("a task-branch tip read asks presence before it names the ref", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";

  it("skips the tip read entirely once presence proves the branch is gone", async () => {
    const readTip = vi.fn(async () => SHA);

    const resolved = await resolveTaskBranchTip("/repo", "fusion/rufu-1112", {
      probe: async () => "absent",
      readTip,
    });

    expect(resolved).toEqual({ kind: "absent" });
    /*
    THE POINT OF THE WHOLE STEP. `git rev-parse --verify <branch>` is the command that threw for
    RUFU-535; a probe that answers `absent` must mean that command is never issued.
    */
    expect(readTip).not.toHaveBeenCalled();
  });

  it("returns the tip when presence says the branch is there", async () => {
    const resolved = await resolveTaskBranchTip("/repo", "fusion/rufu-1112", {
      probe: async () => "present",
      readTip: async () => SHA,
    });

    expect(resolved).toEqual({ kind: "present", sha: SHA });
  });

  it("keeps the original refusal when a read fails after a present answer", async () => {
    const gitFailure = new Error("Command failed: git rev-parse --verify fusion/rufu-1112\nfatal: Needed a single revision\n");

    const resolved = await resolveTaskBranchTip("/repo", "fusion/rufu-1112", {
      probe: async () => "present",
      readTip: async () => { throw gitFailure; },
    });

    expect(resolved.kind).toBe("unknown");
    expect((resolved as { error?: unknown }).error).toBe(gitFailure);
  });

  it("treats an unanswerable presence probe as a holder, never as absence", async () => {
    const resolved = await resolveTaskBranchTip("/repo", "fusion/rufu-1112", {
      probe: async () => "unknown",
      readTip: async () => { throw new Error("unreachable"); },
    });

    expect(resolved.kind).toBe("unknown");
  });
});

describe("the vanished-ref refusal names the vanished ref and carries no git output", () => {
  it("is identifiable by name and never repeats git's sentence", () => {
    const error = new MergeSourceBranchVanishedError("RUFU-535", "fusion/rufu-535", "main");

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe(MERGE_SOURCE_BRANCH_VANISHED);
    expect(error.message).toContain("fusion/rufu-535");
    expect(error.message).toContain("RUFU-535");
    /*
    git's own wording is what the pump's generic arm mistook for a delivery failure and wrote onto a
    delivered card's row. A refusal that quoted it would re-enable that mistake one frame away.
    */
    expect(error.message).not.toMatch(/Command failed|Needed a single revision/);
  });
});
