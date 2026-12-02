/**
 * FNXC:CodeOrganization 2026-07-15-14:30:
 * Owned-landed commit classification helpers peeled from merger.ts.
 */
/*
FNXC:TaskIdGrammar 2026-12-02-00:01 (RUFU-1104):
The task-id grammar comes from core's `@fusion/core/task-id-token` LEAF export, never from the
`@fusion/core` barrel and never from `execution/branch-conflicts.js`. That is a measured constraint, not
a style preference: `execution/branch-attribution.ts:3-17` records that importing this same grammar
through the barrel turned the merge-gate file `merger-landed-files-capture.test.ts` red (14 failed /
8 passed) while the grammatically identical leaf value gave 22 passed, because the barrel drags core's
whole module initialisation into the graph of a module this merge lane already imports. This file is
imported by `merger.ts` — the same lane — so the leaf is mandatory here. `branch-conflicts.js` is equally
unusable as the source path: it pulls `merge/integration-branch` and `merge/merger-ref-update-advance`
along with it. The type-only barrel import below stays type-only (erased at build) for the same reason.
*/
import type { Task } from "@fusion/core";
import { TASK_ID_TOKEN_SOURCE } from "@fusion/core/task-id-token";
import { promisify } from "node:util";
import * as childProcess from "node:child_process";
import { parseDiffStat } from "./merger-file-scope.js";
import { resolveTaskWorkingBranch } from "../worktree/worktree-names.js";
import {
  COMMIT_BIRTH_CLOCK_SKEW_MS,
  COMMIT_EPOCH_FORMAT_FIELD,
  type CommitOwnershipRefusal,
  commitDeclaresForeignProject,
  commitPredatesTaskBirth,
  evaluateCommitOwnershipRefusal,
  taskBirthMs,
} from "./commit-trailer-evidence.js";

const execFileAsync: (file: string, args: string[], opts?: import("node:child_process").ExecFileOptions) => Promise<{ stdout: string; stderr: string }> = (file, args, opts) =>
  (promisify(childProcess.execFile) as (f: string, a: string[], o?: object) => Promise<{ stdout: string; stderr: string }>)(file, args, opts);

/** FNXC:MergeOwnership 2026-07-15-13:25: Task-id trailer key used to prove merge-commit ownership during recovery. */
export const FUSION_TASK_ID_TRAILER_KEY = "Fusion-Task-Id";

interface OwnedLandedCommit {
  sha: string;
  subject?: string;
  filesChanged?: number;
  insertions?: number;
  deletions?: number;
}

/**
 * What one hydration attempt concluded about a single candidate. `refusal` is set only when the
 * candidate CLAIMED this card and the shared leaf refused it, so "a candidate was examined and
 * refused" and "nothing was found" stay two different facts all the way to the classify seam.
 */
type OwnedLandedCandidateOutcome =
  | { commit: OwnedLandedCommit; refusal: null }
  | { commit: null; refusal: Exclude<CommitOwnershipRefusal, null> }
  | { commit: null; refusal: null };

/** What the whole bounded search produced: the delivery, plus every candidate it had to refuse. */
interface OwnedLandedSearchResult {
  commit: OwnedLandedCommit | null;
  /** Refusals across the stored-sha arm AND both greps, in encounter order. */
  refused: Array<Exclude<CommitOwnershipRefusal, null>>;
}

export type OwnedLandedClassification =
  | { kind: "owned-commit"; commit: OwnedLandedCommit }
  | { kind: "proven-no-op"; baseRef: string; ownDiffEmpty: true }
  | {
    kind: "no-changes-finalized";
    baseRef: string;
    details: {
      branchExists: boolean;
      aheadCount: number | null;
      baseReachableFromTarget: boolean;
    };
  }
  | {
    kind: "unproven";
    reason: "foreign-start-point" | "no-owned-commit-foreign-deltas" | "missing-evidence";
    details: Record<string, unknown>;
  };

