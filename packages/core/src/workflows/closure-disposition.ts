import type { Task } from "../types.js";
import { TASK_COMMENT_ORIGINS, type TaskCommentOrigin } from "../types/task/task-log.js";

/*
FNXC:OutsideWorkflowClosure 2026-11-28-15:11 (RUFU-1144):
Operator request (verbatim, 2026-11-24): "Mame ulohu ktora by umoznovala externe spracovanu kartu dat
do done z lubovolnej line? Teraz to bezne riesime cez soft delete ale tym padom nevidim v done ze to
bolo spravene." Follow-up: "pravo by to mal mat urcite CEO agent na zaklade poziadavky operatora a
nebolo by zle vidiet v stlpci done, ze to bolo spravene mimo klasicky WF."

The problem class: a card whose work WAS delivered, but outside the Fusion workflow (hand-edited,
another tool, another branch/PR, another machine), had no lawful way into its complete lane. Both
complete-bound refusals want evidence this card cannot have — `getTaskMergeBlocker` wants approved
pre-merge step results, and the RUFU-406 guard `resolveCompleteColumnGateEvidence` wants a
result row per required gate — so the operator's only working escape was soft delete, which filters
the card out of EVERY board read (`isNull(tasks.deletedAt)`) instead of landing it in `done`.

This module is the VOCABULARY for the missing lawful disposition. Three rules it encodes:

1. DISCHARGE, NEVER FABRICATE. A closure record is a registered decision that says "the required
   gate evidence will never exist here, and an authorized principal vouches for the delivery".
   It never writes a `workflowStepResult`, never invents a verdict, never forges `mergeDetails`.
   The classifier therefore gains one state (`closure-discharged`) that discharges a `missing`
   pre-merge finding and NOTHING else: a gate that said `failed`, `REVISE`, `pending`, or an
   unwaived `skipped` still refuses, because that gate DID speak here and its opinion is evidence.

2. AUTHORIZATION IS A REFERENCE, NOT A CLAIM. A free-text reason is the weakest input a card can
   carry. The record must name WHO acted, in what role, and the durable anchor for the operator's
   request (a comment id or a redeemed approval-request id), so "the CEO was told to" is auditable
   rather than asserted.

3. TERMINAL BY REUSE, NOT BY A NEW COLUMN. The disposition rides `sourceMetadata` at key level and
   the card still lands in its own workflow's `complete`-trait lane, so every terminal-lane reader
   (`columnsWithFlag(ir, "complete")`, `resolveLifecycleColumns`, the legacy `LEGACY_COMPLETE_LANES`
   unions) already treats it as terminal. A new terminal column would be invisible to the file-scope
   and overlap release paths, which is the queue wedge the release path exists to clear.
*/

/*
FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
The three-tier delivery proof ladder. Tier order is the contract — a lower tier may never be
consulted to rescue a higher tier that was merely unmeasurable without saying which fact was missing.
`unknown` is never `proven` (AGENTS.md → RUFU-476).

1. `own-commit-contained` — the card's recorded branch resolves to a commit; `rev-list --count
   <creationBase>..<branch>` is at least 1 (creation base = the RECORDED revision, NOT the current
   trunk tip); `merge-base --is-ancestor <branch> <trunk>` answers 0; the branch's own reflog, WHEN IT
   ANSWERS, contains at least one `commit` selector; and the branch tip is not the tip of a different
   card's branch.

2. `attributed-trunk-commit` — a commit reachable from the resolved trunk ref is structurally
   attributed to this card id per the RUFU-594 shapes (configured trailer on its own body line, or
   conventional-commit subject anchor with ID boundary), AND that commit is not simultaneously the
   tip of any branch other than this card's own. One commit cannot discharge two cards.

3. `content-probe` — available only when the actor NAMES the deliverable: `trunkPath` (must exist in
   the trunk tree), `trunkLiteral` (must be found via `git grep -l -F`), and/or `cardDocumentKey`
   (must return content through `store.getTaskDocument`). Exit-code discipline: 0 = present,
   1 = genuinely absent, anything else = unmeasurable.
*/
export type OutsideWorkflowClosureDeliveryTier =
  | "own-commit-contained"
  | "attributed-trunk-commit"
  | "content-probe";

