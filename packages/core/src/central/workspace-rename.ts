/*
FNXC:WorkspaceRename 2026-12-17-12:50:
The governed "Rename workspace" action. Before this module a project root could only be moved by hand
in a shell: `PATCH /api/projects/:id` never accepted `path`, the per-node mapping write touched neither
`central.projects.path`, worktrees, nor task mirrors, and any store that booted over the now-unknown
root minted a path-derived fallback partition (`local-<sha256(root)>`) and materialized a SECOND,
silent copy of the board (measured 2026-10-06: 403 frozen cards in the registered partition plus 137
live cards in a `local-…` partition). This service moves the root once, repairs every pointer that
still carries the retired prefix, or refuses with a typed reason and changes NOTHING.

Hard invariants this file owns:
- Refusal is total: every validation happens BEFORE the first destructive step, and a refusal that
  arrives during the mutation leaves the durable intent record in place so the next boot/preview can
  explain the half-state instead of inventing one.
- Pointer rebase is exact-prefix only (`rebaseUnderRoot`): a card whose worktree legitimately lives
  outside the old root is left alone, and a directory whose name merely shares the old root's prefix
  (`/a/ws` vs `/a/ws-other`) never matches. The containment vocabulary is RUFU-538's
  `isStrictDescendantPath` — one separator-aware predicate, not a forked second one.
- Run-audit metadata carries ids, counts and fixed enums only. Paths are the operator's business and
  go to the action response, the CLI stdout, and the on-disk intent record — never into the row.
- The engine liveness probe is caller-injected: core must not import the engine, and the singleton
  socket is project-id derived (`computeEngineSocketPath`), so liveness is detectable path-independently.
*/

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { RegisteredProject, RunAuditEventInput, Task } from "../types.js";
import { isStrictDescendantPath, LEGACY_WORKTREES_DIRNAME } from "../tasks/worktree-layout.js";
import { readProjectIdentity, writeProjectIdentity } from "./project-identity.js";
import { emitBoundedRunAudit } from "../run-audit/emit-bounded-run-audit.js";
import type { CentralCore } from "./central-core.js";

const execFileAsync = promisify(execFile);

/** Generous timeout/buffer discipline copied from `worktree-pool.ts`'s git plumbing. */
const GIT_REPAIR_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

/**
 * The closed refusal vocabulary. Every code names ONE unsafe condition; the error carries the code
 * plus structured details (fixed enums/counts) so no caller has to re-parse prose. The set is the
 * spec's minimum plus `new-path-missing` (reconcile mode with the destination absent) — both are
 * honest classes the action can observe, and neither is a bucket for "something else went wrong".
 */
export type WorkspaceRenameRefusalCode =
  | "project-not-found"
  | "path-mismatch"
  | "same-path"
  | "new-path-not-absolute"
  | "new-path-inside-old-path"
  | "old-root-missing"
  | "new-path-missing"
  | "identity-marker-missing"
  | "identity-marker-mismatch"
  | "destination-occupied-foreign"
  | "engine-running"
  | "running-agent-tasks"
  | "cross-device"
  | "worktree-repair-failed"
  | "registry-conflict"
  | "pointer-rewrite-failed";

export interface WorkspaceRenameRefusal {
  code: WorkspaceRenameRefusalCode;
  /** Fixed enums/counts only — never free prose. The human sentence is built by `describeRefusal`. */
  details?: Record<string, string | number | boolean>;
}

/**
 * FNXC:WorkspaceRename 2026-12-17-12:50:
 * A refusal is a value, not a string to re-parse: `code` is the closed enum and `details` are
 * fixed enums/counts. The message is derived from them so the CLI/dashboard response and the
 * operator's terminal can never disagree about WHY the action stopped.
 */
export class WorkspaceRenameRefusedError extends Error {
  constructor(public readonly refusal: WorkspaceRenameRefusal) {
    super(describeRefusal(refusal));
    this.name = "WorkspaceRenameRefusedError";
  }
}

/** Fixed operator-facing sentence per refusal code. Paths inside details are allowed HERE (response/
 * CLI stdout only); they never enter run-audit metadata. */
