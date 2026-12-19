/**
 * FNXC:CodeOrganization 2026-07-15-16:00:
 * Branch-ahead-of-base probe peeled from self-healing.ts.
 */
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import type { Task } from "@fusion/core";
import { resolveTaskWorkingBranch } from "../worktree/worktree-names.js";
import { resolveIntegrationBranch } from "../merge/integration-branch.js";
import { createLogger } from "../logger.js";

const log = createLogger("self-healing");
const execFileAsync = promisify(execFile);

/*
FNXC:LocalBaseIdentity 2026-12-19-10:09 (RUFU-1297, extends the RUFU-425 read-side rule):
A recorded base can name a remote-tracking ref (`origin/main`, `refs/remotes/origin/main`). This
probe counts `base..branch` — the commits the branch carries OVER the base. A stale remote-tracking
base is a strict ancestor of the local trunk, so the count INFLATES: a branch with zero own commits
reads positive, and the review-entry delivery proof (RUFU-516) then allows the wip->review crossing
with reason `own-commits` — the exact false allow that gate exists to refuse. The base is therefore
always local: a bare short name is probed verbatim (a bare name cannot spell a remote-tracking ref,
because every remote-tracking ref carries a slash, and git dwim-resolves refs/heads/ first), while a
remote-spelled or multi-segment name is DERIVED to `refs/heads/` candidates and never probed
verbatim. When no local base resolves the probe answers `null` — honest absence; the delivery proof
degrades open on `proof-unavailable`, its documented contract. The zero direction needs no guard:
`base..branch` = 0 means branch ⊆ base, i.e. every commit is contained in the base ref, so a zero
can never strand un-preserved work. A recorded commit SHA stays acceptable (SHA-anchored, it cannot
drift the way a ref name can).
*/

/**
 * Derive local `refs/heads/` candidates from a recorded base spelling, mirroring the exactness
 * discipline of `namesIntegrationBranch`: a real dependency branch such as `feature/main` is tried
 * in its FULL form before any segment-stripped form, so it is never silently read as `main`.
 * A hex-shaped value is also accepted as a recorded SHA anchor.
 */
export function localBaseRefCandidates(raw: string): string[] {
  const value = raw.trim();
  if (!value) return [];
  const candidates: string[] = [];
  if (value.startsWith("refs/heads/")) {
    candidates.push(value);
  } else if (value.startsWith("refs/remotes/")) {
    // refs/remotes/<remote>/<branch> -> derive refs/heads/<branch>
    const rest = value.slice("refs/remotes/".length);
    const slash = rest.indexOf("/");
    if (slash > 0 && slash < rest.length - 1) candidates.push(`refs/heads/${rest.slice(slash + 1)}`);
  } else {
    // Bare multi-segment value: full form first, then the <remote>/<branch> stripped form.
    candidates.push(`refs/heads/${value}`);
    const slash = value.indexOf("/");
    if (slash > 0 && slash < value.length - 1) candidates.push(`refs/heads/${value.slice(slash + 1)}`);
  }
  if (/^[0-9a-f]{7,40}$/i.test(value)) candidates.push(value);
  return candidates;
}

/**
 * Resolve a recorded base spelling to the LOCAL ref the ahead-count may measure against.
 *
 * Bare short names and explicit `refs/heads/` spellings are probed verbatim: a bare name cannot
 * spell a remote-tracking ref (those always carry a slash) and git's dwim order resolves
 * `refs/heads/` before any `refs/remotes/` shape, so a verbatim answer is local by construction.
 * This also keeps the probed command byte-identical for the common `main` spelling. Every other
 * spelling is derived to `refs/heads/` candidates and never probed verbatim — `origin/main`
 * verbatim would resolve `refs/remotes/origin/main`. Returns `null` when no local base resolves.
 */
export async function resolveLocalBaseRef(rootDir: string, raw: string): Promise<string | null> {
  const value = raw.trim();
  if (!value) return null;

  if (!value.includes("/") || value.startsWith("refs/heads/")) {
    try {
      await execFileAsync("git", ["rev-parse", "--verify", value], {
        cwd: rootDir,
        timeout: 30_000,
      });
      return value;
    } catch {
      return null;
    }
  }

  for (const candidate of localBaseRefCandidates(value)) {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
        { cwd: rootDir, timeout: 30_000 },
      );
      if (stdout.trim()) return candidate;
    } catch {
      // The candidate does not resolve locally; try the next derived form.
    }
  }
  return null;
}

export async function isBranchAheadOfBase(
  task: Task,
  rootDir: string,
  preferredBaseRef?: string,
): Promise<{ aheadCount: number; baseRef: string } | null> {
  const branchName = resolveTaskWorkingBranch(task);

  try {
    await execFileAsync("git", ["rev-parse", "--verify", branchName], {
      cwd: rootDir,
      timeout: 30_000,
    });
  } catch {
    return null;
  }

  const requestedBaseRef = preferredBaseRef || task.mergeDetails?.mergeTargetBranch || await resolveIntegrationBranch(rootDir, undefined);
  const resolvedBaseRef = await resolveLocalBaseRef(rootDir, requestedBaseRef);
  if (!resolvedBaseRef) return null;

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-list", "--count", `${resolvedBaseRef}..${branchName}`],
      { cwd: rootDir, timeout: 30_000 },
    );
    const aheadCount = Number.parseInt(stdout.trim(), 10);
    if (!Number.isFinite(aheadCount)) {
      return null;
    }
    return { aheadCount, baseRef: resolvedBaseRef };
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log.warn(
      `Failed to compare ${branchName} against ${resolvedBaseRef} for ${task.id}: ${errorMessage}`,
    );
    return null;
  }
}
