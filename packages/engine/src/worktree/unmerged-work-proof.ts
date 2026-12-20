import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/*
FNXC:LifecycleContainment 2026-12-19-18:23 (RUFU-1131):
Tri-state proof that a task-owned branch holds no commits over its recorded base. This is the
authority a destructive teardown (git branch -D, force-discard, pointer wipe) must consult before
touching a checkout whose branch may still hold unlanded work: `has-work` and `unknown` both
withhold destruction, and only `proven-zero` may delete. The tri-state mirrors probeRepoBranch's
honesty — a probe that cannot answer is `unknown`, never an absence, because absence of evidence
is not evidence of absence and an unwind that destroys on `unknown` is exactly the RUFU-625 defect
class (a card losing the identity of a checkout whose branch held its commits).
*/
export type UnmergedWorkProof = "proven-zero" | "has-work" | "unknown";

/**
 * Read-only proof; no checkout or content mutation. `baseRef` is the recorded base (the task's
 * `baseCommitSha`, or the integration ref when the caller resolves one) — a base that does not
 * resolve to a commit proves nothing and answers `unknown`.
 */
export async function proveNoCommitsOverBase(input: {
  rootDir: string;
  /** Task-owned branch name (short form, e.g. `fusion/<id>`). */
  branch: string;
  /** Recorded base commit SHA or ref name. */
  baseRef: string;
}): Promise<UnmergedWorkProof> {
  const { rootDir, branch, baseRef } = input;
  const git = async (...args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync("git", args, {
      cwd: rootDir,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    });
    return stdout.trim();
  };

  try {
    // A base that does not resolve to a commit (missing ref, symbolic name, garbage) proves nothing.
    await git("rev-parse", "--verify", `${baseRef}^{commit}`);
  } catch {
    return "unknown";
  }

  try {
    // An absent branch holds nothing over the base — there is no branch left to destroy.
    await git("rev-parse", "--verify", `refs/heads/${branch}^{commit}`);
  } catch {
    return "proven-zero";
  }

  try {
    const count = await git("rev-list", "--count", `${baseRef}..refs/heads/${branch}`);
    const commitsOverBase = Number(count);
    if (!Number.isFinite(commitsOverBase)) return "unknown";
    return commitsOverBase === 0 ? "proven-zero" : "has-work";
  } catch {
    return "unknown";
  }
}

/*
FNXC:LifecycleContainment 2026-12-19-18:23 (RUFU-1131):
Pointer-wipe companion to the proof: decides whether an execution-unwind teardown must KEEP the
task's branch pointer. The branch survives when it holds commits over the recorded base, when the
proof cannot answer, and when no base is recorded at all — `unknown` is a holder, never an absence.
A row with no branch recorded has nothing to preserve. Callers null `branch` only when this answers
false; the worktree pointer follows the separate removal-released proof (RUFU-278).
*/
export async function branchIdentityMustSurviveUnwind(input: {
  rootDir: string;
  branch: string | null | undefined;
  baseCommitSha: string | null | undefined;
}): Promise<boolean> {
  const { rootDir, branch, baseCommitSha } = input;
  if (!branch) return false;
  if (!baseCommitSha) return true;
  return (await proveNoCommitsOverBase({ rootDir, branch, baseRef: baseCommitSha })) !== "proven-zero";
}