function escapeRegexForOwnership(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Decide whether a git commit belongs to a given task. Line-anchored trailers
 * and subject-anchored conventional commits only — prose mentions never count.
 * Mirrors `commitOwnedByTask` in self-healing.ts (FN-5441/FN-5446 regression).
 *
 * FNXC:CommitOwnership 2026-11-19-15:48: the two identity refusals ride along, because this
 * function decides "is this commit the card's delivery?" — the exact question a commit stamped with
 * a not-yet-issued task id answered wrongly on 2026-09-28. Both skip when their fact is unknown.
 */
function commitOwnedByTask(
  taskId: string,
  subject: string,
  body: string,
  facts: { committerEpochMs?: number | null; taskCreatedAtMs?: number | null; projectNamespace?: string | null } = {},
): boolean {
  if (commitDeclaresForeignProject(body, facts.projectNamespace ?? null)) return false;
  if (commitPredatesTaskBirth(
    facts.committerEpochMs ?? null,
    facts.taskCreatedAtMs ?? null,
    COMMIT_BIRTH_CLOCK_SKEW_MS,
  )) {
    return false;
  }
  return commitClaimsTaskId(taskId, subject, body);
}

/*
FNXC:MergeOwnership 2026-11-28-04:19:
The attribution half of `commitOwnedByTask`, split out so the scan can name WHY a candidate was not
credited. Refusal-first ordering is untouched: `commitOwnedByTask` still asks the two identity
questions BEFORE this predicate runs, so an anachronistic or foreign-project commit can never fall
through to the loose subject-anchor clause and be credited as a delivery. This helper answers only the
narrower question, does this commit CLAIM the card at all, which is what separates a REFUSED candidate
(it claimed the card and its own identity evidence said no) from one that merely mentioned the id in
prose. Both shapes are the same two regexes the credit decision already used, spelled once here, which
is what keeps the label from drifting away from the verdict.
*/
function commitClaimsTaskId(taskId: string, subject: string, body: string): boolean {
  if (new RegExp(`(?:^|\\n)${escapeRegexForOwnership(FUSION_TASK_ID_TRAILER_KEY)}: ${escapeRegexForOwnership(taskId)}\\s*(?:\\n|$)`).test(body)) {
    return true;
  }
  const subjectAnchor = new RegExp(
    `^(?:[A-Za-z]+(?:\\([^)]*\\b${escapeRegexForOwnership(taskId)}\\b[^)]*\\))?:|${escapeRegexForOwnership(taskId)}:)`,
  );
  return subjectAnchor.test(subject);
}

/*
FNXC:MergeOwnership 2026-11-28-04:19:
The first hit of a delivery-proof grep is a CANDIDATE, never a verdict. `git log --grep=<id>` is a
loose match by design, and since RUFU-394 the hydration step that turns a hit into a delivery can
answer "refused" (`foreign-project`, `anachronistic`) instead of only yes/no. Reading only the first
hit therefore let ONE poisoned commit end a whole grep pass, so a card whose real delivery sat behind
it was classified as never landed, which pushes an executor to re-implement shipped work while the
branch, worktree and file-scope lease stay held. Every hit of a bounded pass is now tried in `git log`
order, and the first one that hydrates as owned short-circuits the rest, so the good path costs what
it always cost.

The scan is bounded by `OWNED_LANDED_CANDIDATE_HYDRATION_BOUND` below, which equals the ceiling each
grep already imposes (`--max-count=20`), counted over DISTINCT candidates across the stored-sha arm
and both greps. Raising either number must be measured first; nothing here may become an unbounded
history walk.
*/
const OWNED_LANDED_CANDIDATE_HYDRATION_BOUND = 20;

async function findOwnedLandedCommitForTask(
  rootDir: string,
  task: Task,
  projectNamespace?: string | null,
): Promise<OwnedLandedSearchResult> {
  const taskCreatedAtMs = taskBirthMs(task);
  const notOwned: OwnedLandedCandidateOutcome = { commit: null, refusal: null };
  const tryHydrate = async (sha: string): Promise<OwnedLandedCandidateOutcome> => {
    try {
      await execFileAsync("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { cwd: rootDir });
      /*
      FNXC:CommitOwnership 2026-11-19-15:48: `%ct` joins the read so the hydration step — the only
      place this file turns a grep hit into an owned landed commit — can answer the birth-order
      question instead of trusting the id match.
      */
      const { stdout } = await execFileAsync("git", ["log", "-1", `--format=%H%x1f%s%x1f%b%x1f${COMMIT_EPOCH_FORMAT_FIELD}`, sha], {
        cwd: rootDir,
        encoding: "utf-8",
      });
      const [resolvedSha, subject = "", body = "", epochRaw = ""] = stdout.trim().split("\x1f");
      const epochSeconds = Number(epochRaw.trim());
      const committerEpochMs = Number.isFinite(epochSeconds) && epochSeconds > 0 ? epochSeconds * 1_000 : null;
      if (!resolvedSha) return notOwned;
      /*
      FNXC:MergeOwnership 2026-11-28-04:19: the credit decision is unchanged. `commitOwnedByTask`
      still refuses first and remains the only thing allowed to call a commit owned; the read below
      runs solely on the not-credited path to LABEL it, and it derives the label from the SAME shared
      leaf (`evaluateCommitOwnershipRefusal` over the same `COMMIT_BIRTH_CLOCK_SKEW_MS`), so this file
      cannot grow a second refusal vocabulary that disagrees with the sibling proofs. A candidate that
      never claimed the id is plain not-owned, and an unknown namespace or unparseable clock SKIPS and
      is never reported as a refusal.
      */
      if (!commitOwnedByTask(task.id, subject, body, {
        committerEpochMs,
        taskCreatedAtMs,
        projectNamespace,
      })) {
        const refusal = commitClaimsTaskId(task.id, subject, body)
          ? evaluateCommitOwnershipRefusal(
            { taskId: task.id, taskCreatedAtMs, projectNamespace: projectNamespace ?? null },
            { body, committerEpochMs },
            COMMIT_BIRTH_CLOCK_SKEW_MS,
          )
          : null;
        return refusal ? { commit: null, refusal } : notOwned;
      }
      const owned: OwnedLandedCommit = { sha: resolvedSha, subject };
      try {
        const { stdout: statsOut } = await execFileAsync("git", ["show", "--shortstat", "--format=", resolvedSha], {
          cwd: rootDir,
          encoding: "utf-8",
        });
        Object.assign(owned, parseDiffStat(statsOut));
      } catch {
        // stats optional
      }
      return { commit: owned, refusal: null };
    } catch {
      // An unreadable candidate is absence of evidence, never a refusal of one.
      return notOwned;
    }
  };

  /*
  One named bound over DISTINCT candidates, shared by the stored-sha arm and both greps, so adding
  the second grep pass cannot double the worst-case cost of a delivery proof. The greps stay at
  `--max-count=20` and the dedupe set means a sha the stored-sha arm already answered for is never
  re-hydrated.
  */
  const tried = new Set<string>();
  const refused: Array<Exclude<CommitOwnershipRefusal, null>> = [];
  const tryCandidate = async (rawSha: string): Promise<OwnedLandedCommit | null> => {
    const sha = rawSha.trim();
    if (!sha || tried.has(sha)) return null;
    if (tried.size >= OWNED_LANDED_CANDIDATE_HYDRATION_BOUND) return null;
    tried.add(sha);
    const outcome = await tryHydrate(sha);
    if (outcome.refusal) refused.push(outcome.refusal);
    return outcome.commit;
  };
  /* Every exit of the search reports the candidates it refused, including the exits that found nothing. */
  const searched = (): OwnedLandedSearchResult => ({ commit: null, refused });

  if (task.mergeDetails?.commitSha) {
    const ownedStored = await tryCandidate(task.mergeDetails.commitSha);
    if (ownedStored) return { commit: ownedStored, refused };
  }

  const trailer = `${FUSION_TASK_ID_TRAILER_KEY}: ${task.id}`;
  const searches: string[][] = [
    ["log", "--format=%H%x1f%s", "--max-count=20", "--fixed-strings", `--grep=${trailer}`, "HEAD"],
    ["log", "--format=%H%x1f%s", "--max-count=20", "--fixed-strings", `--grep=${task.id}`, "HEAD"],
  ];

  for (const args of searches) {
    try {
      const { stdout } = await execFileAsync("git", args, { cwd: rootDir, encoding: "utf-8" });
      /*
      A plain newline split is the correct record boundary for the `%H%x1f%s` format, because a git
      subject cannot contain a newline; a record separator (`%x1e`, as `already-merged-detector.ts`
      and `executor/workspace-main-checkout-guard.ts` use) becomes mandatory the moment this format
      gains `%b`, which can hold arbitrary text. Every hit is a candidate, not just the first.
      */
      for (const line of stdout.split("\n")) {
        const [sha] = line.split("\x1f");
        if (!sha) continue;
        const owned = await tryCandidate(sha);
        if (owned) return { commit: owned, refused };
      }
    } catch {
      // An unreadable repository must never throw out of a delivery proof: swallow and keep searching.
      continue;
    }
  }

  return searched();
}

export function toTaskToken(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/*
FNXC:TaskIdGrammar 2026-12-02-00:01 (RUFU-1104):
The subject-scope reader used to be `/\((FN-[^)]+)\)/i`, a private `FN` grammar. On a board whose
`settings.taskPrefix` is not `FN` (RUFU, SANE, AIWO, ...) it extracted nothing from any subject, so in
`classifyOwnedLandedEvidence` the foreign-commit count was decided by the `Fusion-Task-Id:` trailer arm
alone and a foreign commit identifiable only by its subject was never counted — the card that carried
somebody else's work onto its branch merged without the integrity warning an `FN` board would have
raised. Composing core's one dictionary removes that silence on every prefix.

Two consequences are deliberate and pinned by tests rather than left implicit:
- NARROWING: a scope that is not a canonically minted id (`feat(FN-OTHER)`, `feat(FN-123abc)`) now names
  no card, because the shared token is the grammar id minting itself uses (`task-id-integrity.ts`) and is
  what `extractAttributedTaskId` and `branch-attribution.ts` already require. The classifier fixture that
  previously asserted that shape as foreign was restated with a canonical foreign id, and a new row pins
  the new verdict as the intent.
- OVER-MATCH: the token is case-insensitive, so an id-shaped scope naming another card (`feat(Other-123)`)
  counts as foreign. At this site the only consequence is `unproven` plus an integrity warning — never a
  deletion — which is the "widen observation, not deletion" ruling in docs/architecture.md.

Absence of a token means UNATTRIBUTED, never foreign: the OR below only ever counts a token that exists
and differs, so a `chore(ui): tidy` commit is nobody's card and stays uncounted (RUFU-669's own / foreign
/ unattributed three-way contract). No `g` flag: `String.prototype.match` against a global regex carries
mutable `lastIndex` across this loop's iterations.
*/
const SUBJECT_TASK_ID_SCOPE_RE = new RegExp(`\\((${TASK_ID_TOKEN_SOURCE})\\)`, "i");

export async function classifyOwnedLandedEvidence(
  rootDir: string,
  task: Task,
  opts: { mergeTargetBranch: string; projectNamespace?: string | null },
): Promise<OwnedLandedClassification> {
  const branch = resolveTaskWorkingBranch(task);
  const mergeTargetBranch = opts.mergeTargetBranch;

  const search = await findOwnedLandedCommitForTask(rootDir, task, opts.projectNamespace);
  const ownedCommit = search.commit;
  if (ownedCommit) {
    try {
      await execFileAsync("git", ["merge-base", "--is-ancestor", ownedCommit.sha, mergeTargetBranch], { cwd: rootDir });
      return { kind: "owned-commit", commit: ownedCommit };
    } catch {
      // fall through
    }
  }

  let aheadCount: number | null = null;
  try {
    const { stdout } = await execFileAsync("git", ["rev-list", "--count", `${mergeTargetBranch}..${branch}`], {
      cwd: rootDir,
      encoding: "utf-8",
    });
    aheadCount = Number.parseInt(stdout.trim(), 10);
    if (!Number.isFinite(aheadCount)) aheadCount = null;
  } catch {
    aheadCount = null;
  }

  let baseReachableFromTarget = false;
  if (task.baseCommitSha) {
    try {
      await execFileAsync("git", ["merge-base", "--is-ancestor", task.baseCommitSha, mergeTargetBranch], { cwd: rootDir });
      baseReachableFromTarget = true;
    } catch {
      baseReachableFromTarget = false;
    }
  }

  if (aheadCount === 0 && (baseReachableFromTarget || !task.baseCommitSha)) {
    return { kind: "proven-no-op", baseRef: mergeTargetBranch, ownDiffEmpty: true };
  }

  /*
   * FNXC:MergeOwnership 2026-07-15-13:25:
   * FN-5345/FN-5377 empty-own-diff detection preserves the no-op policy for
   * branches whose commits leave no net change against their integration base.
   */
  //
  // A branch with one or more own commits whose net tree change vs its own
  // merge-base with the integration branch is empty (e.g. a verification-only
  // task that produced a `git commit --allow-empty` handoff commit) is
  // logically equivalent to `proven-no-op` — there is nothing to land.
  //
  // We require the merge-base to be reachable from the integration target so
  // we never claim no-op for a branch rooted off some other ref. This pairs
  // with the FN-5345/FN-5377 pre-commit empty-commit refusal hook (which
  // prevents the bad state from being created going forward) and recovers
  // any tasks already wedged in this state.
  if (aheadCount !== null && aheadCount > 0) {
    try {
      const { stdout: mergeBaseOut } = await execFileAsync(
        "git",
        ["merge-base", mergeTargetBranch, branch],
        { cwd: rootDir, encoding: "utf-8" },
      );
      const mergeBase = mergeBaseOut.trim();
      if (mergeBase) {
        let ownDiffEmpty = false;
        try {
          await execFileAsync(
            "git",
            ["diff", "--quiet", `${mergeBase}..${branch}`],
            { cwd: rootDir },
          );
          ownDiffEmpty = true;
        } catch {
          // exit non-zero — net diff exists, NOT empty-own-diff
          ownDiffEmpty = false;
        }
        if (ownDiffEmpty) {
          let mergeBaseReachable = baseReachableFromTarget;
          if (!mergeBaseReachable) {
            try {
              await execFileAsync(
                "git",
                ["merge-base", "--is-ancestor", mergeBase, mergeTargetBranch],
                { cwd: rootDir },
              );
              mergeBaseReachable = true;
            } catch {
              mergeBaseReachable = false;
            }
          }
          if (mergeBaseReachable) {
            return { kind: "proven-no-op", baseRef: mergeTargetBranch, ownDiffEmpty: true };
          }
        }
      }
    } catch {
      // merge-base lookup failed — fall through to existing classifications
    }
  }

  let branchExists = false;
  try {
    await execFileAsync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: rootDir });
    branchExists = true;
  } catch {
    branchExists = false;
  }

  if (!ownedCommit && !branchExists && aheadCount === null && (baseReachableFromTarget || !task.baseCommitSha)) {
    return {
      kind: "no-changes-finalized",
      baseRef: mergeTargetBranch,
      details: {
        branchExists,
        aheadCount,
        baseReachableFromTarget,
      },
    };
  }

  if (task.baseCommitSha && !baseReachableFromTarget) {
    try {
      const { stdout } = await execFileAsync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/fusion"], {
        cwd: rootDir,
        encoding: "utf-8",
      });
      const refs = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
      for (const ref of refs) {
        if (ref === branch) continue;
        try {
          await execFileAsync("git", ["merge-base", "--is-ancestor", task.baseCommitSha, ref], { cwd: rootDir });
          return {
            kind: "unproven",
            reason: "foreign-start-point",
            details: { branch, mergeTargetBranch, baseCommitSha: task.baseCommitSha, foreignRef: ref, aheadCount },
          };
        } catch {
          // continue
        }
      }
    } catch {
      // continue to missing evidence
    }
  }

  if (aheadCount !== null && aheadCount > 0) {
    try {
      const { stdout } = await execFileAsync("git", ["log", "--format=%s%x1f%b", `${mergeTargetBranch}..${branch}`], {
        cwd: rootDir,
        encoding: "utf-8",
      });
      const currentToken = toTaskToken(task.id);
      const lines = stdout.split("\n").filter(Boolean);
      let foreignCount = 0;
      for (const line of lines) {
        const [subject = "", body = ""] = line.split("\x1f");
        const trailerMatch = body.match(/Fusion-Task-Id:\s*([^\n\r]+)/i);
        const trailerToken = trailerMatch ? toTaskToken(trailerMatch[1] || "") : "";
        const subjectTokenMatch = subject.match(SUBJECT_TASK_ID_SCOPE_RE);
        const subjectToken = subjectTokenMatch ? toTaskToken(subjectTokenMatch[1] || "") : "";
        if ((trailerToken && trailerToken !== currentToken) || (subjectToken && subjectToken !== currentToken)) {
          foreignCount += 1;
        }
      }
      if (foreignCount > 0) {
        return {
          kind: "unproven",
          reason: "no-owned-commit-foreign-deltas",
          details: { branch, mergeTargetBranch, aheadCount, foreignCommitCount: foreignCount },
        };
      }
    } catch {
      // continue
    }
  }

  return {
    kind: "unproven",
    reason: "missing-evidence",
    details: {
      branch,
      mergeTargetBranch,
      aheadCount,
      branchExists,
      baseCommitShaPresent: Boolean(task.baseCommitSha),
      baseReachableFromTarget,
      hasOwnedCommit: Boolean(ownedCommit),
      /*
      FNXC:MergeOwnership 2026-11-28-04:19: "I examined candidates and refused them" is a different
      fact from "the greps returned nothing", and only this pair of keys says which. They land in the
      `missing-evidence` arm alone and add no new `reason` value, because `merger.ts` interpolates
      `reason` into `finalize-unproven: <reason>` and `self-healing.ts` dedupes on it through
      `mergeDetails.integrityWarning.reason`; a new reason value would be a cross-card blast radius.
      These details also ride into run-audit `task:finalize-unproven-blocked` and the card's History
      detail JSON, so they carry a count and the closed enum values only: never a candidate sha,
      subject, body, or error text. A refusal is evidence about the search, never a blocker of its own.
      */
      refusedCandidateCount: search.refused.length,
      refusalReasons: [...new Set(search.refused)],
    },
  };
}


// ── Deterministic merge verification ──────────────────────────────────

/**
 * Run verification commands deterministically in the engine.
 * Executes testCommand first, then buildCommand (when both are configured).
 * Returns structured results so failures are logged with actionable detail.
 * Throws VerificationError on failure with command details.
 */
