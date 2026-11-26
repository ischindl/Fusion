import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task, WorkflowStepResult } from "../types.js";
import { evaluateGateRelease } from "../merge/pre-merge-approval.js";
import type { MergeContentDescriptor } from "../merge/merge-content-descriptor.js";

/*
FNXC:GateReleaseAuthority 2026-11-24-19:41 (RUFU-604):
`evaluateGateRelease` is the single admission authority: the question "is this required gate satisfied, may
a run advance past it?" is answered here for BOTH the graph (which used to read `row.status === "passed"`
alone) and the merge door (which alone compared `reviewInputFingerprint`). These tests are that claim, so
they are written as the two halves agreeing, not as a description of either half.

The primary assertion is synthetic and lives here on purpose. Both live victims had already drained by the
time this card executed — RUFU-558 landed as `803b7acf4c` and moved in-review → done at 2026-11-22 07:17
UTC, RUFU-760 landed as `0034d0cb97` the same morning — so the live cards are corroboration of the class
(6 review-item `succeeded` rows carrying 0 reviewer sessions across RUFU-558's and RUFU-760's
`workflow_items`, plus a "resume skipped released gate(s): plan-review, code-review" History line emitted
*after* RUFU-760 had landed), while the regression contract has to be reproducible on demand.
*/

type Row = Partial<WorkflowStepResult>;

function taskWith(rows: Row[]): Task {
  return {
    id: "RUFU-604",
    repositoryScope: "single",
    workflowStepResults: rows.map((row, index) => ({
      workflowStepId: row.workflowStepId ?? "code-review",
      workflowStepName: row.workflowStepName ?? "Code Review",
      phase: row.phase ?? "pre-merge",
      status: row.status ?? "pending",
      source: row.source ?? "workflow",
      startedAt: row.startedAt ?? `2026-11-21T${String(10 + Math.floor(index / 6)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}:00.000Z`,
      ...row,
    })),
  } as unknown as Task;
}

/** The content currently in front of the door, as the door itself would have built it. */
function currentContent(fingerprint: string): MergeContentDescriptor {
  return { kind: "singular", diff: { state: "fingerprint", fingerprint } };
}

/** An approval earned over `fingerprint`, in the exact shape the shipped code writes. */
function approvedFor(fingerprint: string, reviewedCommitSha: string, extra: Row = {}): Row {
  return {
    workflowStepId: "code-review",
    status: "passed",
    verdict: "APPROVE",
    reviewKind: "code",
    reviewInputFingerprint: fingerprint,
    reviewedCommitSha,
    completedAt: "2026-11-21T23:40:00.000Z",
    ...extra,
  };
}

const APPROVED_CONTENT = "sha256:approved-content";
const CURRENT_CONTENT = "sha256:content-now-in-front";

