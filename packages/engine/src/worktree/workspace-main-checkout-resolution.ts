/*
 * FNXC:WorkspaceFinalization 2026-12-04-04:05 (RUFU-653):
 * Where a workspace member's MAIN checkout actually lives.
 *
 * Every workspace surface that measures a member repository has assumed the answer is
 * `<workspaceRoot>/<member>` — the guard's `path.resolve(deps.rootDir, repo)`, the reconcile arm's
 * same join, the base-resolution path. That assumption is what made landing look like an edit: a card
 * whose work is fully contained in both its acquired `fusion/<id>` branch and the member's main
 * checkout is only provable if the checkout you measure is the checkout the repository registered.
 * RUFU-390 measured the counter-case in production: the configured member directory can resolve to the
 * workspace ROOT repository (git walks up from `<root>/<member>`), and acquisition then legitimately
 * REPOINTS the member at the registered worktree already holding `fusion/<id>` rather than creating a
 * second worktree of the same repository and branch (`worktree:workspace-root-member-reused`). After
 * that repointing the join is not where the member's work lives at all.
 *
 * So the checkout is resolved, never assumed, and the resolution is reported:
 * - `workspace-root-join` — the configured path is its own repository (the ordinary case), or
 *   registration could not be consulted and the join is used UNPROVED. The latter sets
 *   `inventoryUnreadable` and the caller warns; it is never read as "this member has no main
 *   checkout", which would silently skip the inspection and hide a real bypass.
 * - `git-registration` — the member resolved to an enclosing repository, and the entry returned here
 *   is that repository's main checkout as git itself registers it.
 *
 * Two rules keep this from becoming a second geometry oracle:
 * 1. Repository identity is PROVEN, not inferred from a path prefix. `--git-common-dir` derived from
 *    the card's own acquired worktree is compared against each registered candidate, so a candidate
 *    from a different repository cannot be selected by a name match.
 * 2. The candidate set comes from the EXISTING inventory (`describeRegisteredWorktrees`), and a
 *    candidate is identified as the main checkout by the ownership read git is authoritative about —
 *    its `--git-dir` IS its `--git-common-dir`. `rev-parse HEAD` is never the ownership test
 *    (RUFU-425: at a leg that was never materialised that read answers for the enclosing checkout),
 *    and no second `git worktree list --porcelain` parse is added here.
 *
 * Every probe fails closed: an unreadable answer returns the join with the flag set rather than
 * inventing a checkout or returning nothing.
 */
import { exec } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Settings } from "@fusion/core";
import { describeRegisteredWorktrees } from "./worktree-pool.js";
import { resolveWorkspaceRootMembership } from "./workspace-root-member.js";
import { resolveWorktreesDir } from "./worktree-paths.js";

const execAsync = promisify(exec);
const probeOptions = { encoding: "utf-8" as const, timeout: 10_000, maxBuffer: 1024 * 1024 };
/** Bound on registered candidates probed per member; a repository with more is not going to hide its main worktree past this. */
const MAX_REGISTRATION_CANDIDATES = 16;

export type MainCheckoutResolutionSource = "workspace-root-join" | "git-registration";

export type WorkspaceMainCheckoutResolution = {
  /** Absolute path that should be measured as this member's main checkout. */
  checkout: string;
  /** How that path was arrived at. Recorded on the audit row and the durable episode. */
  source: MainCheckoutResolutionSource;
  /** The resolved checkout is the workspace root repository itself (RUFU-357's disclosure shape). */
  measuredAsRootRepository?: boolean;
  /** Registration could not be read, so `checkout` is the unproven configured join. */
  inventoryUnreadable?: boolean;
};

/** Canonical path, falling back to the raw value when the filesystem cannot resolve it. */
async function canonical(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return target;
  }
}

/** Run one git plumbing read, returning null when git could not answer (never an empty-string answer). */
async function gitText(cwd: string, command: string): Promise<string | null> {
  try {
    const { stdout } = await execAsync(command, { ...probeOptions, cwd });
    const text = stdout.trim();
    return text.length ? text : null;
  } catch {
    return null;
  }
}