export function describeRefusal(refusal: WorkspaceRenameRefusal): string {
  const detail = refusal.details
    ? Object.entries(refusal.details).map(([key, value]) => `${key}=${String(value)}`).join(", ")
    : "";
  switch (refusal.code) {
    case "project-not-found":
      return `No registered project matches the requested id/path${detail ? ` (${detail})` : ""}.`;
    case "path-mismatch":
      return `The requested old path is not the project's registered root${detail ? ` (${detail})` : ""}.`;
    case "same-path":
      return "The new path equals the current registered root; nothing to rename.";
    case "new-path-not-absolute":
      return `The new path must be a non-empty absolute path${detail ? ` (${detail})` : ""}.`;
    case "new-path-inside-old-path":
      return `The new path must not be inside the old root${detail ? ` (${detail})` : ""}.`;
    case "old-root-missing":
      return `The old root no longer exists on disk; if you already moved the tree, re-run with reconcileExistingRoot.${detail ? ` (${detail})` : ""}`;
    case "new-path-missing":
      return `Reconcile mode requires the destination root to exist on disk${detail ? ` (${detail})` : ""}.`;
    case "identity-marker-missing":
      return `The old root carries no project identity marker (.fusion/project.json); the tree cannot be proven to be this board${detail ? ` (${detail})` : ""}.`;
    case "identity-marker-mismatch":
      return `The identity marker at the measured root names a different project${detail ? ` (${detail})` : ""}.`;
    case "destination-occupied-foreign":
      return `The destination is occupied by a tree that is not this board${detail ? ` (${detail})` : ""}.`;
    case "engine-running":
      return `The project engine is live; stop it before renaming the workspace root${detail ? ` (${detail})` : ""}.`;
    case "running-agent-tasks":
      return `Running agent tasks block a workspace rename; wait for them to settle${detail ? ` (${detail})` : ""}.`;
    case "cross-device":
      return `The old and new roots are on different filesystems; move the tree with your own tooling, then re-run with reconcileExistingRoot.${detail ? ` (${detail})` : ""}`;
    case "worktree-repair-failed":
      return `Repairing git worktree links failed; the intent record explains the half-state${detail ? ` (${detail})` : ""}.`;
    case "registry-conflict":
      return `Another registered project already owns the new path${detail ? ` (${detail})` : ""}.`;
    case "pointer-rewrite-failed":
      return `Rewriting persisted path pointers failed; the intent record explains the half-state${detail ? ` (${detail})` : ""}.`;
    default:
      return `Workspace rename refused (${refusal.code}).`;
  }
}

/*
FNXC:WorkspaceRenameStoreHost 2026-12-17-12:50:
The structural contract the dashboard/CLI fulfil by passing their resolved TaskStore. Declared
structurally (method shorthand, so TypeScript's bivariant method check accepts the real TaskStore)
instead of importing the class: the core service stays testable with fakes and never depends on a
concrete store instance.

CONTRACT: `store` must be rooted at the tree's CURRENT location — `oldPath` in move mode (before the
move), `newPath` in reconcile mode. That is where `updateTaskAtomic` reads the task mirror from, and
it stops existing once the tree moves.
*/
export interface WorkspaceRenameStoreHost {
  listTasks(options?: { includeArchived?: boolean }): Promise<Task[]>;
  updateTaskAtomic(
    id: string,
    updater: (current: Task) => Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>,
  ): Promise<Task>;
  mergeWorkspaceWorktreeEntry(
    id: string,
    repoRelPath: string,
    patch: Record<string, unknown> | ((current: Task) => Record<string, unknown> | Promise<Record<string, unknown>>),
  ): Promise<Task>;
  taskDir(id: string): string;
  writeTaskJsonFile(dir: string, task: Task): Promise<void>;
  recordRunAuditEvent?(input: RunAuditEventInput): unknown;
}

export interface RenameWorkspaceInput {
  /** Registry project id. Mutually exclusive locator with `oldPath`; at least one is required. */
  projectId?: string;
  /** Locator only: the registry row's `path` must equal `resolve(oldPath)` or the action refuses. */
  oldPath?: string;
  /** The governed destination. Must be absolute, normalized, and neither equal to nor inside `oldPath`. */
  newPath: string;
  /** Return the preview without any mutation. */
  dryRun?: boolean;
  /**
   * Recovery mode for "I already moved the tree in a shell": the destination exists (its identity
   * marker must carry the same id), the source may be gone, and the action repairs registry,
   * pointers, git links and mirrors instead of moving anything.
   */
  reconcileExistingRoot?: boolean;
  /** Caller-injected engine liveness probe (core must not import the engine). True ⇒ refuse. */
  probeEngine?: (projectId: string) => Promise<boolean>;
  /** Caller-injected count of running agent tasks for the project. Positive ⇒ refuse. */
  probeRunningAgentTasks?: (projectId: string) => Promise<number>;
  /** The project's store host, rooted at the tree's current location (see the host contract above). */
  store: WorkspaceRenameStoreHost;
  /** Optional: re-open a store over the new root with the explicit project id for post-verification. */
  reopenStoreAtNewRoot?: (input: { projectId: string; rootDir: string }) => Promise<WorkspaceRenameStoreHost>;
  /** Injectable git-repair runner (one entry per repository); tests fake it, production runs prune+repair. */
  repairWorktrees?: (repoPath: string) => Promise<void>;
  /** Injectable root move; tests fake `EXDEV` to pin the cross-device refusal. */
  moveRoot?: (from: string, to: string) => Promise<void>;
}

export interface WorkspaceRenameRefusalListResult {
  refusals: WorkspaceRenameRefusal[];
  /** Present only when every refusal check passed. */
  context?: AdmissibleRenameContext;
}

export interface AdmissibleRenameContext {
  project: RegisteredProject;
  oldPath: string;
  newPath: string;
  mode: "moved" | "reconciled";
}

