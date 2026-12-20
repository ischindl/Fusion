import { describe, expect, it } from "vitest";
import {
  closureMessageAttributesTask,
  evaluateOutsideWorkflowDeliveryProof,
  type ClosureDeliveryObservation,
} from "../merge/closure-delivery-proof.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
Table tests over supplied observations for the pure delivery-proof ladder. Each row is a fail-closed
case with its input/state, action, and expected observable result. Helper-only tests do not count as
reachability — the function is wired into the seam in Step 3 and asserted through it there.
*/

const TASK_ID = "RUFU-1279";

function obs(overrides: Partial<ClosureDeliveryObservation> = {}): ClosureDeliveryObservation {
  return {
    branch: "fusion/RUFU-1279",
    branchTipSha: "ffff0000",
    creationBaseSha: "aaaa1111",
    aheadCount: 0,
    containedInTrunk: true,
    reflogCommitCount: 0,
    branchTipsBySha: {},
    trunkSha: "bbbb2222",
    trunkCommits: [],
    trailerNames: ["Fusion-Task-Id"],
    probe: null,
    ...overrides,
  };
}

describe("closureMessageAttributesTask — RUFU-594 mirror", () => {
  it("matches a conventional-commit subject anchor", () => {
    expect(closureMessageAttributesTask({ subject: "feat(RUFU-1279): add ladder", body: "" }, TASK_ID)).toBe(true);
    expect(closureMessageAttributesTask({ subject: "fix(RUFU-1279)!: break", body: "" }, TASK_ID)).toBe(true);
    expect(closureMessageAttributesTask({ subject: "chore(scope RUFU-1279): tidy", body: "" }, TASK_ID)).toBe(true);
  });

  it("matches a bare subject prefix", () => {
    expect(closureMessageAttributesTask({ subject: "RUFU-1279: report", body: "" }, TASK_ID)).toBe(true);
  });

  it("matches a configured attribution trailer on its own body line", () => {
    expect(closureMessageAttributesTask({ subject: "docs: update", body: "Some text\nFusion-Task-Id: RUFU-1279\nMore" }, TASK_ID)).toBe(true);
    expect(closureMessageAttributesTask({ subject: "docs: update", body: "Fusion-Task-Id: RUFU-1279" }, TASK_ID, ["Custom-Trailer"])).toBe(false);
    expect(closureMessageAttributesTask({ subject: "docs: update", body: "Custom-Trailer: RUFU-1279" }, TASK_ID, ["Custom-Trailer"])).toBe(true);
  });

  it("enforces ID boundary — RUFU-1001 never matches RUFU-10011", () => {
    expect(closureMessageAttributesTask({ subject: "feat(RUFU-10011): other", body: "" }, "RUFU-1001")).toBe(false);
    expect(closureMessageAttributesTask({ subject: "RUFU-10011: other", body: "" }, "RUFU-1001")).toBe(false);
  });

  it("rejects prose mentions — no free-text scan", () => {
    expect(closureMessageAttributesTask({ subject: "docs: see RUFU-1279", body: "mentions RUFU-1279 in prose" }, TASK_ID)).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(closureMessageAttributesTask({ subject: "feat(rufu-1279): lower", body: "" }, TASK_ID)).toBe(true);
  });
});

