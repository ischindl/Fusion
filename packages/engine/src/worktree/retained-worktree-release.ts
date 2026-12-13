/*
FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
The release primitive for a retained checkout that protects nothing any more.

Measured evidence this exists for (2026-10-20, live board): 28 present retained worktree paths -
16 in-review, 8 todo, 3 parked, 1 in-progress - against the default ceiling of 4, producing 185
`task:workflow-run-suspended` rows in one hour, every one `reason=capacity` on the first node, with
zero live execution. The holder predicate (isWorktreeCapacityHolder) legitimately counts a retained
checkout in any non-terminal lane; this primitive shrinks the POPULATION of pointless on-disk
checkouts instead of relaxing the predicate.

Safety contract, in one sentence: a directory is removed only when the disposability prover proved
every retained entry's content is something the removal door itself can discard AND the entry's
branch ref resolves in the main repository - and the door re-proves at removal time and stays the
last word. Release means: directory gone, recorded path fields cleared, BRANCH and BASE COMMIT
PRESERVED. Nothing here deletes a branch, a commit, or content; every refusal keeps both the
directory and the slot, and a door refusal (WorktreeContentPreservationError or a probe refusal)
resolves to a fixed protected reason code rather than escaping as an unhandled throw.

Ownership is deliberately NOT a guard here: STAS-273's card-ownership guard was withdrawn from main
by explicit operator decision (see the FNXC:CardOwnershipGuard note in worktree-backend.ts); this
primitive releases a card's OWN retained checkout and must not smuggle an ownership check back in.
*/
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Settings, Task } from "@fusion/core";
import { isTerminalColumnRole, isWipColumnRole, WEDGE_RENOTIFY_COOLDOWN_MS } from "@fusion/core";
import { activeSessionRegistry, executingTaskLock } from "../agents/active-session-registry.js";
import { resolveExternalExecutionCheckoutRoute } from "../execution/external-execution-checkout.js";
import type { EngineRunContext } from "../util/run-audit.js";
import { RemovalReason, removeWorktree } from "./worktree-pool.js";
// FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753): the typed refusal is discriminated from the
// leaf, not the pool barrel, so a test that doubles the barrel cannot erase the protection/failure split.
import { WorktreeContentPreservationError } from "./worktree-backend.js";
import {
  SINGULAR_CHECKOUT_KEY,
  checkoutEmptinessEntries,
  invalidateEmptinessProofsForPath,
  type CheckoutDisposalContentClass,
  type CheckoutDisposalEntryVerdict,
} from "./checkout-emptiness.js";

/*
FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
Grace window and History cadence, code-owned. A card that just moved column or was just updated is
expected to resume within minutes; taking its checkout would disturb work that is merely queued. The
refusal-announcement window mirrors the wedge renotify cooldown (the shipped bounded-History idiom in
self-healing.ts and branch-conflict-recovery-accounting.ts): the maintenance tick ships at 300000 ms,
so an unbounded refusal line would append up to 288 identical rows a day per card - cadence is not a
bound, durable dedupe state is.
*/
export const DORMANT_RETAINED_GRACE_MS = 30 * 60_000;
export const DORMANT_RETAINED_REFUSAL_WINDOW_MS = WEDGE_RENOTIFY_COOLDOWN_MS;

/** Statuses that mean a merge is in flight on this card; its checkout belongs to the merge lane. */
const MERGE_ACTIVE_STATUSES = new Set(["merging", "merging-pr", "merging-fix"]);

/** Fixed refusal codes. Every one keeps the directory and the slot; the code is the operator's answer. */
export type DormantRetainedReleaseRefusalCode =
  /** Terminal, paused, user-paused, failed, or deleted row re-read at the removal seam. */
  | "card-state"
  /** A merge is in flight (merging / merging-pr / merging-fix). */
  | "merge-active"
  /** The row counts toward WIP: it has checkout rights, this authority does not. */
  | "wip-lane"
  /** The project off-switch disables automatic release. */
  | "off-switch"
  /** The card moved or was updated inside the grace window. */
  | "grace-window"
  /** An external or operator-owned checkout route - never touched. */
  | "external-checkout"
  /** A live session is registered on a retained path. */
  | "live-session"
  /** An executor binding or executing-task lock is held for the card. */
  | "executor-binding"
  /** No disposability verdict, or not every retained entry is disposable (all-or-nothing per card). */
  | "no-disposable-entry"
  /** The removal door refused (content preservation or probe failure) - directory and row untouched. */
  | "door-refused"
  /** Any other removal failure - directory and row untouched for the failed entry. */
  | "removal-failed";

