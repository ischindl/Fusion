/*
FNXC:BranchContribution 2026-12-15-12:20 (RUFU-878):
ONE shared, read-only answer to "what would this branch actually change if it were merged into the
integration target", used by the landed-review reconcile fence and its automatic sweep. Before this
module the fence measured contribution with a symmetric two-dot endpoint diff (`git diff
main..branch`) plus a trailer scan over the stale `base..branch` range, which reads the whole
world's newer work as THIS branch's contribution whenever the target has advanced past a stale
squash-landed branch (measured on RUFU-450): older file versions are not unlanded work, they are
older versions. A merge simulation answers what genuinely remains to deliver.

What this module deliberately does NOT do:
- It never decides on commit counts, `git cherry`, or `patch-id`. A squash merge rewrites patch ids,
  so "everything is +" is a false alarm on squash-landed work (the operator's measured Dozado note).
  `rev-list --count` appears only as the cheapest first gate, combined with tree identity, never as
  a standalone verdict.
- It does not reuse `classifyEmptyLandEvidence`: that classifier's `net-zero` proof must stay
  NON-finalizing for FN-8141, and folding a finalizing verdict into it would widen that lane's
  authority by accident. This module is a separate verdict with a separate consumer set.
- It does not call `parseMergeTreeOutput` from pr-mergeability.ts: that parser returns a status and
  a conflicted-file count and DISCARDS the written tree OID, which is the exact value this verdict
  needs. The classifier reads the first stdout line of its own `merge-tree --write-tree` call.
- It does not touch the foreign-tip authority (`foreignTipRejection` and its base-ownership clause):
  that decision has three consumers (the misbound predicate, the reclaim path, the already-merged
  sweep) and RUFU-669/RUFU-396 territory. This module answers contribution only; the fence decides
  what a `none` verdict licenses.

Known limitation (honest by design): `merge-identical` holds only where the branch changed nothing
post-divergence that the target changed differently. A branch that diverged in content produces a
conflicting merge and stays `present` — a genuine refusal, not a gap to paper over by widening the
proof. `at-integration-tip` (zero commits over the target AND an identical tree) proves "this
branch contributes nothing to deliver"; it does not claim literal pointer equality of the two refs.

`unknown` is the verdict on ANY measurement loss (spawn failure, timeout, vanished ref, unmeasurable
exit code, implausible ref name) and callers must take their conservative path on it.
*/
import { isPlausibleRefName, type EmptyLandGitExec } from "./empty-land-evidence.js";

/** Which positive proof carried a `none` verdict. Callers route on this, not just on `none`. */
export type BranchContributionBasis =
  /** Zero commits over the target AND an identical tree: the branch is at the target. */
  | "at-integration-tip"
  /** A simulated merge of the branch into the target reproduces the target's own tree. */
  | "merge-identical";

/**
 * Three-valued contribution verdict:
 * - `none`: the branch would change nothing if merged (with `basis` naming which proof);
 * - `present`: the branch measurably contributes content (a differing merged tree or a conflict);
 * - `unknown`: the question could not be measured — callers take their conservative path.
 */
export type BranchContribution = "none" | "present" | "unknown";

export interface BranchContributionResult {
  contribution: BranchContribution;
  /** Present ONLY when `contribution === "none"`. */
  basis?: BranchContributionBasis;
  /** Commits on the branch that the target does not have (`rev-list --count`), when measurable. */
  aheadCount?: number;
  /** Conflicted-file count, set only on the `present` verdict carried by a conflicting merge. */
  conflictedFileCount?: number;
}

/** Resolve a ref to a commit OID through `rev-parse --verify --quiet <ref>^{commit}`; null on loss.
 *
 * The `^{commit}` suffix matters: a symbolic or tag-ish base must resolve to a COMMIT, because
 * `rev-parse --verify` alone succeeds on a ref that is not a commit and would measure the branch
 * against nothing. Never a fetch: the verdict describes the repository as it stands.
 */
async function verifyCommit(exec: EmptyLandGitExec, ref: string): Promise<string | null> {
  const result = await exec(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!result.ok) return null;
  const sha = result.stdout.split(/\r?\n/)[0]?.trim() ?? "";
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
}