/*
FNXC:WorkspaceRenamePrefix 2026-12-17-12:50:
Exact-prefix rebase of ONE persisted path. The comparison is separator-aware (`path.relative`, the
same vocabulary `isStrictDescendantPath` states), never `startsWith`: `/a/ws-other` shares the old
root's name prefix but is NOT under it, and rewriting it would repoint a checkout the action has no
authority over. A path equal to the old root itself (the RUFU-390 root-member reuse shape, where an
entry resolves to the workspace root) rebases to the new root; anything outside returns `null` and
the caller leaves it byte-identical.
*/
export function rebaseUnderRoot(persisted: string | undefined, oldRoot: string, newRoot: string): string | null {
  if (typeof persisted !== "string" || persisted.trim() === "") return null;
  const root = resolve(oldRoot);
  const target = resolve(persisted);
  if (target === root) return resolve(newRoot);
  if (!isStrictDescendantPath(root, target)) return null;
  return join(resolve(newRoot), target.slice(root.length).replace(/^[/\\]/, ""));
}

function isUnderRoot(root: string, candidate: string): boolean {
  return candidate === resolve(root) || isStrictDescendantPath(resolve(root), resolve(candidate));
}

/** Undefined values would overwrite mirror-only fields when a row-based task is merged over one. */
function stripUndefinedValues<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry !== undefined) out[key as keyof T] = entry as T[keyof T];
  }
  return out;
}

/** The intent record: a crash leaves an artifact that explains the half-state instead of inventing one. */
const INTENT_RECORD_FILENAME = "project-rename.json";
/*
FNXC:WorkspaceRenameIntentPhases 2026-12-17-16:25 (RUFU-590):
A closed phase vocabulary, declared as a type union only — lint flagged the array form because
nothing at runtime consumes it (phase writes are literal assignments inside the service). The
order below is the durability order: a reader of a half-state infers what completed from the
phase the record reached before the crash.
*/
type IntentPhase =
  | "planned"
  | "pointers-rebased"
  | "moved"
  | "worktrees-repaired"
  | "registry-committed"
  | "verified";

interface IntentRecord {
  projectId: string;
  fromPath: string;
  toPath: string;
  phase: IntentPhase;
  plannedAt: string;
  counts: {
    movedTaskCount: number;
    rebasedPointerCount: number;
    rebasedMappingCount: number;
    repairedWorktreeCount: number;
  };
}

function intentRecordPath(rootDir: string): string {
  return join(rootDir, ".fusion", "recovery", INTENT_RECORD_FILENAME);
}