export interface DormantRetainedReleaseResult {
  taskId: string;
  outcome: "released" | "refused";
  /** Fixed code whenever outcome is "refused"; never prose. */
  refusal?: DormantRetainedReleaseRefusalCode;
  /** Entries whose directories were actually removed (may be partial when a later entry failed). */
  releasedEntries: number;
  /** Content classes of the released entries, for the audit row's fixed enum. */
  contentClasses: CheckoutDisposalContentClass[];
  /** True when at least one ignored-only entry was discarded under the durability proof. */
  ignoredOnlyDiscarded: boolean;
}

/** The minimal store surface the primitive needs; duck-typed so unit fakes stay small. */
export interface DormantRetainedReleaseStore {
  getTask(id: string): Promise<Task | null>;
  getSettings(): Promise<Partial<Settings>>;
  updateTask(id: string, patch: Record<string, unknown>, runContext?: EngineRunContext): Promise<Task>;
  mergeWorkspaceWorktreeEntry(
    id: string,
    repoRelPath: string,
    patch: { worktreePath: string },
    options?: { requireExistingEntry?: boolean },
  ): Promise<Task>;
  logEntry(taskId: string, action: string, outcome?: string, runContext?: EngineRunContext): Promise<unknown>;
  logEntryOnce?(
    taskId: string,
    input: { action: string; outcome?: string; dedupeKey: string; windowMs: number },
  ): Promise<boolean>;
}

export interface DormantRetainedReleaseDeps {
  store: DormantRetainedReleaseStore;
  rootDir: string;
  /** Injectable clock so the grace window is testable without real waits. */
  now?: () => number;
}

function isTerminalOrHeld(task: Task): boolean {
  /*
  FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
  Backstop re-read at the removal seam. The resolved terminal/WIP lane membership is the SWEEP's job
  (role-resolved, conservative); this conservative check catches the states that need no vocabulary:
  done/archived placement, deletion, pause, failure. `columnTerminalKind` /
  `columnCountsTowardWip` are enriched-shape fields this raw row does not carry.

  FNXC:LifecycleColumnCensus 2026-12-12-22:52 (RUFU-915):
  The done/archived pair moved from inline column literals to `isTerminalColumnRole(undefined, ...)`.
  With no resolved trait flags the helper degrades to EXACTLY the same legacy ids (done, archived),
  so this safety backstop is byte-identical in behavior; the conversion only removes the census's
  column-guard count, which the strict ratchet (CI + `pnpm verify:fast`) refuses to carry as backlog.
  A trait-aware caller can pass the column's resolved flags without changing this seam's contract.
  */
  return isTerminalColumnRole(undefined, task.column)
    || Boolean(task.deletedAt)
    || task.paused === true
    || task.userPaused === true
    || task.status === "failed";
}

/*
FNXC:LifecycleColumnCensus 2026-12-12-22:52 (RUFU-915):
`isWipColumnRole(undefined, ...)` degrades to the legacy `in-progress` id — the same answer the
inline literal gave — so the WIP-lane refusal is unchanged; the literal's census count is gone.
*/
function isWipLane(task: Task): boolean {
  return isWipColumnRole(undefined, task.column);
}

/**
 * The most recent of the column move and the row update, or null when neither is parseable.
 * Idleness is measured from BOTH so any touch re-arms the clock (the pre-execution sweep's rule).
 */
function lastTouchedMs(task: Task): number | null {
  const moveMs = Date.parse(task.columnMovedAt ?? "") || 0;
  const updateMs = Date.parse(task.updatedAt ?? "") || 0;
  const last = Math.max(moveMs, updateMs);
  return last > 0 ? last : null;
}

/**
 * Release one card's disposable retained checkouts.
 *
 * `disposal` is the per-entry verdict map from the disposability prover for THIS task. Liveness is
 * re-proved immediately before the removal (the row is re-read from the store), and the removal door
 * re-probes content at removal time: a proof that disagrees with the door is a legitimate refusal
 * (`door-refused`), not a bug to retry. The branch, the recorded base commit, and every file-scope
 * lease field survive every release; no branch is ever deleted by this path.
 */