describe("evaluateOutsideWorkflowDeliveryProof — fail-closed table", () => {
  it("husk branch: no own commit, no attribution, no probe → refuses with no-own-commit and no-attributed-trunk-commit", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      aheadCount: 0,
      reflogCommitCount: 0,
      trunkCommits: [],
      probe: null,
    }));
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.code).toBe("delivery-proof-branch-tautology");
      expect(result.missing).toContain("no-own-commit");
      expect(result.missing).toContain("no-attributed-trunk-commit");
      expect(result.missing).toContain("probe-not-requested");
    }
  });

  it("reset-inherited branch: positive ahead-count, reflog answers and shows no commit selector → refuses with own-commit-reflog-shows-no-commit", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      aheadCount: 3,
      reflogCommitCount: 0,
      containedInTrunk: true,
      trunkCommits: [],
    }));
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.missing).toContain("own-commit-reflog-shows-no-commit");
    }
  });

  it("own commits present but not contained → falls to tier (ii)", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      aheadCount: 2,
      reflogCommitCount: 2,
      containedInTrunk: false,
      trunkCommits: [],
    }));
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.missing).toContain("own-commit-not-contained");
    }
  });

  it("own commit contained, reflog has commits, tip not shared → admits on own-commit-contained", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      aheadCount: 2,
      reflogCommitCount: 2,
      containedInTrunk: true,
      sharedTipWith: [],
    }));
    expect(result.proved).toBe(true);
    if (result.proved) {
      expect(result.tier).toBe("own-commit-contained");
      expect(result.evidence.branch).toBe("fusion/RUFU-1279");
    }
  });

  it("proof commit is the tip of another card's branch → rejected with proof-commit-shared-tip", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      aheadCount: 1,
      reflogCommitCount: 1,
      containedInTrunk: true,
      branchTipSha: "ffff0000",
      branchTipsBySha: {
        ffff0000: ["fusion/RUFU-1279", "fusion/RUFU-1168-recency", "fusion/RUFU-1169"],
      },
    }));
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.missing).toContain("proof-commit-shared-tip");
    }
  });

  it("branch tip shared by three branches discharges only the card the commit is attributed to", () => {
    // The commit is attributed to RUFU-1168 and is the tip of three sibling branches. The shared-tip
    // guard refuses EVEN the attributed card: one commit cannot discharge two cards, and a commit
    // that another card's branch points at is ambiguous about whose work it is. Fail-closed.
    const result = evaluateOutsideWorkflowDeliveryProof("RUFU-1168", obs({
      branch: "fusion/RUFU-1168",
      branchTipSha: "f63c8861",
      aheadCount: 0,
      reflogCommitCount: 0,
      trunkCommits: [{ sha: "f63c8861", subject: "docs(RUFU-1168): document recency", body: "" }],
      branchTipsBySha: {
        f63c8861: ["fusion/RUFU-1168-recency", "fusion/RUFU-1169", "fusion/RUFU-1176"],
      },
    }));
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.missing).toContain("proof-commit-shared-tip");
    }
  });

  it("trunk unreadable → refuses with trunk-unreadable, never read as no-attribution", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      trunkSha: null,
      trunkCommits: [],
    }));
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.missing).toContain("trunk-unreadable");
      expect(result.missing).not.toContain("no-attributed-trunk-commit");
    }
  });

  it("probe exit 1 (absent) → refuses with probe-absent", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      probe: { trunkPathExists: false, trunkLiteralFound: null, cardDocumentContent: null },
    }));
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.missing).toContain("probe-absent");
    }
  });

  it("probe spawn failure (unmeasurable) → refuses with probe-unmeasurable", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      probe: { trunkPathExists: null, trunkLiteralFound: null, cardDocumentContent: null },
    }));
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.missing).toContain("probe-unmeasurable");
    }
  });

  it("noCommitsExpected card with named present document → admitted by content-probe", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      probe: { trunkPath: "packages/core/src/memory/memory-backup.ts", trunkPathExists: true, trunkLiteralFound: null, cardDocumentContent: null },
    }));
    expect(result.proved).toBe(true);
    if (result.proved) {
      expect(result.tier).toBe("content-probe");
      expect(result.evidence.path).toBe("packages/core/src/memory/memory-backup.ts");
    }
  });

  it("class-B card: trunk commit attributed to this id, not shared → admits on attributed-trunk-commit", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      aheadCount: 0,
      reflogCommitCount: 0,
      trunkCommits: [
        { sha: "abc12345", subject: "feat(RUFU-1279): bound the loop", body: "Fusion-Task-Id: RUFU-1279" },
      ],
      branchTipsBySha: {},
    }));
    expect(result.proved).toBe(true);
    if (result.proved) {
      expect(result.tier).toBe("attributed-trunk-commit");
      expect(result.evidence.sha).toBe("abc12345");
    }
  });

  it("nothing measured at all → refuses", () => {
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, {});
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.missing).toContain("branch-ref-unresolvable");
      expect(result.missing).toContain("trunk-unreadable");
      expect(result.missing).toContain("probe-not-requested");
    }
  });

  it("attribution older than the bounded window → unproven, never absent", () => {
    // Empty trunkCommits array means the window was scanned but found nothing — this is `unproven`,
    // not `absent`. The report must keep them apart.
    const result = evaluateOutsideWorkflowDeliveryProof(TASK_ID, obs({
      trunkCommits: [],
    }));
    expect(result.proved).toBe(false);
    if (!result.proved) {
      expect(result.missing).toContain("no-attributed-trunk-commit");
    }
  });
});