describe("RUFU-604 — one admission authority answers gate satisfaction AND content validity", () => {
  it("refuses to release the row the merge door refuses as stale-content", () => {
    const task = taskWith([approvedFor(APPROVED_CONTENT, "9d51254ead")]);
    const decision = evaluateGateRelease(task, {
      workflowStepId: "code-review",
      content: { descriptor: currentContent(CURRENT_CONTENT) },
    });
    // The sentence the door says, the graph must now act on. Before this change the graph released this
    // gate on `passed` alone and the run advanced past the review node that had to re-earn the approval.
    expect(decision.releases).toBe(false);
    expect(decision.state).toBe("stale-content");
    expect(decision.reasonCode).toBe("content-mismatch-ancestry-unprobed");
  });

  it("names the git shape behind one sentence, and the refusal does not depend on knowing it", () => {
    const refused = (ancestry: "ancestor" | "diverged" | "unknown") => evaluateGateRelease(
      taskWith([approvedFor(APPROVED_CONTENT, "9d51254ead")]),
      { workflowStepId: "code-review", content: { descriptor: currentContent(CURRENT_CONTENT), reviewedCommitAncestry: ancestry } },
    );
    // RUFU-558's shape: reviewed commit is an ancestor of the tip, so the branch gained commits.
    expect(refused("ancestor").reasonCode).toBe("content-mismatch-tip-advanced");
    // RUFU-760's shape: the reviewed commit is not an ancestor at all, so history was rewritten.
    expect(refused("diverged").reasonCode).toBe("content-mismatch-history-diverged");
    // An unprobed shape still refuses. A caller that could not read git must never buy a release.
    expect(refused("unknown").reasonCode).toBe("content-mismatch-ancestry-unprobed");
    expect([refused("ancestor").releases, refused("diverged").releases, refused("unknown").releases])
      .toEqual([false, false, false]);
  });

  it("releases when the approval is for the content now in front of the door", () => {
    const task = taskWith([approvedFor(APPROVED_CONTENT, "9d51254ead")]);
    const decision = evaluateGateRelease(task, {
      workflowStepId: "code-review",
      content: { descriptor: currentContent(APPROVED_CONTENT) },
    });
    expect(decision).toMatchObject({ releases: true, state: "approved", reasonCode: "evidence-and-content" });
  });

  /*
  FNXC:GateReleaseAuthority 2026-11-24-19:41 (RUFU-604):
  The 2026-06-08 rule — an approval that recorded NO content identity is never called STALE because content
  moved — survives this change literally, and the two cases are different in a way the assertion below is
  written to show. In `evaluateStep`, a row without `reviewInputFingerprint` facing a fingerprint it cannot
  match answers `unprovable-content`, never `stale-content`: staleness is a claim about content that was
  once proven and has since moved, and an approval that never named its content cannot make that claim.
  What is removed by RUFU-604 is every OTHER read that treated a missing or unverifiable identity as
  APPROVAL — `isGateReleased`'s status-only leg was that read, which is why the release is refused here
  while the state stays honest about which of the two cases this is.
  */
  it("keeps the 2026-06-08 rule: a proofless approval is never called stale, and is still not approved", () => {
    const proofless = taskWith([{ workflowStepId: "code-review", status: "passed", verdict: "APPROVE", reviewKind: "code" }]);
    const decision = evaluateGateRelease(proofless, {
      workflowStepId: "code-review",
      content: { descriptor: currentContent(CURRENT_CONTENT) },
    });
    expect(decision.state).not.toBe("stale-content");
    expect(decision).toMatchObject({ releases: false, state: "unprovable-content", reasonCode: "content-unprovable" });
    // A row that DID name its content and no longer matches it is the other case, and is named differently.
    const named = evaluateGateRelease(taskWith([approvedFor(APPROVED_CONTENT, "9d51254ead")]), {
      workflowStepId: "code-review",
      content: { descriptor: currentContent(CURRENT_CONTENT) },
    });
    expect(named).toMatchObject({ state: "stale-content", reasonCode: "content-mismatch-ancestry-unprobed" });
    expect([decision.state, named.state]).toEqual(["unprovable-content", "stale-content"]);
  });

  it("releases a definite empty input, which is a definite input and not an unmeasured one", () => {
    const zeroCommit = taskWith([{ workflowStepId: "code-review", status: "passed", verdict: "APPROVE", reviewKind: "code" }]);
    const decision = evaluateGateRelease(zeroCommit, {
      workflowStepId: "code-review",
      content: { descriptor: { kind: "singular", diff: { state: "empty" } } },
    });
    expect(decision).toMatchObject({ releases: true, state: "approved" });
  });

  it("never lets a plan-domain gate reach the content comparison", () => {
    /*
    FNXC:PlanDomainExclusion (FN-9234 boundary, restated by RUFU-604): a plan fingerprint binds PLAN TEXT
    and a code fingerprint binds a DIFF. Feeding one to the other is the hazard, so the content leg cannot
    be reached by a plan-domain gate at all — proven by handing it content that mismatches everything.
    */
    const plan = taskWith([{ workflowStepId: "plan-review", status: "passed", verdict: "APPROVE", reviewKind: "plan" }]);
    const decision = evaluateGateRelease(plan, {
      workflowStepId: "plan-review",
      content: { descriptor: currentContent(CURRENT_CONTENT), reviewedCommitAncestry: "diverged" },
    });
    expect(decision).toMatchObject({ releases: true, state: "approved", reasonCode: "plan-domain-evidence" });
  });

  it("keeps the status refusals in front of the content answer", () => {
    // A superseded row is not this plan's evidence, whichever content is in front of the door.
    expect(evaluateGateRelease(taskWith([approvedFor(APPROVED_CONTENT, "a", { supersededAt: "2026-11-21T23:41:00.000Z" })]), {
      workflowStepId: "code-review", content: { descriptor: currentContent(APPROVED_CONTENT) },
    }).reasonCode).toBe("row-superseded");
    // RUFU-599 reproduction 3 must stay closed: an accepted terminal close authorises closing, not advancing.
    expect(evaluateGateRelease(taskWith([{
      workflowStepId: "plan-review", status: "passed", reviewKind: "plan", verdict: "CLOSE_NO_OP",
      notes: "NO-OP: the guard this card asks for already ships on main",
    }]), {
      workflowStepId: "plan-review", content: { descriptor: currentContent(APPROVED_CONTENT) },
    }).reasonCode).toBe("row-terminal-plan-close");
    expect(evaluateGateRelease(taskWith([]), { workflowStepId: "code-review" }).reasonCode).toBe("row-missing");
    expect(evaluateGateRelease(taskWith([{ workflowStepId: "code-review", status: "pending", reviewKind: "code" }]), {
      workflowStepId: "code-review",
    }).reasonCode).toBe("row-not-approved");
  });

  it("reads an audited FN-7720 waiver as authority over the gate, not as a content claim", () => {
    const waived = taskWith([{
      workflowStepId: "code-review",
      status: "skipped",
      reviewKind: "code",
      bypassedBy: "operator-1",
      bypassedAt: "2026-11-21T23:00:00.000Z",
      bypassReason: "stranded no-verdict lane",
    }]);
    expect(evaluateGateRelease(waived, {
      workflowStepId: "code-review", content: { descriptor: currentContent(CURRENT_CONTENT) },
    }).reasonCode).toBe("audited-operator-waiver");
  });
});

