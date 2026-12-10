import { describe, expect, it } from "vitest";
import {
  classifyClosureLeg,
  evaluateOutsideWorkflowClosureProof,
  type ClosureLegObservation,
} from "../merge/closure-worktree-proof.js";
import { describeOutsideWorkflowClosureRefusal } from "../workflows/closure-disposition.js";
import type { WorktreeContentClassification } from "../types/merge/worktree-content.js";

/*
FNXC:OutsideWorkflowClosure 2026-11-28-15:11 (RUFU-1144):
A closure claims delivery happened elsewhere; this proof is what makes that claim cost something. The
cases below are ordered the way the classifier measures: existence, ownership, HEAD, dirt. The two
that matter most are the lies git tells — a leg that is not its own repository (RUFU-425, where a
verification gate passed a suite it ran in an empty directory and an emptiness proof answered
"empty" for a folder that held nothing) and the probe that did not answer (RUFU-476, where unknown
must never collapse into absent).
*/

const OWN_PATH = "/repo/.fusion/worktrees/rufu-1144";

const clean: WorktreeContentClassification = { state: "clean" };

function leg(overrides: Partial<ClosureLegObservation> = {}): ClosureLegObservation {
  return {
    surface: "worktree",
    path: OWN_PATH,
    directoryPresent: true,
    ownership: "own",
    commitsAhead: 0,
    content: clean,
    ...overrides,
  };
}

describe("classifyClosureLeg — the measurement ordering", () => {
  it("proves empty from an owned, in-date, clean tree", () => {
    expect(classifyClosureLeg(leg())).toBe("empty");
  });

  it("treats a card with no recorded checkout as nothing-to-prove, not as a refusal", () => {
    expect(classifyClosureLeg({ surface: "worktree", path: null })).toBe("empty");
    expect(classifyClosureLeg({ surface: "branch" })).toBe("empty");
  });

  it("refuses a directory that is gone, even though git would happily describe its parent", () => {
    expect(classifyClosureLeg(leg({ directoryPresent: false }))).toBe("leg-absent");
  });

  it("refuses a leg that is not its own repository, whatever the later reads said", () => {
    // The RUFU-425 shape: toplevel disagrees, so `commitsAhead: 0` and a clean tree are facts about
    // the ENCLOSING repository. Ownership must gate them, not be checked alongside them.
    expect(classifyClosureLeg(leg({ ownership: "foreign", commitsAhead: 0, content: clean }))).toBe("leg-not-own-repository");
  });

  it("refuses an ownership verdict it could not reach, rather than trusting the reads", () => {
    expect(classifyClosureLeg(leg({ ownership: "unknown" }))).toBe("git-unreadable");
    expect(classifyClosureLeg(leg({ ownership: undefined }))).toBe("git-unreadable");
  });

  it("names commits ahead of the integration branch as undelivered work", () => {
    expect(classifyClosureLeg(leg({ commitsAhead: 3 }))).toBe("commits-ahead");
  });

  /*
  FNXC:OutsideWorkflowClosure 2026-12-07-08:40 (measured refusal on RUFU-1336):
  `git rev-list --count <recorded base>..HEAD` counts the card's own commits above the base it recorded, so it
  is nonzero for every card that committed — including RUFU-1336, whose tip `21a27b099f` is a `main` subject
  and whose `git rev-list --count main..fusion/rufu-1336` answers 0. Containment in the deployment's own
  integration ref is the delivery proof; the distance is only a distance. These three cases are the whole
  difference between the two, and the first one fails against the classifier that counted only distance.
  */
  describe("distance versus delivery — a tip the trunk already carries", () => {
    it("decides a contained tip by dirt, not by its distance from the recorded base", () => {
      expect(classifyClosureLeg(leg({ commitsAhead: 1, tipOnLocalTrunk: "refs/heads/main" }))).toBe("empty");
    });

    it("keeps the refusal when nothing proved containment", () => {
      expect(classifyClosureLeg(leg({ commitsAhead: 1, tipOnLocalTrunk: null }))).toBe("commits-ahead");
      expect(classifyClosureLeg(leg({ commitsAhead: 1 }))).toBe("commits-ahead");
    });

    it("never lets containment launder uncommitted work", () => {
      expect(classifyClosureLeg(leg({
        commitsAhead: 1,
        tipOnLocalTrunk: "refs/heads/main",
        content: { state: "deliverable", modifiedCount: 1, untrackedCount: 0 },
      }))).toBe("dirty");
    });
  });

  it("refuses an unprobed HEAD count instead of reading `undefined` as zero", () => {
    expect(classifyClosureLeg(leg({ commitsAhead: null }))).toBe("git-unreadable");
    expect(classifyClosureLeg(leg({ commitsAhead: undefined }))).toBe("git-unreadable");
  });

  it.each([
    ["deliverable content", { state: "deliverable", modifiedCount: 1, untrackedCount: 0 } as WorktreeContentClassification, "dirty"],
    ["an unclassifiable tree", { state: "unverifiable" } as WorktreeContentClassification, "git-unreadable"],
    ["a tree the probe says is absent", { state: "absent" } as WorktreeContentClassification, "leg-absent"],
    ["no content observation at all", null, "git-unreadable"],
  ] as const)("refuses %s", (_label, content, expected) => {
    expect(classifyClosureLeg(leg({ content: content as WorktreeContentClassification | null }))).toBe(expected);
  });

  it("accepts scratch-only and ignored-only trees as non-deliverable, matching the landing proof", () => {
    expect(classifyClosureLeg(leg({ content: { state: "regenerable-ignored", scratchEntryCount: 40 } }))).toBe("empty");
    expect(classifyClosureLeg(leg({ content: { state: "ignored-only", entryCount: 2 } }))).toBe("empty");
  });
});

