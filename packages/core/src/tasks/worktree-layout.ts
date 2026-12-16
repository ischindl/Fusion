import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type { Settings } from "../types/settings/settings-scope.js";

export interface WorkspaceWorktreeContext {
  workspaceRootDir: string;
  repoRelPath: string;
}

export const WORKSPACE_GROUP_MARKER_FILENAME = ".fusion-workspace-root";
export const LEGACY_WORKTREES_DIRNAME = ".worktrees";

/**
 * FNXC:WorkspaceWorktree 2026-08-20-01:20:
 * Workspace checkout grouping uses a pure, single-valued segment so acquisition,
 * containment, reservations, and cleanup derive the same directory. Candidate
 * directories make ownership undecidable; marker files only reject conflicting
 * acquisition and are never an input to path resolution.
 */
export function sanitizePathSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
}

function hash8(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

export function workspaceWorktreeGroupSegment(workspaceRootDir: string): string {
  const resolvedRoot = resolve(workspaceRootDir);
  const base = basename(resolvedRoot);
  if (/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(base) && base !== "." && base !== "..") return base;
  const hash = hash8(resolvedRoot);
  return `${sanitizePathSegment(base) || "workspace"}-${hash}`;
}

/** Reject a user-controlled repo path before it can escape a workspace root. */
export function assertWorkspaceRepoRelPath(repoRelPath: string): void {
  if (typeof repoRelPath !== "string" || repoRelPath.length === 0 || isAbsolute(repoRelPath)) {
    throw new Error(`Invalid workspace repo path (must be relative and in-root): ${String(repoRelPath)}`);
  }
  const normalized = normalize(repoRelPath.replaceAll("\\", "/"));
  if (normalized === ".." || normalized.startsWith(`..${sep}`) || normalized.startsWith("../")) {
    throw new Error(`Invalid workspace repo path (escapes workspace root): ${repoRelPath}`);
  }
}

export function workspaceRepoSegment(repoRelPath: string): string {
  assertWorkspaceRepoRelPath(repoRelPath);
  const normalized = normalize(repoRelPath.replaceAll("\\", "/")).replaceAll("\\", "/");
  if (/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(normalized) && !normalized.includes("/") && normalized !== "." && normalized !== "..") {
    return normalized;
  }
  const flattened = sanitizePathSegment(normalized.split("/").join("-")) || "repo";
  return `${flattened}-${hash8(normalized)}`;
}

/**
 * FNXC:WorkspaceWorktree 2026-08-30-15:06:
 * New task worktrees default under `.fusion/worktrees` for both singular and workspace
 * projects. The historic `.worktrees` root remains a first-class containment and sweep
 * candidate while no override is configured, so persisted checkouts are never stranded.
 */
export function resolveWorktreesDirLayout(
  rootDir: string,
  settings: Pick<Settings, "worktreesDir"> | undefined,
  workspaceContext?: WorkspaceWorktreeContext,
): string {
  const configured = settings?.worktreesDir;
  if (!configured) return join(rootDir, ".fusion", "worktrees");

  const resolutionRoot = workspaceContext?.workspaceRootDir ?? rootDir;
  const expandedHome = configured.replace(/^~(?=$|[\\/])/, homedir());
  const expandedRepo = expandedHome.replaceAll("{repo}", basename(resolutionRoot));
  const configuredRoot = resolve(resolutionRoot, expandedRepo);
  if (!workspaceContext) return configuredRoot;
  return join(configuredRoot, workspaceWorktreeGroupSegment(workspaceContext.workspaceRootDir), workspaceRepoSegment(workspaceContext.repoRelPath));
}

/** Resolve the historic root without treating it as the current default. */
export function resolveLegacyWorktreesDirLayout(rootDir: string): string {
  return join(rootDir, LEGACY_WORKTREES_DIRNAME);
}

/**
 * Returns every managed root that may contain a task worktree. A configured root is
 * exclusive; otherwise newly-created paths use the primary root while legacy paths
 * remain visible to containment checks and cleanup sweeps.
 */
export function resolveWorktreesDirCandidates(
  rootDir: string,
  settings: Pick<Settings, "worktreesDir"> | undefined,
  workspaceContext?: WorkspaceWorktreeContext,
): string[] {
  const resolved = resolveWorktreesDirLayout(rootDir, settings, workspaceContext);
  if (settings?.worktreesDir) return [resolved];
  return [resolved, resolveLegacyWorktreesDirLayout(rootDir)];
}

/** True only when candidate is strictly contained by root after path resolution. */
export function isStrictDescendantPath(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/*
FNXC:WorkspaceWorktree 2026-08-22-21:24:
A workspace task owns one directory, not a coordinator repository. Its child paths
preserve repository-relative identity so session, boundary, review, and landing all
refer to the same `repo/path` spelling; a one-repository workspace is the degenerate case.
*/
export function resolveWorkspaceTaskWorktreeDir(
  workspaceRootDir: string,
  settings: Pick<Settings, "worktreesDir"> | undefined,
  taskId: string,
): string {
  const normalizedTaskId = taskId.toLowerCase();
  if (!settings?.worktreesDir) return join(workspaceRootDir, ".fusion", "worktrees", normalizedTaskId);
  return join(
    resolveWorktreesDirLayout(workspaceRootDir, settings),
    workspaceWorktreeGroupSegment(workspaceRootDir),
    normalizedTaskId,
  );
}

/** Resolves a repository child without flattening nested workspace repository names. */
export function resolveWorkspaceRepoWorktreePath(taskDir: string, repoRelPath: string): string {
  assertWorkspaceRepoRelPath(repoRelPath);
  return join(taskDir, repoRelPath);
}

/**
 * Existing tasks retain their persisted per-repository paths; only a task whose
 * entries all live under its task directory uses the single-root layout.
 *
 * FNXC:WorkspaceRootMember 2026-11-13-00:20 (RUFU-561):
 * An entry that resolves to EXACTLY the task directory is not legacy layout evidence. Two facts
 * make `rel === ""` legitimate and modern: the workspace root is itself a Git repository, and
 * `resolveWorkspaceTaskWorktreeDir(root, settings, id)` equals that repository's own singular task
 * worktree path, which is precisely where RUFU-390 repoints such a member (one branch, one
 * worktree, so the member reuses the registered worktree holding `fusion/<id>`). Scoring that
 * entry as legacy flipped the whole task into the pre-group layout: every later member was then
 * requested from `resolveTaskWorktreePathForBackend(settings, repoDir = <member>)`, i.e.
 * `<member>/.fusion/worktrees/<task>`, that wrong shape was persisted through
 * `mergeWorkspaceWorktreeEntry`, the task directory was never created, and the session root became
 * a member checkout instead of the task directory (measured on the saneca board: 178 member branch
 * refs carrying no checkout). Entries that resolve OUTSIDE the task directory (`..`, an absolute
 * escape) remain legacy evidence: a genuinely pre-group task still keeps its positional layout.
 */
export function isLegacyWorkspaceWorktreeLayout(
  task: { workspaceWorktrees?: Record<string, { worktreePath?: string }> },
  taskDir: string,
): boolean {
  return Object.values(task.workspaceWorktrees ?? {}).some((entry) => {
    if (!entry.worktreePath) return false;
    const rel = relative(resolve(taskDir), resolve(entry.worktreePath));
    // `rel === ""` is deliberately absent: equality with the task directory is the root-member
    // reuse shape, not a pre-group checkout. Only an entry escaping the task directory is legacy.
    return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  });
}

/*
FNXC:WorkspaceTeardownPath 2026-11-27-19:02 (RUFU-537):
The closed verdict set for one persisted workspace worktree path measured against the CURRENT project
root. Declared in core beside the layout helpers it consumes because the decision is a fact about the
layout vocabulary (`isStrictDescendantPath`, `resolveWorkspaceTaskWorktreeDir`), not about git or about
the store, and both the engine's reclaim sweep and its tests must read the SAME closed set.

Why a verdict and not a boolean. `isLegacyWorkspaceWorktreeLayout` answers only "does this entry escape
the per-task directory", and a path from a superseded project root escapes it too. That one word made two
opposite situations wear the same label: a genuine pre-group checkout this sweep may lawfully remove, and
a directory under a root the project no longer uses which it must never remove. The sweep's own measured
production symptom was the second case: after `central.projects.path` moved, terminal cards kept an
absolute path into the OLD root, the entry loop refused them silently (`relative(root, path)` escaping)
while the task-directory row announced `retained-legacy-layout` as `success: true` forever. Five codes,
none of them "unknown", so no caller can fall through to a default that deletes.
*/
export type WorkspaceWorktreeTeardownPathState =
  /** The persisted path is inside the current root: today's teardown behavior applies unchanged. */
  | "in-root"
  /** The persisted path is stale, but a real checkout exists at the path CURRENT layout derives: re-point. */
  | "re-anchor"
  /** The persisted directory is gone and nothing derives in its place: release the pointer, prune metadata. */
  | "retire-unregistered"
  /** The persisted directory still exists OUTSIDE the current root: deleting it is forbidden. */
  | "out-of-root-existing"
  /** The clone that would own the teardown does not exist: no git call is possible at that cwd. */
  | "repo-root-missing";

/**
 * Everything the classifier needs, each item already measured by the caller. The classifier performs no
 * I/O and takes no `fs` import on purpose: a decision that reaches a destructive `git worktree remove`
 * must be re-derivable from facts the caller states, and a classifier that stats the disk itself cannot
 * be tested across the existence combinations that decide it (this is the same discipline `assessLaneLegs`
 * states for lane measurement — measure first, classify a closed set afterwards).
 */
export interface WorkspaceWorktreeTeardownPathFacts {
  /** Canonicalised path persisted on the card (`workspaceWorktrees[repoRel].worktreePath`). */
  persistedPath: string;
  /** Canonicalised CURRENT project/workspace root (`rootDir`). */
  rootDir: string;
  /** Canonicalised clone that would run the teardown, already resolved by the caller. */
  repoRootDir: string;
  /** Whether that clone directory exists. False is a parkable cause, never a generic failure. */
  repoRootExists: boolean;
  /** Whether the persisted directory exists on disk. */
  persistedExists: boolean;
  /**
   * Paths the CURRENT layout derives for this entry, each with its own existence flag, in priority order.
   * Built by the caller — it owns `settings.worktreesDir` — and normally exactly one path,
   * `resolveWorkspaceRepoWorktreePath(resolveWorkspaceTaskWorktreeDir(root, settings, taskId), repoRel)`.
   *
   * A set rather than one path because a member's path has more than one legitimate spelling (the RUFU-390
   * root-member reuse repoints the entry at the registered worktree already holding `fusion/<id>`), and a
   * classifier handed only the persisted string re-invents RUFU-390's false "already checked out" conflict.
   *
   * `classifyWorkspaceWorktreeTeardownPath` rejects candidates itself rather than trusting the caller: a
   * candidate equal to the workspace root or to `repoRootDir` names a SHARED repository, which is never this
   * sweep's to delete, and a candidate outside the current root is not anchored to anything.
   */
  derived: ReadonlyArray<{ path: string; exists: boolean }>;
}

export interface WorkspaceWorktreeTeardownPathVerdict {
  state: WorkspaceWorktreeTeardownPathState;
  /** For `re-anchor`, the derived path the pointer should be re-based onto. Absent for every other state. */
  anchorPath?: string;
}

/**
 * Classify one persisted workspace worktree path against the CURRENT project root before any destructive
 * git operation is considered. See `WorkspaceWorktreeTeardownPathState` for what each verdict licenses.
 *
 * The order of the ladder is the contract:
 * 1. A clone that is not on disk is decided first, because every other verdict is reached by running git
 *    with that directory as `cwd` — classifying onward would license a command that cannot run.
 * 2. In-root is decided before any existence test, so this card changes nothing for a path the sweep
 *    already handled lawfully (including a genuine pre-group layout that sits inside the root).
 * 3. `re-anchor` is decided BEFORE `out-of-root-existing` on purpose: when the current root has a real
 *    checkout and only the prefix on the card is stale, the live checkout is what gets anchored, and the
 *    stale directory is left exactly where it is. Nothing outside the current root is ever deleted, which
 *    is the FN-9233 safety catch this card preserves rather than narrows.
 * 4. Only a persisted directory that is gone, with nothing derived in its place, may retire the pointer.
 *    Absence of the directory is the proof; `git worktree prune` afterwards touches only metadata that
 *    already describes a vanished path — `git worktree remove` on a nonexistent path is never issued.
 */
export function classifyWorkspaceWorktreeTeardownPath(
  facts: WorkspaceWorktreeTeardownPathFacts,
): WorkspaceWorktreeTeardownPathVerdict {
  if (!facts.repoRootExists) return { state: "repo-root-missing" };
  if (isStrictDescendantPath(facts.rootDir, facts.persistedPath)) return { state: "in-root" };
  /*
  FNXC:WorkspaceTeardownPath 2026-11-27-19:20 (RUFU-537):
  Which candidates may become a re-anchor target, decided HERE rather than left to the caller. A derived path
  is the address of something a later step will `git worktree remove`, so a candidate that names a shared
  repository would turn a pointer repair into the deletion of the user's own clone. Two exclusions, both
  measured rather than defensive:
  - the workspace root, or `repoRootDir` itself. The workspace root IS a repository (a workspace is a repo
    with member repositories nested in it), and `join(root, repoRel)` is a member's SOURCE checkout, not a
    task checkout — task members live under the task directory. Under the RUFU-390 root-member reuse the two
    collapse to one directory, which is precisely the case that must re-anchor onto NOTHING and fall through
    to `retire-unregistered` (directory gone) or `out-of-root-existing` (refuse, report, budget).
  - anything outside the current root. `isStrictDescendantPath` already refuses the root itself, so this is
    the general form, and it also covers a `worktreesDir` misconfigured to point elsewhere.
  */
  const anchor = facts.derived.find((candidate) => candidate.exists
    && candidate.path !== facts.rootDir
    && candidate.path !== facts.repoRootDir
    && isStrictDescendantPath(facts.rootDir, candidate.path));
  if (anchor) return { state: "re-anchor", anchorPath: anchor.path };
  if (facts.persistedExists) return { state: "out-of-root-existing" };
  return { state: "retire-unregistered" };
}

/*
FNXC:WorkspacePathMigration 2026-12-12-22:44 (RUFU-569):
A project path migration leaves every persisted `task.workspaceWorktrees.*.worktreePath` pointing into
the abandoned root while the project record answers for the NEW root. The teardown classifier above
already decides that fact as a closed set; what it deliberately does NOT do is measure the disk
(`persistedExists` / `repoRootExists` / `derived[].exists` are caller-supplied facts, so a decision that
reaches a destructive operation stays re-derivable and testable across existence combinations).

`classifyWorkspaceMemberWorktreePath` is the ONE thin call-site helper that supplies those measured
facts and consumes the SAME classifier — no second out-of-root predicate, no sixth state, and the only
place the closed state names are read as literals. The decision it returns answers the three questions
the consumers actually ask, in product terms rather than state names:
- `stale`: the persisted path is a pointer the current project root no longer owns. It is NOT a
  checkout, it IS repairable by the next acquisition (which re-derives the member path from the current
  root and rewrites the entry inside the acquiring transaction), and NOTHING under it is ever a
  deletion target. `repo-root-missing` is deliberately NOT stale: the member clone absent under the
  current root is RUFU-567's class, and RUFU-379 forbids manufacturing an acquire loop over it.
- `inRoot`: the persisted path is inside the current root — today's behavior applies unchanged,
  including a genuine pre-group checkout that escapes the task directory but stays in the root.
- `undefined` (no decision object): the entry carries no persisted path at all — "never acquired",
  never stale. Callers keep their existing missing-path handling for that shape.

Realpath resolution with a lexical fallback is the RUFU-519 discipline: under a symlinked workspace
root a purely lexical comparison would declare a perfectly good member worktree stale, and a stale
pointer would look good. Symlinks are resolved when the OS can answer; `resolve()` is the fallback when
it cannot (a dangling path still classifies by its lexical shape).
*/
export interface WorkspaceMemberWorktreePathInput {
  /** The CURRENT project/workspace root the entry is measured against (`rootDir` / `workspaceRootDir`). */
  rootDir: string;
  taskId: string;
  repoRelPath: string;
  /** The persisted `workspaceWorktrees[repoRelPath].worktreePath`, if any. */
  persistedPath: string | undefined;
  settings?: Pick<Settings, "worktreesDir">;
  /**
   * Additional legitimate derived spellings for this entry, each measured for existence — normally the
   * RUFU-390 root-member reuse target (the registered worktree already holding `fusion/<id>`). Priority
   * order is preserved: the layout-derived path comes first, alternates after.
   */
  additionalDerivedPaths?: readonly string[];
}

export interface WorkspaceMemberWorktreePathDecision {
  /** The classifier's closed verdict, for callers that need the anchor path or the exact state. */
  verdict: WorkspaceWorktreeTeardownPathVerdict;
  /** True for `re-anchor`, `out-of-root-existing`, `retire-unregistered`: stale, repairable, never a checkout, never a deletion target. */
  stale: boolean;
  /** True only for `in-root`: the persisted location is inside the current root and behaves as today. */
  inRoot: boolean;
}

/** realpath when the OS can answer, lexical `resolve()` otherwise (RUFU-519 symlink discipline). */
function canonicalizeForClassification(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function classifyWorkspaceMemberWorktreePath(
  input: WorkspaceMemberWorktreePathInput,
): WorkspaceMemberWorktreePathDecision | undefined {
  const persistedPath = typeof input.persistedPath === "string" ? input.persistedPath.trim() : "";
  if (!persistedPath) return undefined;
  const rootDir = canonicalizeForClassification(input.rootDir);
  const persisted = canonicalizeForClassification(persistedPath);
  const repoRootDir = canonicalizeForClassification(join(rootDir, input.repoRelPath));
  const taskDir = resolveWorkspaceTaskWorktreeDir(rootDir, input.settings, input.taskId);
  const derivedCandidates = [
    resolveWorkspaceRepoWorktreePath(taskDir, input.repoRelPath),
    ...(input.additionalDerivedPaths ?? []),
  ].map((path) => {
    const canonical = canonicalizeForClassification(path);
    return { path: canonical, exists: existsSync(canonical) };
  });
  const verdict = classifyWorkspaceWorktreeTeardownPath({
    persistedPath: persisted,
    rootDir,
    repoRootDir,
    repoRootExists: existsSync(repoRootDir),
    persistedExists: existsSync(persisted),
    derived: derivedCandidates,
  });
  return {
    verdict,
    stale: verdict.state === "re-anchor"
      || verdict.state === "out-of-root-existing"
      || verdict.state === "retire-unregistered",
    inRoot: verdict.state === "in-root",
  };
}

/*
FNXC:WorktreePathRebase 2026-12-16-06:27 (RUFU-538):
A project-root change leaves git's worktree bookkeeping (and any persisted pointer) naming a
Fusion-managed worktree path under the ABANDONED root. When the same branch is later acquired in the
current repository, git refuses with `Branch <branch> is already checked out at <oldPath>`; the engine
used to read that registration as proof of a live foreign checkout and terminalize the card
(`refused-foreign-unmerged` -> sibling-branch mint or irreducible pause) even though the second address
was dead bookkeeping the project had already moved away from. The operator's SANE-480 evidence:
the card's directory existed under the NEW member with the identical tip, and a plain
`git worktree prune` in the old repository released it.

This predicate is the collision-ladder half of that invariant: "a worktree address the project moved
away from may neither steer a teardown forever nor terminalize a card that only needed a prune." It
decides, from caller-measured facts ONLY (no store read, no fs read - the same discipline
`classifyWorkspaceWorktreeTeardownPath` states), whether a registered path is a SUPERSEDED registration:

- The shape gate requires ALL of: a managed marker segment (`.fusion/worktrees`, or the legacy
  `.worktrees` only when the modern marker is absent from the path), the remainder after the marker
  beginning with the case-folded group segment, no segment of the path equal to a worktree-container
  name, and the path NOT a strict descendant of the current root. A worktrunk/custom path with no
  managed marker, a tree inside the current root, and a sibling card's tree therefore all answer
  `not-superseded` - this predicate may NEVER authorize acting on a real tree (the RUFU-537
  conservatism, restated: `out-of-root-existing` shapes stay untouched).
- `dead-managed-registration`: the shape passes and the registered directory is gone. This is the
  prune-then-retry license, and nothing stronger.
- `same-branch-at-desired-path`: the shape passes and the destination the CURRENT layout derives
  already hosts the branch - the two-addresses-one-dead shape where adoption is safe.

It deliberately does NOT cover the in-root adoption shape (registered path === the desired path):
that path is a strict descendant of the current root, fails the shape gate, and answers
`not-superseded`. The acquire lane measures that shape directly (existsSync + branch + tip match) and
adopts it; folding it in here would require the predicate to bless in-root paths, which is exactly the
authority a superseded-registration predicate must not carry.

The container names below are the core-side twin of the engine's `isWorktreeContainerDir`
(`packages/engine/src/worktree/worktree-paths.ts`): core cannot import the engine, so the set is
declared here and the engine keeps its own copy. Keep the two in sync.
*/
export type SupersededWorktreeRegistrationState =
  /** Not a superseded registration: today's verdicts and destinations apply unchanged. */
  | "not-superseded"
  /** A Fusion-managed registration under a root the project left, whose directory is gone: prune-then-retry. */
  | "dead-managed-registration"
  /** A superseded registration while the current layout's destination already hosts the branch: adopt. */
  | "same-branch-at-desired-path";

export interface SupersededWorktreeRegistrationFacts {
  /** Canonicalised path git's registration or refusal names. */
  registeredPath: string;
  /** Canonicalised CURRENT root/repository the collision is measured against. */
  currentRootDir: string;
  /** Case-folded task group segment the managed tree keys on (lowercased task id). */
  groupSegment: string;
  /** Whether the registered directory exists on disk. Caller-measured. */
  registeredExists: boolean;
  /** Whether the destination derived from the CURRENT layout already hosts the branch. Caller-measured. */
  desiredPathHostsBranch: boolean;
}

/* Core-side twin of the engine's `isWorktreeContainerDir`; see the FNXC block above. */
const SUPERSEDED_CONTAINER_DIRNAMES: ReadonlySet<string> = new Set([
  ".ai-merge",
  ".fusion-recovery",
  ".fusion-worktree-locks",
]);

export function classifySupersededWorktreeRegistration(
  facts: SupersededWorktreeRegistrationFacts,
): SupersededWorktreeRegistrationState {
  const groupSegment = facts.groupSegment.trim().toLowerCase();
  if (!groupSegment) return "not-superseded";
  const registeredSegments = resolve(facts.registeredPath).split(sep).filter(Boolean);
  const currentRoot = resolve(facts.currentRootDir);
  // Shape gate 1: the registered path must not be inside the CURRENT root - a superseded registration
  // is by definition an address the current layout does not own.
  if (isStrictDescendantPath(currentRoot, resolve(facts.registeredPath))) return "not-superseded";
  // Shape gate 2: no segment may name a worktree container (`.ai-merge`, recovery, locks).
  if (registeredSegments.some((segment) => SUPERSEDED_CONTAINER_DIRNAMES.has(segment))) return "not-superseded";
  // Shape gate 3: a managed marker segment, with the group segment immediately after it.
  // The legacy `.worktrees` marker is accepted only when the modern marker is absent from the path.
  const hasModernMarker = registeredSegments.some(
    (segment, index) => segment === "worktrees" && index > 0 && registeredSegments[index - 1] === ".fusion",
  );
  let markerIndex = -1;
  if (hasModernMarker) {
    markerIndex = registeredSegments.findIndex(
      (segment, index) => segment === "worktrees" && index > 0 && registeredSegments[index - 1] === ".fusion",
    );
  } else {
    markerIndex = registeredSegments.indexOf(LEGACY_WORKTREES_DIRNAME);
  }
  if (markerIndex < 0) return "not-superseded";
  const remainder = registeredSegments.slice(markerIndex + 1);
  if (remainder.length === 0) return "not-superseded";
  if (remainder[0]!.toLowerCase() !== groupSegment) return "not-superseded";
  // The shape is a Fusion-managed registration for THIS task under a root the project left.
  if (!facts.registeredExists) return "dead-managed-registration";
  if (facts.desiredPathHostsBranch) return "same-branch-at-desired-path";
  return "not-superseded";
}
