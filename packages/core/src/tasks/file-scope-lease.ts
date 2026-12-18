import { createHash } from "node:crypto";
import type { Task } from "../types.js";
import { compareTasksByQueueOrder } from "./task-queue-order.js";

export type FileScopeLeaseKind = "none" | "active" | "dormant";

/*
FNXC:OverlapScheduling 2026-09-08-19:50 (RUFU-200):
The lease classifier needs to distinguish "this card retained a checkout" from "this card retains a
checkout that still has something to preserve". Path presence alone was never proof of unmerged work:
a task branch cut from the base that never committed anything is byte-identical to the base, so the
checkout it retains protects nothing while it serializes every overlapping peer forever (RUFU-198
deadlocked RUFU-199 exactly this way while sitting `todo` and dependency-blocked, and no dispatch-time
recovery could ever reach it).
The verdict is computed OUTSIDE core (git I/O) and arrives as a downgrade-only input. `empty` means
clean worktree AND zero commits ahead of the resolved base, per repository. `occupied` is positive
evidence of work to preserve. `unknown` means the proof could not be obtained — a failed or timed-out
git call, an unresolvable base ref, a missing map entry — and MUST behave exactly like `occupied`,
because the failure mode of guessing wrong is destroying someone's uncommitted work. Absent the whole
argument the predicate is byte-for-byte its pre-RUFU-200 self, which is what keeps every legacy
caller and fixture on today's behavior.
*/
export type CheckoutEmptinessVerdict = "empty" | "occupied" | "unknown";

/**
 * Proof map keyed by repository entry: `""` is the singular {@link Task.worktree} checkout, every
 * other key is a `task.workspaceWorktrees` repository key. A key that is simply absent from the map
 * is classified as `unknown` — fail-closed, never as `empty`.
 */
export type CheckoutEmptinessProofMap = ReadonlyMap<string, CheckoutEmptinessVerdict>;

export interface FileScopeLeaseClassification {
  kind: FileScopeLeaseKind;
  waivedForTaskIds: readonly string[];
}

/**
 * FNXC:FileScopeRecovery 2026-10-12-17:09:
 * A release receipt binds its follower waiver to the normalized holder scope, so every
 * admission surface can reject a receipt after the declaration changes out-of-band.
 */
export function fileScopeLeaseScopeFingerprint(scope: readonly string[]): string {
  return createHash("sha256").update(scope.join("\n")).digest("hex");
}

/*
FNXC:WorkspaceFileOverlap 2026-08-30-19:14:
Workspace tasks deliberately clear the singular `task.worktree` through
`normalizeWorkspaceTaskWorktreeMetadata({ clearSingularWorktree: true })`, so overlap lifetime must also
recognize their per-repository checkouts. A retained entry is the unfinished-work proof; executor and archive
cleanup delete those entries when the checkout is removed, preserving checkout clearing as the early-release hatch.

FNXC:OverlapScheduling 2026-09-01-14:49:
A planning-only card owns neither checkout form and therefore owns no file-scope lease; planning never
serializes planning. A hold-lane card retaining a real checkout after execution still owns unmerged work
and deliberately keeps its dormant lease. Checkout evidence, not a column exception, decides the outcome.
*/
/*
FNXC:OverlapScheduling 2026-10-04-15:40 (upstream merge 59524b0457):
Kept at this fork's shape. Upstream added a `task.mergeDetails?.mergeConfirmed === true` early return here,
but that guard belongs to the post-merge-recovery refactor this merge deliberately declines, and no declined
caller exists to set it. A guard whose producer is absent is a silent lease drop, so it is NOT ported.

FNXC:OverlapScheduling 2026-10-09-15:23 (RUFU-330):
Correction of one premise above, decision unchanged: the producer is NOT absent on current main —
`project-engine.ts` writes `mergeDetails: { ..., mergeConfirmed: true }` through `updateTask` when it closes
a PR-landed card out. The decline still stands on its remaining grounds: releasing the lease on confirmation
drops a claim while the checkout is still retained, and checkout clearing (or a proven `empty` verdict) is
this fork's release event, so the retention behaviour is the fail-closed side either way.
*/
/*
FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
The retained-checkout key projection is extracted so the speculative-release evaluator and
`taskHoldsUnmergedCheckout` read ONE definition of "which checkouts does this row retain": the singular
`worktree` is key `""`, every `workspaceWorktrees` entry with a non-blank `worktreePath` is its own repo
key. Behavior of the predicate below is unchanged; the key list is now nameable for set comparison.
*/
export function retainedCheckoutKeys(task: Pick<Task, "worktree" | "workspaceWorktrees">): string[] {
  const retainedKeys: string[] = [];
  if (typeof task.worktree === "string" && task.worktree.trim()) retainedKeys.push("");
  for (const [repoKey, entry] of Object.entries(task.workspaceWorktrees ?? {})) {
    if (typeof entry?.worktreePath === "string" && entry.worktreePath.trim().length > 0) {
      retainedKeys.push(repoKey);
    }
  }
  return retainedKeys;
}

