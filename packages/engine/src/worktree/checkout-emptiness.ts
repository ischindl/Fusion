/*
FNXC:OverlapScheduling 2026-09-08-19:50 (RUFU-200):
A retained task checkout was treated as proof of unmerged work purely because the PATH existed
(`taskHoldsUnmergedCheckout`), so a task branch cut from the base that never committed anything kept a
`dormant` file-scope lease forever. RUFU-198 deadlocked its overlapping peer RUFU-199 exactly that way:
clean `git status --porcelain`, zero commits ahead of `main`, parked in a planning lane behind an
unmet dependency, therefore never dispatching and never reaching any dispatch-time metadata recovery
— while every heartbeat patrol re-created the checkout that kept the phantom alive.

This module computes the missing evidence: a checkout is `empty` only when its tree is clean AND it has
zero commits ahead of its resolved base ref, evaluated PER REPOSITORY so a workspace card cannot be
released on the strength of one clean sub-repository. Everything else is `occupied` (positive evidence
of work to preserve) or `unknown` (the proof could not be obtained). Downstream consumers may only
DOWNGRADE on `empty`; `unknown` must keep today's holder behavior, because the cost of guessing wrong
about `unknown` is destroying someone's uncommitted work while the cost of guessing wrong about
`occupied` is one more scheduling pass of waiting.

Design constraints that shaped this file:
- Async `exec` only. AGENTS.md allows synchronous shellout solely for short deterministic git plumbing
  inside a transaction; classification runs on a scheduling hot path, so it must not block the loop.
- Bounded per-pass cost: a short TTL cache, per-entry in-flight dedupe, and one bounded-concurrency
  fan-out per batch so a pass over N cards issues at most `concurrency` simultaneous git calls.
- No polling loop and no watcher: the proof is pull-based and computed on demand by whoever classifies.
*/
import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { WEDGE_RENOTIFY_COOLDOWN_MS } from "@fusion/core";
import type { CheckoutEmptinessProofMap, CheckoutEmptinessVerdict } from "@fusion/core";
import { inspectLaneLegLocal, REFUSAL_BY_CLASSIFICATION, type LaneLegClassification, type LaneLegLocalState } from "./lane-legs.js";
import { recordLaneLegRefusal, type LaneLegRefusalNotice, type LaneLegRefusalStore } from "./lane-leg-refusal.js";
import { resolveIntegrationBranch, resolveIntegrationBranchFromSettings, type IntegrationBranchSettings } from "../merge/integration-branch.js";
/*
FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
The disposability proof's content half calls the REMOVAL DOOR's own classifier and its own porcelain
invocation - never a private notion of cleanliness. This import closes a deliberate module cycle
(checkout-emptiness <-> worktree-backend): every binding used here is a function declaration or a
const read INSIDE a function body, never at module-evaluation time, so both directions of the cycle
resolve cleanly under ESM live bindings. The cycle exists because the safety contract demands ONE
classifier: a second implementation is how `assertCleanForDefensiveRemoval` ended up with seven
call sites passing inconsistent options (RUFU-274's own note).
*/
import {
  WORKTREE_REMOVAL_PORCELAIN_ARGS,
  classifyWorktreeRemovalContent,
  deliverableCountsFromPorcelain,
  isRegenerableScratchDirectory,
  FUSION_SCRATCH_REGENERABLE_CHILDREN,
} from "./worktree-backend.js";
/* RUFU-231: shared trusted-integration-identity chain (the same ordered identities the
   branch-conflict inspection and the sweep's foreign-tip rejection trust). */
import { resolveTrustedIntegrationRefs } from "../execution/branch-conflicts.js";

const execAsync = promisify(exec);

/**
 * FNXC:OverlapScheduling 2026-09-08-19:50: deliberately short. A checkout can gain an uncommitted edit
 * between two scheduling passes, and a `dormant → none` downgrade that outlives the moment it was true
 * is what would let a peer collide with real work. Ten seconds bounds the stale window without turning
 * every admission pass into a git storm.
 */
export const CHECKOUT_EMPTINESS_PROOF_TTL_MS = 10_000;

/*
FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
The ONLY long window in this file, and it reaches exactly one class: the dormancy-blocker asks behind
`dormantCheckoutEmptinessForBlocker`. Every dispatch, admission, capacity, granting, and destructive
ask stays inside `CHECKOUT_EMPTINESS_PROOF_TTL_MS` (10 s), which is deliberately never widened.

The split is per-ask and not a second constructor knob because the registry hands out ONE prover per
rootDir shared by every consumer: a second TTL would mean a second prover, hence a second cache that
can disagree with the first - the exact failure the single registry exists to prevent. Only a class
name can travel per ask, mapped by one helper (`isCacheEntryFresh`), so no class may ever pass a raw
number.

Accepted residual risk of the long window: between events an aged `empty` could license a downgrade
on a tree dirtied out-of-band (an editor writing into a retained checkout without any Fusion mutation
event). The risk is bounded, not open-ended: a card starting real work moves lanes and a move
invalidates its proof entries; a dirtied tree is caught by the authoritative working-tree check inside
`runProof` on the next real proof, so the backoff only delays WHEN the next real proof happens; and
the bound is finite and named here, never widened.

Considered and rejected: an "identity cache" that stored the trusted base chain on the entry and
compared it on read. `proofCacheKey` already embeds the deduped chain, the base ref, and the branch
ref, so a chain change is a different key and re-proves by construction; a comparison would be
comparing a fact the lookup can never observe as different, and a second storage site for the same
fact is a second way for the two to disagree.
*/
export const CHECKOUT_EMPTINESS_DORMANT_MAX_AGE_MS = 300_000;

/*
FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
The freshness class of one proof ask. Closed set; every ask in the Step 0 census declares one:
- `dispatch` (the default for undeclared asks) - the scheduler's admission classification, the outer
  dispatch gate, the gridlock detector, the worktree AND agent capacity counts (both dimensions
  consume the one shared proof object), merge admission, the spawn gate, and the triage
  throttle/holder reads. Served from cache ONLY within `CHECKOUT_EMPTINESS_PROOF_TTL_MS`; an entry
  aged past that bound by backoff is NEVER served here, and a dispatch ask re-proves and refreshes
  the entry. This is the operator's "dispatch keeps its short window".
- `dormant` - the dormancy-blocker asks that reach the classification through
  `dormantCheckoutEmptinessForBlocker`. May reuse an entry aged up to
  `CHECKOUT_EMPTINESS_DORMANT_MAX_AGE_MS` on the doubling backoff schedule. The only lane the long
  window reaches. A base-chain or branch change re-proves immediately, because the key changed.
- `destructive` - the self-healing reclaim candidacy widening. NEVER reads the cache; the call site
  also passes `force: true` through the widened fan-out forwarding, so no aged answer can license a
  force-remove.
- `granting` - `hasStepWorkEvidence`, and therefore both `attemptExecutionRearm` and the merge
  re-entry. NEVER reads the cache: there `occupied` is what GRANTS and an aged grant burns a bounded
  budget. It is deliberately NOT collapsed into `destructive` even though both never read the cache:
  the polarities differ (a wrong removal destroys work; a wrong grant burns a budget), and merging
  the two vocabularies would hide which harm a future change might introduce.

Both polarities fail closed under every class: an aged `empty` may never release a lease, free a
capacity slot, or widen reclaim; an aged `occupied` may never block a card, hold a worktree or agent
slot, refuse dispatch, or grant a re-arm or a merge re-entry. Only a fresh proof or an
invalidation-driven re-prove may change an outcome.
*/
export type CheckoutEmptinessFreshnessClass = "dispatch" | "dormant" | "destructive" | "granting";

/*
FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
Why a re-prove reason is reportable rather than aspirational: each value names a state the prover can
observe at the seam that knows why the cache did not answer. `base-changed` is observable because a
key miss with a same-path sibling entry means the base identity (or branch ref) embedded in the key
changed - the same NUL-split scan `invalidatePath` uses. A reason that cannot be distinguished at the
seam is dropped from this enum rather than emitted as a guess.
*/
export type CheckoutEmptinessReprovenReason =
  | "absent"
  | "aged"
  | "backoff-expired"
  | "forced"
  | "base-changed";