export interface OutsideWorkflowClosureDeliveryEvidence {
  /** The proving commit sha (tiers i and ii). */
  readonly sha?: string;
  /** The branch ref that proved tier (i). */
  readonly branch?: string;
  /** The ref the proof was measured against (RUFU-396 precedent: a ref NAME, never its tip). */
  readonly basis?: string;
  /** The trunk path probed (tier iii). */
  readonly path?: string;
  /** The literal probed (tier iii). */
  readonly literal?: string;
  /** The card document key probed (tier iii). */
  readonly documentKey?: string;
}

/** Proof that the card's work was delivered, with the tier that proved it. */
export interface OutsideWorkflowClosureDeliveryProof {
  readonly tier: OutsideWorkflowClosureDeliveryTier;
  readonly evidence: OutsideWorkflowClosureDeliveryEvidence;
  /** Branch names whose tip is the same sha as the proof commit — one commit cannot discharge two cards. */
  readonly tipSharedBy?: string[];
}

/** `sourceMetadata` key the record lives under — a key-level patch target, never a lifecycle field. */
export const OUTSIDE_WORKFLOW_CLOSURE_KEY = "outsideWorkflowClosure" as const;

/**
 * Kinds of outside-workflow closure. Exactly ONE member today: RUFU-514 owns the opposite premise
 * (a card that promises NO tracked-file change, e.g. alert/monitor cards) and lands as a second
 * kind on THIS mechanism rather than forking a second one, so keep every name here kind-agnostic.
 */
export type OutsideWorkflowClosureKind = "delivered-outside-workflow";

/** The closed kind vocabulary, exported so surfaces and tests enumerate rather than hardcode. */
export const OUTSIDE_WORKFLOW_CLOSURE_KINDS: readonly OutsideWorkflowClosureKind[] = [
  "delivered-outside-workflow",
];

/** Who performed the closure. An agent may only act on an operator's request; the reference proves it. */
export type OutsideWorkflowClosureActorKind = "operator" | "agent";

export interface OutsideWorkflowClosureActor {
  /** Stable principal string: the operator session id, or the durable agent id. */
  readonly principal: string;
  readonly actorKind: OutsideWorkflowClosureActorKind;
  /** Durable agent id when `actorKind` is `"agent"`; absent for a human principal. */
  readonly agentId?: string;
}

/** Durable anchors for the operator request this closure rests on. At least one must be present. */
export interface OutsideWorkflowClosureAuthorization {
  /** Comment-delivery id (RUFU-259 seam) of the operator's request. */
  readonly operatorCommentId?: string;
  /** Approval request the principal redeemed to act (a `require-approval` grant bound to this card). */
  readonly approvalRequestId?: string;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
  The operator's own chat instruction, named by message id. A third carrier, not a weaker one: the row is
  written only by transports a human drives, and `tasks/operator-chat-carry.ts` proves it names THIS card,
  carries a closure verb, sits in a session bound to the acting agent, and is inside the age window.
  Operator's words (2026-12-01T15:33Z): "naco je tam ten moj approve ked uz raz som ta o to cez chat
  explicitne poziadal?"
  */
  readonly operatorChatMessageId?: string;
}

/**
 * Tri-state verdict for one measured checkout leg, produced by the Step-2 proof classifier
 * (`merge/closure-worktree-proof.ts`) and stored here so the closure carries its own evidence.
 *
 * `absent` and `unreadable`/`unknown` are NEVER interchangeable: absence of evidence is not proof of
 * absence (AGENTS.md → RUFU-476's honest-absence rule), and a read taken at a leg that is not its own
 * repository describes the ENCLOSING repository, not this one (AGENTS.md → RUFU-425).
 */