export function taskHoldsUnmergedCheckout(
  task: Pick<Task, "worktree" | "workspaceWorktrees">,
  checkoutEmptiness?: CheckoutEmptinessProofMap,
): boolean {
  const retainedKeys = retainedCheckoutKeys(task);
  if (retainedKeys.length === 0) return false;
  if (!checkoutEmptiness) return true;

  /*
  FNXC:WorkspaceFileOverlap 2026-09-08-19:50 (RUFU-200):
  The emptiness test is per repository, never all-or-nothing: a workspace card whose `packages/cli`
  checkout is clean-and-behind but whose `packages/engine` checkout is one commit ahead still owns
  unmerged work and keeps its lease. Downgrade requires EVERY retained entry to be proven `empty`.
  */
  return retainedKeys.some((key) => checkoutEmptiness.get(key) !== "empty");
}

/*
FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):

THE INVARIANT: the speculative-release pre-check (dryRun) and the real mutation answer ONE predicate, and
every refusal names the single clause that stopped it. The repair surface used to answer the question twice
from two different row shapes with two different inputs and report the disagreement as a race
("changed while its speculative claim was being released") — a sentence that fired deterministically on a
quiescent row (a paused holder with a proven-clean checkout could NEVER be released because the locked-row
retention check ran without the emptiness proof). This evaluator is pure: no git, no store reads, no column
literals. Clause precedence is the mutation's own guard order, so a row failing several clauses at once
always reports the same one.
*/
export type SpeculativeLeaseReleaseRefusalClause =
  /** The locked row's lineage no longer matches the inspected holder's (`lineageId`). */
  | "lineage-changed"
  /** The holder is no longer paused (`paused`/`userPaused` both absent). */
  | "not-paused"
  /** An agent still holds the checkout (`checkedOutBy`). */
  | "agent-checked-out"
  /** A session file is still recorded on the holder (`sessionFile`). */
  | "live-session"
  /** The row's retained checkouts no longer match what the bounded inspection saw (`worktree`/`workspaceWorktrees`). */
  | "checkout-retention-changed"
  /** Retained checkouts exist but the proof map does not prove every key `empty` (dirty, ahead, failed, or missing proof). */
  | "checkout-not-proven-empty"
  /** A pre-existing `fileScopeLeaseRelease` receipt names a different lineage, scope, checkout identity, or epoch. */
  | "release-receipt-fence";

/**
 * What the bounded OUTSIDE-transaction git inspection concluded about the holder's retained checkouts.
 * `"no-checkout"` — no retained path at all; `"clean-checkout"` — every retained key proven `empty`;
 * `"not-proven-empty"` — retained paths exist but the proof failed (dirt, commits ahead, failed/timed-out
 * git, or an unresolvable base). The receipt basis only ever carries the first two; the third is the
 * refusal input that maps to `checkout-not-proven-empty`.
 */
export type InspectedCheckoutIdentity = "no-checkout" | "clean-checkout" | "not-proven-empty";

/**
 * The basis the release receipt would carry — or, for a pre-existing receipt, the basis it must match.
 * Shape is byte-identical to the durable `FileScopeLeaseReleaseReceipt` identity fields; `undefined`
 * (holder without lineage / without an epoch) mismatches a receipt that carries a value, deliberately.
 */
