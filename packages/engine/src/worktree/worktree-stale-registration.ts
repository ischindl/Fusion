import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);
const GIT_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 10 * 1024 * 1024;

function quoteShellArg(value: string): string {
  return JSON.stringify(value);
}

export function parseStaleRegistrationPath(stderrOrMessage: string): string | null {
  if (!stderrOrMessage) return null;
  const match = /'([^']+)'\s+is a missing but already registered worktree/i.exec(stderrOrMessage);
  if (!match) return null;
  return match[1]?.trim() || null;
}

/*
FNXC:WorktreePathRebase 2026-12-16-06:31 (RUFU-538):
Git's wordings for "this branch is registered in another worktree". Measured 2026-12-16 on git
2.56.1: a registration whose directory is GONE refuses an attach-form add with
`fatal: '<branch>' is already used by worktree at '<path>'` (marked `prunable` in
`git worktree list`), while the SANE-480 production wording was
`fatal: '<branch>' is already checked out at '<path>'` (a submodule-registry shape, see
RUFU-390/RUFU-568). Both are parsed so the acquire ladder can MEASURE the address before
deciding: a registration whose directory is gone proves nothing about a live foreign checkout, and
a registration whose directory IS the derived destination is the destination itself.
*/
export function parseBranchAlreadyCheckedOut(stderrOrMessage: string): { branch: string; registeredPath: string } | null {
  if (!stderrOrMessage) return null;
  const match =
    /'([^']+)'\s+is already checked out at\s+'([^']+)'/i.exec(stderrOrMessage)
    ?? /'([^']+)'\s+is already used by worktree at\s+'([^']+)'/i.exec(stderrOrMessage);
  if (!match) return null;
  const branch = match[1]?.trim() || "";
  const registeredPath = match[2]?.trim() || "";
  if (!branch || !registeredPath) return null;
  return { branch, registeredPath };
}

function parseWorktreeListPorcelain(porcelain: string): string[] {
  return porcelain
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim())
    .filter(Boolean);
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

export async function recoverStaleRegistration(input: {
  rootDir: string;
  worktreePath: string;
  logger?: { log?: (message: string) => void; warn?: (message: string) => void };
}): Promise<{ recovered: boolean; actions: string[]; reason?: string }> {
  const actions: string[] = [];

  try {
    await execAsync("git worktree prune", {
      cwd: input.rootDir,
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
    });
    actions.push("prune");
  } catch (error) {
    return {
      recovered: false,
      actions,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const { stdout } = await execAsync("git worktree list --porcelain", {
      cwd: input.rootDir,
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
    });
    const registered = parseWorktreeListPorcelain(stdout);
    const targetPath = normalizePath(input.worktreePath);
    if (!registered.some((path) => normalizePath(path) === targetPath)) {
      input.logger?.warn?.("[worktree-stale-registration] worktree not listed after prune; attempting remove --force as safety fallback");
    }
  } catch (error) {
    input.logger?.warn?.(`[worktree-stale-registration] failed to list worktrees before remove --force: ${error instanceof Error ? error.message : String(error)}`);
  }

  {
    try {
      await execAsync(`git worktree remove --force ${quoteShellArg(input.worktreePath)}`, {
        cwd: input.rootDir,
        encoding: "utf-8",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
      });
      actions.push("remove-force");
    } catch (error) {
      actions.push("remove-force");
      input.logger?.log?.(
        `[worktree-stale-registration] remove --force failed (continuing): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { recovered: true, actions };
}

/*
FNXC:WorktreePathRebase 2026-12-16-06:31 (RUFU-538):
Prune-only recovery for a superseded-root registration. This is the recovery the acquire ladder is
allowed to run for the two-addresses-one-dead shape, and the bound is deliberate: `git worktree prune`
removes administration entries whose directories are GONE, so it can only ever clear dead bookkeeping.
`git worktree remove --force` is never widened into this path - a directory that still exists is not
this function's to delete, whatever wording brought it here. After pruning, the caller re-reads the
worktree map itself; this helper reports only what the prune proved.
*/
export async function recoverSupersededRegistrationPruneOnly(input: {
  rootDir: string;
  registeredPath: string;
  logger?: { log?: (message: string) => void; warn?: (message: string) => void };
}): Promise<{ pruned: boolean; stillRegistered: boolean; reason?: string }> {
  try {
    await execAsync("git worktree prune", {
      cwd: input.rootDir,
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
    });
  } catch (error) {
    return {
      pruned: false,
      stillRegistered: true,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const { stdout } = await execAsync("git worktree list --porcelain", {
      cwd: input.rootDir,
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
    });
    const registered = parseWorktreeListPorcelain(stdout);
    const targetPath = normalizePath(input.registeredPath);
    const stillRegistered = registered.some((path) => normalizePath(path) === targetPath);
    if (stillRegistered) {
      input.logger?.warn?.(`[worktree-path-rebase] registration for ${input.registeredPath} survived prune; its directory may still exist`);
    }
    return { pruned: true, stillRegistered };
  } catch (error) {
    // The prune itself landed; the verification read failed, so the registration status is unknown.
    input.logger?.warn?.(`[worktree-path-rebase] failed to list worktrees after prune: ${error instanceof Error ? error.message : String(error)}`);
    return { pruned: true, stillRegistered: true, reason: error instanceof Error ? error.message : String(error) };
  }
}
