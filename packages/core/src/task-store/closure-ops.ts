import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import type { TaskStore } from "../store.js";
import type { RunMutationContext, Task } from "../types.js";
import type { WorktreeContentClassification } from "../types/merge/worktree-content.js";
import type { AgentPermissionPolicyDisposition } from "../types/agents/agents.js";
import { createLogger } from "../process/logger.js";
import { resolveEffectiveAgentPermissionPolicy } from "../agents/agent-permission-policy.js";
import { ApprovalRequestStore } from "../agents/approval-request-store.js";
import { isHumanMergeApprovalEnabled } from "../merge/human-merge-approval.js";
import {
  evaluateOutsideWorkflowClosureProof,
  type ClosureLegObservation,
  type ClosureUnresolvedMember,
} from "../merge/closure-worktree-proof.js";
import {
  evaluateOutsideWorkflowDeliveryProof,
  type ClosureDeliveryObservation,
  type ClosureDeliveryVerdict,
} from "../merge/closure-delivery-proof.js";
import { emitBoundedRunAudit } from "../run-audit/emit-bounded-run-audit.js";
import { resolveWorkflowIrForTask } from "../workflows/workflow-ir-resolver.js";
import { resolveLifecycleColumns } from "../workflows/workflow-lifecycle-traits.js";
import {
  OUTSIDE_WORKFLOW_CLOSURE_KEY,
  describeOutsideWorkflowClosureRefusal,
  readOutsideWorkflowClosure,
  type OutsideWorkflowClosureActor,
  type OutsideWorkflowClosureAuthorization,
  type OutsideWorkflowClosureDeliveryProof,
  type OutsideWorkflowClosureDeliveryTier,
  type OutsideWorkflowClosureKind,
  type OutsideWorkflowClosureLegProof,
  type OutsideWorkflowClosureRecord,
  type OutsideWorkflowClosureRefusalCode,
} from "../workflows/closure-disposition.js";
import { classifyClosurePauseHold, isOperatorClosureDisposition, OPERATOR_CLOSE_REQUIRED } from "../tasks/task-external-block.js";
import { buildAutoPauseClearPatch } from "../tasks/manual-retry-reset.js";
import { readOperatorChatCarry } from "../tasks/operator-chat-carry.js";
/*
FNXC:OutsideWorkflowClosure 2026-12-15-04:33 (RUFU-1373):
The blocking-status vocabulary is imported, never restated: the closure clear keys on the SAME exported
set the merge door's blocking-status arm consumes (task-merge.ts). `moves.ts` already imports this module,
so no new layer cycle appears. Authoring a second status list here, or a matcher over `task.error`
prose, would be the drift this card exists to avoid.
*/
import { BLOCKING_TASK_STATUSES } from "../merge/task-merge.js";
import {
  isOperatorAuthenticatedCommentOrigin,
  resolveTaskCommentOrigin,
  type TaskCommentOrigin,
} from "../types/task/task-log.js";

const closureLog = createLogger("closure-ops");

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
Operator request (verbatim, 2026-11-24): "Mame ulohu ktora by umoznovala externe spracovanu kartu dat
do done z lubovolnej line? Teraz to bezne riesime cez soft delete ale tym padom nevidim v done ze to
bolo spravene."

This is the STORE SEAM for that disposition — the only writer of a closure record. The vocabulary
(`workflows/closure-disposition.ts`) and the leg classifier (`merge/closure-worktree-proof.ts`) landed
first precisely so this file stays thin glue: it measures, it authorizes, it writes once.

Three rules the ladder below encodes, in the order the plan fixed them:

1. DISCHARGE, NEVER FABRICATE. Nothing here writes `workflowStepResults`, a reviewer verdict, or
   `mergeDetails`. The record is a registered decision that a required gate's evidence will never exist
   here, and the two complete-bound doors discharge ONLY their `missing` arm over it.

2. AUTHORITY IS AN OPERATOR CARRY, PROVEN FROM DURABLE ROWS. A free-text reason is not authorization:
   the attempt must reference a comment ON THIS CARD authored by a human, or an approval request that a
   human redeemed FOR THIS CARD. Both are resolved from durable state inside the seam, so a forged
   reference at a surface cannot survive the store, and an agent without one is refused before any write.

3. NOTHING TO DELIVER, OR NOTHING. The card's own checkout is measured first. Real undelivered work
   (dirty tree, commits ahead of the integration branch) refuses, because `done` over undelivered work
   is worse than the soft-delete escape this disposition replaces. An unmeasurable leg also refuses:
   unknown is never absent (AGENTS.md → RUFU-476), and a read taken at a leg that is not its own
   repository describes the enclosing one (AGENTS.md → RUFU-425).
*/

/** One closure attempt, as stated by the surface that received it. */
export interface CloseTaskOutsideWorkflowInput {
  taskId: string;
  /** The operator's stated cause. Stored verbatim on the record and on the card's History line. */
  reason: string;
  /** Defaults to the only kind today; a second kind is a vocabulary change, not a new seam. */
  kind?: OutsideWorkflowClosureKind;
  /** Who is acting. Resolved by the surface from the session or the process marker, never from a body field. */
  actor: OutsideWorkflowClosureActor;
  /** The durable anchor for the operator request. At least one reference is mandatory. */
  authorization: OutsideWorkflowClosureAuthorization;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
  Optional content probe for tier (iii) of the delivery ladder. Available only when the actor NAMES
  the deliverable — a probe nobody named proves nothing. `trunkPath` must exist in the trunk tree,
  `trunkLiteral` must be found via `git grep -l -F`, `cardDocumentKey` must return content through
  `store.getTaskDocument`. Exit-code discipline: 0 = present, 1 = genuinely absent, anything else =
  unmeasurable.
  */
  deliveryProbe?: {
    trunkPath?: string;
    trunkLiteral?: string;
    cardDocumentKey?: string;
  };
  /**
   * Run the whole ladder and report the verdict without writing a row, a move, or a History line.
   *
   * FNXC:OutsideWorkflowClosure 2026-11-30-19:39 (RUFU-1278):
   * An operator closing a delivered batch needs the verdict BEFORE the attempt, because the attempt is
   * the only thing that ever produced one and a refused attempt writes nothing the board can read. So a
   * refused dry run returns the SAME refusal member a live run returns — a dry run that softened or
   * renamed the verdict would be a second opinion about the ladder, not a preview of it.
   */
  dryRun?: boolean;
  runContext?: RunMutationContext;
}

export type CloseTaskOutsideWorkflowResult =
  | {
      closed: true;
      task: Task;
      record: OutsideWorkflowClosureRecord;
      fromColumn: string;
      toColumn: string;
      /** True when the card already stood in its complete lane and only the record was written. */
      recordOnly: boolean;
    }
  | { closed: false; code: OutsideWorkflowClosureRefusalCode; sentence: string }
  /**
   * A dry run that reached the write site: everything the ladder checks is satisfied, and NOTHING was
   * written. `proof` is the same leg evidence a live closure would stamp onto its record, so the
   * operator sees why the seam believes the work is delivered.
   */
  | {
      closed: false;
      dryRun: true;
      wouldClose: true;
      fromColumn: string;
      toColumn: string;
      recordOnly: boolean;
      proof: readonly OutsideWorkflowClosureLegProof[];
      /*
      FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
      The dry run answers with the SAME tiered verdict a live run enforces (RUFU-1278's contract: a dry
      run that softened the verdict would be a second opinion about the ladder).
      */
      delivery: ClosureDeliveryVerdict;
    };

function refuse(code: OutsideWorkflowClosureRefusalCode, taskId: string): { closed: false; code: OutsideWorkflowClosureRefusalCode; sentence: string } {
  return { closed: false, code, sentence: describeOutsideWorkflowClosureRefusal(code, { taskId }) };
}

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
`git status --porcelain --untracked-files=all` never lists ignored paths, so an empty answer here means
exactly one thing: nothing a human would call work is uncommitted. Any listed entry is therefore
deliverable content, and the richer `regenerable-ignored` / `ignored-only` states the engine's
worktree backend distinguishes are unreachable by this probe — reported as `clean`, which is the same
verdict `NOTHING_DELIVERABLE` in `merge/zero-commit-landing-proof.ts` reaches for those states. A probe
that failed, timed out, or overflowed its buffer is `unverifiable`, which the leg classifier refuses:
the difference between "clean" and "could not look" is the whole point.
*/
function classifyPorcelainStatus(result: { exitCode: number | null; stdout: string; timedOut?: boolean; bufferExceeded?: boolean } | null): WorktreeContentClassification {
  if (!result || result.exitCode !== 0 || result.timedOut || result.bufferExceeded) {
    return { state: "unverifiable", probeDetail: "status-probe-failed" };
  }
  const entries = result.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  if (entries.length === 0) return { state: "clean" };
  const untrackedCount = entries.filter((line) => line.startsWith("??")).length;
  return { state: "deliverable", modifiedCount: entries.length - untrackedCount, untrackedCount };
}

/** A resolved integration base is a hex commit oid (abbreviated or full); a moving name is not a commit. */
const RESOLVED_COMMIT_SHA = /^[0-9a-f]{7,40}$/;

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
The integration base is what "ahead" is measured against, and it is resolved from what the CARD records,
never guessed. No candidate resolves → `null` → the leg classifier answers `git-unreadable` and the
closure refuses: a closure that invented a base could declare undelivered work delivered.