export interface SpeculativeLeaseReleaseBasis {
  holderLineageId?: string;
  scopeFingerprint: string;
  checkoutIdentity: "no-checkout" | "clean-checkout";
  checkoutEpoch?: number;
}

export interface SpeculativeLeaseReleaseEvaluationInput {
  /** The row being evaluated: the outer-read blocker for the pre-check, the locked row for the mutation. */
  holder: Pick<Task, "lineageId" | "paused" | "userPaused" | "checkedOutBy" | "sessionFile" | "worktree" | "workspaceWorktrees" | "fileScopeLeaseRelease">;
  /** Lineage recorded by the outer inspection; `undefined` when the inspected holder carries none. */
  inspectedLineageId: string | undefined;
  /** Identity established by the bounded outside-transaction inspection (see {@link InspectedCheckoutIdentity}). */
  inspectedCheckoutIdentity: InspectedCheckoutIdentity;
  /** The release basis compared against any pre-existing receipt (fence) and carried on a new one. */
  releaseBasis: SpeculativeLeaseReleaseBasis;
  /**
   * Per-repository emptiness proof keyed like {@link CheckoutEmptinessProofMap} (`""` = singular checkout).
   * Required to answer `"clean-checkout"`; a missing key or `unknown` verdict is never `empty`.
   */
  checkoutEmptiness?: CheckoutEmptinessProofMap;
}

export type SpeculativeLeaseReleaseEvaluation =
  | { releasable: true }
  | { releasable: false; clause: SpeculativeLeaseReleaseRefusalClause };

/*
FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
One short operator-facing sentence per clause. The refusal message is the HTTP 409 body on the dashboard
route (which folds a non-dryRun refusal into `ApiError(409, result.message)` verbatim), so the clause must
reach the body through the message string, not through a route change.
*/
export const SPECULATIVE_LEASE_RELEASE_REFUSAL_CLAUSE_DETAIL: Readonly<Record<SpeculativeLeaseReleaseRefusalClause, string>> = {
  "lineage-changed": "the holder's lineage changed since the claim was inspected",
  "not-paused": "the holder is no longer paused",
  "agent-checked-out": "an agent still holds the holder's checkout",
  "live-session": "a live session is still recorded on the holder",
  "checkout-retention-changed": "the holder's retained checkouts changed since the claim was inspected",
  "checkout-not-proven-empty": "the holder's retained checkouts are not proven empty (dirty, ahead of base, or the proof could not be obtained)",
  "release-receipt-fence": "an earlier release receipt names a different lineage, file scope, checkout identity, or checkout epoch",
};

/**
 * The single speculative-lease-release predicate. Returns `{ releasable: true }` or the ONE clause that
 * withholds the release, in the mutation's own guard order (lineage, pause, agent, session, retention,
 * receipt fence). Retention is encoded through the EXISTING `taskHoldsUnmergedCheckout(holder, proofMap)`
 * second parameter — a retained key absent from the proof map or holding `unknown` is never `empty`.
 */
