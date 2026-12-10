/*
FNXC:Workspace 2026-06-22-14:10 (Phase D review G — dissolve self-healing ↔ merger-ai cycle):
`isRepoLanded` is a PURE per-repo git predicate. It used to live in merger-ai.ts, but Phase D
self-healing imports it (`self-healing.ts` → `merger-ai.ts`) while `merger-ai.ts` already imports
`MIN_TEMP_WORKTREE_REAP_AGE_MS` from `self-healing.ts` — a real import cycle. Moving the predicate
(plus the two tiny read-only git helpers it needs) into this dependency-free module breaks the
cycle: BOTH merger-ai.ts and self-healing.ts import from here, and neither imports the other for
this predicate. The module pulls in NOTHING beyond node:child_process, so it is a clean extraction.
The public `isRepoLanded` export from index.ts is preserved by re-exporting from this module.
*/
import { execFile } from "node:child_process";
import { promisify } from "node:util";
/*
FNXC:CommitOwnership 2026-11-19-15:48:
This module stays dependency-free at RUNTIME: `commit-trailer-evidence.ts` has no runtime imports
of its own (its only import is an erased `import type`), so sharing the trailer grammar with it
adds no package dependency and no cycle. The alternative — re-typing the `Fusion-Project-Id` regex
here — is how a delivery proof drifts from the surface that writes the trailer.
*/
import {
  COMMIT_BIRTH_CLOCK_SKEW_MS,
  commitDeclaresForeignProject,
  commitPredatesTaskBirth,
} from "./commit-trailer-evidence.js";

const execFileAsync = promisify(execFile);

/** Canonical Fusion task-id trailer key stamped on every land squash commit. */
export const FUSION_TASK_ID_TRAILER_KEY = "Fusion-Task-Id";
export const TRAILER_SCAN_CLOCK_SKEW_MS = 24 * 60 * 60 * 1_000;
export const UNBOUNDED_TRAILER_SCAN_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;
export const UNBOUNDED_TRAILER_SCAN_MAX_COMMITS = 1_000;

async function git(args: string[], cwd: string, opts: { timeout?: number } = {}): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: opts.timeout ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

