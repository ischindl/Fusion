/*
FNXC:MergeLandedRefVerdict 2026-11-28-04:40 (RUFU-1112):
ONE verdict for the shape where a merge-lane git read names a task branch that finalization has
already deleted, and the ONE place that decision is written.

THE MEASURED DEFECT. RUFU-535 landed on `main` as `1276e7e9b8`, finalization deleted
`fusion/rufu-535`, and a second merge pass then asked git for that branch by name. `git rev-parse
--verify fusion/rufu-535` answered `fatal: Needed a single revision`, the raw `Command failed: ...`
message escaped `landOneRepo` (reproduced byte-for-byte in
`__tests__/merge-landed-ref-vanished.real-git.test.ts`), and `drainMergeQueue`'s generic non-conflict
arm wrote `status:"failed"` plus that message onto a row already sitting in its complete column. The
card read `done` AND `failed` for over two hours, and no sweep owns a complete-lane `failed` row, so
nothing could repair it.

WHY A VERDICT MODULE AND NOT AN ERROR-STRING TEST. The pump must decide from facts it measures — branch
presence, structural delivery proof, the card's own lane — because the same underlying condition
reaches it through several different messages (the recovery read, the episode-identity read, and a
rebuild's merge each word a missing ref differently). Matching prose is the defect's other half.

THE THREE FACTS, and what each may prove:
- branch presence comes from the tri-state `probeBranchPresence` (RUFU-476). `absent` is a proof;
  `unknown` is a holder that may never be read as absence.
- delivery comes from `classifyOwnedLandedEvidence`, the repo's existing structural-attribution
  authority (`Fusion-Task-Id:` trailer line or a `fix(<id>):`-shaped subject). No fourth parser is
  added here, and `rev-parse` is never the presence or ownership test (RUFU-394).
- the lane comes from the card's OWN workflow IR via `resolveTaskLifecycleColumns`. An unreadable
  lane vocabulary answers `unknown`, which keeps the refusal standing: a guard that cannot answer must
  not clear a failure it was asked about.

`landed-ref-vanished` therefore claims exactly one thing: this card's delivery is proven, it is already
resting in a complete-role column, and the ref the failed read named is proven gone. It never claims
the merge succeeded, and it never clears a card whose work is not on the integration branch.
*/
import type { Task } from "@fusion/core";
import { probeBranchPresence } from "./branch-presence-probe.js";
import { classifyOwnedLandedEvidence, type OwnedLandedClassification } from "./merger-owned-landed.js";

/** `Error.name` for the vanished-source-ref refusal. Exported so a test asserts the name, not prose. */
export const MERGE_SOURCE_BRANCH_VANISHED = "MergeSourceBranchVanishedError";

/**
 * Raised where a merge-lane read needed the task branch's tip and the tri-state probe proved the ref is
 * gone. Deliberately carries no git output: git's own sentence for a missing ref is what a
 * failure-verdict writer mistakes for a delivery failure, and RUFU-535's row is the evidence.
 */
export class MergeSourceBranchVanishedError extends Error {
  constructor(taskId: string, branch: string, integrationBranch: string) {
    super(
      `Task branch ${branch} no longer exists in the ${integrationBranch} repository, so this merge pass could not read the delivery from it. `
      + `Whether ${taskId} was delivered is decided by branch presence and structural attribution, never by a read of a deleted ref.`,
    );
    this.name = MERGE_SOURCE_BRANCH_VANISHED;
  }
}

/** What a task-branch tip read can answer. `unknown` is a holder of the old refusal, never absence. */
export type TaskBranchTipResolution =
  | { kind: "present"; sha: string }
  | { kind: "absent" }
  | { kind: "unknown"; error?: unknown };

/**
 * Read a task branch's tip WITHOUT letting the branch name reach a throwing command unguarded: presence
 * is asked first, so a deleted ref is an expected `absent` answer that skips the read entirely.
 *
 * `unknown` keeps today's behavior exactly — the read still runs, and if git refuses it, the original
 * error is handed back untouched rather than re-labelled as absence. `present` behaves as it does
 * today; a ref that vanishes between the probe and the read lands in `unknown`, which is why a failed
 * read after a `present` answer is never reported as `absent`.
 */
export async function resolveTaskBranchTip(
  repoRootDir: string,
  branch: string,
  deps: {
    probe?: (repoRootDir: string, branch: string) => Promise<"present" | "absent" | "unknown">;
    readTip?: (repoRootDir: string, branch: string) => Promise<string>;
  } = {},
): Promise<TaskBranchTipResolution> {
  const probe = deps.probe ?? probeBranchPresence;
  const presence = await probe(repoRootDir, branch);
  if (presence === "absent") return { kind: "absent" };
  const read = deps.readTip;
  if (!read) {
    // A caller that supplies no read seam cannot have its tip read attempted; that is an unanswered
    // question, not an absence, so the holder answer is the only honest one.
    return { kind: "unknown" };
  }
  try {
    return { kind: "present", sha: await read(repoRootDir, branch) };
  } catch (error) {
    return { kind: "unknown", error };
  }
}