export function evaluateSpeculativeLeaseRelease(
  input: SpeculativeLeaseReleaseEvaluationInput,
): SpeculativeLeaseReleaseEvaluation {
  const { holder, inspectedLineageId, inspectedCheckoutIdentity, releaseBasis, checkoutEmptiness } = input;

  if (holder.lineageId !== inspectedLineageId) return { releasable: false, clause: "lineage-changed" };
  if (!(holder.paused || holder.userPaused)) return { releasable: false, clause: "not-paused" };
  if (holder.checkedOutBy) return { releasable: false, clause: "agent-checked-out" };
  if (holder.sessionFile) return { releasable: false, clause: "live-session" };

  const retainedKeys = retainedCheckoutKeys(holder);
  if (inspectedCheckoutIdentity === "no-checkout") {
    /*
    The inspection saw no retained checkout. A locked row that now retains one gained it after the
    inspection — row-shape drift, not a proof failure.
    */
    if (retainedKeys.length > 0) return { releasable: false, clause: "checkout-retention-changed" };
  } else if (inspectedCheckoutIdentity === "not-proven-empty") {
    /*
    Retained paths were inspected and the proof failed. A row that lost every inspected path shaped
    differently (row drift); a row that still retains something names the proof failure itself.
    */
    if (retainedKeys.length === 0) return { releasable: false, clause: "checkout-retention-changed" };
    return { releasable: false, clause: "checkout-not-proven-empty" };
  } else {
    /*
    clean-checkout: every retained key was proven empty at inspection time. The locked row must retain
    exactly the inspected key set (fail-closed: a missing proof map or an un-inspected key is drift), and
    the EXISTING per-repo rule must still prove every key `empty`.
    */
    if (retainedKeys.length === 0) return { releasable: false, clause: "checkout-retention-changed" };
    const inspectedKeys = new Set(checkoutEmptiness?.keys() ?? []);
    if (retainedKeys.length !== inspectedKeys.size || retainedKeys.some((key) => !inspectedKeys.has(key))) {
      return { releasable: false, clause: "checkout-retention-changed" };
    }
    if (taskHoldsUnmergedCheckout(holder, checkoutEmptiness)) {
      return { releasable: false, clause: "checkout-not-proven-empty" };
    }
  }

  /*
  FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
  The durable receipt fence. A pre-existing receipt must name the SAME lineage, scope fingerprint, checkout
  identity, and epoch this attempt would carry; `undefined` (holder without lineage/epoch) mismatching a
  receipt that carries a value is a fence refusal, never a silent pass. dryRun evaluates this fence too —
  skipping it there is exactly how the pre-check and the mutation used to disagree.
  */
  const prior = holder.fileScopeLeaseRelease;
  if (prior
    && (prior.holderLineageId !== releaseBasis.holderLineageId
      || prior.scopeFingerprint !== releaseBasis.scopeFingerprint
      || prior.checkoutIdentity !== releaseBasis.checkoutIdentity
      || prior.checkoutEpoch !== releaseBasis.checkoutEpoch)) {
    return { releasable: false, clause: "release-receipt-fence" };
  }

  return { releasable: true };
}

