import { describe, expect, it, vi } from "vitest";
import { analyzeOverlapResume, deliveryEvidenceFromTask, parsePlanFileTargets, type OverlapDeliveryEvidence } from "../execution/overlap-resume-analysis.js";
import { buildOverlapResumeContext } from "../execution/overlap-resume-context.js";

const task = (prompt: string, modifiedFiles: string[] = []) => ({ prompt, modifiedFiles, lineageId: "lineage-b", declaredSymbols: ["sharedApi"] });
const plan = (scope = "src/shared.ts") => `# Task\n\n## Mission\nUpdate \`sharedApi\` without losing progress.\n\n## File Scope\n- \`${scope}\`\n\n## Steps\n### Step 1\nUse \`sharedApi\`.\n`;
const delivery = (overrides: Partial<OverlapDeliveryEvidence> = {}): OverlapDeliveryEvidence => ({
  blockerTaskId: "FN-A", repository: ".", landedSha: "c1", evidence: "git-recapture",
  paths: [{ repository: ".", path: "src/shared.ts", status: "modified", diff: "+// detail only" }],
  ...overrides,
});

describe("overlap resume analysis", () => {
  it("uses actual landed files rather than matching declared scopes", () => {
    const result = analyzeOverlapResume({ task: task(plan()), deliveries: [delivery({ paths: [{ repository: ".", path: "src/other.ts", status: "modified", diff: "+detail" }] })] });
    expect(result).toMatchObject({ decision: "resume", reason: "no-common-files", commonFiles: [] });
  });

  it("includes a delivered file targeted by the plan even before B has commits", () => {
    const result = analyzeOverlapResume({ task: task(plan(), []), deliveries: [delivery()] });
    expect(result).toMatchObject({ decision: "briefing", commonFiles: ["src/shared.ts"] });
    expect(buildOverlapResumeContext(result)).toContain("FN-A");
  });

  it("distinguishes a non-structural detail from an explicit signature change", () => {
    const detail = analyzeOverlapResume({ task: task(plan()), deliveries: [delivery()] });
    const signature = analyzeOverlapResume({ task: task(plan()), deliveries: [delivery({ paths: [{ repository: ".", path: "src/shared.ts", status: "modified", diff: "-export function sharedApi(a: string)\n+export function sharedApi(a: number)" }] })] });
    expect(detail.decision).toBe("briefing");
    expect(signature).toMatchObject({ decision: "briefing", reason: "structural-contract-change" });
  });

  it.each([
    ["deleted", { repository: ".", path: "src/shared.ts", status: "deleted" as const, diff: "-export function sharedApi() {}" }],
    ["renamed", { repository: ".", path: "src/new.ts", previousPath: "src/shared.ts", status: "renamed" as const, diff: "" }],
  ])("revalidates a structurally %s plan target", (_label, change) => {
    expect(analyzeOverlapResume({ task: task(plan()), deliveries: [delivery({ paths: [change] })] }).decision).toBe("briefing");
  });

  it("keeps identical relative paths in separate workspace repositories", () => {
    const result = analyzeOverlapResume({
      task: task(plan("repo-b:src/shared.ts")),
      deliveries: [delivery({ repository: "repo-a", paths: [{ repository: "repo-a", path: "src/shared.ts", status: "modified", diff: "+detail" }] })],
    });
    expect(result.decision).toBe("resume");
  });

  it("does not confuse a proven no-op with unavailable delivery evidence", () => {
    expect(analyzeOverlapResume({ task: task(plan()), deliveries: [delivery({ paths: [], noOp: true })] }).decision).toBe("resume");
    // RUFU-1038 moved this case's fixture, not its intent. The genuinely-unknown delivery is an unavailable
    // capture with NOTHING to prove: no landed sha and no file list. The assertion used to inherit
    // `landedSha: "c1"` from the `delivery()` helper, so it pinned the engine-only rule that an absent file
    // list refuses even beside a provable commit — the divergence this card removed. Freshness is the resume
    // gate's own proof (`missingDeliveries` -> `includesCommit` -> `freshness-unproven`), never the
    // analysis's guess, so the sha-bearing half is now settled here and its refusal is pinned at the seam in
    // `overlap-resume-delivery-authority.test.ts`. Both halves are asserted so neither can drift back.
    expect(analyzeOverlapResume({ task: task(plan()), deliveries: [delivery({ landedSha: undefined, paths: undefined, evidence: "unavailable" })] })).toMatchObject({ decision: "freshness-pending", reason: "delivery-evidence-unavailable" });
    expect(analyzeOverlapResume({ task: task(plan()), deliveries: [delivery({ paths: undefined, evidence: "unavailable" })] })).toMatchObject({ decision: "resume", reason: "no-common-files" });
  });

  it("aggregates A and C and renews identity when the plan changes", () => {
    const a = delivery();
    const c = delivery({ blockerTaskId: "FN-C", landedSha: "c2", paths: [{ repository: ".", path: "src/other.ts", status: "modified", diff: "+detail" }] });
    const first = analyzeOverlapResume({ task: task(plan()), deliveries: [a, c] });
    const second = analyzeOverlapResume({ task: task(plan("src/other.ts")), deliveries: [a, c] });
    expect(first.decisionFingerprint).not.toBe(second.decisionFingerprint);
  });

  it("extracts authoritative merge metadata but treats attribution fallback as unavailable", () => {
    expect(deliveryEvidenceFromTask({ id: "FN-A", mergeDetails: { commitSha: "c1", landedFiles: [], noOpVerifiedShortCircuit: true } })[0]).toMatchObject({ noOp: true, paths: [] });
    // RUFU-1038: the evidence LABEL survives (core's snapshot sets `unavailable` for the same fallback), and
    // the fallback capture is now carried as `paths` instead of being erased to `undefined`, because this
    // file no longer owns a second reading of `mergeDetails`. It stays a settlement only because the same
    // writer always records `commitSha` beside the fallback, and that sha is what the gate must prove.
    expect(deliveryEvidenceFromTask({ id: "FN-A", mergeDetails: { commitSha: "c1", landedFiles: ["x"], landedFilesCaptureFallback: "attribution-failed" } })[0]).toMatchObject({ evidence: "unavailable", landedSha: "c1", paths: [{ repository: ".", path: "x", status: "modified" }] });
  });

  it("derives workspace repositories from core's snapshot union, not from shas alone", () => {
    // The engine's private workspace branch read only `workspaceLandedShas`, so a holder that landed files
    // without a per-repository sha fell through to repository "." — RUFU-1038's second divergence.
    expect(deliveryEvidenceFromTask({ id: "FN-A", mergeDetails: { workspaceLandedFiles: { "repo-b": ["src/a.ts"] } } })).toMatchObject([
      { repository: "repo-b", evidence: "workspace-landing", paths: [{ repository: "repo-b", path: "src/a.ts" }] },
    ]);
    expect(deliveryEvidenceFromTask({ id: "FN-A", mergeDetails: { workspaceLandedFiles: { "repo-b": [] } } })[0]).toMatchObject({ repository: "repo-b", noOp: true });
  });

  it("parses concrete and glob targets without any model call", () => {
    const model = vi.fn();
    expect(parsePlanFileTargets(plan("src/**/*.ts"))).toEqual(["src/**/*.ts"]);
    analyzeOverlapResume({ task: task(plan()), deliveries: [delivery()] });
    expect(model).not.toHaveBeenCalled();
  });
});