/** Run git, returning true on exit 0 and false on any failure (read-only probes). */
async function gitOk(args: string[], cwd: string): Promise<boolean> {
  try {
    await git(args, cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * FNXC:Workspace 2026-06-22-04:10 (Phase C review A1):
 * Capture git stdout, returning undefined (never throwing) on failure — for read-only
 * probes (merge-base, log --grep) where a non-zero exit is an expected "not found".
 */
async function gitCapture(args: string[], cwd: string): Promise<string | undefined> {
  try {
    return await git(args, cwd);
  } catch {
    return undefined;
  }
}

/**
 * FNXC:Workspace 2026-06-22-00:30 (Phase C U2, KTD3):
 * Landed predicate: a sub-repo is landed iff a `landedSha` is recorded AND that sha is
 * an ancestor of (or equals) the repo's CURRENT integration tip. The ancestor check
 * (not just sha presence) survives a later un-related advance of the integration ref:
 * the landed commit is still reachable, so the repo stays "landed". A `landedSha` that
 * is NOT reachable from the tip (e.g. the ref was reset/rebuilt) reads as NOT landed and
 * the repo re-lands.
 *
 * FNXC:Workspace 2026-06-22-04:10 (Phase C review A1 — task-trailer ancestor fallback):
 * The double-land window: a land advances the integration ref via `advanceIntegrationBranchRef`'s
 * CAS, then `persistRepoLandedSha` records `landedSha`. If that DB write fails AFTER the ref
 * advanced, the repo is ACTUALLY landed but has NO recorded `landedSha`, so the landedSha check
 * above reports NOT-landed → a retry re-runs `landOneRepo`, the CAS rebuilds, and a SECOND squash
 * lands (not idempotent). To close the window we ALSO treat the repo as landed when the live
 * integration ref carries a commit with THIS task's `Fusion-Task-Id` trailer.
 *
 * Why a trailer scan and NOT a branch-tip ancestor check: the land is a `git merge --squash`,
 * whose squash commit's parent is the integration tip, NOT the task branch — so `merge-base
 * --is-ancestor <branch> <integration>` is FALSE even right after a successful land. The
 * `Fusion-Task-Id` trailer (always stamped onto the squash by `taskTrailers` + the
 * ensureTaskMetadata safety net) is the only reliable "this task's work is already on the ref"
 * signal that does not depend on the landedSha row, so it is what survives a lost persist. We
 * normally bound the scan to commits the integration tip has gained since the branch's merge-base
 * (the land base). When the branch or merge-base is gone, that graph bound degrades; the fallback
 * is instead bounded by task creation time (or a conservative recent window for legacy callers).
 *
 * Exported (A6) so Phase D self-healing reuses THIS canonical predicate instead of
 * reimplementing the ancestor/trailer check.
 */
/**
 * FNXC:Workspace 2026-07-07-10:20 (Phase C A1 recovery precision — Greptile P1):
 * Returns the EXACT proven landed commit (not just a boolean). Callers that need to record
 * `landedSha` after a lost persist must use this, because the integration tip may have advanced
 * past the actual landing commit (another sub-repo landing in between). The A1 trailer scan
 * captures the commit carrying this task's trailer in the bounded range; `git log` is
 * reverse-chronological so the first `%H` is the task's own landing commit, not a later unrelated tip.
 */
export async function findProvenLandedCommit(
  repoRootDir: string,
  integrationBranch: string,
  landedSha: string | undefined,
  taskId?: string,
  branch?: string,
  revertBoundarySha?: string,
  taskCreatedAt?: string | number,
  /*
  FNXC:CommitOwnership 2026-11-19-15:48: this board's namespace. A recorded `landedSha` and a
  trailer-scan candidate are both CREDENTIALS that a mis-attribution can mint, so each is now
  re-read against the commit's own declared identity before it is credited. Unknown (undefined or
  null) skips the project check; a commit that declares a DIFFERENT project, or that was committed
  before this card existed, is refused as proof and the scan falls through.
  */
  projectNamespace?: string | null,
  /*
  FNXC:WorkspacePartialLandProof 2026-12-09-18:41 (RUFU-677 Step 1):
  The entry's recorded acquisition base commit. Arm C (containment) needs it to prove the branch
  carried its OWN work over the base before its tip was credited as landed. Absent (undefined) or
  unresolvable leaves arm C inert — fail-closed, so legacy callers and entries without a recorded
  base never gain a new proof path.
  */
  baseCommitSha?: string,
): Promise<string | undefined> {
  const intRef = `refs/heads/${integrationBranch}`;
  if (!(await gitOk(["rev-parse", "--verify", intRef], repoRootDir))) {
    return undefined;
  }
  const taskCreatedAtMs =
    taskCreatedAt === undefined ? null : Number(new Date(taskCreatedAt).getTime()) || null;
  /** Read a candidate's own identity and answer whether it REFUSES to be this task's proof. */
  const refusesAsProof = async (sha: string, knownBody?: string): Promise<boolean> => {
    const body = knownBody ?? (await gitCapture(["show", "-s", "--format=%B", sha], repoRootDir));
    if (body === undefined) return false; // Unreadable identity: skip the check, never invent a verdict.
    if (commitDeclaresForeignProject(body, projectNamespace ?? null)) return true;
    if (taskCreatedAtMs === null) return false;
    const epochRaw = await gitCapture(["show", "-s", "--format=%ct", sha], repoRootDir);
    const epochMs = epochRaw === undefined ? null : Number(epochRaw) * 1_000;
    return commitPredatesTaskBirth(
      epochMs !== null && Number.isFinite(epochMs) ? epochMs : null,
      taskCreatedAtMs,
      // The verdict bound (could this commit be this card's work at all), not the scan window: the
      // 24 h figure below bounds how far back the degraded trailer scan may look.
      COMMIT_BIRTH_CLOCK_SKEW_MS,
    );
  };
  /*
  FNXC:Workspace 2026-08-15-06:45:
  A revert commit carries this task's Fusion-Task-Id trailer, so clearing landedSha alone would
  still make the trailer fallback skip re-done work. Reject any proof at or behind the durable
  revert boundary; an unknown boundary deliberately preserves legacy idempotency behavior.
  */
  const isAtOrBehindRevertBoundary = async (sha: string): Promise<boolean> => {
    if (!revertBoundarySha) return false;
    return gitOk(["merge-base", "--is-ancestor", sha, revertBoundarySha], repoRootDir);
  };
  // Primary: recorded landedSha is an ancestor of (or equals) the integration tip — that SHA
  // IS the exact landing commit unless a completed revert invalidated it.
  if (
    landedSha &&
    (await gitOk(["merge-base", "--is-ancestor", landedSha, intRef], repoRootDir)) &&
    !(await isAtOrBehindRevertBoundary(landedSha)) &&
    !(await refusesAsProof(landedSha))
  ) {
    return landedSha;
  }
  // A1 fallback: the commit carrying this task's Fusion-Task-Id trailer in the bounded range
  // is the exact proven landing commit. Bound the scan to commits gained since the branch's
  // land base so a stale historical trailer of the same id cannot false-positive.
  if (taskId) {
    const branchRef = branch ? `refs/heads/${branch}` : undefined;
    let range = intRef;
    let degradedRange = true;
    if (branchRef && (await gitOk(["rev-parse", "--verify", branchRef], repoRootDir))) {
      const base = await gitCapture(["merge-base", branchRef, intRef], repoRootDir);
      if (base) {
        range = `${base.trim()}..${intRef}`;
        degradedRange = false;
      }
    }
    /*
    FNXC:Workspace 2026-08-15-07:05:
    A missing branch loses the merge-base boundary, so scanning all integration history could
    treat a recycled task id as landed and silently drop current work. Prefer a false-negative
    (idempotent re-land or honest recovery classification) by requiring recent trailer evidence.
    */
    const parsedCreatedAt = taskCreatedAt === undefined ? Number.NaN : new Date(taskCreatedAt).getTime();
    const minCommitTimeMs = Number.isFinite(parsedCreatedAt)
      ? parsedCreatedAt - TRAILER_SCAN_CLOCK_SKEW_MS
      : Date.now() - UNBOUNDED_TRAILER_SCAN_WINDOW_MS;
    const trailer = `${FUSION_TASK_ID_TRAILER_KEY}: ${taskId}`;
    /*
    FNXC:Workspace 2026-07-07-10:50 (Phase C A1 precision — Greptile P1, trailer-line verification):
    `git log --grep=<trailer> --fixed-strings` is a substring search over the WHOLE commit message,
    so a later changelog/diagnostic commit that merely mentions the trailer text in its body would
    be selected over the actual squash commit. Use --grep only as a prefilter, then require an actual
    trailer LINE (a line whose trimmed text is exactly the trailer) via `git show -s --format=%B`.
    Candidates are reverse-chronological, so the first one with an exact trailer line is the task's
    own landing commit.
    */
    const candidates = await gitCapture(
      [
        "log", "--format=%H", `--grep=${trailer}`, "--fixed-strings",
        ...(degradedRange ? [`--since=${new Date(minCommitTimeMs).toISOString()}`, `--max-count=${UNBOUNDED_TRAILER_SCAN_MAX_COMMITS}`] : []),
        range,
      ],
      repoRootDir,
    );
    if (candidates) {
      for (const sha of candidates.trim().split("\n")) {
        if (!sha) continue;
        const commitTime = await gitCapture(["show", "-s", "--format=%ct", sha], repoRootDir);
        const commitTimeMs = commitTime === undefined ? Number.NaN : Number(commitTime) * 1_000;
        const body = await gitCapture(["show", "-s", "--format=%B", sha], repoRootDir);
        if (
          (!degradedRange || (Number.isFinite(commitTimeMs) && commitTimeMs >= minCommitTimeMs)) &&
          body &&
          body.split("\n").some((line) => line.trim() === trailer) &&
          !(await isAtOrBehindRevertBoundary(sha)) &&
          !(await refusesAsProof(sha, body))
        ) {
          return sha;
        }
      }
    }
  }
  /*
  FNXC:WorkspacePartialLandProof 2026-12-09-18:41 (RUFU-677 Step 1, arm C — guarded containment):
  A squash-merge workspace can land by FAST-FORWARD: the member integration branch ends up
  containing the task branch tip itself, with no separate squash commit, no `landedSha` persist, and
  no trailer inside the `merge-base..integration` window (the window self-defeats there — when the
  branch is contained the scan range starts at the branch tip and the delivered commit sits at the
  excluded boundary). Measured on Saneca: `git rev-list --count HEAD..fusion/<id>` was 0 in all
  three members while the partial-land sweep re-enqueued the card every 11-23 minutes on a premise
  it never stated.

  Containment counts as landing proof ONLY on all four proofs, using the SAME two git invocations
  `createTipAncestryProbe` measures (`workspace-commit-free-delivery.ts`) so the two owners of the
  ancestry expression cannot disagree:
    1. the branch ref resolves;
    2. its tip is an ancestor of the integration ref;
    3. the recorded `baseCommitSha` is an ancestor of the tip AND the branch carries >= 1 commit
       over that base — this refuses the net-zero/ahead-but-empty class (a branch still at base,
       or one whose tip only equals base) instead of laundering it into a delivery;
    4. the tip is not at/behind the durable revert boundary.
  Arm order stays A0, A1, C: an exact recorded proof still wins. The returned sha is the branch tip.
  */
  if (baseCommitSha && branch) {
    const branchRef = `refs/heads/${branch}`;
    const tip = await gitCapture(["rev-parse", "--verify", branchRef], repoRootDir);
    if (
      tip &&
      (await gitOk(["merge-base", "--is-ancestor", tip, intRef], repoRootDir)) &&
      (await gitOk(["merge-base", "--is-ancestor", baseCommitSha, tip], repoRootDir)) &&
      !(await isAtOrBehindRevertBoundary(tip))
    ) {
      const countRaw = await gitCapture(["rev-list", "--count", `${baseCommitSha}..${tip}`], repoRootDir);
      const ownCommitCount = countRaw === undefined ? 0 : Number(countRaw) || 0;
      if (ownCommitCount >= 1) return tip;
    }
  }
  return undefined;
}

export async function isRepoLanded(
  repoRootDir: string,
  integrationBranch: string,
  landedSha: string | undefined,
  taskId?: string,
  branch?: string,
  revertBoundarySha?: string,
  taskCreatedAt?: string | number,
  projectNamespace?: string | null,
  /*
  FNXC:WorkspacePartialLandProof 2026-12-09-18:41 (RUFU-677 Step 1): arm C's recorded acquisition
  base. Absent keeps the predicate's pre-RUFU-677 behavior byte-identical (fail-closed).
  */
  baseCommitSha?: string,
): Promise<boolean> {
  return Boolean(
    await findProvenLandedCommit(
      repoRootDir,
      integrationBranch,
      landedSha,
      taskId,
      branch,
      revertBoundarySha,
      taskCreatedAt,
      projectNamespace,
      baseCommitSha,
    ),
  );
}