/** Absolute `--git-common-dir` for a checkout, or null when the directory answers for no repository. */
async function gitCommonDir(cwd: string): Promise<string | null> {
  const common = await gitText(cwd, "git rev-parse --git-common-dir");
  return common ? await canonical(path.resolve(cwd, common)) : null;
}

/**
 * True when `candidate` is the MAIN working tree of the repository whose common dir is `commonDir`:
 * a linked worktree's `--git-dir` is `<common>/worktrees/<name>`, the main checkout's IS `<common>`.
 */
async function isMainWorktree(candidate: string, commonDir: string): Promise<boolean> {
  const candidateCommon = await gitCommonDir(candidate);
  if (!candidateCommon || candidateCommon !== commonDir) return false;
  const gitDir = await gitText(candidate, "git rev-parse --git-dir");
  if (!gitDir) return false;
  return (await canonical(path.resolve(candidate, gitDir))) === commonDir;
}

/**
 * Resolve the main checkout for one configured workspace member.
 *
 * @param input.rootDir  the workspace root (the directory that is NOT a repository in a workspace lane)
 * @param input.repo     normalized member-relative path
 * @param input.entry    the card's acquired worktree record for this member, when it has one
 * @param input.excludedPaths every path the card itself recorded as an acquired worktree, so the
 *        resolver never hands the guard back the card's own worktree to inspect as a main checkout
 */
export async function resolveWorkspaceMainCheckout(input: {
  rootDir: string;
  repo: string;
  entry?: { worktreePath: string } | null;
  settings: Settings;
  excludedPaths?: readonly string[];
}): Promise<WorkspaceMainCheckoutResolution> {
  const configured = path.resolve(input.rootDir, input.repo);
  const excluded = new Set((input.excludedPaths ?? []).map((candidate) => path.resolve(candidate)));

  // The ordinary case stays exactly the ordinary case: a member that is its own repository is
  // measured where it was configured, with no extra probes.
  if (existsSync(configured)) {
    const membership = await resolveWorkspaceRootMembership(configured, input.rootDir);
    if (membership.kind === "own-repository") return { checkout: configured, source: "workspace-root-join" };
    // `unknown` means git could not answer. Rewriting a member path on that answer is what
    // `resolveWorkspaceRootMembership` itself refuses to do, so the join is kept and the guard's own
    // top-level gate decides whether the path is inspectable at all.
    if (membership.kind !== "workspace-root-repository") return { checkout: configured, source: "workspace-root-join" };
  }

  // The member resolves to an enclosing repository (RUFU-390's reuse shape). Ask git which of its
  // registered worktrees is that repository's main checkout.
  const probeRoot = input.entry?.worktreePath && existsSync(input.entry.worktreePath)
    ? input.entry.worktreePath
    : configured;
  const commonDir = await gitCommonDir(probeRoot);
  if (!commonDir) return { checkout: configured, source: "workspace-root-join", inventoryUnreadable: true };

  const inventory = await describeRegisteredWorktrees(probeRoot);
  // A successful `git worktree list --porcelain` always lists at least the current worktree, so an
  // empty raw output is a failed read, not an empty repository. Failed read != no main checkout.
  if (!inventory.rawOutput.trim()) return { checkout: configured, source: "workspace-root-join", inventoryUnreadable: true };

  const worktreesDir = await canonical(resolveWorktreesDir(configured, input.settings, {
    workspaceRootDir: input.rootDir,
    repoRelPath: input.repo,
  }));

  for (const candidate of inventory.canonicalized.slice(0, MAX_REGISTRATION_CANDIDATES)) {
    if (excluded.has(candidate)) continue;
    if (!existsSync(candidate)) continue;
    if (worktreesDir && (candidate === worktreesDir || isWithin(candidate, worktreesDir))) continue;
    if (await isMainWorktree(candidate, commonDir)) {
      return {
        checkout: candidate,
        source: "git-registration",
        measuredAsRootRepository: (await canonical(candidate)) === (await canonical(input.rootDir)),
      };
    }
  }

  // Nothing in the registration proved to be that repository's main checkout. Fall back to the
  // configured join and say so, rather than reporting "no main checkout" and skipping the member.
  return { checkout: configured, source: "workspace-root-join", inventoryUnreadable: true };
}

function isWithin(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}