function normalizeWorkspaceScopePath(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

/*
FNXC:OverlapScheduling 2026-09-11-22:49:
A canonical package barrel export file (`packages/<pkg>/src/index.ts` and its trimmed gate sibling
`index.gate.ts`) is append-only shared traffic: every card that publishes a new symbol adds one export
line there, so the path is a shared meeting point, not contested work. When such a barrel is the ONLY
entry two file scopes share, the cards do not collide and must not serialize — measured on the live
board, one parked review card head-blocked five unrelated cards for hours over a single shared barrel
line (`overlapBlockedBy=RUFU-204`).

The exemption is deliberately narrow and per matched pair, never whole-scope or project-wide, and
requires no settings change: both raw entries must name the same concrete canonical barrel, and neither
side may be a directory/glob pattern (`packages/core/*` vs a barrel still serializes). A genuine
non-barrel collision in the same scopes keeps serializing — the exemption is evaluated per pair, so
scope-wide waivers (`isCoordinationOnlyTask`) and project-wide `overlapIgnorePaths` stay untouched.
Breadth is the risk here: this suppresses a safety mechanism, so a bare `src/index.ts`,
`repo-a/src/index.ts`, `packages/core/src/routes/index.ts`, or `index.tsx`/`index.d.ts` never matches.
A workspace repo-key prefix (`<repoKey>/packages/<pkg>/src/index.ts`) is recognized because
`normalizeOverlapScopeForTask` qualifies scope entries before comparison.

The review-lane half of that lifetime statement is superseded by RUFU-832: a review-trait column holds
no file-scope lease at all, so nothing in that lane needs a waiver, and pausing a review card never
releases anything because there is nothing held. What this exemption still governs is a lane that DOES
claim — WIP and hold/dormant — where only the pairwise path comparison waives the barrel entry. Both
matcher copies (engine `findFileScopeOverlaps` and core `repairScopesOverlap`) call
`isSharedBarrelOnlyMatch` so scheduler admission, the dispatch gate, gridlock detection, self-healing,
the overlap report, and store repair cannot drift.
*/
const SHARED_BARREL_EXPORT_PATTERN = /^(?:.*\/)?packages\/[^/]+\/src\/(?:index|index\.gate)\.ts$/;

/**
 * True only for a concrete canonical package barrel export path:
 * `packages/<one-segment>/src/index.ts` or `packages/<one-segment>/src/index.gate.ts`, optionally
 * workspace-prefixed with a repo key. Normalizes internally (trim, backslash→`/`, strip leading `./`)
 * for pattern recognition only — callers keep their own scope normalization semantics.
 */
export function isSharedBarrelExportPath(path: string): boolean {
  return SHARED_BARREL_EXPORT_PATTERN.test(normalizeWorkspaceScopePath(path));
}

/**
 * Pairwise overlap-exemption test: true when two raw scope entries name the SAME concrete shared
 * barrel export. False whenever either side is a directory/prefix pattern (`x/` or `x/*`) or the
 * normalized entries differ — glob-vs-barrel coverage must stay serialized.
 */
export function isSharedBarrelOnlyMatch(rawA: string, rawB: string): boolean {
  const asPatternCandidate = (raw: string) => {
    const slashed = raw.trim().replaceAll("\\", "/");
    return slashed.endsWith("/") || slashed.endsWith("/*");
  };
  if (asPatternCandidate(rawA) || asPatternCandidate(rawB)) return false;
  const normalizedA = normalizeWorkspaceScopePath(rawA);
  return normalizedA === normalizeWorkspaceScopePath(rawB) && isSharedBarrelExportPath(normalizedA);
}

/*
FNXC:OverlapScheduling 2026-12-18-19:58:
Append-only registration documents are the second class of shared meeting point next to the shared
package barrel. These files carry the project's registration tables (audit event catalogue, architecture
invariants, test lanes, settings reference, storage model): the project convention is append-a-row /
append-a-section, so two cards both editing one of them add disjoint lines and never touch the same
equivalent code. Measured on the live board 2026-11-21: 16 027 of 42 711 open overlapping card pairs
(38 percent) collide purely on registration documents - docs/run-audit.md (8 083 pairs) and
docs/architecture.md (7 671) dominate - serializing cards that never touch source code, which is what
kept the two directions the operator asked to run concurrently from running concurrently.

The list is a CLOSED, code-owned constant, not a sum of caller inputs, not a `docs/` prefix, and not a
glob: only the exact paths below are exempt. The exemption is per matched pair and requires no settings
change; `overlapIgnorePaths` stays the operator's strictly wider superset (a `docs` entry there suppresses
the path in EVERY consumer, including the merge-time guards) and this code exemption is not its
replacement. Both raw entries must name the SAME concrete listed path; a pattern side (`docs/`, `docs/*`,
`docs/*.md`) is never exempt, and two DIFFERENT registration documents never exempt each other.

The `packages/` segment hard guard makes the exemption unrepresentable for code: no future edit to this
list can exempt a `packages/**` path, so any collision on code keeps serializing without exception. A
workspace repo-key prefix (`<repoKey>/docs/run-audit.md`) is tolerated exactly as the barrel predicate
tolerates it. Like the barrel block above, both matcher copies (engine `entryPathsOverlap` and core
`repairScopesOverlap`) call `isAppendOnlyRegisterOnlyMatch` so scheduler admission, the dispatch gate,
gridlock detection, self-healing, the overlap report, and store repair cannot drift. The merge-time /
execution-time strict matchers (merger-file-scope, merger-overlap-guard, overlap-resume-gate,
step-session-executor) deliberately do NOT consume this class: the squash-time file-scope invariant keeps
counting registration documents and stays the merge authority.
*/
const APPEND_ONLY_REGISTER_PATHS = [
  "docs/run-audit.md",
  "docs/architecture.md",
  "docs/testing.md",
  "docs/settings-reference.md",
  "docs/storage.md",
] as const;

/**
 * True only for a concrete append-only registration document on the closed allowlist: an exact listed
 * path after normalization, optionally workspace-prefixed with a repo key. Normalizes internally
 * (trim, backslash→`/`, strip leading `./`). Any path carrying a `packages/` segment is NEVER a
 * register, so no future list edit can exempt code.
 */
export function isAppendOnlyRegisterPath(path: string): boolean {
  const normalized = normalizeWorkspaceScopePath(path);
  if (!normalized) return false;
  if (normalized.split("/").includes("packages")) return false;
  return APPEND_ONLY_REGISTER_PATHS.some(
    (entry) => normalized === entry || normalized.endsWith(`/${entry}`),
  );
}

/**
 * Pairwise overlap-exemption test for the register class, mirroring `isSharedBarrelOnlyMatch` exactly:
 * true when two raw scope entries name the SAME concrete listed registration document. False whenever
 * either side is a directory/glob pattern (`x/` or `x/*`), when the normalized entries differ, or when
 * the path carries a `packages/` segment.
 */
export function isAppendOnlyRegisterOnlyMatch(rawA: string, rawB: string): boolean {
  const asPatternCandidate = (raw: string) => {
    const slashed = raw.trim().replaceAll("\\", "/");
    return slashed.endsWith("/") || slashed.endsWith("/*");
  };
  if (asPatternCandidate(rawA) || asPatternCandidate(rawB)) return false;
  const normalizedA = normalizeWorkspaceScopePath(rawA);
  return normalizedA === normalizeWorkspaceScopePath(rawB)
    && isAppendOnlyRegisterPath(normalizedA);
}

/*
FNXC:WorkspaceFileOverlap 2026-08-30-19:14:
Workspace repository scope treats an unprefixed declaration as applying inside every configured repository,
matching `resolveRepoDeclaredScope`'s `unprefixed-fallback` behavior. Expand overlap scope in the safe direction:
more serialization is acceptable, while missing a qualified peer would admit conflicting edits. Explicit repository
paths remain untouched, and tasks without repository checkouts retain the exact single-repository scope behavior.
*/
export function normalizeOverlapScopeForTask(
  task: Pick<Task, "workspaceWorktrees">,
  scope: readonly string[],
): string[] {
  const repoKeys = [...new Set(
    Object.keys(task.workspaceWorktrees ?? {})
      .map(normalizeWorkspaceScopePath)
      .filter(Boolean),
  )].sort();
  if (repoKeys.length === 0) return [...scope];

  const normalizedScope = new Set<string>();
  for (const rawEntry of scope) {
    const entry = normalizeWorkspaceScopePath(rawEntry);
    if (!entry) continue;
    normalizedScope.add(entry);
    if (repoKeys.some((repoKey) => entry === repoKey || entry.startsWith(`${repoKey}/`))) continue;
    for (const repoKey of repoKeys) normalizedScope.add(`${repoKey}/${entry}`);
  }
  return [...normalizedScope].sort();
}

/*
FNXC:OverlapScheduling 2026-08-29-05:47:
A file-scope claim lasts until the blocking task's work has landed rather than only while it occupies a
particular board column. Active claims always serialize overlapping work; dormant claims use the shared
queue order so two waiting holders choose one deterministic winner instead of freezing each other.

FNXC:TaskQueueOrder 2026-09-17-12:07:
FN-509 replaced the priority/age/id tiebreak with the Boost/FIFO queue order. An ACTIVE claim is
untouched: Boost never moves a waiting card ahead of a holder that is already working. Only the
dormant-vs-dormant tiebreak changed, so the two waiters still agree on one winner and cannot both
yield (which is what would deadlock the pair).
*/
export function fileScopeLeaseBlocksCandidate(
  blocker: Pick<Task, "id" | "createdAt" | "column" | "columnMovedAt" | "queueBoost">,
  candidate: Pick<Task, "id" | "createdAt" | "column" | "columnMovedAt" | "queueBoost">,
  classification: FileScopeLeaseClassification,
): boolean {
  if (blocker.id === candidate.id) return false;
  if (classification.waivedForTaskIds.includes(candidate.id)) return false;
  if (classification.kind === "active") return true;
  if (classification.kind === "dormant") {
    return compareTasksByQueueOrder(blocker, candidate) < 0;
  }
  return false;
}