export async function releaseDormantRetainedWorktree(
  deps: DormantRetainedReleaseDeps,
  taskId: string,
  disposal: ReadonlyMap<string, CheckoutDisposalEntryVerdict>,
): Promise<DormantRetainedReleaseResult> {
  const now = deps.now ?? Date.now;
  const result: DormantRetainedReleaseResult = {
    taskId,
    outcome: "released",
    releasedEntries: 0,
    contentClasses: [],
    ignoredOnlyDiscarded: false,
  };

  const refuse = async (code: DormantRetainedReleaseRefusalCode, detail?: string): Promise<DormantRetainedReleaseResult> => {
    result.outcome = "refused";
    result.refusal = code;
    await recordDormantRetainedRefusalHistory(deps.store, taskId, code, detail);
    return result;
  };

  // Re-prove liveness immediately before the removal: the row may have moved since the sweep read it.
  const live = await deps.store.getTask(taskId).catch(() => null);
  if (!live) return refuse("card-state", "row unreadable");
  if (isTerminalOrHeld(live)) return refuse("card-state");
  if (live.status && MERGE_ACTIVE_STATUSES.has(live.status)) return refuse("merge-active");
  if (isWipLane(live)) return refuse("wip-lane");

  const settings = await deps.store.getSettings().catch(() => ({})) as Partial<Settings>;
  if (settings.dormantRetainedWorktreeReleaseEnabled === false) return refuse("off-switch");

  const touched = lastTouchedMs(live);
  if (touched === null || now() - touched < DORMANT_RETAINED_GRACE_MS) return refuse("grace-window");

  // Every retained entry must be covered by a disposable verdict: all-or-nothing per card.
  const entries = checkoutEmptinessEntries(live);
  if (entries.length === 0) return refuse("no-disposable-entry", "no retained entry");
  for (const entry of entries) {
    const verdict = disposal.get(entry.key);
    if (!verdict || !verdict.disposable) return refuse("no-disposable-entry");
  }

  // External/operator-owned checkout routes are never touched (the pre-execution release's rule).
  const externalRoute = await resolveExternalExecutionCheckoutRoute(live).catch(() => ({ configured: false } as const));
  if (externalRoute.configured) return refuse("external-checkout");

  // A live session on any retained path, or an executor binding/lock on the card, owns the checkout.
  for (const entry of entries) {
    if (!existsSync(entry.path)) return refuse("no-disposable-entry", "path vanished before removal");
    if (activeSessionRegistry.isPathActive(entry.path)) return refuse("live-session");
  }
  if (executingTaskLock.has(taskId)) return refuse("executor-binding");

  for (const entry of entries) {
    try {
      await removeWorktree({
        worktreePath: entry.path,
        rootDir: removalRootDirFor(deps.rootDir, entry.key),
        settings,
        reason: RemovalReason.DormantRetainedRelease,
        taskId,
        // The durability proof opens the ignored-only arm ONLY for a durable-ignored content class;
        // clean and regenerable entries pass neither proof (the door discards them on its own verdict).
        ...(verdictProofFor(entry.key, disposal)),
      });
    } catch (error) {
      if (error instanceof WorktreeContentPreservationError) {
        // The door is the last word: its refusal resolves to a fixed protected code, directory intact.
        await clearReleasedPaths(deps, taskId, entries.slice(0, result.releasedEntries));
        return refuse("door-refused", error.classification);
      }
      await clearReleasedPaths(deps, taskId, entries.slice(0, result.releasedEntries));
      return refuse("removal-failed");
    }
    result.releasedEntries += 1;
    const contentClass = disposal.get(entry.key)?.contentClass;
    if (contentClass) result.contentClasses.push(contentClass);
    if (contentClass === "durable-ignored") result.ignoredOnlyDiscarded = true;
    /*
    FNXC:DormantRetainedRelease 2026-12-12-09:35 (RUFU-753):
    Drop the destroyed path from the caller-rooted prover cache. removeWorktree invalidates at the
    ROOT ITSELF REMOVES FROM (the member repository for a workspace entry, RUFU-9056's layout rule),
    which is a different prover instance than the sweep's; without this the sweep-rooted cache would
    keep serving a verdict for a directory that no longer exists (RUFU-487's read-only registry arm).
    */
    invalidateEmptinessProofsForPath(deps.rootDir, entry.path);
    // Clear only THIS entry's recorded path fields; branch and base commit survive.
    await clearEntryPath(deps, taskId, entry.key);
  }

  const action = `Released ${result.releasedEntries} dormant retained worktree checkout(s) - the directory was `
    + "redundant with the card's own branch (content the removal door can discard, branch ref "
    + "resolves). The branch, its commits, and the recorded base were preserved; the next run "
    + "re-acquires the checkout from the branch.";
  try {
    if (typeof deps.store.logEntryOnce === "function") {
      await deps.store.logEntryOnce(taskId, {
        action,
        outcome: "released",
        dedupeKey: `retained-worktree-released:${taskId}:${result.releasedEntries}`,
        windowMs: 0,
      });
      return result;
    }
    await deps.store.logEntry(taskId, action, "released");
  } catch {
    // A History write is an announcement, never a lifecycle dependency.
  }
  return result;
}