/** The three answers the pump's writer and the census are both written against. */
export type LandedRefVanishedOutcome = "landed-ref-vanished" | "not-landed" | "unknown";

/** The measured facts behind a verdict. `unreadable` means the read itself could not be made. */
export interface LandedRefVanishedFacts {
  branchPresence: "present" | "absent" | "unknown";
  landedEvidence: OwnedLandedClassification["kind"] | "unreadable";
  completeColumnId: string | null;
  taskColumn: string | null;
}

/**
 * Which delivery classifications may clear a failure verdict. ONLY `owned-commit`, and that narrowness
 * is deliberate: AC1 asks for STRUCTURAL attribution (`Fusion-Task-Id:` trailer line or a
 * `fix(<id>):`-shaped subject) proven reachable from the integration branch, and it is the only kind
 * that measures a delivery.
 *
 * `no-changes-finalized` is deliberately EXCLUDED even though it is reachable in exactly this shape.
 * Its own details say why: `branchExists: false`, `aheadCount: null`, no base anchor — it is the
 * classification git returns when there is nothing to compare, not a proof that work arrived. Treating
 * it as delivered would forgive a card whose work is genuinely absent, which is the AC3 regression this
 * file must keep red. `proven-no-op` requires a measured `aheadCount === 0`, which a deleted branch
 * cannot produce, so it can never answer this question either.
 */
export const LANDED_REF_VANISHED_DELIVERED_EVIDENCE: readonly OwnedLandedClassification["kind"][] = [
  "owned-commit",
];

/**
 * The pure decision, shared verbatim by the merge pump's writer and `fn task stale-verdict-census`.
 * Ordered so that the narrowest possible class clears: any fact that cannot be read keeps the
 * existing failure write, because this guard exists to stop a false verdict and must never become a
 * way to hide a real one (AC3).
 */
export function evaluateLandedRefVanished(facts: LandedRefVanishedFacts): LandedRefVanishedOutcome {
  if (facts.completeColumnId === null) return "unknown";
  if (facts.taskColumn === null) return "unknown";
  if (facts.taskColumn !== facts.completeColumnId) return "not-landed";
  if (facts.branchPresence === "unknown") return "unknown";
  if (facts.branchPresence === "present") return "not-landed";
  if (facts.landedEvidence === "unreadable") return "unknown";
  return LANDED_REF_VANISHED_DELIVERED_EVIDENCE.includes(facts.landedEvidence) ? "landed-ref-vanished" : "not-landed";
}

export interface LandedRefVerdictRead {
  outcome: LandedRefVanishedOutcome;
  facts: LandedRefVanishedFacts;
}

/**
 * Measure the three facts and evaluate them. Every read is injectable so the census and a test can
 * re-ask the same question without a repository, and so a read that dies answers `unreadable` —
 * which the pure ladder turns into `unknown`, never into a clearing verdict.
 */
export async function readLandedRefVanishedVerdict(input: {
  task: Task | null | undefined;
  rootDir: string;
  integrationBranch: string;
  completeColumnId: string | null;
  projectNamespace?: string | null;
  deps?: {
    probe?: (repoRootDir: string, branch: string) => Promise<"present" | "absent" | "unknown">;
    classify?: typeof classifyOwnedLandedEvidence;
  };
}): Promise<LandedRefVerdictRead> {
  const branch = input.task?.branch?.trim();
  const taskColumn = input.task ? input.task.column : null;
  const unreadable = (branchPresence: "present" | "absent" | "unknown", landedEvidence: "unreadable"): LandedRefVerdictRead => ({
    outcome: evaluateLandedRefVanished({ branchPresence, landedEvidence, completeColumnId: input.completeColumnId, taskColumn }),
    facts: { branchPresence, landedEvidence, completeColumnId: input.completeColumnId, taskColumn },
  });

  // No branch named on the card means the vanished-ref question was never asked about this card.
  if (!branch) return unreadable("unknown", "unreadable");

  const probe = input.deps?.probe ?? probeBranchPresence;
  let branchPresence: "present" | "absent" | "unknown";
  try {
    branchPresence = await probe(input.rootDir, branch);
  } catch {
    branchPresence = "unknown";
  }

  const classify = input.deps?.classify ?? classifyOwnedLandedEvidence;
  let landedEvidence: LandedRefVanishedFacts["landedEvidence"];
  try {
    landedEvidence = (await classify(input.rootDir, input.task as Task, {
      mergeTargetBranch: input.integrationBranch,
      projectNamespace: input.projectNamespace ?? null,
    })).kind;
  } catch {
    landedEvidence = "unreadable";
  }

  const facts: LandedRefVanishedFacts = { branchPresence, landedEvidence, completeColumnId: input.completeColumnId, taskColumn };
  return { outcome: evaluateLandedRefVanished(facts), facts };
}