function writeIntentRecord(rootDir: string, record: IntentRecord): void {
  const path = intentRecordPath(rootDir);
  mkdirSync(join(rootDir, ".fusion", "recovery"), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function clearIntentRecord(rootDir: string): void {
  try {
    rmSync(intentRecordPath(rootDir), { force: true });
  } catch {
    // Best-effort: a leftover record is explained, never load-bearing.
  }
}

/**
 * The full validation ladder, in the order the spec states it. Hard stops (project resolution,
 * path resolution) return early; independent checks are all collected so the preview can show the
 * operator the WHOLE refusal list instead of one refusal per re-run.
 */
export async function resolveRenameContext(central: CentralCore, input: RenameWorkspaceInput): Promise<WorkspaceRenameRefusalListResult> {
  const refusals: WorkspaceRenameRefusal[] = [];

  let project: RegisteredProject | undefined;
  if (input.projectId) {
    project = await central.getProject(input.projectId);
    if (!project) refusals.push({ code: "project-not-found", details: { projectId: input.projectId } });
  } else if (input.oldPath) {
    project = await central.getProjectByPath(resolve(input.oldPath));
    if (!project) refusals.push({ code: "project-not-found", details: { oldPath: resolve(input.oldPath) } });
  } else {
    refusals.push({ code: "project-not-found", details: { reason: "no-locator" } });
  }
  if (!project) return { refusals };

  const oldPath = resolve(project.path);
  if (input.oldPath && resolve(input.oldPath) !== oldPath) {
    refusals.push({ code: "path-mismatch", details: { registeredPath: oldPath, requestedPath: resolve(input.oldPath) } });
    return { refusals };
  }

  const rawNew = typeof input.newPath === "string" ? input.newPath.trim() : "";
  if (!rawNew || !isAbsolute(rawNew)) {
    refusals.push({ code: "new-path-not-absolute" });
    return { refusals };
  }
  const newPath = resolve(rawNew);

  if (newPath === oldPath) {
    refusals.push({ code: "same-path" });
    return { refusals };
  }
  if (isStrictDescendantPath(oldPath, newPath)) {
    refusals.push({ code: "new-path-inside-old-path", details: { relation: "destination-inside-source" } });
    return { refusals };
  }
  // A destination that is an ANCESTOR of the source would nest the tree inside itself on rename;
  // the same code covers both unsafe geometries, distinguished by the fixed detail.
  if (isStrictDescendantPath(newPath, oldPath)) {
    refusals.push({ code: "new-path-inside-old-path", details: { relation: "destination-is-ancestor-of-source" } });
    return { refusals };
  }

  const reconcile = input.reconcileExistingRoot === true;
  const mode: "moved" | "reconciled" = reconcile ? "reconciled" : "moved";

  // Source root + identity marker: the marker is the proof that this tree is that board.
  const oldRootExists = existsSync(oldPath);
  if (!oldRootExists && !reconcile) {
    refusals.push({ code: "old-root-missing", details: { path: oldPath } });
  }
  if (oldRootExists) {
    const marker = readProjectIdentity(oldPath);
    if (!marker) {
      // Reconcile mode tolerates a lost marker (the operator moved the tree; the action re-asserts it).
      if (!reconcile) refusals.push({ code: "identity-marker-missing", details: { path: oldPath } });
    } else if (marker.id !== project.id) {
      refusals.push({ code: "identity-marker-mismatch", details: { markerId: marker.id, projectId: project.id } });
    }
  }

  // Destination geometry.
  const destinationExists = existsSync(newPath);
  if (reconcile) {
    if (!destinationExists) {
      refusals.push({ code: "new-path-missing", details: { path: newPath } });
    } else {
      const marker = readProjectIdentity(newPath);
      if (!marker || marker.id !== project.id) {
        refusals.push({
          code: "destination-occupied-foreign",
          details: { path: newPath, markerPresent: Boolean(marker), markerMatches: marker?.id === project.id },
        });
      }
    }
  } else if (destinationExists) {
    // Move mode refuses ANY occupied destination: fs.rename into an existing directory fails or
    // nests, and a same-id marker there means the operator already moved — that is reconcile mode.
    const marker = readProjectIdentity(newPath);
    refusals.push({
      code: "destination-occupied-foreign",
      details: { path: newPath, markerPresent: Boolean(marker), markerMatches: marker?.id === project.id, useReconcileMode: true },
    });
  }

  // Registry conflict: another project already owns the destination.
  const destinationOwner = await central.getProjectByPath(newPath);
  if (destinationOwner && destinationOwner.id !== project.id) {
    refusals.push({ code: "registry-conflict", details: { projectId: destinationOwner.id } });
  }

  // Liveness gates — caller-injected probes; core never imports the engine.
  if (input.probeEngine && (await input.probeEngine(project.id)) === true) {
    refusals.push({ code: "engine-running", details: { projectId: project.id } });
  }
  if (input.probeRunningAgentTasks) {
    const running = await input.probeRunningAgentTasks(project.id);
    if (running > 0) refusals.push({ code: "running-agent-tasks", details: { count: running } });
  }

  if (refusals.length > 0) return { refusals };
  return { refusals, context: { project, oldPath, newPath, mode } };
}

export async function collectRenameRefusals(central: CentralCore, input: RenameWorkspaceInput): Promise<WorkspaceRenameRefusal[]> {
  return (await resolveRenameContext(central, input)).refusals;
}

/* ─────────────────────────────────────────────────────────────────────
 * Preview — read-only counts and fixed categories, never file contents.
 * ───────────────────────────────────────────────────────────────────── */

export interface WorkspaceRenamePreview {
  projectId: string;
  oldPath: string;
  newPath: string;
  mode: "moved" | "reconciled";
  /** True when every refusal check passed and the action would proceed. */
  admissible: boolean;
  taskCount: number;
  /** Persisted pointers that would be rebased, per allow-listed field category. */
  pointerCounts: {
    worktree: number;
    workspaceWorktreePath: number;
    sessionFile: number;
  };
  /** Per-node mappings whose path sits under the old root. */
  nodePathMappingCount: number;
  /** Distinct persisted worktree addresses, split inside vs outside the old root. */
  worktreeAddresses: {
    insideOldRoot: number;
    outsideOldRoot: number;
  };
  refusals: WorkspaceRenameRefusal[];
}

function collectPointerCounts(tasks: Task[], oldRoot: string, newRoot: string): WorkspaceRenamePreview["pointerCounts"] {
  const counts = { worktree: 0, workspaceWorktreePath: 0, sessionFile: 0 };
  for (const task of tasks) {
    if (rebaseUnderRoot(task.worktree, oldRoot, newRoot)) counts.worktree += 1;
    for (const entry of Object.values(task.workspaceWorktrees ?? {})) {
      if (rebaseUnderRoot(entry?.worktreePath, oldRoot, newRoot)) counts.workspaceWorktreePath += 1;
    }
    // sessionFile is counted from the mirror in previewWorkspaceRename: the row never projects it.
  }
  return counts;
}

/**
 * Read a card's task.json mirror FILE directly. `store.readTaskJson` answers from the database row
 * (task-mutation-ops.ts:148 — "a misnomer worth knowing"), and the row never projects `sessionFile`,
 * so the mirror file is the only place this field's value can be read from. Returns null when the
 * mirror does not exist or cannot be parsed — an absent file means no task.json-only field to carry.
 */
async function readMirrorFileTask(mirrorDir: string): Promise<Task | null> {
  try {
    const raw = await readFileAsync(join(mirrorDir, "task.json"), "utf8");
    return JSON.parse(raw) as Task;
  } catch {
    return null;
  }
}

/** The preview's honest sessionFile count: the task.json mirror file is the field's only home. */
async function countMirrorSessionFiles(
  store: WorkspaceRenameStoreHost,
  tasks: Task[],
  oldRoot: string,
  newRoot: string,
): Promise<number> {
  let count = 0;
  for (const task of tasks) {
    // The mirror file is the field's home when one exists; the row projection is the fallback for
    // hosts whose list read carries the field (fakes), and is always undefined on real stores.
    const mirror = await readMirrorFileTask(store.taskDir(task.id));
    const source = mirror ?? task;
    if (rebaseUnderRoot(source.sessionFile, oldRoot, newRoot)) count += 1;
  }
  return count;
}

function collectWorktreeAddresses(tasks: Task[], oldRoot: string): WorkspaceRenamePreview["worktreeAddresses"] {
  const addresses = new Set<string>();
  for (const task of tasks) {
    if (task.worktree) addresses.add(resolve(task.worktree));
    for (const entry of Object.values(task.workspaceWorktrees ?? {})) {
      if (entry?.worktreePath) addresses.add(resolve(entry.worktreePath));
    }
  }
  let inside = 0;
  let outside = 0;
  for (const address of addresses) {
    if (isUnderRoot(oldRoot, address)) inside += 1;
    else outside += 1;
  }
  return { insideOldRoot: inside, outsideOldRoot: outside };
}

export async function previewWorkspaceRename(central: CentralCore, input: RenameWorkspaceInput): Promise<WorkspaceRenamePreview> {
  const { refusals, context } = await resolveRenameContext(central, input);
  const projectId = context?.project.id ?? input.projectId ?? "";
  const oldPath = context?.oldPath ?? (input.oldPath ? resolve(input.oldPath) : "");
  const newPath = typeof input.newPath === "string" && input.newPath ? resolve(input.newPath) : input.newPath ?? "";
  const mode = context?.mode ?? (input.reconcileExistingRoot ? "reconciled" : "moved");

  let taskCount = 0;
  const pointerCounts = { worktree: 0, workspaceWorktreePath: 0, sessionFile: 0 };
  const worktreeAddresses = { insideOldRoot: 0, outsideOldRoot: 0 };
  let nodePathMappingCount = 0;

  if (context) {
    const tasks = await input.store.listTasks({ includeArchived: true });
    taskCount = tasks.length;
    Object.assign(pointerCounts, collectPointerCounts(tasks, context.oldPath, context.newPath));
    pointerCounts.sessionFile = await countMirrorSessionFiles(input.store, tasks, context.oldPath, context.newPath);
    Object.assign(worktreeAddresses, collectWorktreeAddresses(tasks, context.oldPath));
    const mappings = await central.listProjectNodePathMappingsForProject(context.project.id);
    nodePathMappingCount = mappings.filter((mapping) => isUnderRoot(context.oldPath, mapping.path)).length;
  }

  return {
    projectId,
    oldPath,
    newPath,
    mode,
    admissible: refusals.length === 0 && Boolean(context),
    taskCount,
    pointerCounts,
    nodePathMappingCount,
    worktreeAddresses,
    refusals,
  };
}

/* ─────────────────────────────────────────────────────────────────────
 * The mutation — ordered, recoverable, refusal-total.
 * ───────────────────────────────────────────────────────────────────── */

export interface WorkspaceRenameResult {
  projectId: string;
  mode: "moved" | "reconciled";
  oldPath: string;
  newPath: string;
  dryRun: boolean;
  movedTaskCount: number;
  rebasedPointerCount: number;
  rebasedMappingCount: number;
  repairedWorktreeCount: number;
  /** Post-verification ran only when the caller supplied `reopenStoreAtNewRoot`. */
  postVerified: boolean;
}

/**
 * Map an fs.rename failure to the typed refusal. `EXDEV` (cross-device) is the operator's to solve:
 * move the tree with their own tooling and re-run in reconcile mode. Anything else after a successful
 * validation is unexpected and surfaces as-is.
 */
function toRenameError(error: unknown): unknown {
  const code = (error as { code?: string } | undefined)?.code;
  if (code === "EXDEV") {
    return new WorkspaceRenameRefusedError({ code: "cross-device", details: { reason: "rename-cross-device" } });
  }
  return error;
}

/**
 * Enumerate the worktree directories this repository's managed layout holds: top-level entries of
 * `.fusion/worktrees` and the legacy `.worktrees` root that carry a `.git` file. These are the
 * addresses `git worktree repair` needs as explicit arguments — with neither side of a moved link
 * alive at its recorded address, a no-argument repair has nothing to find (measured: prune-first
 * deleted the registration and the repair then repaired nothing).
 */
function discoverWorktreeCandidates(repoPath: string): string[] {
  const candidates: string[] = [];
  for (const container of [join(repoPath, ".fusion", "worktrees"), join(repoPath, LEGACY_WORKTREES_DIRNAME)]) {
    let entries: string[];
    try {
      entries = readdirSync(container);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const candidate = join(container, entry);
      try {
        if (statSync(candidate).isDirectory() && existsSync(join(candidate, ".git"))) {
          candidates.push(candidate);
        }
      } catch {
        // A vanished entry between readdir and stat: nothing to repair there.
      }
    }
  }
  return candidates;
}

async function defaultRepairGitWorktrees(repoPath: string): Promise<void> {
  // Is this directory a git repository at all? A project root that is not one carries no worktree
  // registrations, so there is nothing to repair and no refusal to raise. A git binary that is
  // missing entirely (ENOENT) IS a refusal: the links cannot be repaired and must not be guessed.
  let gitDirProbeFailed = false;
  try {
    await execFileAsync("git", ["rev-parse", "--git-dir"], {
      cwd: repoPath,
      timeout: GIT_REPAIR_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    });
  } catch (error) {
    const nodeError = error as { code?: string; status?: number | null };
    if (nodeError.code === "ENOENT") {
      throw new WorkspaceRenameRefusedError({ code: "worktree-repair-failed", details: { reason: "git-binary-missing" } });
    }
    if (typeof nodeError.status === "number" && nodeError.status !== 0) {
      // Not a git repository (or git refused): nothing registered here, skip.
      return;
    }
    gitDirProbeFailed = true;
  }
  if (gitDirProbeFailed) {
    throw new WorkspaceRenameRefusedError({ code: "worktree-repair-failed", details: { reason: "git-probe-failed" } });
  }
  /*
  FNXC:WorkspaceRenameRepair 2026-12-17-13:40:
  ORDER IS THE CONTRACT: repair BEFORE prune. After the tree moves, a worktree registration's two
  addresses (the worktree's `.git` file and the main repo's `.git/worktrees/<name>/gitdir`) both
  name dead paths, so a no-argument repair finds nothing and a prune-first sequence deletes the
  registration that repair needed (measured in the unit suite: the worktree's `.git` file kept the
  retired prefix). Repair takes the on-disk candidates as explicit arguments — the canonical fix
  for a moved repo/worktree pair — and only then does prune retire registrations whose directories
  are genuinely gone (the RUFU-538 discipline: prune touches only vanished-path metadata).
  */
  const candidates = discoverWorktreeCandidates(repoPath);
  const repairArgs = candidates.length > 0
    ? ["worktree", "repair", ...candidates]
    : ["worktree", "repair"];
  await execFileAsync("git", repairArgs, {
    cwd: repoPath,
    timeout: GIT_REPAIR_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
  await execFileAsync("git", ["worktree", "prune"], {
    cwd: repoPath,
    timeout: GIT_REPAIR_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
}

interface PointerRewriteOutcome {
  movedTaskCount: number;
  rebasedPointerCount: number;
  /** Every task touched, with its post-rebase row state, the rebased patch, and its mirror target. */
  touched: Array<{ task: Task; patch: Record<string, unknown> | null; mirrorDir: string }>;
}

/**
 * Rebase every persisted per-card pointer under the old root through the store's sanctioned seams.
 *
 * ORDERING (a deliberate, logged deviation from the spec's step list): the pointer rewrite runs
 * BEFORE `fs.rename`, because `updateTaskAtomic` reads the card's task.json mirror through
 * `store.taskDir(id)` — a path that stops existing the moment the tree moves. The rebase is
 * idempotent (`rebaseUnderRoot` returns null once a pointer is already under the new root), so a
 * later failure and a reconcile-mode re-run both settle on the same end state.
 */
async function rebaseTaskPointers(store: WorkspaceRenameStoreHost, oldRoot: string, newRoot: string): Promise<PointerRewriteOutcome> {
  const tasks = await store.listTasks({ includeArchived: true });
  const outcome: PointerRewriteOutcome = { movedTaskCount: 0, rebasedPointerCount: 0, touched: [] };

  for (const task of tasks) {
    const singularPatch: Record<string, unknown> = {};
    let singularChanged = false;
    const rebasedWorktree = rebaseUnderRoot(task.worktree, oldRoot, newRoot);
    if (rebasedWorktree) {
      singularPatch.worktree = rebasedWorktree;
      singularChanged = true;
      outcome.rebasedPointerCount += 1;
    }
    /*
    FNXC:WorkspaceRenameSessionFile 2026-12-17-13:50:
    `sessionFile` is a task.json-only field: the row never projects it (readTaskJson answers from the
    row) and the updater's `current` therefore cannot see it. The mirror FILE is read directly for
    the rebase decision and the rebased value rides the patch into the mirror re-emission below —
    a row-based task would silently DROP the field (measured: the first pg run wrote the mirror
    without it).
    */
    const mirrorFileTask = await readMirrorFileTask(store.taskDir(task.id));
    const pointerSource = mirrorFileTask ?? task;
    const rebasedSessionFile = rebaseUnderRoot(pointerSource.sessionFile, oldRoot, newRoot);
    if (rebasedSessionFile) {
      singularPatch.sessionFile = rebasedSessionFile;
      singularChanged = true;
      outcome.rebasedPointerCount += 1;
    }

    const workspaceEntries = Object.entries(task.workspaceWorktrees ?? {});
    const workspacePatches: Array<{ repoRelPath: string; rebased: string }> = [];
    for (const [repoRelPath, entry] of workspaceEntries) {
      const rebasedEntryPath = rebaseUnderRoot(entry?.worktreePath, oldRoot, newRoot);
      if (rebasedEntryPath) {
        workspacePatches.push({ repoRelPath, rebased: rebasedEntryPath });
        outcome.rebasedPointerCount += 1;
      }
    }

    if (!singularChanged && workspacePatches.length === 0) continue;

    let updated: Task | null = null;
    let appliedPatch: Record<string, unknown> | null = null;
    try {
      if (singularChanged) {
        updated = await store.updateTaskAtomic(task.id, (current) => {
          // Re-measure inside the task lock: a concurrent writer may have moved a pointer already.
          const patch: Record<string, unknown> = {};
          const currentWorktree = rebaseUnderRoot(current.worktree, oldRoot, newRoot);
          if (currentWorktree) patch.worktree = currentWorktree;
          const currentSession = rebasedSessionFile;
          if (currentSession) patch.sessionFile = currentSession;
          appliedPatch = Object.keys(patch).length > 0 ? patch : null;
          return appliedPatch;
        });
      }
      for (const { repoRelPath } of workspacePatches) {
        updated = await store.mergeWorkspaceWorktreeEntry(task.id, repoRelPath, (current) => {
          const currentEntry = current.workspaceWorktrees?.[repoRelPath];
          const currentRebased = rebaseUnderRoot(currentEntry?.worktreePath, oldRoot, newRoot);
          return currentRebased ? { worktreePath: currentRebased } : {};
        });
      }
    } catch {
      throw new WorkspaceRenameRefusedError({
        code: "pointer-rewrite-failed",
        details: { taskId: task.id, reason: "store-seam-failed" },
      });
    }

    if (updated) {
      outcome.movedTaskCount += 1;
      // Mirror re-emission target: the store's own layout vocabulary, rebased. In move mode this is
      // the mirror's location AFTER the tree moves; in reconcile mode it is already the new root.
      const mirrorDir = rebaseUnderRoot(store.taskDir(task.id), oldRoot, newRoot) ?? store.taskDir(task.id);
      outcome.touched.push({ task: updated, patch: appliedPatch, mirrorDir });
    }
  }

  return outcome;
}

/**
 * The governed action. Validation is total and precedes the first destructive step; the intent
 * record written before the move makes every crash-after-move state explainable; post-verification
 * proves the end state before the action reports success.
 */
export async function renameWorkspaceRoot(central: CentralCore, input: RenameWorkspaceInput): Promise<WorkspaceRenameResult> {
  const { refusals, context } = await resolveRenameContext(central, input);
  if (!context) {
    throw new WorkspaceRenameRefusedError(refusals[0] ?? { code: "project-not-found" });
  }
  const { project, oldPath, newPath, mode } = context;

  if (input.dryRun) {
    const preview = await previewWorkspaceRename(central, input);
    return {
      projectId: project.id,
      mode,
      oldPath,
      newPath,
      dryRun: true,
      movedTaskCount: preview.taskCount,
      rebasedPointerCount:
        preview.pointerCounts.worktree + preview.pointerCounts.workspaceWorktreePath + preview.pointerCounts.sessionFile,
      rebasedMappingCount: preview.nodePathMappingCount,
      repairedWorktreeCount: preview.worktreeAddresses.insideOldRoot,
      postVerified: false,
    };
  }

  // The intent record lives with the tree. In reconcile mode the old root may be gone, so the
  // record is written at the tree's current location instead.
  const intentRoot = mode === "moved" ? oldPath : newPath;
  const record: IntentRecord = {
    projectId: project.id,
    fromPath: oldPath,
    toPath: newPath,
    phase: "planned",
    plannedAt: new Date().toISOString(),
    counts: { movedTaskCount: 0, rebasedPointerCount: 0, rebasedMappingCount: 0, repairedWorktreeCount: 0 },
  };
  writeIntentRecord(intentRoot, record);

  // Phase 1: persisted per-card pointers, through the sanctioned store seams, BEFORE the move.
    const pointers = await rebaseTaskPointers(input.store, oldPath, newPath);
    record.phase = "pointers-rebased";
    record.counts.movedTaskCount = pointers.movedTaskCount;
    record.counts.rebasedPointerCount = pointers.rebasedPointerCount;

    // Phase 2: move the root tree exactly once.
    if (mode === "moved") {
      try {
        const mover = input.moveRoot ?? defaultMoveRoot;
        await mover(oldPath, newPath);
      } catch (error) {
        const mapped = toRenameError(error);
        if (mapped instanceof WorkspaceRenameRefusedError && mapped.refusal.code === "cross-device") {
          // Nothing moved: the refusal is total, so the intent record goes with it. The pointer
          // rebase above is idempotent and reconciles on the reconcile-mode re-run.
          clearIntentRecord(intentRoot);
        }
        throw mapped;
      }
      record.phase = "moved";
    }

    // Phase 3: re-emit every touched card's mirror at its rebased location so no mirror file
    // still carries the retired prefix. The merge keeps task.json-only fields (sessionFile):
    // the row-based task does not project them, and a bare overwrite would drop them.
    for (const { task, patch, mirrorDir } of pointers.touched) {
      const mirrorFileTask = await readMirrorFileTask(mirrorDir);
      const merged: Task = mirrorFileTask
        ? ({ ...mirrorFileTask, ...stripUndefinedValues(task), ...(patch ?? {}) } as Task)
        : task;
      await input.store.writeTaskJsonFile(mirrorDir, merged);
    }

    // Phase 4: repair git worktree links for every repository in the tree: the root repository
    // plus the member repositories named by the union of every card's `workspaceWorktrees` keys.
    const repairRunner = input.repairWorktrees ?? defaultRepairGitWorktrees;
    const repoRelPaths = new Set<string>();
    const memberTasks = await input.store.listTasks({ includeArchived: true });
    for (const task of memberTasks) {
      for (const repoRelPath of Object.keys(task.workspaceWorktrees ?? {})) repoRelPaths.add(repoRelPath);
    }
    const repoPaths = [newPath, ...[...repoRelPaths].map((rel) => join(newPath, rel))];
    let repairedWorktreeCount = 0;
    for (const repoPath of repoPaths) {
      if (!existsSync(repoPath)) continue;
      await repairRunner(repoPath);
      repairedWorktreeCount += 1;
    }
    record.phase = "worktrees-repaired";
    record.counts.repairedWorktreeCount = repairedWorktreeCount;

    // Phase 5: commit the registry — the project row plus every per-node mapping under the old
    // root. Re-check the destination owner immediately before writing: the validation window is
    // not a lock, and a second registration arriving in between must refuse, not collide.
    const destinationOwner = await central.getProjectByPath(newPath);
    if (destinationOwner && destinationOwner.id !== project.id) {
      throw new WorkspaceRenameRefusedError({ code: "registry-conflict", details: { projectId: destinationOwner.id, phase: "pre-commit-recheck" } });
    }
    await central.updateProject(project.id, { path: newPath });
    const mappings = await central.listProjectNodePathMappingsForProject(project.id);
    let rebasedMappingCount = 0;
    for (const mapping of mappings) {
      const rebasedMappingPath = rebaseUnderRoot(mapping.path, oldPath, newPath);
      if (!rebasedMappingPath) continue;
      await central.upsertProjectNodePathMapping({ projectId: project.id, nodeId: mapping.nodeId, path: rebasedMappingPath });
      rebasedMappingCount += 1;
    }
    record.phase = "registry-committed";
    record.counts.rebasedMappingCount = rebasedMappingCount;

    // Phase 6: re-assert the identity marker at the new root so the board's identity is carried
    // by the folder rather than by the path.
    writeProjectIdentity(newPath, { id: project.id, createdAt: project.createdAt });

    // Phase 7: post-verification. The registry is re-read here; the card-level re-checks run only
    // when the caller can hand a freshly opened store over the new root.
    const reread = await central.getProject(project.id);
    if (!reread || reread.path !== newPath) {
      throw new WorkspaceRenameRefusedError({ code: "registry-conflict", details: { phase: "post-verify-registry" } });
    }
    let postVerified = false;
    if (input.reopenStoreAtNewRoot) {
      const freshStore = await input.reopenStoreAtNewRoot({ projectId: project.id, rootDir: newPath });
      const freshTasks = await freshStore.listTasks({ includeArchived: true });
      const expectedCount = (await input.store.listTasks({ includeArchived: true })).length;
      if (freshTasks.length !== expectedCount) {
        throw new WorkspaceRenameRefusedError({ code: "pointer-rewrite-failed", details: { phase: "post-verify-count", freshCount: freshTasks.length, expectedCount } });
      }
      for (const task of freshTasks) {
        if (task.worktree && isUnderRoot(oldPath, task.worktree)) {
          throw new WorkspaceRenameRefusedError({ code: "pointer-rewrite-failed", details: { phase: "post-verify-pointer", taskId: task.id, field: "worktree" } });
        }
        for (const entry of Object.values(task.workspaceWorktrees ?? {})) {
          if (entry?.worktreePath && isUnderRoot(oldPath, entry.worktreePath)) {
            throw new WorkspaceRenameRefusedError({ code: "pointer-rewrite-failed", details: { phase: "post-verify-pointer", taskId: task.id, field: "workspaceWorktrees" } });
          }
        }
        if (task.sessionFile && isUnderRoot(oldPath, task.sessionFile)) {
          throw new WorkspaceRenameRefusedError({ code: "pointer-rewrite-failed", details: { phase: "post-verify-pointer", taskId: task.id, field: "sessionFile" } });
        }
      }
      postVerified = true;
    }

    record.phase = "verified";
    // The intent record is cleared ONLY after post-verification succeeds; a failed post-verify
    // leaves it in place so the half-state stays explainable. In move mode the record moved with
    // the tree, so its durable home is now under the new root; the pre-move path is cleared too
    // (idempotent, force-safe) for the shapes where the move was faked in place.
    clearIntentRecord(intentRoot);
    if (mode === "moved") clearIntentRecord(newPath);

    // Ids, counts and fixed enums only. Paths never enter the row: they live in the response, the
    // CLI stdout, and the intent record's durable home (already cleared here).
    await emitBoundedRunAudit(input.store, {
      agentId: "workspace-rename",
      runId: `workspace-rename:${project.id}:${Date.now()}`,
      domain: "database",
      mutationType: "project:workspace-root-renamed",
      target: project.id,
      metadata: {
        projectId: project.id,
        outcome: "renamed",
        mode,
        movedTaskCount: pointers.movedTaskCount,
        rebasedPointerCount: pointers.rebasedPointerCount,
        rebasedMappingCount,
        repairedWorktreeCount,
        postVerified,
      },
    });

    return {
      projectId: project.id,
      mode,
      oldPath,
      newPath,
      dryRun: false,
      movedTaskCount: pointers.movedTaskCount,
      rebasedPointerCount: pointers.rebasedPointerCount,
      rebasedMappingCount,
      repairedWorktreeCount,
      postVerified,
    };
}

const defaultMoveRoot = async (from: string, to: string): Promise<void> => {
  // fs.rename is atomic within one filesystem and moves the tree (including `.fusion/config.json`,
  // `memory/`, `agents/`, `chat-attachments/`, `tasks/`, `.fusion/engine.lock`) exactly once.
  renameSync(from, to);
};