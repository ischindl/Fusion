/*
FNXC:MergeLaneGitlink 2026-12-15-10:48:
RUFU-1365, operator decision A (recorded 2026-12-15, project `test_banks` needs submodule
bumps to land correctly on the live lane): the live merge lane must DISCRIMINATE mode-160000
entries by `.gitmodules` declaration instead of blindly unstaging every gitlink (the legacy
behavior that only ever ran inside the dead `aiMergeTask` lane).

Measured facts this module rests on (Step 0, 2026-12-14/15, own measurements):
- The legacy guard sat in `commitOrAmendMergeWithFixes` (merger.ts) and is unreachable from
  production; the live lane (`runAiMerge` -> `landOneRepo` -> `landSquash`) had zero gitlink
  handling, so neither protected nor supported a gitlink.
- The RANGE raw form (`git diff --raw <tip>..<squash>`) carries two mode fields and two SHAs
  per line (`:160000 160000 <old> <new> M\tpath`); the legacy index-form regex does not port
  unchanged because this classifier also needs the DESTINATION sha for the reachability probe.
- `.gitmodules` is read from the SQUASH TREE (`git show <squash>:.gitmodules`), never from a
  working directory: the clean-room worktree is not the declaration's authority.
- The config-time root-shape probe (packages/core/src/git/git-repository.ts) deliberately
  never reads `.gitmodules`; this merge-lane reader is a different decision at a different
  seam and must not be described as, or weaken, that probe's contract.

Decision recorded here (Step 2): declared entries pass through untouched; their member
reachability is measured as a tri-state and LOGGED, never refused - an uninitialized
submodule in a clean-room worktree reads `unknown`, and absence of evidence is not evidence
of absence. Undeclared entries raise `UndeclaredGitlinkError`, a typed refusal the pre-land
seam converts into its existing clean-room-reset recovery. The refusal names the check that
actually ran (the `.gitmodules` declaration lookup) and claims nothing about submodules it
did not read.
*/
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** `Error.name` for the undeclared-gitlink refusal. Exported so a test asserts the name, not prose. */
export const UNDECLARED_GITLINK = "UndeclaredGitlinkError";

/**
 * Raised when the approved squash candidate carries a mode-160000 entry that no `.gitmodules`
 * section declares. A gitlink carried by the branch is a property of the CANDIDATE, so this is
 * a verdict on the candidate itself: rebuilding on a newer base would carry the same entry.
 */
export class UndeclaredGitlinkError extends Error {
  taskId: string;
  paths: string[];
  constructor(taskId: string, paths: string[]) {
    super(
      `Refusing to land ${taskId}: the approved squash candidate carries gitlink (mode 160000) entr${paths.length === 1 ? "y" : "ies"} [${paths.join(", ")}] `
      + `that the squash tree's .gitmodules does not declare. This check read the .gitmodules declaration lookup only; it did not walk the tree. `
      + `If these are real submodules, declare them in .gitmodules and re-request the merge; if they are stray nested worktrees or checkouts, `
      + `remove the entry from the branch (each repository's own ignore rules - .fusion/, .worktrees/, .tmp-* - are today's defense against them).`,
    );
    this.name = UNDECLARED_GITLINK;
    this.taskId = taskId;
    this.paths = paths;
  }
}

/** Member reachability of a DECLARED gitlink's recorded commit. Closed set; never invented. */
export type MemberReachability = "reachable" | "proven-absent" | "unknown";

export interface GitlinkEntryClassification {
  path: string;
  /** Destination (new) blob sha the squash records for this path. */
  sha: string;
  declared: boolean;
  /** Declared only. Measured, never a refusal input. */
  reachability?: MemberReachability;
}

/**
 * Parse `git diff --raw <a>..<b>` output for mode-160000 DESTINATION entries.
 *
 * Range raw lines look like `:160000 160000 94b1170 59d0a0c M\tmember` (old sha, new sha,
 * status, tab, path). A deleted gitlink has an all-zero destination sha and is not a bump;
 * it is ignored (removing a nested-repo entry is the remedy, never a violation). Rename
 * lines carry tab-separated old and new paths; the DESTINATION path is what lands, so the
 * last path field wins.
 */
export function parseGitlinkEntries(rawDiff: string): { path: string; sha: string }[] {
  const out: { path: string; sha: string }[] = [];
  for (const line of rawDiff.split("\n")) {
    if (!line.startsWith(":")) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const meta = line.slice(1, tab).trim().split(/\s+/);
    if (meta.length < 5) continue;
    const [, dstMode, , dstSha] = meta;
    if (dstMode !== "160000") continue;
    if (/^0+$/.test(dstSha)) continue; // deletion: nothing lands
    const paths = line.slice(tab + 1).split("\t");
    const path = paths[paths.length - 1];
    if (path) out.push({ path, sha: dstSha });
  }
  return out;
}

