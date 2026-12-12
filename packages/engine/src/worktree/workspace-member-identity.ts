/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:20 (RUFU-379):
One place answers the question "which repository and which administration own THIS workspace
member's checkout", because every other answer was measured to be wrong for one of the shapes.

The measured failure (real git, Step 0): `isRememberedWorkspaceWorktreeLive` asks
`classifyTaskWorktree(repoAbsPath, <taskWorktree>/<member>)`, where `repoAbsPath` is the member in the
ROOT checkout. For a gitlink member that admin is `<root>/.git/modules/<member>` and it lists exactly
one entry, its own admin directory. The task's member checkout is administered somewhere else entirely
(`<root>/.git/worktrees/<worktree>/modules/<member>`, a pointer file the checkout itself carries), so
the registration lookup answers "unregistered", the card logs `is missing/unusable` about a populated
directory whose `git status` is clean, re-acquisition then refuses because the SUPERPROJECT's admin does
list the task worktree holding `fusion/<id>`, and the card loops. Measured twelve times for one card on
one board (2026-09-26T18:47Z through 2026-09-27T21:21Z).

Three properties forced this module's shape:

1. THE OWNER IS THE ENCLOSING SUPERPROJECT, NOT THE MEMBER. A materialized submodule is its own
   repository, so asking it "who is registered" names its admin directory, never its working tree.
   Asking the root checkout's member admin cannot see a per-worktree module admin. The only
   administration that knows a member checkout's identity is the superproject worktree containing it.
2. THE TOPLEVEL PROBE ALONE CANNOT TELL THE SHAPES APART. An UNINITIALIZED gitlink member is an empty
   directory, and `rev-parse --show-toplevel` from it walks up and answers with the superproject
   worktree - byte-identical to RUFU-390's phantom member. The discriminator is the tree entry MODE:
   a gitlink answers `160000`, a phantom answers nothing. `resolveWorkspaceRootMembership` cannot make
   that distinction (it reads only the toplevel), which is why this seam sits beside it instead of
   inside it, and why RUFU-390's phantom arm stays byte-identical: it keeps its own answer for the
   shape it was written for.
3. HEAD IS ONLY MEASURABLE AT ITS OWN TOPLEVEL. `git rev-parse HEAD` inside an uninitialized member
   silently returns the SUPERPROJECT's sha, which would fabricate an agreement between HEAD and the
   gitlink. The toplevel is proved before HEAD is trusted, and an unproven toplevel yields no sha.

Path equality is reused, never re-derived: `isSamePath` in `lane-legs.ts` is the one realpath rule
(origin: RUFU-519, lifted for RUFU-425 so the two half-guards could not drift). Every failure mode here
answers `unknown`/`indeterminate`, which the callers must treat as neither usable nor missing - guessing
either direction destroys a checkout or hides a stuck card.

FNXC:WorkspaceMemberIdentity 2026-11-12-04:44 (RUFU-379, code-review P0):
A `gitlink`/HEAD disagreement is NOT one state, and treating it as one destroyed task work. The engine
never advances a recorded gitlink (the merger refuses to stage a `160000` entry, which is RUFU-528's
subject), so the moment a task commits inside a gitlink member the gitlink is permanently stale:
`gitlinkSha !== headSha` is the normal condition of a working submodule card, not damage. Syncing on ANY
disagreement therefore checked the member back out at the recorded sha on every dispatch after its first
commit and left its HEAD detached off the task's working branch - a rewind of the executor's own work.
So this seam names the DIRECTION of a disagreement (`assessGitlinkDrift`), not just its existence, and
only a proven fast-forward may be synced. Requirement 2's mandate to prefer syncing over declaring a
populated member unusable is satisfied by the behind case; it never required discarding an ahead one.
*/
import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { promisify } from "node:util";
import { buildTaskExternalBlockPatch, type TaskStore } from "@fusion/core";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";
import { isSamePath } from "./lane-legs.js";

const execAsync = promisify(exec);
const GIT_TIMEOUT_MS = 20_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

/** Which repository and administration own a workspace member's checkout identity. */
export type WorkspaceMemberOwnershipKind =
  /** A gitlink member: the enclosing superproject worktree owns the checkout and records its sha. */
  | "root-administration"
  /** The member is a standalone repository administering its own worktrees (today's supported shape). */
  | "member-administration"
  /** A plain directory answering with the enclosing repository's top level (RUFU-390's arm). */
  | "phantom"
  /** Git could not answer. Never rewritten into "usable" and never into "missing". */
  | "unknown";

/** How much of a member checkout is actually there. */
export type WorkspaceMemberPresence =
  | "absent"
  /** Populated and readable as its own repository. */
  | "materialized"
  /** Directory present but empty or uninitialized: there is a gitlink and no checkout. */
  | "uninitialized"
  /** Present, but its `.git` pointer or `status` does not work. */
  | "unreadable";

export interface WorkspaceMemberIdentity {
  ownership: WorkspaceMemberOwnershipKind;
  presence: WorkspaceMemberPresence;
  /**
   * The repository directory every subsequent git question about this member must be asked against:
   * the enclosing superproject worktree for a gitlink member, the member itself otherwise.
   */
  repoDir: string;
  /** Member path relative to `repoDir` (the path form a `submodule` command wants). */
  memberRelPath: string;
  /** The gitlink sha recorded in the owning tree; null when the member is not a gitlink or unreadable. */
  gitlinkSha: string | null;
  /** The member checkout's HEAD; null unless its own top level was proven. */
  headSha: string | null;
  /** True when `git status` succeeds in the member checkout. */
  statusReadable: boolean;
}