FNXC:OutsideWorkflowClosure 2026-12-03-19:11 (RUFU-1327 arm 2, measured on RUFU-413):
The LOCAL integration ref is now the FIRST candidate and a remote is only ever a fallback, because the
sentence this gate speaks ("ahead of its integration branch") asks a LOCAL question and the old order
answered it against a remote nobody publishes to. Measured on this host at 19:05Z: `origin/main` resolves
to `eb7eef49d5` dated 2026-10-26 - 1514 commits behind local `main` - because publishing here is an
explicit configuration (`merge.pushRemote`, AGENTS.md → RUFU-366 deleted the `"origin"` default precisely
because a silent origin was a lie) and the deploy path never pushes anywhere. The card's branch tip
`d740bea508` is contained in `fork/main` and `lan/main` and IS local `main`'s own ancestor, and
`git rev-list --count main..HEAD` measures 0, yet the leg measured 1514 ahead and refused the operator's
closure order. A frozen remote made the remedy the refusal names ("land it, then close it normally")
unreachable for every card whose tip is not in a seven-week-old upstream ref: the landing that happened
cannot be reported by a ref that was never offered the commit.

So the order is: the branch the merge lane actually advances (`refs/heads/<integration branch>` in THIS
repository, unambiguous rather than a possibly-ambiguous bare name), then the recorded creation bases, then
the same branch on a remote, then the remote's declared trunk. The recorded `baseCommitSha` moved BELOW the
local ref deliberately: it is where the checkout STARTED, and a branch that was fast-forwarded or rebased
onto a newer trunk is ahead of its own creation base while being fully contained in the integration branch -
which is the containment question this gate actually asks.