export type ClosureLegVerdict =
  /** Own toplevel, no deliverable dirt, zero commits ahead of the integration branch. */
  | "empty"
  /** Commits exist but are already contained in the integration branch (delivered here or elsewhere). */
  | "already-landed"
  /** Uncommitted deliverable content — real undelivered work, refuses. */
  | "dirty"
  /** Commits ahead of the integration branch — real undelivered work, refuses. */
  | "commits-ahead"
  /** A recorded path whose directory is gone: the state cannot be measured, refuses. */
  | "leg-absent"
  /** `rev-parse --show-toplevel` disagrees with the recorded path — the read would describe another repo. */
  | "leg-not-own-repository"
  /** Git refused or timed out: unknown, never absent, refuses. */
  | "git-unreadable";

/** Leg verdicts that prove there is nothing here for Fusion to deliver. */
export const CLOSURE_PROVED_VERDICTS: readonly ClosureLegVerdict[] = ["empty", "already-landed"];

/** Leg verdicts that refuse the closure, each with its own remedy sentence. */
export const CLOSURE_REFUSING_VERDICTS: readonly ClosureLegVerdict[] = [
  "dirty",
  "commits-ahead",
  "leg-absent",
  "leg-not-own-repository",
  "git-unreadable",
];

export interface OutsideWorkflowClosureLegProof {
  /** What the leg is: the task's own worktree, its branch, or one workspace member repository. */
  readonly surface: "worktree" | "branch" | "workspace-member";
  readonly verdict: ClosureLegVerdict;
  /** Repository-relative identity for a workspace member; a single-repo card leaves it absent. */
  readonly repo?: string;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-03-19:11 (RUFU-1327 arm 2):
  The ref or sha the ahead-ness was measured against, recorded so a refusal can be re-read afterwards and
  attributed: `basis: "origin/main"` on a host that publishes elsewhere is a measurement of a repository
  this deployment never lands into, while `basis: "refs/heads/main"` is the integration branch itself.
  Names only, never tips (RUFU-396's `baseBranch` precedent). Absent whenever no candidate resolved at all,
  which is exactly when no comparison was made — the classifier refuses on `git-unreadable` there.
  */
  readonly basis?: string;
}

/** The durable per-card record. Written once, at the crossing, and never edited afterwards. */
export interface OutsideWorkflowClosureRecord {
  readonly kind: OutsideWorkflowClosureKind;
  /** ISO instant of the crossing. */
  readonly at: string;
  /** The operator-stated reason, verbatim where available. Also on the card's History line. */
  readonly reason: string;
  readonly authorizedBy: OutsideWorkflowClosureActor;
  readonly authorization: OutsideWorkflowClosureAuthorization;
  /*
  FNXC:CommentOrigin 2026-12-20-17:11 (RUFU-1269):
  A comment-carried closure records the authenticated surface origin, not the display author. Records
  written before this field existed remain readable; a malformed persisted value reads as unknown.
  */
  readonly authorizationOrigin?: TaskCommentOrigin;
  /** Measured checkout state at the moment of closure. Empty array means nothing was measurable to check. */
  readonly proof: readonly OutsideWorkflowClosureLegProof[];
  /*
  FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
  Optional by design — records written by RUFU-1144 before this change carry no `delivery` field and
  MUST keep discharging. `isValidClosureRecord` validates it WHEN PRESENT, never requires it.
  */
  readonly delivery?: OutsideWorkflowClosureDeliveryProof;
}

/** Why a closure attempt was refused. Closed enum: each code has exactly one deterministic sentence. */
export type OutsideWorkflowClosureRefusalCode =
  /** The acting principal is not an operator and carries no redeemed grant bound to this card. */
  | "principal-not-authorized"
  /** No durable anchor for the operator request (neither a comment id nor a redeemed approval id). */
  | "authorization-reference-missing"
  /** The named comment exists, but its durable origin is absent, malformed, or not operator-class. */
  | "authorization-origin-unauthenticated"
  /** An empty or whitespace reason — a closure with no stated cause is not auditable. */
  | "reason-missing"
  | "checkout-dirty"
  | "commits-ahead"
  | "leg-absent"
  | "leg-not-own-repository"
  | "git-unreadable"
  /** A workspace member path the card's own workspace entry cannot resolve. */
  | "workspace-member-unknown"
  /** The card already carries a closure record — a second crossing would rewrite its authorization. */
  | "already-closed-outside-workflow"
  /** The card's own workflow IR declares no `complete`-trait column, so there is nowhere lawful to land. */
  | "complete-lane-unresolvable"
  /** The card is held by an operator pause or a human-merge-approval lock the closure may not lift. */
  | "operator-held"
  /*
  FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
  The branch-tip containment tautology. The engine cuts `fusion/<id>` from `main` at acquisition, so a
  branch that never received a commit has its tip equal to a `main` commit — containment is true by
  construction and proves nothing. This project lands by squash (`directMergeCommitStrategy="always-squash"`),
  so a card that DID deliver has own commits that are NOT ancestors of `main`. The old single rule
  ("branch tip inside main, zero commits ahead") was wrong in both directions: it passed 61 never-executed
  cards and refused genuinely delivered ones.
  */
  | "delivery-proof-branch-tautology";

/** Refusing leg verdict → the refusal code that names it, so the proof and the refusal cannot drift. */
export const CLOSURE_REFUSAL_CODE_BY_VERDICT: Readonly<Record<ClosureLegVerdict, OutsideWorkflowClosureRefusalCode | null>> = {
  empty: null,
  "already-landed": null,
  dirty: "checkout-dirty",
  "commits-ahead": "commits-ahead",
  "leg-absent": "leg-absent",
  "leg-not-own-repository": "leg-not-own-repository",
  "git-unreadable": "git-unreadable",
};

/**
 * Deterministic sentence per refusal code, naming the REMEDY at the surface that reads it.
 *
 * An agent-facing sentence that points at an action nobody in the loop can perform is how a card
 * loops (AGENTS.md → RUFU-540/RUFU-476), so every remedy here is performable by the reader or names
 * the operator-only door explicitly rather than implying the agent may take it.
 */
export function describeOutsideWorkflowClosureRefusal(
  code: OutsideWorkflowClosureRefusalCode,
  ctx: { taskId: string },
): string {
  const clauses: Record<OutsideWorkflowClosureRefusalCode, string> = {
    "principal-not-authorized":
      `Only an operator session, or an agent carrying an operator authorization bound to ${ctx.taskId}, may close a card as delivered outside the workflow. An ungranted agent is refused; ask the operator, or run the workflow's own gates.`,
    "authorization-reference-missing":
      `A closure must reference the operator request it acts on — pass the operator comment id or the redeemed approval-request id. A free-text reason alone is not authorization.`,
    "authorization-origin-unauthenticated":
      `The referenced comment does not carry an operator-class origin (operator-terminal or board-http). Legacy, agent, external, malformed, and absent origins cannot authorize an outside-workflow closure; ask the operator to write the request through an authenticated surface.`,
    "reason-missing":
      `A closure must state why the card is delivered outside the workflow (the reason is stored on the record and written to the card's History line).`,
    "checkout-dirty":
      `The card's checkout still holds uncommitted deliverable content. Commit and land it (or discard it deliberately) before closing the card as delivered outside the workflow.`,
    "commits-ahead":
      `The card's branch is ahead of its integration branch, so its work has not landed. Land it (merge or the workflow's own release path), then close it normally — closing outside the workflow would hide undelivered work.`,
    "leg-absent":
      `A checkout path recorded on this card no longer exists, so its delivery state cannot be measured. Run the card again so the worktree is materialised, or land the branch, before closing it.`,
    "leg-not-own-repository":
      `A recorded checkout path is not its own repository — git walked up and would describe the enclosing repository. Refusing rather than measuring the wrong repository (AGENTS.md → RUFU-425). Materialise the leg, then close.`,
    "git-unreadable":
      `Git refused or timed out while measuring the card's checkout, so its state is unknown, and unknown is never empty. Retry the closure once git answers.`,
    "workspace-member-unknown":
      `The card records a workspace repository this card's workspace entry cannot resolve, so one leg cannot be measured. Refusing rather than guessing; retry once the workspace entry is consistent.`,
    "already-closed-outside-workflow":
      `${ctx.taskId} already carries an outside-workflow closure record. The record is written once — a second crossing would rewrite who authorized the first one.`,
    "complete-lane-unresolvable":
      `The workflow selected for ${ctx.taskId} declares no column with the \`complete\` trait, so there is no terminal lane to close it into. Select a workflow that completes, or have the operator close it directly.`,
    "operator-held":
      `${ctx.taskId} is held by an operator pause or a human-merge-approval lock. A closure may not lift an operator's hold; release it first.`,
    /*
    FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
    The sentence names all three proof tiers, states why containment proves nothing, and names the
    remedy the reader can actually perform. The operator-only door is named as operator-only per the
    RUFU-540 lesson: an agent-facing sentence that points at an action nobody in the loop can perform
    is how a card loops forever.
    */
    "delivery-proof-branch-tautology":
      `The card's branch was cut from the trunk and containment alone cannot prove delivery — for a branch that never received a commit, the tip IS a trunk commit by construction. Delivery must be proven by one of three tiers: (1) an own commit of this card's branch that is contained in the trunk, (2) a trunk commit structurally attributed to this card id (a configured attribution trailer on its own body line, or a task-id subject prefix), or (3) a content probe of the named deliverable (pass deliveryProbe with trunkPath, trunkLiteral, or cardDocumentKey). To produce one of these proofs, commit and land the branch, name the deliverable in a deliveryProbe, or — operator only — close the card directly through the operator's own session.`,
  };
  return clauses[code];
}

/*
FNXC:CommentOrigin 2026-12-20-17:11 (RUFU-1269):
Origin read compatibility is deliberately asymmetric: an absent key is a legacy record, and a
non-string/null value is malformed data that reads as `unknown`; an unrecognized string is not a
representable origin and invalidates the record instead of becoming a new vocabulary member.
*/
function normalizePersistedClosureOrigin(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "string") return "unknown";
  return value;
}