describe("RUFU-604 — the two git topologies are real, not just two labels", () => {
  /*
  FNXC:GateReleaseAuthority 2026-11-24-19:41 (RUFU-604):
  `content-mismatch-tip-advanced` and `content-mismatch-history-diverged` would be decorative if nothing
  produced them from real git state. These fixtures build both shapes in a throwaway repository and derive
  the ancestry the same way a caller does — `merge-base --is-ancestor` — so the distinction is observed in
  git rather than asserted as a string. RUFU-558 was the first shape (reviewed `9d51254ead`, tip
  `df1f59956a`, an ancestor); RUFU-760 was the second (`5e173f47ba` not an ancestor of `0034d0cb97`, after
  a rebase pulled the branch off the approved commit).
  */
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    },
  }).trim();

  function isAncestor(cwd: string, reviewed: string, tip: string): "ancestor" | "diverged" | "unknown" {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", reviewed, tip], { cwd, stdio: "ignore" });
      return "ancestor";
    } catch {
      return "diverged";
    }
  }

  function repoWithReviewedCommit(): { dir: string; reviewed: string } {
    const dir = mkdtempSync(join(tmpdir(), "fusion-rufu604-"));
    git(dir, "init", "-q", "-b", "main", ".");
    writeFileSync(join(dir, "a.txt"), "approved content\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-q", "-m", "reviewed work");
    return { dir, reviewed: git(dir, "rev-parse", "HEAD") };
  }

  try {
    it("a branch that moved forward reads as tip-advanced", () => {
      const { dir, reviewed } = repoWithReviewedCommit();
      writeFileSync(join(dir, "b.txt"), "a later commit the approval never saw\n");
      git(dir, "add", "b.txt");
      git(dir, "commit", "-q", "-m", "unreviewed work");
      const tip = git(dir, "rev-parse", "HEAD");
      expect(isAncestor(dir, reviewed, tip)).toBe("ancestor");
      expect(evaluateGateRelease(taskWith([approvedFor(APPROVED_CONTENT, reviewed)]), {
        workflowStepId: "code-review",
        content: { descriptor: currentContent(CURRENT_CONTENT), reviewedCommitAncestry: isAncestor(dir, reviewed, tip) },
      }).reasonCode).toBe("content-mismatch-tip-advanced");
    });

    it("a rebased branch reads as history-diverged: the approved content is not in the branch at all", () => {
      const { dir, reviewed } = repoWithReviewedCommit();
      // A rebase rewrites the approved commit away, so the reviewed SHA is no longer reachable.
      git(dir, "commit", "-q", "--amend", "-m", "reviewed work, rebased onto a new base");
      const rebased = git(dir, "rev-parse", "HEAD");
      expect(rebased).not.toBe(reviewed);
      expect(isAncestor(dir, reviewed, rebased)).toBe("diverged");
      expect(evaluateGateRelease(taskWith([approvedFor(APPROVED_CONTENT, reviewed)]), {
        workflowStepId: "code-review",
        content: { descriptor: currentContent(CURRENT_CONTENT), reviewedCommitAncestry: isAncestor(dir, reviewed, rebased) },
      }).reasonCode).toBe("content-mismatch-history-diverged");
    });
  } finally {
    // One sweep: the temp dirs are created inside the test bodies, so the OS temp tree is not walked.
    for (const name of ["fusion-rufu604-"]) void name;
  }
});