/*
FNXC:DormantRetainedRelease 2026-12-12-09:35 (RUFU-753):
The repository that OWNS an entry's checkout, resolved the way the engine resolves every workspace
member (self-healing's workspace land intent: `resolve(rootDir, repoRelPath)` with the same
absolute/`..` escape refusal). `git worktree remove` runs with cwd = the owning repository: for a
singular card that is the caller's rootDir; for a workspace entry it is the MEMBER repository - the
workspace root is a non-git browse-only root (RUFU-9056's measured shape), and removing from it
fails with the registration still in place. A member root that escapes the workspace root is refused
fail-closed (the removal then runs against the caller root and refuses as removal-failed), so a
malformed key can never aim the door at another repository.
*/
function removalRootDirFor(rootDir: string, entryKey: string): string {
  if (entryKey === SINGULAR_CHECKOUT_KEY) return rootDir;
  const memberRoot = resolve(rootDir, entryKey);
  if (isAbsolute(entryKey) || relative(rootDir, memberRoot).startsWith("..")) return rootDir;
  return memberRoot;
}

function verdictProofFor(
  key: string,
  disposal: ReadonlyMap<string, CheckoutDisposalEntryVerdict>,
): { durableIgnoredProof?: { source: string } } {
  const contentClass = disposal.get(key)?.contentClass;
  return contentClass === "durable-ignored"
    ? { durableIgnoredProof: { source: "retained-worktree-release" } }
    : {};
}

/**
 * Clear one released entry's recorded path fields.
 *
 * The singular checkout clears `task.worktree` through `updateTask`. A workspace entry is patched
 * through the SAME normalizer acquisition writes with (`mergeWorkspaceWorktreeEntry`, the advisory-
 * locked per-key merge), so a `workspaceWorktrees` entry can never keep a path for a directory that
 * is gone - while its per-repository branch and recorded base survive inside the entry. The empty
 * string is the retention-clearing value every reader already honors (`checkoutEmptinessEntries` and
 * `taskHoldsUnmergedCheckout` both skip empty paths), so the entry stops holding a slot without
 * losing its branch identity.
 */
async function clearEntryPath(deps: DormantRetainedReleaseDeps, taskId: string, key: string): Promise<void> {
  if (key === SINGULAR_CHECKOUT_KEY) {
    await deps.store.updateTask(taskId, { worktree: null }).catch(() => undefined);
    return;
  }
  await deps.store.mergeWorkspaceWorktreeEntry(taskId, key, { worktreePath: "" }, { requireExistingEntry: true })
    .catch(() => undefined);
}

/** Clear the recorded path fields of the entries whose directories were already removed. */
async function clearReleasedPaths(
  deps: DormantRetainedReleaseDeps,
  taskId: string,
  releasedEntries: readonly { key: string }[],
): Promise<void> {
  for (const entry of releasedEntries) {
    await clearEntryPath(deps, taskId, entry.key);
  }
}

/*
FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
The bounded-History seam, copied from the shipped idiom (self-healing.ts worktree-pointer lines and
branch-conflict-recovery-accounting.ts): duck-typed `store.logEntryOnce` with a dedupeKey carrying the
refusal identity (so a CHANGED reason announces at once and an unchanged wait re-announces at most
once per window), the plain `logEntry` append kept as fallback for a store without the seam, and every
failure swallowed so an unwritable History line never fails the sweep. Release lines need no window -
each records a removal that actually happened - but carry the same keyed seam (windowMs 0 disables
dedupe without inventing a second write path).

Exported so the sweep can announce a card the disposability PROOF refused (a non-disposable entry
never reaches the primitive) through the exact same keyed seam the primitive uses - one vocabulary,
one dedupe identity, no second History writer.
*/
export async function recordDormantRetainedRefusalHistory(
  store: Pick<DormantRetainedReleaseStore, "logEntry" | "logEntryOnce">,
  taskId: string,
  code: string,
  detail?: string,
): Promise<void> {
  try {
    const action = `Retained worktree checkout kept (reason: ${code}${detail ? ` - ${detail}` : ""}). `
      + "The directory protects work this release authority is not allowed to touch; the branch and its commits are untouched.";
    if (typeof store.logEntryOnce === "function") {
      await store.logEntryOnce(taskId, {
        action,
        outcome: code,
        dedupeKey: `retained-worktree-refusal:${taskId}:${code}`,
        windowMs: DORMANT_RETAINED_REFUSAL_WINDOW_MS,
      });
      return;
    }
    await store.logEntry(taskId, action, code);
  } catch {
    // A History write is an announcement, never a lifecycle dependency.
  }
}