/** Count the conflicted file entries of a `merge-tree --write-tree` conflict report.
 *
 * On exit 1 the stdout leads with the trivially-merged tree OID and then lists each conflicted
 * entry as `<mode> <object> <stage>\t<path>`. The count is diagnostic only; the verdict is `present`
 * regardless of whether the entries parse.
 */
function countConflictedFiles(stdout: string): number | undefined {
  const entries = stdout.split(/\r?\n/).filter((line) => /^[0-9]{6} [0-9a-f]+ [123]\t/.test(line));
  return entries.length > 0 ? entries.length : undefined;
}

/**
 * Classify what one branch would contribute to one integration target, read-only.
 *
 * Proof order is cheapest first, mirroring the shipped empty-land classifier: the zero-ahead
 * identity check runs before the merge simulation, and the merge simulation is the only probe that
 * answers the stale-branch shape. Every other exit code, spawn failure, timeout, vanished ref, or
 * implausible name yields `unknown` — a broken read never reads as "nothing to deliver".
 */
export async function classifyBranchContribution(input: {
  branch: string;
  baseBranch: string;
  exec: EmptyLandGitExec;
}): Promise<BranchContributionResult> {
  const { branch, baseBranch, exec } = input;
  if (!isPlausibleRefName(branch) || !isPlausibleRefName(baseBranch)) return { contribution: "unknown" };

  try {
    // Both refs must resolve to commits before either is used as an argument.
    const baseCommit = await verifyCommit(exec, baseBranch);
    if (!baseCommit) return { contribution: "unknown" };
    const branchCommit = await verifyCommit(exec, branch);
    if (!branchCommit) return { contribution: "unknown" };

    // (1) Cheapest positive proof: zero commits over the target AND an identical tree.
    const ahead = await exec(["rev-list", "--count", `${baseBranch}..${branch}`]);
    if (!ahead.ok) return { contribution: "unknown" };
    const parsedAhead = Number.parseInt(ahead.stdout.trim(), 10);
    if (!Number.isFinite(parsedAhead) || parsedAhead < 0) return { contribution: "unknown" };
    const aheadCount = parsedAhead;

    if (aheadCount === 0) {
      const same = await exec(["diff", "--quiet", baseBranch, branch]);
      // `diff --quiet` answers "identical" with exit 0 and "differs" with exit 1; any other exit
      // code is a measurement loss, not a verdict.
      if (same.exitCode === 0) {
        return { contribution: "none", basis: "at-integration-tip", aheadCount: 0 };
      }
      if (same.exitCode !== 1) return { contribution: "unknown" };
      // Zero commits over the target but a differing tree (the branch is behind): the merge
      // simulation below still answers it — a behind branch that adds nothing merges to the
      // target's own tree.
    }

    // (2) Merge simulation: does merging the branch into the target reproduce the target's tree?
    const merge = await exec(["merge-tree", "--write-tree", baseBranch, branch]);
    if (merge.exitCode === 0) {
      const mergedTree = merge.stdout.split(/\r?\n/)[0]?.trim() ?? "";
      if (!/^[0-9a-f]{7,64}$/i.test(mergedTree)) return { contribution: "unknown" };
      const baseTree = await exec(["rev-parse", `${baseBranch}^{tree}`]);
      if (!baseTree.ok) return { contribution: "unknown" };
      const baseTreeSha = baseTree.stdout.trim();
      if (mergedTree === baseTreeSha) {
        return { contribution: "none", basis: "merge-identical", ...(aheadCount !== undefined ? { aheadCount } : {}) };
      }
      return { contribution: "present", ...(aheadCount !== undefined ? { aheadCount } : {}) };
    }
    if (merge.exitCode === 1) {
      // A real conflict (the pr-mergeability exit-code contract: 0 clean, 1 conflict, anything
      // else no verdict). The branch genuinely owes a resolution: `present`.
      const conflictedFileCount = countConflictedFiles(merge.stdout);
      return {
        contribution: "present",
        ...(aheadCount !== undefined ? { aheadCount } : {}),
        ...(conflictedFileCount !== undefined ? { conflictedFileCount } : {}),
      };
    }
    return { contribution: "unknown" };
  } catch {
    // Spawn failure, timeout, or any exec-contract breach: the question could not be measured.
    return { contribution: "unknown" };
  }
}