/** Structural validation of one persisted record. A malformed record is NOT a closure (fail closed). */
function isValidClosureRecord(value: unknown): value is OutsideWorkflowClosureRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (typeof record.kind !== "string" || !OUTSIDE_WORKFLOW_CLOSURE_KINDS.includes(record.kind as OutsideWorkflowClosureKind)) return false;
  if (typeof record.at !== "string" || Number.isNaN(Date.parse(record.at))) return false;
  if (typeof record.reason !== "string" || record.reason.trim().length === 0) return false;
  const actor = record.authorizedBy as Record<string, unknown> | undefined;
  if (!actor || typeof actor !== "object") return false;
  if (typeof actor.principal !== "string" || actor.principal.length === 0) return false;
  if (actor.actorKind !== "operator" && actor.actorKind !== "agent") return false;
  const authorization = record.authorization as Record<string, unknown> | undefined;
  if (!authorization || typeof authorization !== "object") return false;
  const hasReference =
    (typeof authorization.operatorCommentId === "string" && authorization.operatorCommentId.length > 0) ||
    (typeof authorization.approvalRequestId === "string" && authorization.approvalRequestId.length > 0) ||
    /*
    FNXC:OutsideWorkflowClosure 2026-12-05-00:37 (RUFU-499):
    The THIRD carrier, and its absence here was a silent one-sided edit. RUFU-1270 added
    `authorization.operatorChatMessageId` to the interface and to the ladder (`closure-ops.ts:581` admits it,
    `:734` names it on the History line), but this validator — reached through `readOutsideWorkflowClosure`,
    the ONLY reader production classifiers may consult — kept answering null for a chat-carried record. The
    consequence is not a cosmetic one: the record is what discharges the merge door's `missing`-gate arm, so
    a closure ordered from chat could never close a card sitting in a merge-blocker lane with an unrun gate.
    Measured on RUFU-499: ladder passed authorization, pause discharge and the delivery leg, stamped the
    record on the move draft, and `moveTask` still threw
    `task has enabled pre-merge workflow steps that never ran`.
    This is not a weakening: the carrier is proven before a record is ever built —
    `tasks/operator-chat-carry.ts` requires a human send in a session bound to the acting agent, naming THIS
    card, carrying a closure verb, inside the age window — so the validator is a shape guard against a
    hand-written `sourceMetadata` field, not a second opinion about consent. An empty `authorization` object
    still fails, which keeps `no fabricated evidence` in force.
    */
    (typeof authorization.operatorChatMessageId === "string" && authorization.operatorChatMessageId.length > 0);
  if (!hasReference) return false;
  const authorizationOrigin = normalizePersistedClosureOrigin(record.authorizationOrigin);
  if (authorizationOrigin !== undefined && !(typeof authorizationOrigin === "string" && (TASK_COMMENT_ORIGINS as readonly string[]).includes(authorizationOrigin))) return false;
  if (record.proof !== undefined && !Array.isArray(record.proof)) return false;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
  The `delivery` field is validated WHEN PRESENT, never required. Records written by RUFU-1144 before
  this change carry no `delivery` and MUST keep discharging — requiring it would retroactively strand
  every already-shipped closure.
  */
  if (record.delivery !== undefined) {
    const delivery = record.delivery as Record<string, unknown> | undefined;
    if (!delivery || typeof delivery !== "object") return false;
    const tier = delivery.tier;
    if (tier !== "own-commit-contained" && tier !== "attributed-trunk-commit" && tier !== "content-probe") return false;
    const evidence = delivery.evidence as Record<string, unknown> | undefined;
    if (!evidence || typeof evidence !== "object") return false;
    // At least one evidence key must be present — an empty evidence object is not a proof.
    const hasEvidence =
      (typeof evidence.sha === "string" && evidence.sha.length > 0) ||
      (typeof evidence.branch === "string" && evidence.branch.length > 0) ||
      (typeof evidence.basis === "string" && evidence.basis.length > 0) ||
      (typeof evidence.path === "string" && evidence.path.length > 0) ||
      (typeof evidence.literal === "string" && evidence.literal.length > 0) ||
      (typeof evidence.documentKey === "string" && evidence.documentKey.length > 0);
    if (!hasEvidence) return false;
    if (delivery.tipSharedBy !== undefined && !Array.isArray(delivery.tipSharedBy)) return false;
  }
  return true;
}