describe("evaluateOutsideWorkflowClosureProof — the aggregate verdict", () => {
  it("passes a single-repo card and returns the verdicts it measured for the record", () => {
    const result = evaluateOutsideWorkflowClosureProof({ legs: [leg()] });
    expect(result).toEqual({ refuse: false, proof: [{ surface: "worktree", verdict: "empty" }] });
  });

  it("refuses the multi-repo workspace card whose second member is still ahead", () => {
    const result = evaluateOutsideWorkflowClosureProof({
      legs: [
        leg(),
        leg({ surface: "workspace-member", repo: "packages/api", commitsAhead: 2 }),
        leg({ surface: "workspace-member", repo: "packages/web" }),
      ],
    });

    expect(result.refuse).toBe(true);
    if (result.refuse) {
      expect(result.code).toBe("commits-ahead");
      expect(result.decider).toEqual({ surface: "workspace-member", verdict: "commits-ahead", repo: "packages/api" });
      // Every measured leg rides the record, including the green ones — the refusal must not erase
      // the evidence that the rest of the card was clean.
      expect(result.proof.map((entry) => entry.verdict)).toEqual(["empty", "commits-ahead", "empty"]);
    }
  });

  it("names undelivered work over an unreadable sibling leg", () => {
    // Precedence is about what the READER can act on: retrying a probe while a tree holds modified
    // deliverable files would hide the work, which is the one thing a closure may never do.
    const result = evaluateOutsideWorkflowClosureProof({
      legs: [leg({ content: null }), leg({ content: { state: "deliverable", modifiedCount: 9, untrackedCount: 4 } })],
    });

    expect(result.refuse && result.code).toBe("checkout-dirty");
  });

  it("refuses outright when a workspace member cannot be resolved to a repository", () => {
    const result = evaluateOutsideWorkflowClosureProof({ legs: [leg()], unresolvedMembers: [{ repo: "packages/ghost" }] });
    expect(result.refuse && result.code).toBe("workspace-member-unknown");
    expect(result.refuse && result.proof.at(-1)).toEqual({ surface: "workspace-member", verdict: "leg-absent", repo: "packages/ghost" });
  });

  it("passes a card that recorded no checkout at all", () => {
    // A card that never entered a worktree has nothing here to deliver; the closure rests on the
    // operator's authorization reference, which is what the record's own validation demands.
    expect(evaluateOutsideWorkflowClosureProof({ legs: [] })).toEqual({ refuse: false, proof: [] });
  });
});

describe("refusal sentences name a remedy that is not 'close it again'", () => {
  it.each([
    ["checkout-dirty", "Commit and land"],
    ["commits-ahead", "Land it"],
    ["leg-absent", "materialised"],
    ["git-unreadable", "Retry"],
  ] as const)("for %s", (code, fragment) => {
    expect(describeOutsideWorkflowClosureRefusal(code, { taskId: "RUFU-1144" })).toContain(fragment);
  });
});

/*
FNXC:OutsideWorkflowClosure 2026-12-10-11:55 (RUFU-1405, measured refusal):
An absent recorded directory used to be the end of the measurement. On this deployment every card
executed on a slave node records a worktree path that never existed on THIS host, so every such card
was born uncloseable — `leg-absent` refused the operator's closure order with no probe able to answer.
The caller may now prove the leg's delivery from the branch ref the shared repository still carries;
these cases pin the classifier's half: a proven absence reads `already-landed`, an unproven absence
keeps refusing byte-for-byte.
*/
describe("classifyClosureLeg — an absent leg proven from the branch ref (RUFU-1405)", () => {
  it("proves already-landed when the caller proved containment", () => {
    expect(classifyClosureLeg(leg({ directoryPresent: false, branchRefProof: "contained", basis: "refs/heads/main" }))).toBe("already-landed");
  });

  it("proves already-landed for bounded patch-equivalence", () => {
    expect(classifyClosureLeg(leg({ directoryPresent: false, branchRefProof: "patch-equivalent", basis: "refs/heads/main" }))).toBe("already-landed");
  });

  it("refuses leg-absent when the branch proof could not be made", () => {
    expect(classifyClosureLeg(leg({ directoryPresent: false, branchRefProof: null }))).toBe("leg-absent");
  });

  it("refuses leg-absent when no branch proof was attempted", () => {
    expect(classifyClosureLeg(leg({ directoryPresent: false }))).toBe("leg-absent");
  });

  it("records the proving verdict and basis through the full proof evaluation", () => {
    const result = evaluateOutsideWorkflowClosureProof({
      legs: [leg({ directoryPresent: false, branchRefProof: "patch-equivalent", basis: "refs/heads/main" })],
    });
    expect(result.refuse).toBe(false);
    expect(result.refuse === false && result.proof[0]).toEqual({ surface: "worktree", verdict: "already-landed", basis: "refs/heads/main" });
  });

  it("lets a proving absence never outrank a real refusal elsewhere in the proof", () => {
    const result = evaluateOutsideWorkflowClosureProof({
      legs: [leg({ directoryPresent: false, branchRefProof: "contained", basis: "refs/heads/main" }), leg({ content: { state: "deliverable", modifiedCount: 1, untrackedCount: 0 } })],
    });
    expect(result.refuse && result.code).toBe("checkout-dirty");
  });
});