/** Cumulative proof-cadence counters owned by the prover; lanes snapshot-diff them for the audit row. */
export interface CheckoutEmptinessCadenceCounters {
  /** Cache hits served to a cache-reading class. Advances only on a cache hit. */
  reusedCount: number;
  /** Real proofs completed (git ran and the verdict was remembered). Advances only on a real proof. */
  provenCount: number;
  /** Cache entries dropped by an invalidation seam. */
  invalidatedCount: number;
  /** Cumulative re-prove reasons, keyed by the closed enum above. */
  reprovenReasons: Record<string, number>;
  /** High-water consecutive-stable-reuse count any entry has reached (the backoff stage). */
  maxBackoffStage: number;
}

const GIT_COMMAND_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_PROOF_CONCURRENCY = 4;
const DEFAULT_MAX_CACHED_PROOFS = 512;
/*
FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
Exponent clamp for the dormant backoff doubling: a long-lived entry can never produce a non-finite
bound (`2 ** 40` already exceeds any cap at any sane `ttlMs`), and the cap is reached after a handful
of doublings in practice, so the clamp is unreachable in the served range.
*/
const DORMANT_BACKOFF_EXPONENT_CAP = 40;

/*
FNXC:LaneLegGate 2026-11-11-23:15 (RUFU-425, W4):
How often one refused leg may re-announce itself. The proof cache suppresses repeats inside its TTL,
but a scheduling pass every few seconds would otherwise write a History line per pass per lane — the
same shape that produced 16 536 audit rows for one card over two days (RUFU-393). The prover's refusal
is therefore announced at most once per window per path, while the `unknown` verdict it accompanies is
returned on EVERY pass: the announcement is bounded, the protection is not.
*/
const LANE_LEG_REFUSAL_NOTICE_FLOOR_MS = 15 * 60_000;

/*
FNXC:LaneLegGate 2026-11-11-23:50 (RUFU-425):
`LaneLegLocalState` is a subset of `LaneLegClassification` — the fork-free probe can name every
refusing class except `unborn-repository`, which needs a git read — so the shared
{@link REFUSAL_BY_CLASSIFICATION} table answers this file's lookup too. There is deliberately no
second mapping here: the code a refusal carries and the sentence the operator reads must not be able
to disagree about which class fired.
*/
const refusalCodeForLegState = (state: Exclude<LaneLegLocalState, "own-checkout">) => REFUSAL_BY_CLASSIFICATION[state];

/** Lookup key for a task's singular {@link Task.worktree} checkout. */
export const SINGULAR_CHECKOUT_KEY = "";

/*
FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
DISPOSABILITY is a different safety axis from EMPTY. Empty asks "is there nothing to preserve?";
disposable asks "is everything to preserve durable in the branch ref, so only the DIRECTORY is
redundant?". That is what lets an unmerged review card give up its worktree slot without risking a
byte: its commits are one ahead of base (so `empty` can never answer - an unmerged review card can
never reach the proven-empty downgrade), yet every authored commit is reachable from the branch ref
in the main repository, and the tree holds nothing the removal door would refuse to discard.

The ignored-only decision this channel exists for: in THIS repository an ignored-only tree is the
NORMAL state of a review worktree, not an edge case - `packages/core/.gate-bundle/` (regenerated
fresh before every gate run) and `packages/dashboard/app/locales/` (generated from the authored
source under packages/i18n/locales/) are both git-ignored generated paths whose basenames are NOT
in REGENERABLE_IGNORED_DIR_NAMES, and worktree-backend's WorktreeContentPreservationError comment
records that pair already costing a card (RUFU-260) plus 14 head-of-line blocks. Leaving ignored-only
simply protected would mean a sweep that can never release anything here, closing the freeze intact.
The allowlist is deliberately NOT widened (that would re-classify the same directory for every other
removal reason); the admission is a third channel with its own flag and its own closed reason set.
*/

/** What the removal door would discard, in the vocabulary the release primitive passes to the door. */
export type CheckoutDisposalContentClass = "clean" | "regenerable" | "durable-ignored";

/** Fixed refusal codes of the disposability proof. Every one of them keeps the checkout AND the slot. */
export type CheckoutDisposalRefusalCode =
  /** The recorded directory is gone - the missing-path sweeps own that case, not this one. */
  | "path-absent"
  /** The porcelain read failed; an unreadable tree is not proof of a discardable tree. */
  | "probe-failed"
  /** Any modified or untracked non-ignored entry: real work in progress. */
  | "deliverable-content"
  /** An ignored entry matches the operator-content denylist (env files, keys, credentials). */
  | "ignored-operator-content"
  /** The entry's branch ref is absent or does not resolve from the main repository. */
  | "branch-unresolvable";

export interface CheckoutDisposalEntryVerdict {
  /** `""` for the singular checkout, else the workspace repo key - the same keying as the emptiness proof. */
  key: string;
  path: string;
  disposable: boolean;
  /** Present only when `disposable`: tells the release primitive which door channel to open. */
  contentClass?: CheckoutDisposalContentClass;
  /** Present only when NOT disposable; a fixed code, never prose. */
  refusal?: CheckoutDisposalRefusalCode;
}

/*
FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
The operator-content denylist for ignored-only trees. FN-9233's own comment (beside
REGENERABLE_IGNORED_DIR_NAMES) states that ignored paths outside the narrow allowlist "can contain
operator-owned local content", so an ignored-only tree is admitted through the durability channel
only when no ignored entry looks like operator material. Small and code-owned on purpose: an
over-broad denylist only refuses releases (the safe direction); an under-broad one is bounded by the
door's re-probe and by the durability requirement that every authored commit live in the branch ref.
Visibility is what porcelain reports: with `--ignored=matching` git names the ignored DIRECTORIES,
not their nested files, so a denied file nested inside an ignored directory is invisible here exactly
as it is invisible to the door's own probe - and the door remains the last word at removal time.
*/
const OPERATOR_CONTENT_DENIED_BASENAMES = new Set([
  ".env", ".npmrc", ".yarnrc", ".pypirc", ".netrc", ".git-credentials",
  "credentials", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
]);
const OPERATOR_CONTENT_DENIED_SUFFIXES = [
  ".env", ".pem", ".key", ".p12", ".pfx", ".crt", ".cer", ".der", ".jks", ".keystore",
];

/** True when an ignored porcelain path looks like operator-owned local content (fail closed on quotes). */
export function isOperatorContentIgnoredEntry(porcelainPath: string): boolean {
  const cleaned = porcelainPath.replace(/\/$/, "");
  // Quoted/unparseable paths fail closed: the door's own convention (FN-9233) refuses them too.
  if (!cleaned || cleaned.startsWith('"')) return true;
  const lastSegment = cleaned.split("/").at(-1) ?? "";
  if (!lastSegment) return true;
  if (OPERATOR_CONTENT_DENIED_BASENAMES.has(lastSegment)) return true;
  if (lastSegment.startsWith(".env.")) return true;
  return OPERATOR_CONTENT_DENIED_SUFFIXES.some((suffix) => lastSegment.endsWith(suffix));
}

/** The subset of a task row the prover needs; keeps the prover usable with `slim: true` rows. */
export type CheckoutEmptinessTaskShape = {
  id?: string;
  worktree?: string | null;
  branch?: string | null;
  baseCommitSha?: string | null;
  workspaceWorktrees?: Record<string, {
    worktreePath?: string | null;
    branch?: string | null;
    baseBranch?: string | null;
    baseCommitSha?: string | null;
  } | undefined>;
};

export interface CheckoutEmptinessEntry {
  /** Key the verdict is published under: `""` for the singular checkout, else the workspace repo key. */
  key: string;
  path: string;
  /** Task-recorded base for THIS repository; resolved against the integration branch when absent. */
  baseRef: string | null;
  /** Branch ref, required to prove a dead/unregistered path in `ref-only` mode. */
  branchRef: string | null;
}

/**
 * Enumerate every retained checkout entry of a task, per repository (never all-or-nothing).
 *
 * `defaultBaseRef` is the pass-level fallback (normally the resolved integration branch) used only for
 * an entry with no task-recorded base. Callers that batch many tasks resolve it once and pass it in, so
 * a pass over N cards performs one integration-branch resolution rather than N.
 */