export interface WorkspaceMemberIdentityInput {
  /** Configured member path: `join(workspaceRootDir, repoRelPath)`. */
  memberPath: string;
  /** The workspace root, used to bound the upward search for an enclosing superproject. */
  workspaceRootDir: string;
  /** The task's parent worktree directory, when the caller is resolving a task's own member. */
  taskWorktreeDir?: string;
  /** Bounded per-git-call timeout; tests may shorten it. */
  timeoutMs?: number;
}

interface GitResult {
  ok: boolean;
  out: string;
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:21 (RUFU-379):
`git status --porcelain` prints NOTHING for a clean checkout and `git submodule update` prints nothing
for an already-aligned member, so a helper that folded empty stdout into the failure value would read a
perfectly healthy member as unreadable and turn a repairable sync into a reported failure - the same
class of defect this card is fixing. Success is therefore carried as its own flag, never inferred from
the payload.
*/
async function runGit(args: readonly string[], cwd: string, timeoutMs: number): Promise<GitResult> {
  try {
    const { stdout } = await execAsync(`git ${args.join(" ")}`, {
      cwd,
      encoding: "utf-8",
      timeout: timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
    });
    return { ok: true, out: stdout.trim() };
  } catch {
    return { ok: false, out: "" };
  }
}

/** stdout of a successful git call, or null when the call failed. */
async function git(args: readonly string[], cwd: string, timeoutMs: number): Promise<string | null> {
  const result = await runGit(args, cwd, timeoutMs);
  return result.ok ? result.out : null;
}

/**
 * Read a tree entry as `[mode, sha]`, or null when the path is absent from the tree or unreadable.
 *
 * The mode is what separates a gitlink member from RUFU-390's phantom member, so a lookup that
 * collapsed to a boolean would throw away the only evidence that distinguishes the two shapes.
 */
async function readTreeEntry(
  cwd: string,
  relPath: string,
  timeoutMs: number,
): Promise<{ mode: string; sha: string } | null> {
  const line = await git(["ls-tree", "HEAD", "--", JSON.stringify(relPath)], cwd, timeoutMs);
  if (!line) return null;
  const [mode, , sha] = line.split(/\s+/);
  if (!mode) return null;
  return { mode, sha: sha ?? "" };
}

/** Nearest enclosing git repository above `memberPath`, bounded so it cannot escape the workspace. */
async function findEnclosingRepository(
  memberPath: string,
  workspaceRootDir: string,
  taskWorktreeDir: string | undefined,
  timeoutMs: number,
): Promise<{ repoDir: string; memberRelPath: string } | null> {
  const candidates: string[] = [];
  // The task's own parent worktree first: for a task member that IS the owner, and the only candidate
  // whose registration the acquisition is about to consult.
  if (taskWorktreeDir) candidates.push(taskWorktreeDir);
  const parent = dirname(memberPath);
  if (parent !== memberPath) candidates.push(parent);
  candidates.push(workspaceRootDir);

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate) || !existsSync(candidate)) continue;
    seen.add(candidate);
    const toplevel = await git(["rev-parse", "--show-toplevel"], candidate, timeoutMs);
    if (!toplevel) continue;
    if (!(await isSamePath(toplevel, candidate))) continue;
    const rel = relative(toplevel, memberPath);
    if (!rel || rel.startsWith("..") || rel.startsWith(sep)) continue;
    return { repoDir: toplevel, memberRelPath: rel.split(sep).join("/") };
  }
  return null;
}

/**
 * Resolve who owns one workspace member's checkout, and what the owning tree records for it.
 *
 * Fail-closed to `unknown`: an unreadable answer is never read as "usable" and never as "missing",
 * and indeterminate ownership makes every destructive release refuse downstream.
 */