/**
 * Parse `.gitmodules` content into the set of declared submodule paths.
 * Minimal INI walk: a `path = <p>` line belongs to the most recent `[submodule "..."]`
 * section. Non-submodule sections (none exist in the format, but be strict) reset context.
 */
export function parseGitmodulesPaths(content: string): Set<string> {
  const paths = new Set<string>();
  let inSubmoduleSection = false;
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      inSubmoduleSection = /^\[submodule\s+"/.test(line);
      continue;
    }
    if (!inSubmoduleSection) continue;
    const match = line.match(/^path\s*=\s*(.+)$/);
    if (match) {
      const value = match[1].trim();
      if (value) paths.add(value);
    }
  }
  return paths;
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8", timeout: 20_000 });
  return stdout;
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync("git", args, { cwd, encoding: "utf8", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read `.gitmodules` from a commit's tree. Returns undefined when the tree has no such file
 * (that is a distinct state from "present but not naming the path" - both are undeclared for
 * a given entry, but the file's presence is what the refusal sentence may and may not claim).
 */
export async function readGitmodulesFromCommit(cwd: string, sha: string): Promise<string | undefined> {
  try {
    return await gitText(cwd, ["show", `${sha}:.gitmodules`]);
  } catch {
    return undefined;
  }
}

/**
 * Tri-state member reachability for a declared gitlink's recorded commit.
 *
 * The member repository's git directory lives at `<common-git-dir>/modules/<path>` for a
 * submodule initialized in the main checkout. A clean-room worktree never initializes
 * submodules (`git worktree add` does not recurse), so the common-dir lookup is the only
 * probe that works there:
 * - member gitdir exists AND the object resolves -> `reachable`
 * - member gitdir exists AND the object does not resolve -> `proven-absent`
 * - member gitdir absent (clean room, or uninitialized submodule) -> `unknown`
 * `unknown` is never collapsed into a refusal or into `proven-absent`.
 */
export async function probeMemberReachability(
  mergeRoot: string,
  path: string,
  sha: string,
): Promise<MemberReachability> {
  let commonDir: string;
  try {
    commonDir = (await gitText(mergeRoot, ["rev-parse", "--git-common-dir"])).trim();
  } catch {
    return "unknown";
  }
  const memberGitDir = commonDir.startsWith("/")
    ? `${commonDir}/modules/${path}`
    : `${mergeRoot}/${commonDir}/modules/${path}`;
  /*
  Probe through the member gitdir: `git -C <memberGitDir>` fails outright when the directory
  does not exist (an uninitialized submodule in a clean room), which is `unknown`. When the
  directory exists, the object store of a submodule's gitdir is independent of the
  superproject's, so a resolving `cat-file -e` is the reachability proof and a non-resolving
  one is a proven absence in that repository.
  */
  const memberDirExists = await gitOk(memberGitDir, ["rev-parse", "--git-dir"]);
  if (!memberDirExists) return "unknown";
  return await gitOk(memberGitDir, ["cat-file", "-e", `${sha}^{commit}`]) ? "reachable" : "proven-absent";
}

/**
 * Classify every mode-160000 destination entry of the approved candidate range against the
 * squash tree's `.gitmodules`. One bounded `git diff --raw` per land; `.gitmodules` is read
 * once, and only when at least one gitlink entry exists; the reachability probe runs at most
 * once per DECLARED entry. No polling, no repeated reads of the same list.
 */
export async function classifyGitlinkEntries(params: {
  mergeRoot: string;
  tipSha: string;
  squashSha: string;
  taskId: string;
}): Promise<GitlinkEntryClassification[]> {
  const raw = await gitText(params.mergeRoot, ["diff", "--raw", "--no-abbrev", `${params.tipSha}..${params.squashSha}`]);
  const entries = parseGitlinkEntries(raw);
  if (entries.length === 0) return [];
  const gitmodulesContent = await readGitmodulesFromCommit(params.mergeRoot, params.squashSha);
  const declaredPaths = gitmodulesContent === undefined ? new Set<string>() : parseGitmodulesPaths(gitmodulesContent);
  const results: GitlinkEntryClassification[] = [];
  for (const entry of entries) {
    const declared = declaredPaths.has(entry.path);
    const classification: GitlinkEntryClassification = { path: entry.path, sha: entry.sha, declared };
    if (declared) {
      classification.reachability = await probeMemberReachability(params.mergeRoot, entry.path, entry.sha);
    }
    results.push(classification);
  }
  return results;
}