export function checkoutEmptinessEntries(
  task: CheckoutEmptinessTaskShape,
  defaultBaseRef?: string | null,
): CheckoutEmptinessEntry[] {
  const entries: CheckoutEmptinessEntry[] = [];
  const fallbackBaseRef = normalizeRef(defaultBaseRef);
  const singular = typeof task.worktree === "string" ? task.worktree.trim() : "";
  if (singular) {
    entries.push({
      key: SINGULAR_CHECKOUT_KEY,
      path: singular,
      baseRef: normalizeRef(task.baseCommitSha) ?? fallbackBaseRef,
      branchRef: normalizeRef(task.branch),
    });
  }
  for (const [repoKey, entry] of Object.entries(task.workspaceWorktrees ?? {})) {
    const path = typeof entry?.worktreePath === "string" ? entry.worktreePath.trim() : "";
    if (!path) continue;
    entries.push({
      key: repoKey,
      path,
      baseRef:
        normalizeRef(entry?.baseCommitSha)
        ?? normalizeRef(entry?.baseBranch)
        ?? normalizeRef(task.baseCommitSha)
        ?? fallbackBaseRef,
      branchRef: normalizeRef(entry?.branch) ?? normalizeRef(task.branch),
    });
  }
  return entries;
}

function normalizeRef(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
}

export interface CheckoutEmptinessExecOptions {
  cwd: string;
  timeout: number;
  maxBuffer: number;
}

export type CheckoutEmptinessExec = (
  command: string,
  options: CheckoutEmptinessExecOptions,
) => Promise<{ stdout: string }>;

/** Per-call options for one bounded proof fan-out. */
export interface CheckoutEmptinessProveOptions {
  /** Bypass the cached verdict for this batch (used after an observed lifecycle mutation). */
  force?: boolean;
  /*
  FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
  The freshness class of THIS ask (see the class contract above). Undeclared asks are `dispatch`:
  the short bound, the safe default. Only a class name is accepted here - never a raw number -
  because the registry shares one prover (hence one TTL) across every consumer.
  */
  freshnessClass?: CheckoutEmptinessFreshnessClass;
  /**
   * Overrides the prover's default base ref for THIS batch only. A scheduler pass that already read
   * `settings.integrationBranch` passes it here, so a registry-shared prover never answers from a base
   * ref remembered under stale settings; the cache key includes the base ref, so both answers coexist.
   */
  integrationBranch?: string | null;
}

export interface CheckoutEmptinessProverOptions {
  /** Main checkout used for `ref-only` proof mode and the integration-branch fallback. */
  rootDir: string;
  /** Settings used only by the default integration-branch fallback resolver. */
  settings?: IntegrationBranchSettings;
  /** Caller-resolved integration branch; skips the built-in fallback resolution entirely. */
  integrationBranch?: string;
  ttlMs?: number;
  maxEntries?: number;
  /** Simultaneous git calls across one batch. */
  concurrency?: number;
  /** Injectable clock so TTL behavior is testable with fake timers. */
  now?: () => number;
  /** Injectable git runner for unit tests; real-git tests use the default. */
  execImpl?: CheckoutEmptinessExec;
  /**
   * Optional board handle used ONLY to record a lane-leg refusal (one History line plus one audit row).
   * Proving is never gated on it: a prover without a store still answers `unknown` for an
   * unmeasurable leg, which every consumer already treats as a holder.
   */
  store?: LaneLegRefusalStore;
}

interface CachedProof {
  verdict: CheckoutEmptinessVerdict;
  at: number;
  /*
  FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
  The reuse/backoff state the dormant lane needs. Reuse in ANY class counts as a stable reuse (a
  card refreshed by a dispatch pass must not then be re-proven by the dormant ask); the counter
  resets only on a real re-prove or an invalidation. The trusted base chain is deliberately NOT
  stored here: `proofCacheKey` already embeds the deduped trusted chain, the base ref, and the
  branch ref, so a chain change is a different key, re-proves by construction, and resets the
  backoff automatically because the new key carries no entry. Per-candidate state lives inside the
  cache entry, never in a module-scope Map. Losing this state to the entry-count eviction is
  acceptable and costs one extra proof, never a stale read.
  */
  stableReuseCount: number;
  nextEligibleAt: number;
}

/*
FNXC:OverlapScheduling 2026-09-08-19:50: git plumbing refs reach the shell, so every ref is
JSON-quoted (the same convention `self-healing.ts` uses for `git branch -D`). A task row's
`baseCommitSha`/`branch` values are not trusted to be ref-safe characters.
*/
function quoteRef(ref: string): string {
  return JSON.stringify(ref);
}

/** Cache keys are NUL-delimited so a ref or path containing the separator can never alias another entry. */
function proofCacheKey(path: string, baseRef: string, branchRef: string | null): string {
  return [path, baseRef, branchRef ?? ""].join("\u0000");
}

function parseCommitCount(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const count = Number(trimmed);
  return Number.isSafeInteger(count) ? count : null;
}

/**
 * Computes whether retained task checkouts still have anything to preserve.
 *
 * Every public method is fail-closed: a git failure, a timeout, unparseable output, an unresolvable
 * base ref, or a missing branch ref yields `unknown`, which every consumer treats as a holder.
 */
export class CheckoutEmptinessProver {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly concurrency: number;
  private readonly now: () => number;
  private readonly execImpl: CheckoutEmptinessExec;
  private readonly rootDir: string;
  private readonly settings: IntegrationBranchSettings;
  private readonly pinnedIntegrationBranch: string | null;
  private readonly cache = new Map<string, CachedProof>();
  private readonly inFlight = new Map<string, Promise<CheckoutEmptinessVerdict>>();
  private integrationBranchPromise: Promise<string | null> | null = null;
  /** Optional board handle for lane-leg refusals; attaching is idempotent and never changes a verdict. */
  private legRefusalStore: LaneLegRefusalStore | undefined;
  /** Path -> when its refusal was last announced, so a polled lane cannot write History per pass. */
  private readonly legRefusalAnnouncedAt = new Map<string, number>();
  /*
  FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
  Cumulative cadence counters. The prover owns them (it is the only witness of cache hit vs real
  proof); emitting lanes only snapshot-diff them around a fan-out. `provenCount` advances inside
  `remember` - one real proof, one increment, never on an in-flight join or a skipped candidate.
  */
  private reusedCount = 0;
  private provenCount = 0;
  private invalidatedCount = 0;
  private readonly reprovenReasonCounts = new Map<CheckoutEmptinessReprovenReason, number>();
  private maxBackoffStage = 0;