export async function resolveWorkspaceMemberIdentity(
  input: WorkspaceMemberIdentityInput,
): Promise<WorkspaceMemberIdentity> {
  const timeoutMs = input.timeoutMs ?? GIT_TIMEOUT_MS;
  const { memberPath } = input;
  const base: WorkspaceMemberIdentity = {
    ownership: "unknown",
    presence: "absent",
    repoDir: memberPath,
    memberRelPath: "",
    gitlinkSha: null,
    headSha: null,
    statusReadable: false,
  };

  const enclosing = await findEnclosingRepository(
    memberPath,
    input.workspaceRootDir,
    input.taskWorktreeDir,
    timeoutMs,
  );
  const entry = enclosing ? await readTreeEntry(enclosing.repoDir, enclosing.memberRelPath, timeoutMs) : null;
  const isGitlink = entry?.mode === "160000";

  if (!existsSync(memberPath)) {
    // Absent is absent, but the OWNER is still knowable, and the caller needs it to aim a release.
    return {
      ...base,
      ownership: isGitlink ? "root-administration" : "unknown",
      presence: "absent",
      repoDir: isGitlink && enclosing ? enclosing.repoDir : memberPath,
      memberRelPath: enclosing?.memberRelPath ?? "",
      gitlinkSha: entry?.sha || null,
    };
  }

  const toplevel = await git(["rev-parse", "--show-toplevel"], memberPath, timeoutMs);
  if (!toplevel) {
    // Present but git cannot answer at all: an unreadable pointer, never a missing directory.
    return {
      ...base,
      ownership: isGitlink ? "root-administration" : "unknown",
      presence: "unreadable",
      repoDir: isGitlink && enclosing ? enclosing.repoDir : memberPath,
      memberRelPath: enclosing?.memberRelPath ?? "",
      gitlinkSha: entry?.sha || null,
    };
  }

  const ownToplevel = await isSamePath(toplevel, memberPath);
  const statusReadable = ownToplevel && (await runGit(["status", "--porcelain"], memberPath, timeoutMs)).ok;

  if (!ownToplevel) {
    // The answer walked up. Two shapes produce exactly this, and only the tree mode separates them.
    const walkedUpTo = await isSamePath(toplevel, input.taskWorktreeDir ?? input.workspaceRootDir);
    if (isGitlink) {
      return {
        ...base,
        ownership: "root-administration",
        // A gitlink whose directory holds no checkout: materialization is a different card's remedy
        // (RUFU-519 / RUFU-425), so this is named rather than silently materialized here.
        presence: "uninitialized",
        repoDir: enclosing?.repoDir ?? memberPath,
        memberRelPath: enclosing?.memberRelPath ?? "",
        gitlinkSha: entry?.sha || null,
      };
    }
    return {
      ...base,
      ownership: walkedUpTo ? "phantom" : "unknown",
      presence: "uninitialized",
      repoDir: memberPath,
    };
  }

  const headSha = await git(["rev-parse", "HEAD"], memberPath, timeoutMs);
  if (isGitlink) {
    return {
      ...base,
      ownership: "root-administration",
      presence: statusReadable ? "materialized" : "unreadable",
      // The enclosing superproject worktree owns the identity question; the member's own admin is a
      // per-worktree store that no other caller can enumerate.
      repoDir: enclosing?.repoDir ?? memberPath,
      memberRelPath: enclosing?.memberRelPath ?? "",
      gitlinkSha: entry?.sha || null,
      headSha,
      statusReadable,
    };
  }
  return {
    ...base,
    ownership: "member-administration",
    presence: statusReadable ? "materialized" : "unreadable",
    repoDir: memberPath,
    memberRelPath: "",
    gitlinkSha: null,
    headSha,
    statusReadable,
  };
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-04:44 (RUFU-379, code-review P0):
How a member's checkout relates to the gitlink recorded above it. Asking only "do the two shas differ?"
was the defect; the answer below is what separates a repair from a destruction.

- `behind`: the gitlink holds commits the checkout lacks. A fast-forward; nothing is lost.
- `ahead`: the checkout holds commits the gitlink lacks - the task's own work. A sync discards them.
- `diverged`: both sides hold unique commits. A sync discards one side.
- `unknown`: git could not answer (the gitlink may even name an object that was never fetched here).
  Unknown authorises no mutation and invents no verdict.
*/
export type GitlinkDriftDirection = "behind" | "ahead" | "diverged" | "unknown";

export interface GitlinkDriftAssessment {
  direction: GitlinkDriftDirection;
  /** Commits the checkout holds that the gitlink lacks; null when git could not answer. */
  aheadCount: number | null;
  /** Commits the gitlink holds that the checkout lacks; null when git could not answer. */
  behindCount: number | null;
  /** The branch the checkout's HEAD is attached to; null when detached or unmeasurable. */
  headBranch: string | null;
  /** True when the HEAD sits on a named branch rather than detached at a commit. */
  headAttached: boolean;
  /**
   * The ONLY state this card will sync: the checkout holds nothing the gitlink lacks, the gitlink holds
   * something the checkout lacks, and the HEAD is detached so no branch has to be moved under anyone.
   */
  syncSafe: boolean;
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-04:44 (RUFU-379, code-review P0):
Two `rev-list --count` ranges answer the direction and a branch-name probe answers the attachment.
`rev-list` is the primitive that can state an asymmetric relationship at all (a `merge-base --is-ancestor`
yes/no cannot tell `ahead` from `diverged` without a second question), and it needs both objects present
locally - which is exactly why its failure is a NAMED state (`unknown`) that authorises nothing, rather
than a zero count that would read as agreement.
*/
export async function assessGitlinkDrift(
  memberPath: string,
  gitlinkSha: string,
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<GitlinkDriftAssessment> {
  const unevaluable: GitlinkDriftAssessment = {
    direction: "unknown",
    aheadCount: null,
    behindCount: null,
    headBranch: null,
    headAttached: false,
    syncSafe: false,
  };
  if (!existsSync(memberPath) || !gitlinkSha) return unevaluable;

  const [behindRaw, aheadRaw, branchRaw] = await Promise.all([
    git(["rev-list", "--count", `HEAD..${gitlinkSha}`], memberPath, timeoutMs),
    git(["rev-list", "--count", `${gitlinkSha}..HEAD`], memberPath, timeoutMs),
    git(["rev-parse", "--abbrev-ref", "HEAD"], memberPath, timeoutMs),
  ]);

  // `--abbrev-ref HEAD` prints the literal HEAD for a detached checkout.
  const headBranch = branchRaw === null || branchRaw === "HEAD" ? null : branchRaw;
  const behindCount = behindRaw === null ? null : Number.parseInt(behindRaw, 10);
  const aheadCount = aheadRaw === null ? null : Number.parseInt(aheadRaw, 10);

  if (behindCount === null || aheadCount === null || Number.isNaN(behindCount) || Number.isNaN(aheadCount)) {
    return { ...unevaluable, headBranch, headAttached: headBranch !== null };
  }
  const direction: GitlinkDriftDirection =
    aheadCount > 0 && behindCount > 0 ? "diverged" : aheadCount > 0 ? "ahead" : behindCount > 0 ? "behind" : "unknown";
  return {
    direction,
    aheadCount,
    behindCount,
    headBranch,
    headAttached: headBranch !== null,
    // A fast-forward AND detached: moving a named branch ref onto the recorded sha is not this seam's call.
    syncSafe: direction === "behind" && headBranch === null,
  };
}

/**
 * Why a remembered member checkout was not reused, from the closed set the card and the audit row
 * both read. `usable` and `gitlink-drift` are the two outcomes that must NOT produce the historical
 * `is missing/unusable` sentence.
 */
export type WorkspaceMemberVerdict =
  | { kind: "usable"; identity: WorkspaceMemberIdentity }
  /**
   * Ownership resolved normally; usability stays the shared classifier's call (today's shape). This seam
   * reports nothing about whether such a member is reusable - it only says whose question it is.
   */
  | { kind: "identity-settled"; identity: WorkspaceMemberIdentity }
  /**
   * Populated and readable, but HEAD does not equal the recorded gitlink sha. Whether that is repairable
   * is a separate question (`assessGitlinkDrift`): this verdict says "not usable AS-IS", never that a
   * sync is safe.
   */
  | { kind: "gitlink-drift"; identity: WorkspaceMemberIdentity }
  /** Genuinely gone or unreadable; the original sentence is reserved for this. */
  | { kind: "unusable"; identity: WorkspaceMemberIdentity; detail: "missing" | "unreadable" }
  /** A gitlink with no checkout in it. Materializing it belongs to RUFU-519 / RUFU-425. */
  | { kind: "member-uninitialized"; identity: WorkspaceMemberIdentity }
  /** Ownership or readability could not be established. Refuses every destructive action. */
  | { kind: "indeterminate"; identity: WorkspaceMemberIdentity; reason: "unknown-ownership" | "unreadable-administration" };

/**
 * Turn an identity into a reuse verdict for the remembered-worktree probe.
 *
 * Only the gitlink shape is judged here, and it is judged on the submodule question (does the checkout
 * exist, is it readable, does it sit at the recorded sha) and NEVER on a worktree-registration lookup,
 * because no administration any caller can enumerate lists a per-worktree submodule checkout. The two
 * shapes this seam does NOT own - ordinary standalone members and RUFU-390's phantom - are handed back
 * unchanged so their existing authorities keep running verbatim.
 */
export function classifyWorkspaceMemberIdentity(identity: WorkspaceMemberIdentity): WorkspaceMemberVerdict {
  if (identity.ownership === "unknown") {
    // An ABSENT path is missing no matter who owns it: nothing depends on ownership once there is
    // nothing there, and refusing to call it missing turns an ordinary re-acquire into a dead end.
    if (identity.presence === "absent") {
      return { kind: "unusable", identity, detail: "missing" };
    }
    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-04:46 (RUFU-379, code-review P1):
    The other shape that is not an ownership puzzle either: the path is present, but no repository exists
    anywhere above it, it is not a recorded gitlink, and git cannot answer at the path itself. That is the
    residue of an aborted `git worktree add` in an ordinary multi-clone workspace - an empty (or
    half-written) directory that git itself will happily accept as a worktree target. Nothing can be lost
    by re-acquiring there and no registration is held under it, so the honest verdict is the one the card
    had before this card existed: unusable, re-acquire. `indeterminate` is reserved for a path that SOME
    repository does claim (a recorded gitlink, or a directory inside a repository) whose owner cannot be
    named - the case where guessing a store could destroy someone else's lane.
    */
    if (!identity.gitlinkSha && !identity.memberRelPath) {
      return { kind: "unusable", identity, detail: "unreadable" };
    }
    return { kind: "indeterminate", identity, reason: "unknown-ownership" };
  }
  if (identity.ownership === "member-administration") {
    // This seam reports NOTHING about usability here: the member's own administration does list its
    // linked task worktrees, which is why that shape works today, so the caller keeps
    // `classifyTaskWorktree(memberPath, worktreePath)` as its usability authority verbatim and the
    // ordinary path gains no new code. `identity-settled` is how this seam says "yours".
    return { kind: "identity-settled", identity };
  }
  if (identity.ownership === "phantom") {
    // RUFU-390 owns this shape and its reuse arm must run untouched; indeterminate is how this module
    // says "not mine", and it is deliberately neither usable nor missing.
    return { kind: "indeterminate", identity, reason: "unknown-ownership" };
  }
  // root-administration: a gitlink member, judged as a submodule checkout.
  if (identity.presence === "absent") {
    return { kind: "unusable", identity, detail: "missing" };
  }
  if (identity.presence === "uninitialized") {
    return { kind: "member-uninitialized", identity };
  }
  if (identity.presence === "unreadable" || !identity.statusReadable) {
    return { kind: "unusable", identity, detail: "unreadable" };
  }
  if (!identity.gitlinkSha || !identity.headSha) {
    return { kind: "indeterminate", identity, reason: "unreadable-administration" };
  }
  return identity.gitlinkSha === identity.headSha
    ? { kind: "usable", identity }
    : { kind: "gitlink-drift", identity };
}

/**
 * Positive lane proof for a member write: the member's own top level must BE the task's checkout.
 *
 * Inheriting RUFU-425's rule that any member write must prove it is writing into the task's own lane,
 * this is the check that stops `submodule update` from running against the primary checkout or a
 * foreign lane. An uninitialized member fails it by construction, because its toplevel is the parent
 * worktree rather than the member.
 */
export async function memberCheckoutBelongsToTaskLane(
  memberPath: string,
  taskWorktreeDir: string,
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<boolean> {
  if (!existsSync(memberPath) || !existsSync(taskWorktreeDir)) return false;
  const toplevel = await git(["rev-parse", "--show-toplevel"], memberPath, timeoutMs);
  if (!toplevel) return false;
  if (!(await isSamePath(toplevel, memberPath))) return false;
  const rel = relative(taskWorktreeDir, memberPath);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-04:20 (RUFU-379, code-review P2):
The lane proof a destructive member write is actually allowed to rely on.

`memberCheckoutBelongsToTaskLane` on its own was tautological at its one destructive call site, because
the caller fed it a lane directory DERIVED FROM THE STORED MEMBER PATH (`dirname(worktreePath)`). The
proof then only asked "is this path inside the directory its own path claims it is in?" - a question a
stored path pointing at the PRIMARY checkout (`<workspaceRoot>/<member>`) answers yes to, which would
have run `submodule update` against the developer's own checkout. So this wrapper takes the lane roots
from the TASK (the caller passes what the task row and the layout rule say, never what the path claims)
and refuses the workspace root itself: the root checkout is where a `submodule update` would move the
human's work, and no task lane ever IS the workspace root.

Several lane roots are accepted because a legacy-layout card's member really does sit outside the
canonical directory; the rule is "inside a lane the task owns", not "inside the path you were handed".
*/
export async function memberSyncLaneIsProven(input: {
  memberPath: string;
  /** Lane directories the TASK says are its own (task row + layout rule). Never path-derived. */
  taskLaneDirs: readonly string[];
  /** The workspace root = the developer's primary checkout, which is never a valid lane root. */
  workspaceRootDir: string;
  timeoutMs?: number;
}): Promise<boolean> {
  const timeoutMs = input.timeoutMs ?? GIT_TIMEOUT_MS;
  for (const laneDir of input.taskLaneDirs) {
    if (!laneDir) continue;
    if (await isSamePath(laneDir, input.workspaceRootDir)) continue;
    if (await memberCheckoutBelongsToTaskLane(input.memberPath, laneDir, timeoutMs)) return true;
  }
  return false;
}

/**
 * Align a gitlink member to the sha its superproject records, the superproject-owned way.
 *
 * `submodule update -- <member>` (never `--init`, which would register or clone, and never run in the
 * primary checkout) is the remedy requirement 2 asks for: syncing is preferred to declaring a populated,
 * readable checkout unusable. The caller must have passed {@link memberCheckoutBelongsToTaskLane}.
 */
export async function syncMemberToRecordedGitlink(
  input: {
    /** The task's own superproject worktree - never the primary checkout, never the member. */
    superprojectWorktreeDir: string;
    /** Member path relative to that worktree, the form `git submodule update` wants. */
    memberRelPath: string;
    /** The member checkout itself, which is where the direction is measured. */
    memberPath: string;
    /** The sha the superproject records for this member. */
    gitlinkSha: string;
    /** An assessment the caller already took; recomputed when absent. */
    drift?: GitlinkDriftAssessment;
  },
  timeoutMs = 60_000,
): Promise<
  { ok: true; direction: GitlinkDriftDirection } | { ok: false; failed: true; direction: GitlinkDriftDirection; reason: "invalid-path" | "not-fast-forward" | "git-failed" }
> {
  if (!input.memberRelPath || input.memberRelPath.startsWith("..")) {
    return { ok: false, failed: true, direction: "unknown", reason: "invalid-path" };
  }
  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-04:44 (RUFU-379, code-review P0):
  The refusal lives HERE, inside the only function that can move a member checkout, and not in any one
  caller: a sync is destructive unless the checkout holds nothing the recorded gitlink lacks, and a
  primitive that trusted its callers to have asked would sit one refactor away from rewinding a task's
  commits again. `behind` with a detached HEAD is the single state that passes; ahead, diverged, and any
  state git could not answer all refuse and move nothing.
  */
  const drift = input.drift ?? (await assessGitlinkDrift(input.memberPath, input.gitlinkSha, timeoutMs));
  if (!drift.syncSafe) {
    return { ok: false, failed: true, direction: drift.direction, reason: "not-fast-forward" };
  }
  const result = await runGit(
    ["submodule", "update", "--", JSON.stringify(input.memberRelPath)],
    input.superprojectWorktreeDir,
    timeoutMs,
  );
  return result.ok
    ? { ok: true, direction: drift.direction }
    : { ok: false, failed: true, direction: drift.direction, reason: "git-failed" };
}

/** One administration that can release a registration, plus the path it would release. */
export interface MemberReleaseTarget {
  /** The repository directory to run `worktree remove` / `worktree prune` against. */
  adminRepoDir: string;
  /** The checkout path that administration can see and release. */
  worktreePath: string;
  /** Which store this is: the enclosing superproject or the member's own module administration. */
  role: "owning-superproject" | "member-administration";
}

/**
 * Which administration(s) a release of one member checkout must be aimed at.
 *
 * A release is destructive and its whole safety rests on aiming it correctly. Three measured facts
 * decide the shape:
 *
 * - A gitlink member's task checkout is registered in the ENCLOSING superproject's per-worktree
 *   administration. Releasing it through the ROOT checkout's member administration asks a store that
 *   never held the registration, which is how a release silently no-ops and the following
 *   `git worktree add` then refuses with `already checked out at <path>`.
 * - The member's own module administration holds registrations of its OWN (nested worktrees of the
 *   member repository) that the superproject cannot see, so a complete release visits both stores.
 * - A prune is administration-local by construction: `git worktree prune` only reconciles the store it
 *   runs in. That is exactly why a release aimed at the wrong store must be *unable* to see a nested
 *   holder, and why a release that cannot name its owner has to refuse instead of guessing.
 *
 * Indeterminate ownership refuses: `unknown` and `phantom` produce no targets at all, because a release
 * that cannot prove who owns the registration cannot prove it is not destroying someone else's lane.
 */
export async function resolveMemberReleaseTargets(input: {
  memberPath: string;
  workspaceRootDir: string;
  taskWorktreeDir: string;
}): Promise<{ ok: true; targets: MemberReleaseTarget[]; identity: WorkspaceMemberIdentity } | { ok: false; reason: "indeterminate-ownership"; identity: WorkspaceMemberIdentity }> {
  const identity = await resolveWorkspaceMemberIdentity({
    memberPath: input.memberPath,
    workspaceRootDir: input.workspaceRootDir,
    taskWorktreeDir: input.taskWorktreeDir,
  });
  if (identity.ownership === "unknown" || identity.ownership === "phantom") {
    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-04:46 (RUFU-379, code-review P1):
    The refusal is reserved for the case its own documentation describes: a path that is PRESENT, whose
    owner SOME repository demonstrably claims - a recorded gitlink, a path resolved relative to a
    repository, or an identity the seam itself proved is RUFU-390's phantom (it walks up into a
    repository that is not its own) - and whose store still cannot be named. Everything else answers
    "nothing to release", which is what the pre-existing create path was written to handle: `git worktree
    add` accepts an existing empty directory, and its own error ladder handles a populated one. Refusing
    the whole acquisition instead turned leftover residue from an aborted add into a hard failure that
    used to recover. An ABSENT path is claimed by nothing, so an ordinary fresh create is never refused.
    */
    const claimedBySomeRepository =
      identity.presence !== "absent" &&
      (Boolean(identity.gitlinkSha) || Boolean(identity.memberRelPath) || identity.ownership === "phantom");
    if (!claimedBySomeRepository) {
      return { ok: true, targets: [], identity };
    }
    return { ok: false, reason: "indeterminate-ownership", identity };
  }

  const targets: MemberReleaseTarget[] = [];
  const seenAdmins = new Set<string>();
  const push = async (adminRepoDir: string, worktreePath: string, role: MemberReleaseTarget["role"]): Promise<void> => {
    if (!existsSync(adminRepoDir)) return;
    const canonicalAdmin = await runGit(["rev-parse", "--git-common-dir"], adminRepoDir, GIT_TIMEOUT_MS).then((r) => (r.ok ? r.out : ""));
    const key = canonicalAdmin || adminRepoDir;
    if (seenAdmins.has(key)) return;
    seenAdmins.add(key);
    targets.push({ adminRepoDir, worktreePath, role });
  };

  if (identity.ownership === "root-administration") {
    // The store that actually holds the task checkout's registration.
    await push(identity.repoDir, input.memberPath, "owning-superproject");
    // And the member's own store, which holds registrations of the member repository itself.
    if (identity.presence !== "absent") await push(input.memberPath, input.memberPath, "member-administration");
    return { ok: true, targets, identity };
  }

  // The ordinary shape: the member's own repository is both owner and store, exactly as today.
  await push(identity.repoDir, input.memberPath, "member-administration");
  return { ok: true, targets, identity };
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:41 (RUFU-379):
The read-only twin of `resolveMemberReleaseTargets` for a lane that only needs to know WHICH stores to
ask, because it is about to enumerate registrations rather than release one. A residue sweep is still a
reader until it decides to delete, and an empty answer here means "ask the repository you were already
going to ask", never "skip the sweep" - the caller keeps its pre-existing behaviour when ownership
cannot be named, so widening discovery can never make a lane that used to report something report nothing.
*/
export async function resolveMemberRegistrationAdministrations(input: {
  memberPath: string;
  workspaceRootDir: string;
  taskWorktreeDir: string;
}): Promise<string[]> {
  const resolved = await resolveMemberReleaseTargets(input);
  return resolved.ok ? resolved.targets.map((target) => target.adminRepoDir) : [];
}

/**
 * The closed set of terminal member states that no automatic path can repair.
 *
 * Each names a different operator remedy, which is precisely why they are not collapsed into one
 * "acquisition failed" bucket: a card that loops twelve times per hour and a card whose project needs a
 * `git submodule init` need different sentences, and only a named code makes the second one findable.
 */
export type WorkspaceMemberBlockCode =
  /** A gitlink member with no checkout in it. Remedy: materialize it (`submodule update --init`). */
  | "workspace-member-uninitialized"
  /** Ownership could not be established. Remedy: fix the workspace member layout/configuration. */
  | "workspace-member-identity-indeterminate"
  /** The member could not be aligned to its recorded gitlink. Remedy: reconcile the gitlink or the checkout. */
  | "workspace-member-gitlink-sync-failed"
  /** A release refused because no administration could be named as the owner. */
  | "workspace-member-release-refused";

/** Human-readable remedy per code; the operator reads this on the card, never a stack trace. */
const MEMBER_BLOCK_REMEDY: Record<WorkspaceMemberBlockCode, string> = {
  "workspace-member-uninitialized": "The configured workspace member is a gitlink with no checkout in it. Initialize it in the task's own checkout, then select Retry.",
  "workspace-member-identity-indeterminate": "No repository can be identified as the owner of this workspace member's checkout, so Fusion will not guess one. Correct the workspace member configuration or the directory layout, then select Retry.",
  "workspace-member-gitlink-sync-failed": "The workspace member's checkout could not be aligned to the commit its superproject records. Reconcile the recorded gitlink or the member checkout, then select Retry.",
  "workspace-member-release-refused": "A stale workspace member registration could not be released, because no administration could be named as its owner. Inspect the workspace member's worktree registrations, then select Retry.",
};

export function formatWorkspaceMemberBlockMessage(input: { repoRelPath: string; code: WorkspaceMemberBlockCode }): string {
  const message = `Workspace member ${input.repoRelPath} is blocked (${input.code}). ${MEMBER_BLOCK_REMEDY[input.code]}`;
  return message.length <= 600 ? message : `${message.slice(0, 599)}…`;
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-04:48 (RUFU-379, code-review P1):
The episode record that bounds this park. The pre-fix park wrote a block patch, a History line, and an
audit row on EVERY entry, which is the same defect this card was filed against in milder form: twelve
dispatches of one stuck card produced twelve copies of one sentence and the board could not tell a
repeated state from fresh bad news.

The identity of a wait is (member, code, both shas): the two shas because a gitlink that moved is a
DIFFERENT condition an operator would want told about, and no growth counter in the identity, because a
signature that changes every pass re-announces every pass. The count and the timestamps are payload.
The refresh floor follows RUFU-393's withheld-hold episode (15 min), which is the precedent for "a card
that stays stuck says so at most four times an hour".
*/
export const WORKSPACE_MEMBER_BLOCK_EPISODE_KEY = "workspaceMemberBlock";
const MEMBER_BLOCK_EPISODE_REFRESH_FLOOR_MS = 15 * 60_000;

interface WorkspaceMemberBlockEpisode {
  /** `repoRelPath|code|gitlinkSha|headSha` - stable while the condition is the same condition. */
  signature: string;
  firstAt: string;
  lastAt: string;
  /** Announcements made for this episode. Never part of `signature`. */
  announcedCount: number;
}

export function workspaceMemberBlockEpisodeSignature(input: {
  repoRelPath: string;
  code: WorkspaceMemberBlockCode;
  identity: WorkspaceMemberIdentity;
}): string {
  return [
    input.repoRelPath,
    input.code,
    input.identity.gitlinkSha ?? "no-gitlink",
    input.identity.headSha ?? "no-head",
  ].join("|");
}

function readMemberBlockEpisode(sourceMetadata: Record<string, unknown> | undefined): WorkspaceMemberBlockEpisode | null {
  const raw = sourceMetadata?.[WORKSPACE_MEMBER_BLOCK_EPISODE_KEY];
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<WorkspaceMemberBlockEpisode>;
  if (typeof candidate.signature !== "string" || typeof candidate.lastAt !== "string") return null;
  if (Number.isNaN(Date.parse(candidate.lastAt))) return null;
  return {
    signature: candidate.signature,
    firstAt: typeof candidate.firstAt === "string" ? candidate.firstAt : candidate.lastAt,
    lastAt: candidate.lastAt,
    announcedCount: typeof candidate.announcedCount === "number" ? candidate.announcedCount : 0,
  };
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
One bounded, NAMED, audited terminal state replaces the silent per-dispatch loop.

The measured defect was not only the wrong verdict - it was that the verdict left no new state anywhere,
so twelve dispatches of one card between 2026-09-26T18:47Z and 2026-09-27T21:21Z produced twelve
identical `is missing/unusable` lines and the board looked merely slow. `emitBoundedRunAudit` is
fire-and-forget, which is correct for telemetry and wrong for a terminal disposition: a park whose write
failed must be visible, exactly as RUFU-305's merge-advance notice learned. So the audit row is bounded
and best-effort while the *notice* half is the durable task block plus the History line, and a failed
audit emit is logged rather than swallowed.

The freeze reuses the FN-209 external-block surface for the same reason the dependency-readiness block
reused it: the remedy is a project-configuration change a human makes, the card must stop consuming
dispatch budget, and `buildTaskExternalBlockPatch` already retains column, steps, worktree, and branch
so Retry resumes at the exact point instead of restarting.

FNXC:WorkspaceMemberIdentity 2026-11-12-04:48 (RUFU-379, code-review P1):
The park is EPISODE-BOUNDED. A card that stays in the same blocked condition gets one block write, one
History line, and one audit row per identity of that condition, refreshed at most once per floor; a
second dispatch of an unchanged episode performs no task write at all. A DIFFERENT condition (another
code, or either sha moved) announces immediately, and so does a card whose block was cleared or replaced
by another code - the bound suppresses repetition, never a new fact.
*/
export async function parkWorkspaceMemberBlock(
  deps: Pick<TaskStore, "getTask" | "updateTask" | "logEntry" | "recordRunAuditEvent">,
  input: {
    taskId: string;
    repoRelPath: string;
    code: WorkspaceMemberBlockCode;
    identity: WorkspaceMemberIdentity;
    nodeId?: string;
    runContext?: unknown;
  },
): Promise<string> {
  const live = await deps.getTask(input.taskId);
  const message = formatWorkspaceMemberBlockMessage({ repoRelPath: input.repoRelPath, code: input.code });
  const signature = workspaceMemberBlockEpisodeSignature({
    repoRelPath: input.repoRelPath,
    code: input.code,
    identity: input.identity,
  });
  const prior = readMemberBlockEpisode(live.sourceMetadata);
  const sameEpisode = prior?.signature === signature;
  const withinFloor = sameEpisode && Date.now() - Date.parse(prior!.lastAt) < MEMBER_BLOCK_EPISODE_REFRESH_FLOOR_MS;
  // A block that is not on the card yet (or carries a different code) always has to explain itself.
  const needsBlockWrite = live.externalBlock?.code !== input.code;
  const announce = needsBlockWrite || !withinFloor;
  const now = new Date().toISOString();
  const episode: WorkspaceMemberBlockEpisode = {
    signature,
    firstAt: sameEpisode ? prior!.firstAt : now,
    lastAt: now,
    announcedCount: sameEpisode ? prior!.announcedCount + 1 : 1,
  };
  const externalBlock = {
    origin: "project-configuration" as const,
    code: input.code,
    message,
    source: "dependency-readiness" as const,
    blockedAt: new Date().toISOString(),
    resume: {
      column: live.column,
      nodeId: input.nodeId,
      currentStep: live.currentStep,
      worktree: live.worktree,
      branch: live.branch,
    },
  };
  /*
   * The episode rides on the SAME write as the block (key-level `sourceMetadataPatch`, so no other
   * lane's keys are touched), and an unchanged episode inside the floor writes nothing at all: an
   * idle stuck card stops bumping `updatedAt` once per poll.
   */
  if (needsBlockWrite) {
    await deps.updateTask(input.taskId, {
      ...buildTaskExternalBlockPatch(externalBlock),
      sourceMetadataPatch: { [WORKSPACE_MEMBER_BLOCK_EPISODE_KEY]: episode },
    });
  } else if (announce) {
    await deps.updateTask(input.taskId, {
      sourceMetadataPatch: { [WORKSPACE_MEMBER_BLOCK_EPISODE_KEY]: episode },
    });
  }
  if (!announce) return message;
  await deps.logEntry(
    input.taskId,
    `Workspace member ${input.repoRelPath} blocked (${input.code}); ${MEMBER_BLOCK_REMEDY[input.code]}`,
    undefined,
    input.runContext as never,
  );
  /*
   * Metadata is ids/counts/fixed enums only. The member's absolute path, the superproject's path, and
   * any git stderr stay out of the row - the remedy sentence is on the task block and the History line,
   * where an operator reads it, and the audit store stays free of machine-specific content.
   *
   * FNXC:WorkspaceMemberIdentity 2026-11-12-04:48 (RUFU-379, code-review P1): the row now names BOTH
   * shas. A park that says "identity indeterminate" without the two commits it compared cannot be
   * diagnosed after the fact, and the operator remedy (reconcile the gitlink, or the checkout) is
   * exactly the choice between them. Shas are ids, not paths or prose, so they belong in the row.
   */
  await emitBoundedRunAudit(deps, {
    taskId: input.taskId,
    agentId: "workspace-acquire",
    runId: generateSyntheticRunId("workspace-member-block", input.taskId),
    domain: "git",
    mutationType: "worktree:workspace-member-blocked",
    target: input.repoRelPath,
    metadata: {
      taskId: input.taskId,
      repoRelPath: input.repoRelPath,
      code: input.code,
      ownership: input.identity.ownership,
      presence: input.identity.presence,
      gitlinkSha: input.identity.gitlinkSha ?? null,
      headSha: input.identity.headSha ?? null,
      column: live.column,
      resumeNodeId: externalBlock.resume.nodeId ?? null,
    },
  });
  return message;
}