The resolving candidate is returned as `basis` and rides the stored proof, because "which ref did you
check" is the diagnostic question when a delivery claim is refused (AGENTS.md → RUFU-396's `baseBranch`
precedent: a ref NAME belongs in the record, its tip does not).
*/
async function resolveIntegrationBase(
  store: TaskStore,
  path: string,
  leg: { baseCommitSha?: string | null; baseBranch?: string | null },
  task: Task,
): Promise<{ sha: string; basis: string } | null> {
  /*
  FNXC:OutsideWorkflowClosure 2026-12-03-19:11 (RUFU-1327 arm 2):
  The resolved base must BE a commit, not a name that moves. `git rev-parse --verify HEAD^{commit}` succeeds
  and answers the tip of the very checkout being measured, so a card recording `baseCommitSha: "HEAD"` would
  measure "commits ahead of itself" forever and read 0 - a self-referring base makes the whole door vacuous.
  Real git answers every `--verify <x>^{commit}` with a full hex oid, so requiring hex costs nothing honest
  and refuses only the shapes that cannot state a delivery claim.
  */
  const branchNames = [...new Set([leg.baseBranch, task.baseBranch].filter((name): name is string => typeof name === "string" && name.length > 0))];
  const candidates: readonly string[] = [
    ...branchNames.map((name) => `refs/heads/${name}`),
    leg.baseCommitSha ?? null,
    task.baseCommitSha ?? null,
    ...branchNames.map((name) => `origin/${name}`),
    "origin/HEAD",
  ].filter((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0);

  for (const candidate of candidates) {
    // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the `^{commit}` suffix stays INSIDE the
    // single argv element; path and candidate are stored data, never shell-interpolated.
    const resolved = await store.runGitArgvCommand(["-C", path, "rev-parse", "--verify", `${candidate}^{commit}`], 5_000);
    const sha = resolved.stdout.trim();
    if (resolved.exitCode === 0 && !resolved.timedOut && !resolved.bufferExceeded && RESOLVED_COMMIT_SHA.test(sha)) return { sha, basis: candidate };
  }
  return null;
}

/*
FNXC:OutsideWorkflowClosure 2026-12-10-11:55 (RUFU-1405):
The bound on the patch-equivalence probe, shared with the bounded 200-commit scan the vanished-work
provenance uses: a branch carrying more commits than this above the integration base is not a squash
landing story, it is a body of work, and `leg-absent` must stand for it.
*/
const ABSENT_LEG_PROOF_COMMIT_BOUND = 200;

/*
FNXC:OutsideWorkflowClosure 2026-12-10-11:55 (RUFU-1405, measured refusal on RUFU-1405 itself):
Prove an ABSENT recorded worktree from the branch ref, in the repository this deployment lands into.

The leg's own directory is gone (or never existed on this host — the slave-executed shape), but the
task's branch ref lives in the SHARED repository database and is visible from the main checkout
(`store.rootDir`, which is also `runGitCommand`'s cwd). Two proofs, strongest first:
1. CONTAINMENT — `merge-base --is-ancestor <branchRef> <integrationBase>`: the branch tip is already
   carried by the integration ref. Exit 1 is a real "not contained" answer and falls through; every
   other exit (128 bad ref, timeout) is unknown and refuses.
2. BOUNDED PATCH-EQUIVALENCE — `git cherry <integrationBase> <branchRef>`: this project lands by
   SQUASH, so per-commit ancestry can never fall to zero for a landed branch (RUFU-1170's measured
   lesson); a squash landing reads `-` here where ancestry reads nothing. Every commit the branch
   carries above the base must carry a patch-equivalent on the base side, within
   ABSENT_LEG_PROOF_COMMIT_BOUND commits.

The base resolves through the SAME `resolveIntegrationBase` the present-leg path uses — local
integration ref first (RUFU-1327 arm 2: a frozen remote made a landed branch read as undelivered),
recorded creation bases below it, remotes only as fallback. Fail-open to `null` everywhere: `null`
keeps the `leg-absent` refusal standing, because a probe that cannot answer may not manufacture a
delivery claim (RUFU-476). The resolving ref rides back as `basis` and reaches the durable record, so
"which ref proved it" survives the closure (RUFU-396's precedent: a ref NAME, never its tip).
*/
async function proveAbsentLegFromBranchRef(
  store: TaskStore,
  task: Task,
  leg: { baseCommitSha?: string | null; baseBranch?: string | null },
): Promise<{ proof: "contained" | "patch-equivalent"; basis: string } | null> {
  const branch = typeof task.branch === "string" ? task.branch : "";
  if (!branch) return null;
  const branchRef = `refs/heads/${branch}`;
  const root = store.rootDir;
  const integrationBase = await resolveIntegrationBase(store, root, leg, task);
  if (!integrationBase) return null;

  // 1. Containment in the integration ref.
  const contained = await store.runGitArgvCommand(["-C", root, "merge-base", "--is-ancestor", branchRef, integrationBase.sha], 5_000);
  if (contained.exitCode === 0 && !contained.timedOut && !contained.bufferExceeded) {
    return { proof: "contained", basis: integrationBase.basis };
  }
  if (contained.exitCode !== 1 || contained.timedOut || contained.bufferExceeded) return null;

  // 2. Bounded patch-equivalence (the squash-landing proof).
  const count = await store.runGitArgvCommand(["-C", root, "rev-list", "--count", `${integrationBase.sha}..${branchRef}`], 5_000);
  const countText = count.stdout.trim();
  if (count.exitCode !== 0 || count.timedOut || count.bufferExceeded || !/^\d+$/.test(countText)) return null;
  const ahead = Number.parseInt(countText, 10);
  // After a failed containment, a zero-distance count is a git anomaly, never a delivery proof.
  if (ahead < 1 || ahead > ABSENT_LEG_PROOF_COMMIT_BOUND) return null;
  const cherry = await store.runGitArgvCommand(["-C", root, "cherry", integrationBase.sha, branchRef], 5_000);
  if (cherry.exitCode !== 0 || cherry.timedOut || cherry.bufferExceeded) return null;
  const lines = cherry.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  return lines.every((line) => line.startsWith("-"))
    ? { proof: "patch-equivalent", basis: integrationBase.basis }
    : null;
}

/** Measure one recorded checkout leg, in the ordering existence → ownership → HEAD → dirt. */
async function observeLeg(
  store: TaskStore,
  task: Task,
  leg: { surface: ClosureLegObservation["surface"]; repo?: string; path: string | null; baseCommitSha?: string | null; baseBranch?: string | null },
): Promise<ClosureLegObservation> {
  const base = { surface: leg.surface, ...(leg.repo ? { repo: leg.repo } : {}), path: leg.path };
  if (!leg.path) return base;
  if (!existsSync(leg.path)) {
    /*
    FNXC:OutsideWorkflowClosure 2026-12-10-11:55 (RUFU-1405, measured refusal):
    An absent recorded directory used to end the measurement here with `directoryPresent: false`, which
    the classifier refuses as `leg-absent` — so every card executed on a slave node (its worktree path
    never existed on THIS host) was born uncloseable, and the operator's closure order met a wall no
    probe could answer. The branch ref the shared repository still carries CAN prove the delivery:
    containment in, or bounded patch-equivalence against, the integration ref — measured from the main
    checkout, where the refs live. Restricted to the card's OWN worktree leg: a workspace member's
    absent path is a per-repo fact this task-branch probe could not honestly answer for, so members
    keep refusing `leg-absent`. Every unprovable shape fails open to the old refusal.
    */
    const branchRefProof = leg.surface === "worktree"
      ? await proveAbsentLegFromBranchRef(store, task, leg)
      : null;
    return {
      ...base,
      directoryPresent: false,
      ...(branchRefProof ? { branchRefProof: branchRefProof.proof, basis: branchRefProof.basis } : {}),
    };
  }

  // Ownership first, always. A path that is not its own toplevel makes every later read a fact about
  // some OTHER repository, which is the false-green this ordering exists to make impossible.
  const toplevel = await store.runGitArgvCommand(["-C", leg.path, "rev-parse", "--show-toplevel"], 5_000);
  const reported = toplevel.stdout.trim();
  if (toplevel.exitCode !== 0 || toplevel.timedOut || toplevel.bufferExceeded || reported.length === 0) {
    return { ...base, directoryPresent: true, ownership: "unknown" };
  }
  const canonicalize = (candidate: string): string => {
    try {
      return realpathSync(candidate);
    } catch {
      return resolvePath(candidate);
    }
  };
  const ownership = canonicalize(reported) === canonicalize(leg.path) ? "own" : "foreign";
  if (ownership === "foreign") return { ...base, directoryPresent: true, ownership };

  const integrationBase = await resolveIntegrationBase(store, leg.path, leg, task);
  if (!integrationBase) return { ...base, directoryPresent: true, ownership: "own", commitsAhead: null, content: null };
  const ahead = await store.runGitArgvCommand(["-C", leg.path, "rev-list", "--count", `${integrationBase.sha}..HEAD`], 5_000);
  const aheadText = ahead.stdout.trim();
  if (ahead.exitCode !== 0 || ahead.timedOut || ahead.bufferExceeded || !/^\d+$/.test(aheadText)) {
    return { ...base, directoryPresent: true, ownership: "own", commitsAhead: null, content: null, basis: integrationBase.basis };
  }
  const status = await store.runGitArgvCommand(["-C", leg.path, "status", "--porcelain", "--untracked-files=all"], 5_000);
  return {
    ...base,
    directoryPresent: true,
    ownership: "own",
    commitsAhead: Number.parseInt(aheadText, 10),
    tipOnLocalTrunk: await probeTipOnLocalTrunk(store, leg.path, task),
    content: classifyPorcelainStatus(status),
    basis: integrationBase.basis,
  };
}

/*
FNXC:OutsideWorkflowClosure 2026-12-07-08:40 (RUFU-1336, measured refusal, class named in RUFU-413 arm 2):
Prove that the leg's `HEAD` is already carried by THIS deployment's integration ref, and name only the ref.

The distance count the leg already ran (`rev-list --count <base>..HEAD`) answers "how far above the base the
card recorded", which for any card that committed is nonzero — including when every one of those commits sits
on `main`. Containment answers the question the refusal sentence actually asks. Three reads, and only when
the count is nonzero, so a card with nothing above its base costs no extra subprocess:
1. the shared git directory, so the trunk is read from the main checkout rather than from this leg's own
   detached position (`--git-common-dir` may answer relative — resolved against the leg path, never trusted
   as an address blindly);
2. that directory's `symbolic-ref HEAD` — the branch the primary checkout actually sits on, which is what the
   local deploy path lands into (this host does not publish: RUFU-366 removed the `"origin"` push default
   precisely because a silent origin was a lie, and `origin/main` here is 1621 commits stale);
3. `merge-base --is-ancestor HEAD <ref>` inside the leg.

Fail-open to `null` everywhere, because `null` keeps the refusal standing: a probe that cannot answer may not
manufacture a delivery claim. Exit 1 from `--is-ancestor` is a real answer (not contained) and also `null`.
The trunk ref is refused when it names the card's own branch: containment of a branch inside itself is
vacuously true, and that is the false green this seam has twice been written against.
*/
async function probeTipOnLocalTrunk(store: TaskStore, path: string, task: Task): Promise<string | null> {
  const ownBranchRef = typeof task.branch === "string" && task.branch.length > 0 ? `refs/heads/${task.branch}` : null;
  const commonDir = await store.runGitArgvCommand(["-C", path, "rev-parse", "--git-common-dir"], 5_000);
  const rawCommon = commonDir.stdout.trim();
  if (commonDir.exitCode !== 0 || commonDir.timedOut || commonDir.bufferExceeded || !rawCommon) return null;
  const common = isAbsolute(rawCommon) ? rawCommon : resolvePath(join(path, rawCommon));
  // `--git-dir=<common>` stays ONE argv element, exactly as the shell form passed it.
  const trunk = await store.runGitArgvCommand([`--git-dir=${common}`, "symbolic-ref", "HEAD"], 5_000);
  const trunkRef = trunk.stdout.trim();
  if (trunk.exitCode !== 0 || trunk.timedOut || trunk.bufferExceeded || !/^refs\/heads\/\S+$/.test(trunkRef)) return null;
  if (ownBranchRef && trunkRef === ownBranchRef) return null;
  const contained = await store.runGitArgvCommand(["-C", path, "merge-base", "--is-ancestor", "HEAD", trunkRef], 5_000);
  if (contained.exitCode !== 0 || contained.timedOut || contained.bufferExceeded) return null;
  return trunkRef;
}

/**
 * Measure everything the card records as its own checkout.
 *
 * A card with no recorded path yields NO legs — the classifier's `empty` verdict for a missing path is
 * reached by the caller omitting the leg, so a closure over a card that never had a checkout is a
 * closure over a card that demonstrably owes nothing from one.
 */
async function measureCardCheckouts(store: TaskStore, task: Task): Promise<{ legs: ClosureLegObservation[]; unresolvedMembers: ClosureUnresolvedMember[] }> {
  const legs: ClosureLegObservation[] = [];
  const unresolvedMembers: ClosureUnresolvedMember[] = [];
  if (task.worktree) {
    legs.push(await observeLeg(store, task, { surface: "worktree", path: task.worktree, baseCommitSha: task.baseCommitSha, baseBranch: task.baseBranch }));
  }
  for (const [repo, entry] of Object.entries(task.workspaceWorktrees ?? {})) {
    if (!entry) {
      unresolvedMembers.push({ repo });
      continue;
    }
    legs.push(await observeLeg(store, task, {
      surface: "workspace-member",
      repo,
      path: entry.worktreePath ?? null,
      baseCommitSha: entry.baseCommitSha,
      baseBranch: entry.baseBranch,
    }));
  }
  return { legs, unresolvedMembers };
}

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
The authorization reference is resolved from DURABLE ROWS, which is what makes it a carry rather than a
claim, and it is bound to this card by construction: the comment is read out of this card's own
`comments`, and an approval request must name this task and carry a human decision.

FNXC:CommentOrigin 2026-12-20-17:37 (RUFU-1269):
The comment arm accepts only a durable `origin` written by the writing surface's own identity evidence
(`operator-terminal` or `board-http`). `author` and `source` are display/transport metadata that any
shell can write — `fn task comment --author user` stores exactly the literal the old check accepted — so
neither is consulted here. A row with no origin (every row written before this change) is unproven, not
false, and refuses; one fresh operator comment re-authorizes the card.
*/
type ClosureAuthorizationOrigin = TaskCommentOrigin | "approval-request" | "operator-chat-message";

type AuthorizationReferenceResolution =
  | { resolved: true; via: "comment"; authorizationOrigin: TaskCommentOrigin }
  | { resolved: true; via: "approval-request"; authorizationOrigin: "approval-request" }
  | { resolved: true; via: "operator-chat-message"; authorizationOrigin: "operator-chat-message" }
  | {
      resolved: false;
      code: "authorization-reference-missing" | "authorization-origin-unauthenticated";
      authorizationVia?: "comment";
      authorizationOrigin?: TaskCommentOrigin;
    };

/**
 * Resolves which carried reference actually PROVES the operator's decision on this card.
 *
 * FNXC:OutsideWorkflowClosure 2026-12-02-01:24:
 * The arm order is a proof-strength order and the ladder falls through on a carrier that does NOT resolve —
 * never on a carrier that was merely PRESENT. That distinction is a measured production refusal: a closure
 * call on STAS-526 carried BOTH `operatorCommentId 1796170567949-6ziqml` AND `approvalRequestId apr-ce3ccee1`,
 * the comment arm ran first, resolved as a human comment, and the approved request was NEVER READ. The result
 * was `principal-not-authorized` under `require-approval` — the operator's own click sitting unread in the
 * same arguments, which is the literal shape of "naco je tam ten moj approve".
 *
 * Strength, strongest first:
 * 1. `approval-request` — the human's decision on THIS card, read from the approvals table by id.
 * 2. `operator-chat-message` — the human's own sentence naming this card with a closure verb (five arms).
 * 3. `comment` — a durable operator-class origin on this card's comment row, written by the surface
 *    that authenticated the writer. The display `author` never proves anything here.
 *
 * FNXC:CommentOrigin 2026-12-20-17:40 (RUFU-1269):
 * The comment arm admits only provenance the WRITING surface authenticated: `operator-terminal`
 * (an unmarked CLI terminal) and `board-http` (the dashboard's shared-bearer routes). A legacy
 * comment row has no origin at all, and an agent-shell or agent-session note is an agent's own
 * words — both refuse with `authorization-origin-unauthenticated` instead of authorizing a
 * closure. The origin is a transport fact stamped at the store seam, never a request value, so a
 * caller-minted `--author`, `--via`, or body property cannot launder an agent note into an
 * operator one. Residual risk: `board-http` proves a holder of the shared bearer token, not a
 * human (the dashboard has no login) — the origin rides the record, the audit row, and the
 * History line visibly rather than being trusted.
 *
 * Weakest-last is not cosmetic: a call carrying a comment and nothing stronger still resolves as `comment`
 * and still needs the explicit policy `allow`, so the ordering can only ever ADD a carry, never launder one.
 */
async function resolveAuthorizationReference(
  store: TaskStore,
  task: Task,
  authorization: OutsideWorkflowClosureAuthorization,
  actor: OutsideWorkflowClosureActor,
): Promise<AuthorizationReferenceResolution> {
  if (authorization.approvalRequestId) {
    if (store.asyncLayer) {
      try {
        const request = await new ApprovalRequestStore(null, { asyncLayer: store.asyncLayer }).get(authorization.approvalRequestId);
        // `approved` is the human's decision; `completed` is that same decision already redeemed by the
        // action. A pending or denied request is not an operator carry.
        const redeemedByHuman = request !== null && request.taskId === task.id && (request.status === "approved" || request.status === "completed");
        if (redeemedByHuman) return { resolved: true, via: "approval-request", authorizationOrigin: "approval-request" };
      } catch (error) {
        closureLog.warn(`closeTaskOutsideWorkflow: approval-request reference unreadable for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  /*
  FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
  The operator's chat instruction is read from `project.chat_messages` and classified by the pure predicate,
  which is where the five arms live (human role, no machine marker, session bound to THIS agent, names THIS
  card, closure verb, age window). A missing/blank acting agent id cannot carry: the session-binding arm has
  nothing to compare against, and a carrier that cannot prove whom the human addressed is a claim again.
  */
  if (authorization.operatorChatMessageId) {
    const messageId = authorization.operatorChatMessageId.trim();
    if (messageId) {
      /*
      A human principal needs no session-agent match (nothing quotes another agent's conversation); an agent
      without a proven id gets `undefined`, which the classifier refuses as `closing-agent-unproven` rather
      than falling through to a carry nobody is bound to.
      */
      let carryAgentId: string | null;
      if (actor.actorKind === "agent") {
        // An agent with no proven id can never satisfy the session-binding arm, so the arm is SKIPPED
        // rather than asked — the read is not wasted and the weaker carriers still get their turn.
        carryAgentId = actor.agentId ?? null;
      } else {
        carryAgentId = null;
      }
      if (actor.actorKind !== "agent" || carryAgentId) {
        try {
          const carry = await readOperatorChatCarry(store.asyncLayer, { messageId, taskId: task.id, closingAgentId: carryAgentId });
          if (carry.resolved) return { resolved: true, via: "operator-chat-message", authorizationOrigin: "operator-chat-message" };
          closureLog.warn(`closeTaskOutsideWorkflow: chat-message carry refused for ${task.id} (${carry.code})`);
        } catch (error) {
          closureLog.warn(`closeTaskOutsideWorkflow: chat-message carry unreadable for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
  if (authorization.operatorCommentId) {
    const comment = (task.comments ?? []).find((entry) => entry.id === authorization.operatorCommentId);
    if (comment) {
      /*
      FNXC:CommentOrigin 2026-12-20-17:11 (RUFU-1269):
      The author and source fields are display/transport metadata, not proof of a human request. Only
      the durable origin written by a trusted surface authorizes this arm. Missing origins stay
      unauthenticated rather than falling back to the old author-based acceptance.
      */
      const origin = resolveTaskCommentOrigin(comment.origin);
      if (!isOperatorAuthenticatedCommentOrigin(origin)) {
        return { resolved: false, code: "authorization-origin-unauthenticated", authorizationVia: "comment", authorizationOrigin: origin };
      }
      return { resolved: true, via: "comment", authorizationOrigin: origin };
    }
  }
  return { resolved: false, code: "authorization-reference-missing" };
}

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
An agent is authorized when its OWN resolved policy carries an explicit allow on the `outside_workflow_closure`
category, or when its `require-approval` disposition is discharged by a durable human decision on this card.
Every uniform preset keeps that category at `require-approval`, so no preset hands an agent the door by
default, and an unreadable agent row resolves to no disposition at all — fail closed. The surface-level
permission gate is defence-in-depth; this is the authority.

FNXC:OutsideWorkflowClosure 2026-12-02-00:26:
What discharges `require-approval` is decided at the arm below, not here: this function only REPORTS the
disposition and stays free of reference vocabulary, so the read path and the decision path cannot drift.
*/
async function resolveAgentDisposition(store: TaskStore, actor: OutsideWorkflowClosureActor): Promise<AgentPermissionPolicyDisposition | null> {
  if (actor.actorKind !== "agent" || !actor.agentId) return null;
  try {
    const agent = await store.getIntakeOwnerAgentStore().getAgent(actor.agentId);
    if (!agent) return null;
    const settings = await store.getSettings();
    return resolveEffectiveAgentPermissionPolicy(agent.permissionPolicy, settings.defaultAgentPermissionPolicy).rules.outside_workflow_closure;
  } catch (error) {
    closureLog.warn(`closeTaskOutsideWorkflow: agent policy unreadable for ${actor.agentId}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/*
FNXC:OutsideWorkflowClosure 2026-12-19-23:10 (RUFU-1279):
Observe everything the pure delivery ladder needs, through the seam's ONE git transport —
`store.runGitArgvCommand` with argv arrays, each argument one inert element (FNXC:GitArgvBoundary,
RUFU-1077). A card-supplied branch name, probe path, or probe literal never reaches a shell.

All reads run at `store.rootDir`: branch refs and the trunk ref live in the SHARED repository database,
visible from the main checkout exactly like the RUFU-1405 absent-leg proof. No leg path is needed — a
recorded leg path that is gone would refuse the read instead of answering it, and the refs do not live
in the leg's working tree at all.

The trunk resolves through the EXISTING `resolveIntegrationBase` authority — one ordering, never a
second copy of the merge-queue ladder. It returning null means `trunk-unreadable`: the ladder refuses
rather than guessing a ref.

Exit-code discipline is load-bearing everywhere: 0/1 are real git answers (present/absent, contained/
not), anything else (timeout, bad rev, spawn failure) is UNMEASURABLE and is passed as `null` — the
pure classifier refuses on unmeasurable rather than reading it as a negative answer (RUFU-476).
*/
async function observeDeliveryProof(
  store: TaskStore,
  task: Task,
  input: CloseTaskOutsideWorkflowInput,
): Promise<ClosureDeliveryObservation> {
  const root = store.rootDir;
  const git = (args: readonly string[]) => store.runGitArgvCommand(["-C", root, ...args], 5_000);
  const answered = (result: { exitCode: number | null; timedOut: boolean; bufferExceeded: boolean }, codes: readonly number[]) =>
    !result.timedOut && !result.bufferExceeded && result.exitCode !== null && codes.includes(result.exitCode);

  // The trunk, through the one existing base authority.
  const trunk = await resolveIntegrationBase(
    store,
    root,
    { baseCommitSha: task.baseCommitSha ?? null, baseBranch: task.baseBranch ?? null },
    task,
  );

  // The card's recorded branch, present in the observation ONLY when the ref resolves to a commit —
  // an unresolvable ref reads as `branch-ref-unresolvable`, same as no branch recorded.
  const branchName = typeof task.branch === "string" && task.branch.length > 0 ? task.branch : null;
  let branchTipSha: string | null = null;
  if (branchName) {
    const resolved = await git(["rev-parse", "--verify", `refs/heads/${branchName}^{commit}`]);
    const sha = resolved.stdout.trim();
    if (answered(resolved, [0]) && RESOLVED_COMMIT_SHA.test(sha)) branchTipSha = sha;
  }

  // The branch's own reflog `commit` selector count — null when the reflog cannot answer.
  let reflogCommitCount: number | null = null;
  if (branchName) {
    const reflog = await git(["reflog", "show", "--format=%gs", `refs/heads/${branchName}`]);
    if (answered(reflog, [0])) {
      reflogCommitCount = reflog.stdout.split("\n").filter((line) => line.startsWith("commit")).length;
    }
  }

  /*
  The ahead count is measured against the RECORDED creation base — the revision the branch was cut
  from — never against the current trunk tip, against which a contained branch reads 0. A base that
  is not a hex commit is unresolvable, so the count stays unmeasurable (the leg gate never passes a
  raw base to git either: it measures against the hex-validated `resolveIntegrationBase` answer).
  */
  const creationBaseSha =
    typeof task.baseCommitSha === "string" && RESOLVED_COMMIT_SHA.test(task.baseCommitSha) ? task.baseCommitSha : null;
  let aheadCount: number | null = null;
  if (branchTipSha && creationBaseSha && branchName) {
    const ahead = await git(["rev-list", "--count", `${creationBaseSha}..refs/heads/${branchName}`]);
    const text = ahead.stdout.trim();
    if (answered(ahead, [0]) && /^\d+$/.test(text)) aheadCount = Number.parseInt(text, 10);
  }

  // Containment of the branch tip in the resolved trunk: 0 = contained, 1 = not, else unmeasurable.
  let containedInTrunk: boolean | null = null;
  if (branchTipSha && trunk && branchName) {
    const contained = await git(["merge-base", "--is-ancestor", `refs/heads/${branchName}`, trunk.sha]);
    if (answered(contained, [0, 1])) containedInTrunk = contained.exitCode === 0;
  }

  /*
  One `for-each-ref` read feeds the shared-tip guard for BOTH proof commits (the branch tip in tier
  (i), the attributed trunk commit in tier (ii)) — a single list cannot serve both shas, so the
  observation carries the sha → branch-names map. A failed read leaves the map absent: sharing is
  then unmeasurable and the guard passes as "no sharing observed", like a reflog that cannot answer.
  */
  let branchTipsBySha: Record<string, readonly string[]> | undefined;
  const refs = await git(["for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads"]);
  if (answered(refs, [0])) {
    const map: Record<string, string[]> = {};
    for (const line of refs.stdout.split("\n")) {
      const match = /^([0-9a-f]{40}) (\S+)$/.exec(line.trim());
      if (match) (map[match[1]] ??= []).push(match[2]);
    }
    branchTipsBySha = map;
  }

  /*
  The bounded trunk scan window — 500 commits. It is an honest coverage ceiling, not a completeness
  claim: an attribution older than the window reports `unproven`, never `absent`, and the re-adjudication
  report states the window next to its numbers.
  */
  let trunkCommits: { sha: string; subject: string; body: string }[] | undefined;
  if (trunk) {
    const log = await git(["log", "-n", "500", "--format=%H%x1f%s%x1f%b%x1e", trunk.sha]);
    if (answered(log, [0])) {
      trunkCommits = log.stdout
        .split("\x1e")
        .map((record) => record.trim())
        .filter((record) => record.length > 0)
        .map((record) => {
          const [sha, subject, ...bodyParts] = record.split("\x1f");
          return { sha: (sha ?? "").trim(), subject: (subject ?? "").trim(), body: bodyParts.join("\x1f").trim() };
        })
        .filter((commit) => commit.sha.length > 0);
    }
  }

  let trailerNames: readonly string[] | undefined;
  try {
    trailerNames = (await store.getSettings()).taskAttributionTrailerNames;
  } catch (error) {
    closureLog.warn(`closeTaskOutsideWorkflow: settings unreadable for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
  }

  /*
  Tier (iii) probe — available only when the actor NAMES the deliverable. Each named probe keeps the
  exit-code discipline: 0 = present, 1 = genuinely absent, anything else = unmeasurable (null). A
  `deliveryProbe` that names nothing is treated as not requested at all.
  */
  const probeInput = input.deliveryProbe;
  const namedPath = probeInput?.trunkPath?.trim() || undefined;
  const namedLiteral = probeInput?.trunkLiteral && probeInput.trunkLiteral.length > 0 ? probeInput.trunkLiteral : undefined;
  const namedKey = probeInput?.cardDocumentKey?.trim() || undefined;
  let probe: ClosureDeliveryObservation["probe"] = null;
  if (namedPath || namedLiteral || namedKey) {
    probe = {
      trunkPath: namedPath,
      trunkPathExists: null,
      trunkLiteral: namedLiteral,
      trunkLiteralFound: null,
      cardDocumentKey: namedKey,
      cardDocumentContent: null,
    };
    if (namedPath && trunk) {
      const cat = await git(["cat-file", "-e", `${trunk.sha}:${namedPath}`]);
      if (answered(cat, [0, 1])) probe.trunkPathExists = cat.exitCode === 0;
    }
    if (namedLiteral && trunk) {
      // `-e` keeps a literal that starts with `-` from being parsed as a git option.
      const grep = await git(["grep", "-l", "-F", "-e", namedLiteral, trunk.sha]);
      if (answered(grep, [0, 1])) probe.trunkLiteralFound = grep.exitCode === 0;
    }
    if (namedKey) {
      try {
        const doc = await store.getTaskDocument(task.id, namedKey);
        probe.cardDocumentContent = doc && doc.content.length > 0 ? doc.content : "";
      } catch (error) {
        closureLog.warn(`closeTaskOutsideWorkflow: card document probe unreadable for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
        probe.cardDocumentContent = null;
      }
    }
  }

  return {
    branch: branchTipSha ? branchName : null,
    branchTipSha,
    creationBaseSha,
    aheadCount,
    containedInTrunk,
    reflogCommitCount,
    branchTipsBySha,
    trunkSha: trunk?.sha ?? null,
    trunkBasis: trunk?.basis ?? null,
    trunkCommits,
    trailerNames,
    probe,
  };
}

/*
FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
Exported so the CLI verb prints the delivery proof in the SAME wording the card's History line carries
(`(delivery proof: <tier> <evidence>)`) — one wording per surface, never a second rendering that could
drift from the durable record.
*/
export function describeDeliveryEvidence(evidence: OutsideWorkflowClosureDeliveryProof["evidence"]): string {
  const parts: string[] = [];
  if (evidence.sha) parts.push(evidence.sha);
  if (evidence.branch) parts.push(`branch ${evidence.branch}`);
  if (evidence.basis) parts.push(`on ${evidence.basis}`);
  if (evidence.path) parts.push(`path ${evidence.path}`);
  if (evidence.literal) parts.push(`literal ${JSON.stringify(evidence.literal)}`);
  if (evidence.documentKey) parts.push(`doc ${evidence.documentKey}`);
  return parts.join(" ");
}

/**
 * The durable `delivery` member of the closure record. The pure verdict already echoes the named
 * probe values; the fallback re-reads the input so a proved content-probe can never stamp an empty
 * evidence object (which the record validator would reject and silently fail to discharge).
 */
function deliveryRecordProof(
  verdict: Extract<ClosureDeliveryVerdict, { proved: true }>,
  probeInput: CloseTaskOutsideWorkflowInput["deliveryProbe"],
): OutsideWorkflowClosureDeliveryProof {
  let evidence = verdict.evidence;
  if (verdict.tier === "content-probe" && !describeDeliveryEvidence(evidence)) {
    evidence = {
      ...(probeInput?.trunkPath ? { path: probeInput.trunkPath } : {}),
      ...(probeInput?.trunkLiteral ? { literal: probeInput.trunkLiteral } : {}),
      ...(probeInput?.cardDocumentKey ? { documentKey: probeInput.cardDocumentKey } : {}),
    };
  }
  return { tier: verdict.tier, evidence };
}

/**
 * Close a card as delivered outside the Fusion workflow, into the complete lane its OWN workflow declares.
 *
 * Refusals return `{ closed: false, code, sentence }` carrying the deterministic sentence from
 * `describeOutsideWorkflowClosureRefusal`, so every surface prints one wording and writes one audit row.
 */
export async function closeTaskOutsideWorkflowImpl(
  store: TaskStore,
  input: CloseTaskOutsideWorkflowInput,
): Promise<CloseTaskOutsideWorkflowResult> {
  const task = await store.getTask(input.taskId);
  if (!task) throw new Error(`Task not found: ${input.taskId}`);

  const emitClosureAudit = (args: { mutationType: "task:closed-outside-workflow" | "task:closed-outside-workflow-refused"; refusalCode?: OutsideWorkflowClosureRefusalCode; fromColumn?: string; toColumn?: string; proof?: readonly OutsideWorkflowClosureLegProof[]; proofTier?: OutsideWorkflowClosureDeliveryTier | "none"; proofSharedTip?: boolean; authorizationVia?: "comment" | "approval-request" | "operator-chat-message"; authorizationOrigin?: ClosureAuthorizationOrigin }) => {
    const verdictCounts: Record<string, number> = {};
    for (const leg of args.proof ?? []) {
      verdictCounts[leg.verdict] = (verdictCounts[leg.verdict] ?? 0) + 1;
    }
    void emitBoundedRunAudit(store, {
      taskId: input.taskId,
      agentId: input.actor.actorKind === "agent" ? input.actor.agentId ?? "agent" : "operator",
      runId: input.runContext?.runId ?? `outside-workflow-closure:${input.taskId}`,
      domain: "database",
      mutationType: args.mutationType,
      target: input.taskId,
      metadata: {
        actorKind: input.actor.actorKind,
        kind: input.kind ?? "delivered-outside-workflow",
        ...(args.refusalCode ? { refusalCode: args.refusalCode } : {}),
        ...(args.fromColumn ? { fromColumn: args.fromColumn } : {}),
        ...(args.toColumn ? { toColumn: args.toColumn } : {}),
        legVerdictCounts: verdictCounts,
        // RUFU-1279: which delivery tier proved the closure ("none" on the tautology refusal).
        // Ids/fixed enums only — never the sha, path, or literal themselves (they live on the record).
        ...(args.proofTier ? { proofTier: args.proofTier } : {}),
        ...(args.proofSharedTip !== undefined ? { proofSharedTip: args.proofSharedTip } : {}),
        ...(args.authorizationVia ? { authorizationVia: args.authorizationVia } : {}),
        ...(args.authorizationOrigin ? { authorizationOrigin: args.authorizationOrigin } : {}),
      },
    });
  };

  // 1. Written once. A second crossing would rewrite who authorized the first one.
  if (readOutsideWorkflowClosure(task)) {
    const refusal = refuse("already-closed-outside-workflow", input.taskId);
    emitClosureAudit({ mutationType: "task:closed-outside-workflow-refused", refusalCode: refusal.code, fromColumn: task.column });
    return refusal;
  }

  // 2. An operator's hold is never lifted here — but a pause mirror is not an operator hold.
  /*
  FNXC:OutsideWorkflowClosure 2026-11-30-17:54 (RUFU-1273):
  This arm used to read `task.paused === true` and answer `operator-held` for whatever set the mirror.
  Twelve cards whose own `merge_details.commitSha` is an ancestor of `main` were in that population with
  an engine-authored FN-209 freeze (`origin:"host-environment"`, `code:"WORK_ITEM_CLAIM_PROOF_UNAVAILABLE"`),
  so the one verb that could retire delivered work refused them as if a human had frozen them — and the
  only sanctioned unfreeze (`POST /api/tasks/:id/external-block-resume`) publishes a runnable continuation
  at `externalBlock.resume.nodeId`, i.e. it re-drives review/merge for a branch already in `main`.
  Attribution now comes from the fence field via `classifyClosurePauseHold`; `userPaused`, the
  `operator-closure` park (RUFU-648), a pending human-merge decision, and an unattributed mirror all keep
  refusing. Nothing here clears a fence: the closure writes the record and the lane crossing, and the
  `externalBlock` row survives as the evidence that the card was ever frozen.
  */
  const humanMergeLocked = isHumanMergeApprovalEnabled(task) && task.humanMergeApproval?.decision === undefined;
  const pauseHold = classifyClosurePauseHold(task);
  const engineAuthoredFreeze = pauseHold === "engine";
  /*
  FNXC:OutsideWorkflowClosure 2026-12-03-14:53 (RUFU-1308):
  The fence test above is right for every freeze that WRITES a fence and wrong for every engine park that
  writes none. The triage stuck-kill park (`pausedReason: "stuck-loop-exhausted-manual-intervention-required"`,
  `pausedByAgentId: "triage"`, no `externalBlock` at all) classifies as `unattributed`, so the one verb built
  to retire delivered work refused it as `operator-held` — while the park's own remedy sentence names Retry,
  which is an engine-park lift, not a human decision. Measured twice in two days: three cards on 2026-12-02
  (RUFU-572/1270/1273, recorded in their `closure-blocked` documents) and RUFU-1314 today, whose fix commit
  `e92c8ca611` is an ancestor of `main` and which closed only after an operator-authorized unpause removed
  the mirror by hand.

  Attribution and release are decided by ONE authority so the two can never disagree: `buildAutoPauseClearPatch`
  is already the single exported statement of which `pausedReason` values are engine-authored exhaustion parks,
  and it refuses `userPaused` and the RUFU-648 operator-closure disposition itself. A non-empty patch therefore
  means exactly "a sanctioned unfreeze may lift this pause", and the SAME patch is spread into the closure's
  write below, so admission and clearing cannot drift into two opinion layers. No second reason list is
  authored here (AGENTS.md → a matcher consumes the SAME exported literal the producer writes), and a pause
  with an unrecognized reason — or no reason — still classifies `unattributed` and still refuses byte-identically.
  */
  const engineParkClear = buildAutoPauseClearPatch(task);
  const engineAuthoredPark = Object.keys(engineParkClear).length > 0;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-03-18:30 (RUFU-1327):
  `OPERATOR_CLOSURE_CLEAR_ACTION` (task-external-block.ts) tells the operator that "Blocked-panel Retry (or
  closing the card)" clears an RUFU-648 park, and step 2 then refused closing the card: the fence classifies
  `operator` BY DEFINITION, so the ladder answered `operator-held` strictly BEFORE step 4 could read the human
  decision the fence exists to wait for. Measured on RUFU-413 at 18:25Z: the operator's typed closure order
  was refused by the park that orders "a human must close me", while the only lever that lifts the park
  (Blocked-panel Retry) re-publishes the card's own continuation instead of closing it. Two operator-only
  doors, each naming the other as its precondition, and no third.

  The discharge is AUTHORIZATION, not re-attribution, so `classifyClosurePauseHold` is deliberately untouched:
  the fence still classifies `operator`, and what changes is that a resolved durable human DECISION on THIS
  card is allowed to answer it. Carriers are the same closed set the agent arm below already treats as a human
  decision (`approval-request`, `operator-chat-message`); a `comment` proves someone typed and not that anyone
  ordered, so it cannot lift a human disposition, and neither can the agent's own policy `allow`. `userPaused`
  and a pending human-merge decision stay absolute refusals: this arm answers only the fence whose own
  unblockCondition is this closure.
  */
  let operatorClosureCarry: AuthorizationReferenceResolution | undefined;
  if (
    isOperatorClosureDisposition(task)
    && task.externalBlock?.code === OPERATOR_CLOSE_REQUIRED
    && task.userPaused !== true
    && !humanMergeLocked
    && (input.authorization.approvalRequestId || input.authorization.operatorChatMessageId)
  ) {
    const carried = await resolveAuthorizationReference(store, task, input.authorization, input.actor);
    if (carried.resolved && (carried.via === "approval-request" || carried.via === "operator-chat-message")) {
      operatorClosureCarry = carried;
    }
  }
  const operatorClosureDischarged = operatorClosureCarry !== undefined;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-03-18:30 (RUFU-1327):
  A discharged fence must come off WHOLLY. RUFU-648's rule is that a `paused` mirror cleared while the fence
  survives produces a row that is dispositioned but has lost its badge, and a fence kept while the card lands
  in `done` claims a human is still owed a decision that was just recorded. So the same patch shape the
  operator's own Retry and the human lane move at moves.ts:1441 write is spread into BOTH closure write
  shapes: into the record-only write, and beside `engineParkClear` as the post-crossing follow-up. Mirrors are
  `paused: false` (updateTask's clear spelling) with the rest nulled, and `status`/`error` go because the park
  authored them as mirrors of the same disposition.
  */
  const operatorClosureClear: Record<string, unknown> = operatorClosureDischarged
    ? { externalBlock: null, paused: false, pausedReason: null, pausedByAgentId: null, status: null, error: null }
    : {};
  /*
  FNXC:OutsideWorkflowClosure 2026-12-04-11:19 (RUFU-1139):
  RUFU-1273 widened step 2 to ADMIT an engine-authored freeze (`classifyClosurePauseHold` answers `engine`
  for any paused row carrying an `externalBlock.origin` that is not `operator-closure`), but it authored no
  clear, so the ladder granted the closure and the crossing then refused it. Measured on RUFU-1139 at
  11:05Z: the operator's typed order was admitted, `moveTask(→ done)` threw `Cannot move RUFU-1139 to
  'done': task is paused` — `getTaskMergeBlocker` reads `paused` first (task-merge.ts) — and the board
  recorded nothing. The card's work had landed two days earlier (`63cdbc1bfd` is an ancestor of `main`, its
  branch and worktree are gone, both required pre-merge gates approve), and 17 sibling cards already sit in
  `done` wearing this same fence, so the population is real and the verb has never once closed one.

  Two operator doors, each naming the other: `moves.ts` clears a fence on a human lane move only for
  `isOperatorClosureDisposition` (origin `operator-closure`), so dragging this card to `done` answers the
  same `task is paused`; `fn task unpause` is refused against a standing fence by
  `unpauseRefusedByOperatorClosure` for the terminal-until-human family this freeze belongs to
  (expired-claim-reconciliation calls it terminal until an operator clears `externalBlock`). A freeze whose
  own remedy is "a human closes the card" was unclosable by exactly the verb that says so.

  The discharge is authorized by the same carrier RUFU-1327 admits, and is strictly weaker than what an
  operator may already do by hand: `classifyClosurePauseHold` answered `engine`, which is the family
  `unpauseRefusedByOperatorClosure` does NOT refuse (origin-keyed precisely because FN-209's
  network/credential/billing freezes self-clear and unpause is their documented recovery — RUFU-1004 shows
  that door: `Task unpaused` then auto-merge-finalization moved it to `done`). What a durable human DECISION
  on THIS card releases cannot be wider than what that lane's own unpause releases, so the predicate is the
  SAME authority that admitted it, `pauseHold === "engine"`, and no second origin or reason list is authored
  here. `userPaused` and a pending human-merge decision stay absolute refusals above this line, and
  `operator-closure` keeps its own arm; an `unattributed` pause (a fence with no origin) grows no clear.

  The clear must land BEFORE the crossing, unlike the post-crossing follow-up above: the move's refusal is
  read from the row it is about to mutate, so a freeze cleared after the move is a freeze the move never saw.
  A pre-clear that throws is warned and the move is attempted anyway, degrading to today's exact refusal
  rather than inventing a second failure mode; and if the move then fails, the claim row is still live, so
  the sweep that authored this freeze re-parks the card — the half-clear is self-healing, not orphaned.
  */
  const engineFreezeClear: Record<string, unknown> = engineAuthoredFreeze
    ? { externalBlock: null, paused: false, pausedReason: null, pausedByAgentId: null, status: null, error: null }
    : {};
  if (humanMergeLocked || task.userPaused === true || (!engineAuthoredFreeze && !engineAuthoredPark && !operatorClosureDischarged && task.paused === true)) {
    const refusal = refuse("operator-held", input.taskId);
    emitClosureAudit({ mutationType: "task:closed-outside-workflow-refused", refusalCode: refusal.code, fromColumn: task.column });
    return refusal;
  }

  // 3. No cause, nothing auditable.
  const reason = input.reason.trim();
  if (reason.length === 0) {
    const refusal = refuse("reason-missing", input.taskId);
    emitClosureAudit({ mutationType: "task:closed-outside-workflow-refused", refusalCode: refusal.code, fromColumn: task.column });
    return refusal;
  }

  // 4. An agent carrying nothing is refused for the reason that is true about the PRINCIPAL, not about
  //    a missing field: it is not authorized, and no reference would have made it one by accident.
  const carriesReference = Boolean(input.authorization.operatorCommentId || input.authorization.approvalRequestId || input.authorization.operatorChatMessageId);
  if (input.actor.actorKind === "agent" && !carriesReference) {
    const refusal = refuse("principal-not-authorized", input.taskId);
    emitClosureAudit({ mutationType: "task:closed-outside-workflow-refused", refusalCode: refusal.code, fromColumn: task.column });
    return refusal;
  }
  if (!carriesReference) {
    const refusal = refuse("authorization-reference-missing", input.taskId);
    emitClosureAudit({ mutationType: "task:closed-outside-workflow-refused", refusalCode: refusal.code, fromColumn: task.column });
    return refusal;
  }

  // A fence-lift carrier already resolved above is reused, never asked twice: two reads could disagree.
  const reference = operatorClosureCarry ?? await resolveAuthorizationReference(store, task, input.authorization, input.actor);
  if (!reference.resolved) {
    const refusal = refuse(reference.code, input.taskId);
    emitClosureAudit({
      mutationType: "task:closed-outside-workflow-refused",
      refusalCode: refusal.code,
      fromColumn: task.column,
      ...(reference.authorizationVia ? { authorizationVia: reference.authorizationVia } : {}),
      ...(reference.authorizationOrigin ? { authorizationOrigin: reference.authorizationOrigin } : {}),
    });
    return refusal;
  }

  const resolvedAuthorizationAudit = {
    authorizationVia: reference.via,
    authorizationOrigin: reference.authorizationOrigin,
  };

  if (input.actor.actorKind === "agent") {
    const disposition = await resolveAgentDisposition(store, input.actor);
    const allowedByPolicy = disposition === "allow";
    /*
    FNXC:OutsideWorkflowClosure 2026-12-02-00:26:
    Operator requirement (verbatim, 2026-12-02, direct chat): "mam problem s funkcionalitou ktore umoznuje
    aby CEO agent na moju ziadost poslal ktorukolvek kartu do done (napr ak bola urobena mimo dosky) a
    aktualne to vzdy este vyzaduje potvrdenie co je uplny nezmysel".

    This arm is why. RUFU-1270 added the operator's chat instruction as a carrier and the gate as a second
    door, but left `require-approval` dischargeable ONLY by an approval-request reference, so under every
    shipped preset — which keeps this category at `require-approval` (`withStrictClosureOverrides`) — a
    proven human instruction resolved one line above was thrown away here as `principal-not-authorized`.
    The card could then only ever be closed by the click the operator says he already gave his word instead.

    `require-approval` asks a human to decide. A reference that RESOLVED to a durable human row bound to this
    card is that decision already recorded, so the disposition is discharged by the proof, not by a second
    confirmation of the same consent. Which references qualify is a closed set and it is not every human row:
    `approval-request` is the human's click on this card, and `operator-chat-message` passed the five arms of
    `proveOperatorChatCarry` (role=user, no machine marker, session bound to THIS agent, this card NAMED, a
    closure VERB, age window). A `comment` reference proves human AUTHORSHIP and nothing about instruction —
    "looks good" on a card is not an order to close it — so it keeps requiring the explicit policy `allow`.
    `block` and an unreadable agent row still refuse; a decision the policy denies is not rescued by proof.
    */
    const decidedByHumanOnThisCard = reference.via === "approval-request" || reference.via === "operator-chat-message";
    const allowedByHumanDecision = disposition === "require-approval" && decidedByHumanOnThisCard;
    if (!allowedByPolicy && !allowedByHumanDecision) {
      const refusal = refuse("principal-not-authorized", input.taskId);
      emitClosureAudit({ mutationType: "task:closed-outside-workflow-refused", refusalCode: refusal.code, fromColumn: task.column, ...resolvedAuthorizationAudit });
      return refusal;
    }
  }

  // 5. Nothing undelivered may be hidden by `done`.
  const { legs, unresolvedMembers } = await measureCardCheckouts(store, task);
  const proofResult = evaluateOutsideWorkflowClosureProof({ legs, unresolvedMembers });
  if (proofResult.refuse) {
    emitClosureAudit({ mutationType: "task:closed-outside-workflow-refused", refusalCode: proofResult.code, fromColumn: task.column, proof: proofResult.proof, ...resolvedAuthorizationAudit });
    return { closed: false, code: proofResult.code, sentence: describeOutsideWorkflowClosureRefusal(proofResult.code, { taskId: input.taskId }) };
  }

  /*
  FNXC:OutsideWorkflowClosure 2026-12-19-23:10 (RUFU-1279):
  Step 5b — the DELIVERY gate, a separate step from the leg gate on purpose. The leg gate proves
  "nothing undelivered is HERE" (a clean tree, commits already contained); it proves NOTHING about
  delivery, because the engine cuts `fusion/<id>` from the trunk at acquisition: a branch that never
  received a commit has its tip equal to a trunk commit, so tip containment is true BY CONSTRUCTION
  for a never-executed card — and this project lands by squash, so a card that DID deliver has own
  commits that are NOT ancestors of the trunk. The old single rule was wrong in both directions.

  Placement: after the leg gate (a dirty tree or commits-ahead is the more actionable refusal and
  REFUSAL_PRECEDENCE still applies), before the complete-lane resolution. A refusal here writes
  nothing but the bounded audit row — no move, no record, no History line — and the card stays
  parked in its column.
  */
  const deliveryObservation = await observeDeliveryProof(store, task, input);
  const deliveryVerdict = evaluateOutsideWorkflowDeliveryProof(input.taskId, deliveryObservation);
  if (!deliveryVerdict.proved) {
    emitClosureAudit({
      mutationType: "task:closed-outside-workflow-refused",
      refusalCode: "delivery-proof-branch-tautology",
      fromColumn: task.column,
      proof: proofResult.proof,
      proofTier: "none",
      proofSharedTip: deliveryVerdict.missing.includes("proof-commit-shared-tip"),
      ...resolvedAuthorizationAudit,
    });
    return refuse("delivery-proof-branch-tautology", input.taskId);
  }

  // 6. Nowhere lawful to land, nowhere to write.
  const ir = await resolveWorkflowIrForTask(store, input.taskId);
  const completeColumn = resolveLifecycleColumns(ir)?.complete;
  if (!completeColumn) {
    const refusal = refuse("complete-lane-unresolvable", input.taskId);
    emitClosureAudit({ mutationType: "task:closed-outside-workflow-refused", refusalCode: refusal.code, fromColumn: task.column, ...resolvedAuthorizationAudit });
    return refusal;
  }

  /*
  FNXC:OutsideWorkflowClosure 2026-11-30-19:39 (RUFU-1278):
  The dry-run short-circuit sits at the write site and nowhere else: every refusal above returned before
  it, so this is the single place a `--dry-run` call could still touch state. `recordOnly` repeats the
  live expression below rather than reading it from a shared variable, because the two must be free to
  diverge only in the live branch — a dry run must not pre-commit to a move decision.
  */
  if (input.dryRun) {
    return {
      closed: false,
      dryRun: true,
      wouldClose: true,
      fromColumn: task.column,
      toColumn: completeColumn,
      recordOnly: task.column === completeColumn,
      proof: proofResult.proof,
      delivery: deliveryVerdict,
    };
  }

  const at = new Date().toISOString();
  const record: OutsideWorkflowClosureRecord = {
    kind: input.kind ?? "delivered-outside-workflow",
    at,
    reason,
    authorizedBy: input.actor,
    authorization: input.authorization,
    ...(reference.via === "comment" ? { authorizationOrigin: reference.authorizationOrigin } : {}),
    proof: proofResult.proof,
    delivery: deliveryRecordProof(deliveryVerdict, input.deliveryProbe),
  };

  /*
  FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
  A card already standing in its complete lane gains the record and no move: `moveTaskInternal` early-returns
  on a same-column target, so driving the crossing through the move would have written nothing at all —
  the disposition would have been silently lost while the card still read as `done`.
  */
  const recordOnly = task.column === completeColumn;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-15-04:33 (RUFU-1373):
  The `recordOnly` gap RUFU-1405 left. A card already standing in its complete lane with a blocking
  status — the finalize-park shape: `status: "failed"` + `AI merge finalization blocked ...` prose —
  and no pause got the closure record but KEPT the stale stamp, because the record-only write spread
  only the three pause clears and all three are empty for a non-paused row. Measured on RUFU-780
  (2026-12-05) and generalized here: RUFU-1405's record-based door discharge delivered the CROSSING
  case (the record stamped on the move draft discharges `getTaskMergeBlocker`'s blocking-status arm,
  and `clearDoneTransientFields` clears the mirror before the transaction persists), but a card in
  `done` never crosses, so the mirror survived the close forever. The discharge is the SAME
  authorization the ladder already admitted — no new reason list, no matcher over `task.error` — and
  it lands in the ONE `updateTask` that writes the record, so record and cleared mirror cannot split.
  Only `status`/`error` are cleared (updateTask's clear spelling, the pause arms' own): never `paused`,
  `pausedReason`, `userPaused`, `externalBlock`, `worktree`, `mergeRetries`, or `awaitingApprovalReason`
  — `fn task retry`'s budget reset must never become the price of a close.
  */
  const statusMirrorDischarged = typeof task.status === "string" && BLOCKING_TASK_STATUSES.has(task.status);
  const statusMirrorClear: Record<string, unknown> = statusMirrorDischarged ? { status: null, error: null } : {};
  /*
  FNXC:OutsideWorkflowClosure 2026-12-03-14:53 (RUFU-1308):
  An admitted engine park comes off the row in the same statement that writes the record when the record
  itself is the only write (`recordOnly`). Where a real crossing is needed the pause clear is a follow-up
  write, deliberately NOT folded into `moveTask`: the move's draft is owned by the move seam, and the
  record-plus-column single-transaction invariant RUFU-1278 established there is untouched by this card.
  A failed clear therefore leaves the state that every one of these cards already sits in today (delivered,
  closed, still wearing an engine `paused` badge) and only warns — a refusal path writes nothing, and this
  runs strictly after the crossing is durable.
  */
  if (recordOnly) {
    await store.updateTask(input.taskId, { ...engineParkClear, ...operatorClosureClear, ...engineFreezeClear, ...statusMirrorClear, sourceMetadataPatch: { [OUTSIDE_WORKFLOW_CLOSURE_KEY]: record } }, input.runContext);
  } else {
    if (engineAuthoredFreeze) {
      try {
        await store.updateTask(input.taskId, engineFreezeClear, input.runContext);
        // `task` keeps its pre-clear shape on purpose: the History clause below names the code and origin
        // of the fence that just came off, and the row no longer carries either.
      } catch (error) {
        closureLog.warn(`closeTaskOutsideWorkflow: ${input.taskId} crossing attempted with its engine freeze still standing: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    /*
    FNXC:OutsideWorkflowClosure 2026-12-10-11:04 (RUFU-1405):
    RUFU-1139's ordering rule applies to the operator-closure family too. A review→done move runs
    `getTaskMergeBlocker`, which reads `paused` FIRST (task-merge.ts), and BOTH operator-closure fence
    clears run strictly after the move: moves.ts's human-lane-move clear (RUFU-648) and the post-crossing
    follow-up below. Measured on RUFU-1405 at 2026-12-10T11:0xZ: the carry resolved, the pause gate
    discharged, the crossing was attempted from `in-review`, and moveTask threw
    `Cannot move RUFU-1405 to 'done': task is paused` — no audit row, board recorded nothing, card
    uncloseable by the very verb whose fence names closing as its remedy. The same park crossed fine
    three minutes earlier on RUFU-899 (todo→done) only because the merge-blocker check is confined to
    review→done transitions, which is why the bug survived RUFU-1327's and RUFU-1139's landings.
    A freeze cleared after the move is a freeze the move never saw: the pre-clear lands before the
    crossing. A pre-clear that throws warns and the move is attempted anyway, degrading to the exact
    prior refusal rather than inventing a second failure mode.
    */
    if (operatorClosureDischarged) {
      try {
        await store.updateTask(input.taskId, operatorClosureClear, input.runContext);
      } catch (error) {
        closureLog.warn(`closeTaskOutsideWorkflow: ${input.taskId} crossing attempted with its operator-closure park still standing: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    /*
    FNXC:OutsideWorkflowClosure 2026-12-10-13:04 (RUFU-1405, measured second wave):
    RUFU-1139's ordering rule has a third variant no earlier fix covered: the fence-less ENGINE PARK.
    The new engine's stall sweep re-parked this very card at 2026-12-10T12:57:10Z (paused,
    `in-review-stall-deadlock`, `error` overwritten with the stall sentence), the ladder ADMITTED it
    (`buildAutoPauseClearPatch` names the reason), but the park's clear was a post-crossing follow-up
    only — and `moveTask` reads `paused` FIRST, so it threw `Cannot move RUFU-1405 to 'done': task is
    paused`, the follow-up never ran, and the board recorded nothing. A freeze cleared after the move
    is a freeze the move never saw; the same is true of a park. The pre-clear lands before the crossing;
    a pre-clear that throws warns and the move is attempted anyway, degrading to the exact prior refusal
    rather than inventing a second failure mode (same contract as the freeze arm above).
    */
    if (engineAuthoredPark) {
      try {
        await store.updateTask(input.taskId, engineParkClear, input.runContext);
      } catch (error) {
        closureLog.warn(`closeTaskOutsideWorkflow: ${input.taskId} crossing attempted with its engine park still standing: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await store.moveTask(input.taskId, completeColumn, {
      // A closure is an operator-attributed crossing even when an agent carried it: `moveSource` names
      // the INTENT contract, and the agent's identity is on the record, not in this field.
      moveSource: "user",
      outsideWorkflowClosure: record,
    });
    if (engineAuthoredPark || operatorClosureDischarged || engineAuthoredFreeze) {
      try {
        await store.updateTask(input.taskId, { ...engineParkClear, ...operatorClosureClear, ...engineFreezeClear }, input.runContext);
      } catch (error) {
        closureLog.warn(`closeTaskOutsideWorkflow: ${input.taskId} closed while its engine park survived the clear: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const closed = await store.getTask(input.taskId);
  /*
  FNXC:OutsideWorkflowClosure 2026-12-02-01:24:
  The History line names the reference that ACTUALLY carried the closure, not the first id the caller
  happened to fill in. Naming a comment while an approved request authorized the move would write a
  record that describes the weakest thing in the arguments.
  */
  const authorizationRef = reference.via === "comment"
    ? `comment ${input.authorization.operatorCommentId}, origin ${reference.authorizationOrigin}`
    : reference.via === "operator-chat-message"
      ? `operator chat message ${input.authorization.operatorChatMessageId}`
      : `approval request ${input.authorization.approvalRequestId}`;
  const actorLabel = input.actor.actorKind === "agent" ? `agent ${input.actor.agentId ?? input.actor.principal}` : `operator ${input.actor.principal}`;
  // Reason prose lives HERE and on the record, never in run-audit.
  const fenceClause = operatorClosureDischarged
    ? `; discharged this card's own ${OPERATOR_CLOSE_REQUIRED} park, whose stated remedy was a human closure`
    : engineAuthoredFreeze
      // The freeze row is evidence a claim sweep wrote, so name that it came off and why it may come back.
      ? `; discharged this card's engine freeze \`${task.externalBlock?.code ?? "external-block"}\` (origin ${task.externalBlock?.origin}), which this closure's operator authorization releases`
      : "";
  /*
  FNXC:OutsideWorkflowClosure 2026-12-15-04:33 (RUFU-1373):
  A discharged status mirror is named by its STATUS VALUE only — never the `task.error` prose the park
  carried — because the clause is the row's own explanation of a badge coming off, and the error
  sentence is the park's vocabulary, not the closure's. In both shapes the mirror is cleared by the
  closure's own write (crossing: the record-on-draft discharge plus the Done-transient clear;
  recordOnly: the same `updateTask` that writes the record), so the clause is shape-independent.
  */
  const statusMirrorClause = statusMirrorDischarged
    ? `; discharged this card's stale engine status mirror '${task.status}'`
    : "";
  /*
  FNXC:OutsideWorkflowClosure 2026-12-19-23:10 (RUFU-1279):
  The History line states WHICH tier proved delivery and its evidence, so the card's own face says
  what the marker rests on — a later reader can audit the closure without re-running the ladder.
  */
  const deliveryClause = ` (delivery proof: ${deliveryVerdict.tier} ${describeDeliveryEvidence(deliveryVerdict.evidence)})`;
  const historyLine = `Closed as delivered outside the workflow by ${actorLabel}: ${reason} (authorization: ${authorizationRef})${fenceClause}${statusMirrorClause}${deliveryClause}`;
  try {
    await store.logEntryOnce(input.taskId, {
      action: historyLine,
      dedupeKey: `outside-workflow-closure:${at}`,
      windowMs: 60_000,
    });
  } catch (error) {
    /*
    FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
    `logEntryOnce` is the backend-mode seam and refuses where it is unavailable. The card must still be
    explained where the operator reads, so the plain append is the fallback — a closure with no History
    line is RUFU-351's defect (a real park the operator can only discover by querying tables), and the
    once-seam is a noise bound, never a guarantee worth losing the sentence over.
    */
    closureLog.warn(`closeTaskOutsideWorkflow: deduped history append refused for ${input.taskId}, falling back to a plain entry: ${error instanceof Error ? error.message : String(error)}`);
    try {
      await store.logEntry(input.taskId, historyLine);
    } catch (fallbackError) {
      closureLog.warn(`closeTaskOutsideWorkflow: history line refused for ${input.taskId}: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
    }
  }
  emitClosureAudit({
    mutationType: "task:closed-outside-workflow",
    fromColumn: task.column,
    toColumn: completeColumn,
    proof: proofResult.proof,
    proofTier: deliveryVerdict.tier,
    proofSharedTip: false,
    ...resolvedAuthorizationAudit,
  });

  return { closed: true, task: closed ?? task, record, fromColumn: task.column, toColumn: completeColumn, recordOnly };
}