  constructor(options: CheckoutEmptinessProverOptions) {
    this.rootDir = options.rootDir;
    this.settings = options.settings ?? {};
    this.pinnedIntegrationBranch = normalizeRef(options.integrationBranch);
    this.ttlMs = options.ttlMs ?? CHECKOUT_EMPTINESS_PROOF_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHED_PROOFS;
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_PROOF_CONCURRENCY);
    this.now = options.now ?? Date.now;
    this.legRefusalStore = options.store;
    this.execImpl = options.execImpl ?? (async (command, execOptions) => {
      const result = await execAsync(command, execOptions);
      return { stdout: result.stdout };
    });
  }

  /*
  FNXC:LaneLegGate 2026-11-11-23:15 (RUFU-425):
  One prover is shared per project root, and the first caller to construct it does not necessarily
  own a store. Attaching late is therefore the difference between the refusal being recorded and the
  refusal existing nowhere, so an already-registered prover accepts a store the first time one is
  offered. It changes no verdict: proof behavior is identical with or without a recorder.
  */
  attachLegRefusalStore(store: LaneLegRefusalStore | undefined): void {
    if (!store) return;
    this.legRefusalStore ??= store;
  }

  /** Prove one task's retained entries. Returns an empty map for a checkout-free task. */
  async proveTask(
    task: CheckoutEmptinessTaskShape,
    options: CheckoutEmptinessProveOptions = {},
  ): Promise<CheckoutEmptinessProofMap> {
    const verdicts = await this.proveTasks([task], options);
    return verdicts.get(task.id ?? "") ?? new Map<string, CheckoutEmptinessVerdict>();
  }

  /**
   * One bounded fan-out for a whole scheduling pass. Results are keyed by task id; a task with no
   * retained entry gets an empty map, which classifies as "not a holder" without any git call.
   */
  async proveTasks(
    tasks: readonly CheckoutEmptinessTaskShape[],
    options: CheckoutEmptinessProveOptions = {},
  ): Promise<ReadonlyMap<string, CheckoutEmptinessProofMap>> {
    // The accumulator stays mutable; only the returned view is the read-only proof-map contract.
    const result = new Map<string, Map<string, CheckoutEmptinessVerdict>>();
    const passBaseRef = await this.baseRefForCall(options.integrationBranch);
    type Job = { taskId: string; key: string; entry: CheckoutEmptinessEntry };
    const jobs: Job[] = [];
    for (const task of tasks) {
      const taskId = task.id ?? "";
      const perTask = new Map<string, CheckoutEmptinessVerdict>();
      result.set(taskId, perTask);
      for (const entry of checkoutEmptinessEntries(task, passBaseRef)) {
        jobs.push({ taskId, key: entry.key, entry });
      }
    }
    if (jobs.length === 0) return result;

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < jobs.length) {
        const job = jobs[cursor++];
        const verdict = await this.proveEntry(job.entry, options, job.taskId);
        result.get(job.taskId)?.set(job.key, verdict);
      }
    };
    const workers = Array.from({ length: Math.min(this.concurrency, jobs.length) }, () => worker());
    await Promise.all(workers);
    return result;
  }

  /*
  FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
  One bounded fan-out for the disposability proof, mirroring `proveTasks` plumbing (same enumeration,
  same worker fan-out, same base-ref resolution) with ONE deliberate difference: the disposal answer is
  NEVER served from or written to the emptiness cache. Emptiness is a downgrade-only scheduling input;
  disposability authorises a DIRECTORY REMOVAL, so like the `destructive` class it is a real proof on
  every ask - a stale `disposable` must never license a removal after the tree changed underneath it.
  */
  async proveDisposabilityTasks(
    tasks: readonly CheckoutEmptinessTaskShape[],
    options: CheckoutEmptinessProveOptions = {},
  ): Promise<ReadonlyMap<string, ReadonlyMap<string, CheckoutDisposalEntryVerdict>>> {
    const result = new Map<string, Map<string, CheckoutDisposalEntryVerdict>>();
    const passBaseRef = await this.baseRefForCall(options.integrationBranch);
    type Job = { taskId: string; entry: CheckoutEmptinessEntry };
    const jobs: Job[] = [];
    for (const task of tasks) {
      const taskId = task.id ?? "";
      const perTask = new Map<string, CheckoutDisposalEntryVerdict>();
      result.set(taskId, perTask);
      for (const entry of checkoutEmptinessEntries(task, passBaseRef)) {
        jobs.push({ taskId, entry });
      }
    }
    if (jobs.length === 0) return result;

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < jobs.length) {
        const job = jobs[cursor++];
        const verdict = await this.proveDisposalEntry(job.entry);
        result.get(job.taskId)?.set(verdict.key, verdict);
      }
    };
    const workers = Array.from({ length: Math.min(this.concurrency, jobs.length) }, () => worker());
    await Promise.all(workers);
    return result;
  }

  /** Prove one task's disposability. Returns an empty map for a checkout-free task. */
  async proveDisposabilityTask(
    task: CheckoutEmptinessTaskShape,
    options: CheckoutEmptinessProveOptions = {},
  ): Promise<ReadonlyMap<string, CheckoutDisposalEntryVerdict>> {
    const verdicts = await this.proveDisposabilityTasks([task], options);
    return verdicts.get(task.id ?? "") ?? new Map<string, CheckoutDisposalEntryVerdict>();
  }

  /*
  FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
  The per-entry proof, in the admission order the spec pins and no other way:
  1. path present on disk (a vanished directory is the missing-path sweeps' case);
  2. the door's OWN porcelain invocation, classified by the door's OWN classifier;
  3. zero modified AND zero untracked non-ignored entries - the probe computes both over
     deliverableEntries only, so this pair is exactly "nothing but ignored output";
  4. the entry's branch ref resolves from the main repository (the durability half);
  5. ignored-only additionally survives the operator-content denylist.
  Every refusal keeps the checkout and the slot; `unknown` has no disposal analogue - refusal IS the
  fail-closed answer here.
  */
  private async proveDisposalEntry(
    entry: CheckoutEmptinessEntry,
  ): Promise<CheckoutDisposalEntryVerdict> {
    const verdict = (init: Partial<CheckoutDisposalEntryVerdict>): CheckoutDisposalEntryVerdict => ({
      key: entry.key,
      path: entry.path,
      disposable: false,
      ...init,
    });
    if (!existsSync(entry.path)) return verdict({ refusal: "path-absent" });

    const porcelain = await this.runGit(`git ${WORKTREE_REMOVAL_PORCELAIN_ARGS.join(" ")}`, entry.path);
    if (!porcelain.ok) return verdict({ refusal: "probe-failed" });

    // Mirror the door's proven-scratch-root child probe so `.fusion/cache`-only trees classify alike.
    const porcelainEntries = porcelain.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const provenScratchRootEntries = new Set<string>();
    await Promise.all([...FUSION_SCRATCH_REGENERABLE_CHILDREN.keys()].map(async (entryName) => {
      if (!porcelainEntries.includes(`!! ${entryName}/`)) return;
      try {
        const childNames = await readdir(resolve(entry.path, entryName));
        if (isRegenerableScratchDirectory(entryName, childNames)) provenScratchRootEntries.add(entryName);
      } catch {
        // An unreadable scratch directory is operator content until proven otherwise.
      }
    }));

    const classification = classifyWorktreeRemovalContent(porcelain.stdout, { provenScratchRootEntries });
    const counts = deliverableCountsFromPorcelain(porcelain.stdout);
    if (classification === "deliverable" || counts.modifiedCount > 0 || counts.untrackedCount > 0) {
      return verdict({ refusal: "deliverable-content" });
    }

    // The durability half: every authored commit must be reachable from the branch ref in the main repo.
    if (!entry.branchRef) return verdict({ refusal: "branch-unresolvable" });
    /*
    FNXC:DormantRetainedRelease 2026-12-12-08:35 (RUFU-753):
    The durability probe runs at the ENTRY'S OWN checkout first, then at the prover root. Worktree
    checkouts share the owning repository's ref store, so a branch that resolves at the entry path
    resolves in the repository that owns it - which is the durability question for BOTH shapes: the
    singular card (whose rootDir IS the repository) and the workspace card (whose entry's branch
    lives in its MEMBER repository, never in the workspace root the sweep passes as rootDir).
    Probing only the root would refuse every workspace card as branch-unresolvable.
    */
    const branchProbe = await this.runGit(`git rev-parse --verify ${quoteRef(entry.branchRef)}`, entry.path);
    const durable = branchProbe.ok
      || (await this.runGit(`git rev-parse --verify ${quoteRef(entry.branchRef)}`, this.rootDir)).ok;
    if (!durable) return verdict({ refusal: "branch-unresolvable" });

    if (classification === "ignored-only") {
      const ignoredPaths = porcelainEntries
        .filter((line) => line.startsWith("!! "))
        .map((line) => line.slice(3).trim());
      if (ignoredPaths.some(isOperatorContentIgnoredEntry)) {
        return verdict({ refusal: "ignored-operator-content" });
      }
      return verdict({ disposable: true, contentClass: "durable-ignored" });
    }
    return verdict({ disposable: true, contentClass: classification === "clean" ? "clean" : "regenerable" });
  }

  /** Drop one path's cached verdicts (e.g. after a reclaim released it). */
  invalidatePath(path: string): void {
    let dropped = 0;
    for (const cacheKey of [...this.cache.keys()]) {
      if (cacheKey.split("\u0000")[0] === path) {
        this.cache.delete(cacheKey);
        dropped += 1;
      }
    }
    this.invalidatedCount += dropped;
  }

  /** Drop the whole cache; used by tests and by a caller that observed a lifecycle mutation. */
  invalidateAll(): void {
    this.invalidatedCount += this.cache.size;
    this.cache.clear();
  }

  private async proveEntry(
    entry: CheckoutEmptinessEntry,
    options: CheckoutEmptinessProveOptions,
    taskId = "",
  ): Promise<CheckoutEmptinessVerdict> {
    const baseRef = entry.baseRef ?? await this.defaultBaseRef();
    if (!baseRef) return "unknown";
    /*
    FNXC:BranchBaseIdentity 2026-09-13-00:40 (RUFU-231, defect 3):
    The zero-loss proof must trust the same ordered integration identities as the branch-conflict
    inspection and the sweep's foreign-tip rejection. Candidates: the entry's recorded base ref
    first (`baseCommitSha` — precise anchor), then the resolved integration branch and its
    remote-tracking counterparts (`<remote>/<integration>`). The chain anchors on the BRANCH NAME,
    not the recorded ref: after Step 2 acquisition a recorded `baseCommitSha` is a SHA, and
    `<remote>/<sha>` is never a valid identity — without the name anchor, a card rebased onto
    origin/main would prove occupied forever against its recorded SHA. A zero-own-commit branch
    rebased onto `<remote>/<integration>` is zero-ahead of the identity it actually landed on;
    proving only against a behind local identity read occupied forever (the unbounded loop's
    fourth voice). A failed identity resolution degrades to the recorded/branch ref: today's
    fail-closed behavior. The candidate set is part of the cache key so a verdict is never reused
    across a changed identity set.
    */
    const chainAnchor = (await this.defaultBaseRef()) ?? baseRef;
    /*
    FNXC:GitProofForkAccounting 2026-11-08-02:02 (RUFU-871):
    This line is the join between the two call sites a raw CDP profile named: `CheckoutEmptinessProver.execImpl`
    -> `runGit` -> `runProof` (3 813 / 3 811 inclusive samples on the `exec` / `execFile` paths) and
    `probeTrustedIntegrationRefs` -> `trustedRefsGit` -> `runGit` (2 380 / 2 378). The profile's ~28 %
    `onStreamRead` + `Readable.push` + `addChunk` and ~17 % `buffer.concat` shares were the stdout of these
    same subprocesses.

    It runs once per entry, and the entry cannot change its answer: the chain depends only on
    (rootDir, chainAnchor). `resolveTrustedIntegrationRefs` now shares one in-flight probe per key, so the
    `concurrency` workers of one pass fork the identity pair ONCE instead of once per worker — measured
    24 -> 18 git processes for a 4-card pass and for an 8-card pass, with every verdict unchanged.
    */
    const trusted = await resolveTrustedIntegrationRefs(this.rootDir, chainAnchor).catch((): string[] => []);
    const baseRefs = [...new Set([baseRef, chainAnchor, ...trusted])];
    const cacheKey = proofCacheKey(entry.path, baseRefs.join("\u0001"), entry.branchRef);

    /*
    FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
    THE cache-read expression - the one place the freshness classes are enforced. Precedence:
    - `force: true` deletes the entry and re-proves (an observed lifecycle mutation, or a
      destructive ask whose call site also passes force).
    - `destructive` and `granting` NEVER read the cache, in-flight join included: an aged answer
      must never license a force-remove or a grant, so both always run a real proof.
    - `dormant` reuses within max(ttlMs, backoffAge) capped at the dormant hard cap AND within the
      entry's next-eligible time; `dispatch` (and every undeclared ask) only within `this.ttlMs`. An
      entry aged past the short bound by backoff is NEVER served to a dispatch ask.
    */
    const freshnessClass = options.freshnessClass ?? "dispatch";
    const readsCache = freshnessClass === "dispatch" || freshnessClass === "dormant";

    if (options.force === true) {
      this.cache.delete(cacheKey);
    } else if (readsCache) {
      const cached = this.cache.get(cacheKey);
      if (cached && this.isCacheEntryFresh(cached, freshnessClass)) {
        this.recordStableReuse(cached);
        this.reusedCount += 1;
        return cached.verdict;
      }
      const pending = this.inFlight.get(cacheKey);
      if (pending) return pending;
    }

    /*
    FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
    Re-prove reasons are classified here, at the seam that knows why the cache did not answer.
    `base-changed` is the key-miss-with-same-path-sibling shape; `absent` is a first proof for this
    path; `aged` is an entry past the effective bound; `backoff-expired` is the dormant-only case of
    a within-cap entry whose backoff/next-eligible time passed; `forced` is a force or a
    never-reads-cache class. In-flight joins return above and are never classified: no re-prove
    happened.
    */
    if (options.force === true || !readsCache) {
      this.recordReprovenReason("forced");
    } else {
      const stale = this.cache.get(cacheKey);
      if (!stale) {
        this.recordReprovenReason(this.hasOtherEntryForPath(entry.path) ? "base-changed" : "absent");
      } else if (freshnessClass === "dormant" && this.now() - stale.at <= this.dormantHardCapMs()) {
        this.recordReprovenReason("backoff-expired");
      } else {
        this.recordReprovenReason("aged");
      }
    }

    const pending = this.runProof(entry, baseRefs, taskId)
      .then((verdict) => {
        this.remember(cacheKey, verdict);
        return verdict;
      })
      .finally(() => {
        this.inFlight.delete(cacheKey);
      });
    this.inFlight.set(cacheKey, pending);
    return pending;
  }

  /*
  FNXC:LaneLegGate 2026-11-11-23:15 (RUFU-425):
  Announce a refused leg and never wait for the announcement. A proof that blocks on a board write is
  the anti-pattern FN-9175 exists to prevent, so the record is handed off and the verdict is returned
  on the same tick. The announcement floor bounds History per path; the `unknown` verdict that protects
  the lease is returned on every single pass regardless of the floor.
  */
  private recordLegRefusal(
    taskId: string,
    entry: CheckoutEmptinessEntry,
    state: Exclude<LaneLegLocalState, "own-checkout">,
  ): void {
    const store = this.legRefusalStore;
    if (!store || !taskId) return;
    const code = refusalCodeForLegState(state);
    if (!code) return;
    const now = this.now();
    const announcedAt = this.legRefusalAnnouncedAt.get(entry.path);
    if (announcedAt !== undefined && now - announcedAt < LANE_LEG_REFUSAL_NOTICE_FLOOR_MS) return;
    this.legRefusalAnnouncedAt.set(entry.path, now);
    const notice: LaneLegRefusalNotice = {
      code,
      repository: entry.key,
      path: entry.path,
      legs: [{
        repository: entry.key,
        classification: state as LaneLegClassification,
        entryCount: null,
        toplevel: null,
        head: null,
        lag: null,
        trunkRef: null,
      }],
    };
    void recordLaneLegRefusal(store, taskId, notice, "checkout-emptiness").catch(() => undefined);
  }

  private remember(cacheKey: string, verdict: CheckoutEmptinessVerdict): void {
    if (this.cache.size >= this.maxEntries) {
      // Map iteration order is insertion order, so the first key is the oldest remembered proof.
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    const now = this.now();
    this.cache.set(cacheKey, {
      verdict,
      at: now,
      /*
      FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
      A real re-prove resets the backoff: the entry is young again and eligible after the floor.
      This is the only reset besides invalidation, so a churned checkout re-enters the schedule at
      stage 0 instead of inheriting a stale, long next-eligible time.
      */
      stableReuseCount: 0,
      nextEligibleAt: now + this.ttlMs,
    });
    this.provenCount += 1;
  }

  /*
  FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
  The ONE helper mapping a class name to its effective freshness bound. The constructor's `ttlMs`
  stays the floor for every class (the real-git suite constructs the prover with `ttlMs: 10_000`
  explicitly), and the dormant bound is max(ttlMs, backoffAge) capped at the dormant hard cap, which
  itself never falls below the constructor floor. An aged `empty` may never release and an aged
  `occupied` may never block or grant - whatever the class - because this predicate is the only
  cache-read gate in the file.
  */
  private isCacheEntryFresh(cached: CachedProof, freshnessClass: CheckoutEmptinessFreshnessClass): boolean {
    const now = this.now();
    if (freshnessClass === "dormant") {
      return now - cached.at <= this.dormantBackoffAgeMs(cached.stableReuseCount)
        && now <= cached.nextEligibleAt;
    }
    // `dispatch` is the only other cache-reading class: the short bound, unchanged and never widened.
    return now - cached.at <= this.ttlMs;
  }

  /**
   * The dormant backoff age: starts at `this.ttlMs` and doubles per stable reuse, capped at the
   * dormant hard cap. The exponent is clamped (`DORMANT_BACKOFF_EXPONENT_CAP`) so a long-lived
   * entry can never produce a non-finite bound.
   */
  private dormantBackoffAgeMs(stableReuseCount: number): number {
    const exponent = Math.min(Math.max(0, stableReuseCount), DORMANT_BACKOFF_EXPONENT_CAP);
    return Math.min(this.ttlMs * 2 ** exponent, this.dormantHardCapMs());
  }

  private dormantHardCapMs(): number {
    return Math.max(CHECKOUT_EMPTINESS_DORMANT_MAX_AGE_MS, this.ttlMs);
  }

  private recordStableReuse(cached: CachedProof): void {
    cached.stableReuseCount += 1;
    cached.nextEligibleAt = this.now() + this.dormantBackoffAgeMs(cached.stableReuseCount);
    this.maxBackoffStage = Math.max(this.maxBackoffStage, cached.stableReuseCount);
  }

  private recordReprovenReason(reason: CheckoutEmptinessReprovenReason): void {
    this.reprovenReasonCounts.set(reason, (this.reprovenReasonCounts.get(reason) ?? 0) + 1);
  }

  /**
   * True when the cache holds ANOTHER entry for the same path (a different key). That is the
   * observable shape of a base-chain or branch change: the key embeds both, so a changed identity
   * produces a miss here while the old entry survives under its own key. Bounded by maxEntries and
   * only ever run on a cache miss.
   */
  private hasOtherEntryForPath(path: string): boolean {
    for (const cacheKey of this.cache.keys()) {
      if (cacheKey.split("\u0000")[0] === path) return true;
    }
    return false;
  }

  /** Snapshot of the cumulative cadence counters. Read-only: never triggers a proof, never touches git. */
  getCadenceCounters(): CheckoutEmptinessCadenceCounters {
    return {
      reusedCount: this.reusedCount,
      provenCount: this.provenCount,
      invalidatedCount: this.invalidatedCount,
      reprovenReasons: Object.fromEntries(this.reprovenReasonCounts),
      maxBackoffStage: this.maxBackoffStage,
    };
  }

  /*
  FNXC:OverlapScheduling 2026-09-08-19:50 (RUFU-200):
  Two proof modes, tried in order. `live` mode proves both halves of the invariant against the real
  tree: an empty `git status --porcelain` (which counts untracked files, because an untracked file IS
  work that a forced worktree removal would destroy) AND `rev-list --count base..HEAD` == 0.

  When the live half cannot run — the recorded path is gone, or it was never a registered worktree —
  `ref-only` mode still proves the commits-ahead half against the branch ref in the main checkout. Tree
  cleanliness is VACUOUS there because there is no tree to be dirty, so zero commits ahead really does
  mean nothing to preserve. An unreadable ref yields `unknown`, never `empty`.
  */
  private async runProof(entry: CheckoutEmptinessEntry, baseRefs: readonly string[], taskId = ""): Promise<CheckoutEmptinessVerdict> {
    /*
    FNXC:LaneLegGate 2026-11-11-23:15 (RUFU-425, W4):
    A leg whose directory is empty, or is not its own repository, makes the live half of this proof
    read the ENCLOSING project: `git status --porcelain` at such a path answers for the folder that
    contains it, and a clean project around a leg that holds nothing produces a confident `empty`. That
    verdict is what releases a file-scope lease and authorises a worktree removal, so the prover was one
    of the two seams where a wrong-repository measurement could destroy live work.

    The check is the fork-free local probe, not `assessLaneLegs`: this prover's subprocess count is a
    measured ratchet (RUFU-871) and the pass covers dozens of checkouts. `.git` presence and an upward
    `stat` walk answer the same question without a spawn.

    A MISSING directory is deliberately NOT refused here. Proving a released worktree from its branch ref
    in the main checkout is the mode this function was designed around (RUFU-200), and it stays the
    answer; the missing-leg class is refused by the gates that have no refs-only mode.
    */
    const legState = await inspectLaneLegLocal(entry.path);
    if (legState !== "own-checkout" && legState !== "missing-directory") {
      // `unknown` is the verdict every consumer already treats as a holder. The refusal says why.
      this.recordLegRefusal(taskId, entry, legState);
      return "unknown";
    }

    const status = await this.runGit("git status --porcelain", entry.path);
    if (status.ok) {
      if (status.stdout.trim().length > 0) return "occupied";
      let anyReadOk = false;
      for (const baseRef of baseRefs) {
        const ahead = await this.runGit(`git rev-list --count ${quoteRef(baseRef)}..HEAD`, entry.path);
        if (!ahead.ok) continue;
        const count = parseCommitCount(ahead.stdout);
        if (count === null) continue;
        anyReadOk = true;
        if (count === 0) return "empty";
      }
      return anyReadOk ? "occupied" : "unknown";
    }

    if (!entry.branchRef) return "unknown";
    let anyReadOk = false;
    for (const baseRef of baseRefs) {
      const ahead = await this.runGit(
        `git rev-list --count ${quoteRef(baseRef)}..${quoteRef(entry.branchRef)}`,
        this.rootDir,
      );
      if (!ahead.ok) continue;
      const count = parseCommitCount(ahead.stdout);
      if (count === null) continue;
      anyReadOk = true;
      if (count === 0) return "empty";
    }
    return anyReadOk ? "occupied" : "unknown";
  }

  private async runGit(
    command: string,
    cwd: string,
  ): Promise<{ ok: true; stdout: string } | { ok: false }> {
    try {
      const result = await this.execImpl(command, {
        cwd,
        timeout: GIT_COMMAND_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
      });
      return { ok: true, stdout: typeof result.stdout === "string" ? result.stdout : "" };
    } catch {
      // A timeout, a non-zero exit, or a missing directory is the ABSENCE of proof, never proof of
      // emptiness: `unknown` keeps today's holder behavior (fail-closed).
      return { ok: false };
    }
  }

  private defaultBaseRef(): Promise<string | null> {
    if (this.pinnedIntegrationBranch) return Promise.resolve(this.pinnedIntegrationBranch);
    this.integrationBranchPromise ??= resolveIntegrationBranch(this.rootDir, this.settings)
      .then((branch) => normalizeRef(branch))
      .catch(() => null);
    return this.integrationBranchPromise;
  }

  /*
  FNXC:OverlapScheduling 2026-09-08-20:40 (RUFU-200):
  A caller that already resolved `integrationBranch` from live project settings passes it per call, so
  one registry-shared prover cannot answer with a base ref cached from stale settings. An empty
  override falls back to the constructor pin, then to origin/HEAD detection.
  */
  private async baseRefForCall(integrationBranch: string | null | undefined): Promise<string | null> {
    const override = normalizeRef(integrationBranch);
    if (override) return override;
    return await this.defaultBaseRef();
  }
}