/** Read and validate the record a card carries, or `null` when it carries none (or a malformed one). */
export function readOutsideWorkflowClosure(
  task: Pick<Task, "sourceMetadata"> | undefined,
): OutsideWorkflowClosureRecord | null {
  const raw = task?.sourceMetadata?.[OUTSIDE_WORKFLOW_CLOSURE_KEY];
  if (!raw || typeof raw !== "object") return null;
  const normalized = {
    ...raw,
    ...(Object.prototype.hasOwnProperty.call(raw, "authorizationOrigin")
      ? { authorizationOrigin: normalizePersistedClosureOrigin((raw as Record<string, unknown>).authorizationOrigin) }
      : {}),
  };
  return isValidClosureRecord(normalized) ? normalized as OutsideWorkflowClosureRecord : null;
}

/**
 * True when this card carries a valid outside-workflow closure record.
 *
 * This is the ONLY reader of the disposition that production classifiers may consult — the guard
 * discharges from the record, never from an ad-hoc flag — so a card cannot become discharged by
 * writing a field this file does not validate.
 */
export function isOutsideWorkflowClosure(
  task: Pick<Task, "sourceMetadata"> | undefined,
): boolean {
  return readOutsideWorkflowClosure(task) !== null;
}

/** Leg verdicts that refuse, in the record's own order, so the sentence names each real obstacle. */
export function refusingProofVerdicts(
  record: Pick<OutsideWorkflowClosureRecord, "proof">,
): OutsideWorkflowClosureLegProof[] {
  return record.proof.filter((leg) => CLOSURE_REFUSING_VERDICTS.includes(leg.verdict));
}