/*
FNXC:OverlapScheduling 2026-09-08-19:50:
One prover per project root so every consumer shares ONE cache, ONE in-flight dedupe, and ONE
base-ref resolution. The consumers and their freshness classes (RUFU-487 step 2 census):
- `dispatch`: the scheduler's admission classification, the outer dispatch gate, the gridlock
  detector, the worktree AND agent capacity counts, merge admission, the spawn gate, and the triage
  throttle/holder reads - served from cache only within the 10 s short bound.
- `dormant`: the dormancy-blocker asks behind `dormantCheckoutEmptinessForBlocker` - the only class
  the long window reaches, on the doubling backoff schedule.
- `destructive`: the self-healing reclaim candidacy widening - never reads the cache (force too).
- `granting`: `hasStepWorkEvidence`, and therefore both `attemptExecutionRearm` and the merge
  re-entry - never reads the cache, because there `occupied` is what grants.
Both polarities fail closed under every class: an aged `empty` may never release a lease, free a
capacity slot, or widen reclaim; an aged `occupied` may never block a card, hold a worktree or agent
slot, refuse dispatch, or grant a re-arm or a merge re-entry.

Two provers would mean two git fan-outs for the same state and, worse, a window where admission said
`empty` while the capacity count still said `occupied`.
*/
const proverByRootDir = new Map<string, CheckoutEmptinessProver>();

export function checkoutEmptinessProverFor(
  rootDir: string,
  options: Omit<CheckoutEmptinessProverOptions, "rootDir"> = {},
): CheckoutEmptinessProver {
  const existing = proverByRootDir.get(rootDir);
  if (existing) {
    // The first construction does not necessarily own a store, so a later caller may still attach one.
    existing.attachLegRefusalStore(options.store);
    return existing;
  }
  const created = new CheckoutEmptinessProver({ ...options, rootDir });
  proverByRootDir.set(rootDir, created);
  return created;
}

/*
FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
The ONE sanctioned disposability entry point, in the RUFU-200 idiom: lazy per-root prover registry,
settings-resolved integration branch, shared exec plumbing - so the sweep and any future admission
consumer can never disagree about who proved what. The content verdict it returns is the REMOVAL
DOOR's classification (via classifyWorktreeRemovalContent over the door's own porcelain invocation),
not a private cleanliness notion; the door remains the last word at actual removal time, so a proof
that disagrees with a later door re-probe is a legitimate refusal, never a bug to retry.
*/
export type CheckoutDisposabilityProofMap = ReadonlyMap<string, ReadonlyMap<string, CheckoutDisposalEntryVerdict>>;

export async function proveRetainedCheckoutDisposability(
  rootDir: string,
  tasks: readonly CheckoutEmptinessTaskShape[],
  options: CheckoutEmptinessProveOptions = {},
): Promise<CheckoutDisposabilityProofMap> {
  const prover = checkoutEmptinessProverFor(rootDir);
  return prover.proveDisposabilityTasks(tasks, options);
}

/*
FNXC:CheckoutEmptinessInvalidation 2026-10-02-05:47 (RUFU-487 step 1):
Until now `invalidatePath`/`invalidateAll` had NO production caller: the only freshness mechanism was
`CHECKOUT_EMPTINESS_PROOF_TTL_MS = 10_000`, so a card whose checkout had just been dirtied or released
kept answering from a verdict up to ten seconds stale, and any attempt to lengthen that TTL (the obvious
fix for the proof lane being the largest remaining git consumer — 1421 `spawn` samples, 6.1% of idle
dashboard CPU, measured 2026-10-02) would have widened that staleness instead of closing it.

This is the step that must come FIRST: attribute a lifecycle mutation to the checkouts it can dirty and
drop exactly those verdicts. Path selection reuses `checkoutEmptinessEntries`, the same enumeration the
prover itself proves, so a workspace card invalidates every member repository rather than only the
singular `worktree`. A mutation carrying no path at all invalidates everything: the safe direction for
an unattributable touch is a fresh proof, never a stale verdict — `checkoutEmptiness` is a downgrade-only
input, so a missing verdict keeps a blocker blocking while a wrong "empty" can release live work.
*/
export function invalidateEmptinessProofsForTask(
  rootDir: string,
  task: CheckoutEmptinessTaskShape,
): void {
  const prover = checkoutEmptinessProverFor(rootDir);
  const paths = new Set(
    checkoutEmptinessEntries(task)
      .map((entry) => entry.path)
      .filter((path) => path.length > 0),
  );
  if (paths.size === 0) {
    prover.invalidateAll();
    return;
  }
  for (const path of paths) prover.invalidatePath(path);
}

/*
FNXC:EmptinessPathInvalidation 2026-12-11-15:00 (RUFU-487 step 1):
A checkout-destroying surface (a successful worktree removal, a recovery discard) must drop the proof
entries for the destroyed path, because the deterministic checkout path is REACQUIRED at the same cache
key: a stale `empty` would otherwise be served for a directory that no longer exists — or for a fresh
one the reclaim has not measured yet. This helper is the read-only-registry arm of that seam: unlike
`invalidateEmptinessProofsForTask` it never constructs a prover for a rootDir it has not seen, so a
removal can never materialize cache state as a side effect. Every caller of `removeWorktree` (reclaim
force-remove arms, task-worktree cleanup, archive/executor disposal) is covered through the
worktree-backend chokepoint rather than per caller.
*/
export function invalidateEmptinessProofsForPath(rootDir: string, path: string): void {
  const trimmed = path.trim();
  if (!trimmed) return;
  const prover = proverByRootDir.get(rootDir);
  if (!prover) return;
  prover.invalidatePath(trimmed);
}

export function resetCheckoutEmptinessProversForTesting(): void {
  for (const prover of proverByRootDir.values()) prover.invalidateAll();
  proverByRootDir.clear();
  invalidateIntegrationBranchMemo();
}

/*
FNXC:OverlapScheduling 2026-09-08-20:40 (RUFU-200):
Every consumer that may downgrade a dormant lease must answer the emptiness question the SAME way, or
admission and the re-validating sweep disagree and the card oscillates between "blocked" and "free".
This helper is therefore the only sanctioned entry point: it resolves the integration branch once for
the pass (honouring `integrationBranch`, then `baseBranch`, then `origin/HEAD`), and issues ONE bounded
fan-out against the shared per-root prover.

Callers pass ONLY tasks that would otherwise classify `dormant`. A proven `empty` verdict is a
 downgrade: an empty result map, a missing entry, or an `unknown`/`occupied` verdict all keep the
dormant lease, so a prover failure cannot widen dispatch.
*/
/*
FNXC:GitProofForkAccounting 2026-11-08-03:49 (RUFU-871):
The Git fork the shared helper still paid once PER CALL.

`proveDormantCheckoutEmptiness` resolved the pass base ref itself, so the value reached the prover as the
per-call `integrationBranch` override and never passed through the prover's own memo. Seven production
call sites run it — `scheduler.ts:3313` (per admission pass), `executor/file-scope-lease-dispatch-gate.ts:156`
(per dispatch), `concurrency/concurrency.ts:770`, `healing/gridlock-detector.ts:205`, and
`self-healing.ts:549` / `:6116` (once per card) — and on the default deployment (`integrationBranch`
and `baseBranch` both unset) every one of them forked `git symbolic-ref --short refs/remotes/origin/HEAD`.
Measured before this change: `proveDormantCheckoutEmptiness, warm → 1` fork per call even when every
proof verdict was already cached, pinned by the then-current case in
`worktree/__tests__/git-proof-fork-count.test.ts`.

Why this is a repository-level fact and not a per-card one: `refs/remotes/origin/HEAD` is a symbolic ref
in the repository's own `.git`, written by `git remote set-head` / `git clone`. Nothing a card does to
its checkout moves it, so it is the same answer for every candidate in a pass — exactly the shape the
per-rootDir prover registry above already assumes.

Every ask that reaches this helper and its class (RUFU-487 step 2 census; the note previously claimed
seven call sites, enumerated six, and omitted the direct `proveTask` asks entirely):
- `scheduler.ts` admission classification - `dispatch`.
- `healing/gridlock-detector.ts` - `dispatch` (class-locked with the scheduler: both must reach the
  same lease verdict for the same holder, so both sit behind the same short bound).
- `executor/file-scope-lease-dispatch-gate.ts` - `dispatch`.
- `concurrency/concurrency.ts` `provenCheckoutFreeTaskIds` (the worktree AND agent capacity counts,
  merge admission, the spawn gate, the triage throttle/holder reads) - `dispatch`.
- `self-healing.ts` `dormantCheckoutEmptinessForBlocker` - `dormant`, the only long-window lane.
- `self-healing.ts` reclaim candidacy widening - `destructive`, with `force: true` forwarded.
- Direct `prover.proveTask` asks behind both granting ladders (`executor/execution-rearm.ts`
  `hasStepWorkEvidence`, consumed by `attemptExecutionRearm` and by `executor/merge-rearm.ts`) -
  `granting`, never reading the cache.

Staleness accepted: `CHECKOUT_EMPTINESS_PROOF_TTL_MS` (10 s), the SAME window this file already
publishes and documents, not a new one. Two reasons that window is the honest bound rather than a
convenience:
- The value is already staler than that today. `CheckoutEmptinessProver.defaultBaseRef()` memoizes this
  same resolution in a promise that is never expired, so the prover's own base ref has an UNBOUNDED
  staleness window for the lifetime of the prover registry entry. A 10 s bound on the helper is a
  tightening, never a widening.
- The proof this feeds is downgrade-only and already tolerates a 10 s-old tree-cleanliness verdict, so a
  base-ref fact carried the same way cannot make the merge-safety proof more permissive than the window
  surrounding it already does. The proof cache key still includes the resolved base refs, so a re-pointed
  `origin/HEAD` yields a NEW proof key rather than reusing a verdict proven against the old one.
If an operator re-points `origin/HEAD` (`git remote set-head origin -a`), the accepted exposure is
therefore ≤ 10 s on this path, and a settings save is never exposed at all — see the settings rung below.

The settings rung is deliberately OUTSIDE the memo. `resolveIntegrationBranchFromSettings` answers from
`integrationBranch` / `baseBranch` alone and forks nothing, so consulting it per call keeps an operator's
explicit configuration live on every pass (the RUFU-200 requirement this helper was built to satisfy)
while only the git-derived half is remembered. Single-flight mirrors `resolveTrustedIntegrationRefs`: N
callers arriving before the first probe settles share one fork instead of N.
*/
interface IntegrationBranchMemoEntry {
  /** When the resolution started; bounds both the settled value and an unsettled flight. */
  at: number;
  promise: Promise<string | null>;
}

const integrationBranchMemoByRootDir = new Map<string, IntegrationBranchMemoEntry>();

/**
 * Drop the memoized git-derived integration branch for one repository, or for every repository.
 *
 * Deliberately has NO lifecycle caller, unlike `invalidateEmptinessProofsForTask`: moving
 * `refs/remotes/origin/HEAD` is `git remote set-head`, which Fusion never runs and observes no event
 * for, so there is no mutation to attribute the way a checkout dirtying is attributable. The 10 s TTL
 * above is what bounds an operator's re-point, and this seam exists for
 * `resetCheckoutEmptinessProversForTesting` and for a future operator-facing refresh, mirroring
 * `__resetTrustedIntegrationRefsForTests` — an exported test seam is not an unowned production hook.
 */
export function invalidateIntegrationBranchMemo(rootDir?: string): void {
  if (rootDir === undefined) {
    integrationBranchMemoByRootDir.clear();
    return;
  }
  integrationBranchMemoByRootDir.delete(rootDir);
}

/**
 * Resolve the base ref one proof pass should use: live settings first (free, never cached), then the
 * per-repository git-derived answer behind the file's existing 10 s proof TTL.
 *
 * FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
 * This memo deliberately keeps the SHORT bound (`CHECKOUT_EMPTINESS_PROOF_TTL_MS`) and is NOT widened
 * by the `dormant` class: it answers the base-identity question for every class, including dispatch,
 * and the RUFU-871 memo-isolation boundary cases pin that reading. The long window reaches proof
 * verdicts only, never the integration-branch memo.
 */
async function resolvePassIntegrationBranch(
  rootDir: string,
  settings: IntegrationBranchSettings,
  now: () => number,
): Promise<string | null> {
  const fromSettings = normalizeRef(resolveIntegrationBranchFromSettings(settings));
  if (fromSettings) return fromSettings;

  const memo = integrationBranchMemoByRootDir.get(rootDir);
  if (memo && now() - memo.at < CHECKOUT_EMPTINESS_PROOF_TTL_MS) return await memo.promise;

  const entry: IntegrationBranchMemoEntry = { at: now(), promise: undefined as unknown as Promise<string | null> };
  // The settings rung already proved empty, so this call takes the git path; pass `settings` unchanged
  // rather than a stripped copy so the resolver's own ladder stays the single source of truth.
  entry.promise = resolveIntegrationBranch(rootDir, settings)
    .then((branch) => normalizeRef(branch))
    .catch(() => null);
  integrationBranchMemoByRootDir.set(rootDir, entry);
  return await entry.promise;
}

export async function proveDormantCheckoutEmptiness(input: {
  /**
   * Resolved lazily: a pass with no candidate never touches the store. Test fakes and narrower callers
   * therefore do not have to implement `getRootDir` for a classification that needs no git at all.
   */
  rootDir: string | (() => string);
  settings: IntegrationBranchSettings;
  candidates: readonly CheckoutEmptinessTaskShape[];
  prover?: CheckoutEmptinessProver;
  /**
   * Optional board handle forwarded to the shared prover so a refused lane leg is announced on the
   * card rather than only inside the engine log. Absent changes nothing about the verdicts.
   */
  store?: LaneLegRefusalStore;
  /**
   * Injectable clock for the per-repository base-ref memo, mirroring `CheckoutEmptinessProverOptions.now`,
   * so the TTL boundary is testable by advancing a counter instead of waiting out 10 s.
   */
  now?: () => number;
  /*
  FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
  The freshness class and force flag of this fan-out, forwarded to the prover. Forwarding is the
  enforcement point: without it the `destructive` class would be declared at the call site and
  silently dropped here, and the never-reads-cache guarantee would be a comment, not a behavior.
  */
  freshnessClass?: CheckoutEmptinessFreshnessClass;
  /** Bypass the cached verdict for this batch; the reclaim widening passes this with `destructive`. */
  force?: boolean;
}): Promise<ReadonlyMap<string, CheckoutEmptinessProofMap>> {
  if (input.candidates.length === 0) return new Map<string, CheckoutEmptinessProofMap>();
  const rootDir = typeof input.rootDir === "function" ? input.rootDir() : input.rootDir;
  const prover = input.prover ?? checkoutEmptinessProverFor(rootDir, { store: input.store });
  const integrationBranch = await resolvePassIntegrationBranch(rootDir, input.settings, input.now ?? Date.now);
  return await prover.proveTasks(input.candidates, {
    integrationBranch,
    freshnessClass: input.freshnessClass,
    force: input.force,
  });
}

/*
FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
The read path for the cadence counters. `GET /api/system-stats` answers "is the idle proof cost still
costing us?" from these cumulative numbers WITHOUT a re-profile: `provenCount` growth per idle window
is the cost, `reusedCount` is what the cache absorbed. Read-only by contract: it never constructs a
prover for an unseen rootDir (the same discipline as `invalidateEmptinessProofsForPath`) and never
touches git.
*/
export function readCheckoutEmptinessCadenceCounters(rootDir?: string): CheckoutEmptinessCadenceCounters {
  if (rootDir !== undefined) {
    const prover = proverByRootDir.get(rootDir);
    return prover ? prover.getCadenceCounters() : emptyCadenceCounters();
  }
  const aggregate = emptyCadenceCounters();
  const reasonTotals = new Map<string, number>();
  for (const prover of proverByRootDir.values()) {
    const counters = prover.getCadenceCounters();
    aggregate.reusedCount += counters.reusedCount;
    aggregate.provenCount += counters.provenCount;
    aggregate.invalidatedCount += counters.invalidatedCount;
    aggregate.maxBackoffStage = Math.max(aggregate.maxBackoffStage, counters.maxBackoffStage);
    for (const [reason, count] of Object.entries(counters.reprovenReasons)) {
      reasonTotals.set(reason, (reasonTotals.get(reason) ?? 0) + count);
    }
  }
  aggregate.reprovenReasons = Object.fromEntries(reasonTotals);
  return aggregate;
}

function emptyCadenceCounters(): CheckoutEmptinessCadenceCounters {
  return { reusedCount: 0, provenCount: 0, invalidatedCount: 0, reprovenReasons: {}, maxBackoffStage: 0 };
}

/*
FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
Pass-level aggregation shared by the two emitting lanes (scheduler.ts, self-healing.ts): the dominant
re-prove reason of one pass, from two counter snapshots. A pass with more than one distinct reason
reports `mixed` rather than guessing a winner; a pass that proved nothing reports `none`. The values
are ids/counts/fixed enums only - no path, branch name, or ref chain can reach this return.
*/
export function dominantEmptinessReprovenReason(
  before: CheckoutEmptinessCadenceCounters,
  after: CheckoutEmptinessCadenceCounters,
): CheckoutEmptinessReprovenReason | "mixed" | "none" {
  const present: string[] = [];
  let total = 0;
  for (const [reason, afterCount] of Object.entries(after.reprovenReasons)) {
    const delta = afterCount - (before.reprovenReasons[reason] ?? 0);
    if (delta <= 0) continue;
    total += delta;
    present.push(reason);
  }
  if (total === 0) return "none";
  if (present.length > 1) return "mixed";
  return present[0] as CheckoutEmptinessReprovenReason;
}

/** The fixed non-path target literal for the cadence row; both emitting lanes quote this one export. */
export const EMPTINESS_CADENCE_AUDIT_TARGET = "checkout-emptiness";

/*
FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
The due-window guard for the cadence rows, following `recordHoldReleasePassAudit`: bucket over the
SHARED core `WEDGE_RENOTIFY_COOLDOWN_MS` (never a copied literal), prune-before-check, so a sustained
candidate set stays bounded at one row per window per (source, class) key while a row still means "a
candidate-bearing pass ran here" (no candidates, no claim, no row). The map is bounded by
construction: keys are (source, class) pairs from a closed set and stale buckets are deleted on
every claim. This is pass-level state, not per-candidate state, so it carries no retention risk.
*/
const emptinessCadenceWindows = new Map<string, number>();

/** Claim this (source, class) window for `nowMs`; false when the window is already claimed. */
export function claimEmptinessCadenceWindow(key: string, nowMs: number): boolean {
  const bucket = Math.floor(nowMs / WEDGE_RENOTIFY_COOLDOWN_MS);
  for (const [seenKey, seenBucket] of emptinessCadenceWindows) {
    if (seenBucket !== bucket) emptinessCadenceWindows.delete(seenKey);
  }
  if (emptinessCadenceWindows.get(key) === bucket) return false;
  emptinessCadenceWindows.set(key, bucket);
  return true;
}

/*
FNXC:EmptinessCadence 2026-12-11-16:03 (RUFU-487):
Test-only reset for the pass-level windows. The sink-health matrix needs EVERY mode to reach the emit
path (a window claimed by mode 1 would silence modes 2-4 and make the matrix compare four silent
passes), so each case clears the windows the same way the prover registry is cleared. Production code
never calls this: the prune-on-claim inside `claimEmptinessCadenceWindow` is what keeps the map
bounded in a live process.
*/
export function resetEmptinessCadenceWindowsForTesting(): void {
  emptinessCadenceWindows.clear();
}
