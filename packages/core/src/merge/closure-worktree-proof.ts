import {
  CLOSURE_REFUSAL_CODE_BY_VERDICT,
  type OutsideWorkflowClosureLegProof,
  type OutsideWorkflowClosureRefusalCode,
  type ClosureLegVerdict,
} from "../workflows/closure-disposition.js";
import type { WorktreeContentClassification } from "../types/merge/worktree-content.js";

/*
FNXC:OutsideWorkflowClosure 2026-11-28-15:11 (RUFU-1144):
A closure says "this card's work was delivered outside Fusion". That claim is only honest when there
is nothing HERE that still needs delivering — otherwise `done` hides undelivered work, which is worse
than the soft-delete escape the operator was using. So the closure must first prove the card's own
checkout holds nothing, and this module is the classifier for that proof.

Two invariants carried over from the rules this class of measurement has already broken:

1. MEASURE THE LEG, NOT THE FOLDER (AGENTS.md → RUFU-425). Git resolves upward, so at a leg that was
   never materialised every read still SUCCEEDS and describes the ENCLOSING repository — toplevel,
   HEAD, and porcelain dirt alike. Ownership (`rev-parse --show-toplevel` compared against the
   recorded path) therefore comes BEFORE any read taken at the path is trusted. `rev-parse HEAD` is
   never the ownership test; it is the read that lies.
2. UNKNOWN IS NEVER ABSENT (AGENTS.md → RUFU-476). A probe that failed, timed out, or was never run
   yields `git-unreadable`, which refuses. Only a probe that answered can prove emptiness.

The classifier is PURE and the caller supplies the observations, following
`task-store/vanished-task-detection.ts`: the taxonomy is unit-testable without a checkout, and the
store seam stays thin glue. Its probe is bounded git plumbing (`git status --porcelain
--untracked-files=all`, `git rev-list --count <base>..HEAD`, `git rev-parse --show-toplevel`) run
through `store.runGitCommand`, because `@fusion/core` must not import `@fusion/engine` and so cannot
reach `assessLaneLegs` — this file is the core-side minimum of that same ordering.
*/

/** Which kind of checkout a leg is, so a refusal can name where to look. */
export type ClosureProofSurface = OutsideWorkflowClosureLegProof["surface"];

/** Ownership verdict from `rev-parse --show-toplevel` compared with the recorded path. */
export type ClosureLegOwnership =
  /** The toplevel git reported IS the recorded path (normalized). */
  | "own"
  /** Git reported a DIFFERENT toplevel — the reads at this path describe another repository. */
  | "foreign"
  /** The comparison could not be made (probe failed or timed out). */
  | "unknown";

/**
 * One leg's observed evidence. The caller owns every read; this module owns the verdict.
 *
 * Every field is optional-by-design so a caller that could not get that far down the ordering reports
 * exactly how far it got, and the classifier refuses at the first measurement that is missing rather
 * than defaulting a later one to "clean".
 */
export interface ClosureLegObservation {
  readonly surface: ClosureProofSurface;
  /** Repository-relative identity for a workspace member; a single-repo card leaves it absent. */
  readonly repo?: string;
  /** The path recorded on the card. `null`/absent means the card records no checkout for this leg. */
  readonly path?: string | null;
  /** Non-recursive directory listing succeeded and was empty-of-existence: the directory is gone. */
  readonly directoryPresent?: boolean;
  readonly ownership?: ClosureLegOwnership;
  /** `git rev-list --count <base>..HEAD`. `null` means unprobed; a probe failure must pass `null`. */
  readonly commitsAhead?: number | null;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-03-19:11 (RUFU-1327 arm 2):
  Which candidate the integration base resolved FROM (a ref name like `refs/heads/main`, or a recorded sha).
  "Which ref did you check" is the only question that distinguishes "this card has not landed" from "this
  gate measured a remote nobody publishes to", and a refusal that cannot answer it is unauditable after the
  fact (measured on RUFU-413: `commits-ahead` over a stale `origin/main`, while local `main` answered 0).
  A ref NAME only, never its tip - AGENTS.md → RUFU-396's `baseBranch` precedent.
  */
  readonly basis?: string | null;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-07-08:40 (RUFU-1336, measured refusal):
  A LOCAL ref that provably contains the leg's `HEAD`, named by ref name only (RUFU-396's precedent). This is
  the delivery proof; `commitsAhead` is only a distance. `git rev-list --count <base>..HEAD` counts the card's
  own commits above its recorded creation base, so it is never 0 for a card that did work — even when every
  one of those commits sits on the integration branch. Measured: RUFU-1336's tip `21a27b099f` is a `main`
  subject and `git rev-list --count main..fusion/rufu-1336` answers 0, while the gate over its recorded
  `base_commit_sha` counted commits and refused the operator's order with "has not landed".
  Absent/null means NOT PROVEN, and the `commits-ahead` refusal stands.
  */
  readonly tipOnLocalTrunk?: string | null;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-10-11:55 (RUFU-1405, measured refusal):
  An ABSENT recorded directory is not, by itself, undelivered work — on this deployment a card executed
  on a slave node records a worktree path that never existed on THIS host, and every such card was
  born uncloseable (`leg-absent` refused the operator's closure order with no probe able to answer).
  The caller may prove the leg's delivery from the branch ref that the shared repository still carries:
  `contained` (the branch tip is an ancestor of the integration ref) or `patch-equivalent` (every commit
  above the base has a patch-equivalent on the base side — what a squash landing reads). Absent/null
  means NOT PROVEN and `leg-absent` stands: unknown is never absent (RUFU-476), and a probe that cannot
  answer may not manufacture a delivery claim.
  */
  readonly branchRefProof?: "contained" | "patch-equivalent" | null;
  /** Content classification from `git status --porcelain --untracked-files=all`. */
  readonly content?: WorktreeContentClassification | null;
}

/** A leg the card records that could not be resolved to a repository at all (workspace cards). */
export interface ClosureUnresolvedMember {
  readonly repo: string;
  readonly path?: string | null;
}

/**
 * Classify one leg. Ordering is existence → ownership → HEAD → dirt, and each step may only be
 * reached by the step before it having ANSWERED.
 */
export function classifyClosureLeg(leg: ClosureLegObservation): ClosureLegVerdict {
  // No recorded path means no leg: the card never had a checkout here, so there is nothing to prove
  // and nothing to hide. The caller omits the leg rather than asserting a verdict about nothing.
  if (!leg.path) return "empty";
  /*
  FNXC:OutsideWorkflowClosure 2026-12-10-11:55 (RUFU-1405):
  An absent directory refuses UNLESS the caller proved the leg's branch already landed — containment
  or bounded patch-equivalence measured from the shared repository's refs, named by `basis`. The verdict
  is `already-landed`, not `empty`: the work exists and is delivered, which is the stronger and more
  honest sentence for the durable record. Unproven absence keeps `leg-absent` byte-for-byte.
  */
  if (leg.directoryPresent === false) {
    if (leg.branchRefProof === "contained" || leg.branchRefProof === "patch-equivalent") return "already-landed";
    return "leg-absent";
  }
  // Ownership gates every later read: a foreign toplevel makes `commitsAhead` and `content` facts
  // about somebody else's repository, which is precisely how a false green was recorded once.
  if (leg.ownership === "foreign") return "leg-not-own-repository";
  if (leg.ownership !== "own") return "git-unreadable";
  if (typeof leg.commitsAhead !== "number") return "git-unreadable";
  /*
  FNXC:OutsideWorkflowClosure 2026-12-07-08:40 (RUFU-1336): distance is not delivery.
  A tip the deployment's own integration ref already carries cannot be undelivered work, so the distance count
  stops deciding here and the leg is decided by DIRT instead — uncommitted work still refuses, which is why
  this arm falls through to the content check rather than returning "empty" itself. Containment is a strictly
  stronger claim than the count it replaces, so no card that owes work can be admitted by it.
  */
  if (leg.commitsAhead > 0 && !(typeof leg.tipOnLocalTrunk === "string" && leg.tipOnLocalTrunk.length > 0)) {
    return "commits-ahead";
  }
  if (!leg.content) return "git-unreadable";
  switch (leg.content.state) {
    case "clean":
    // Fallthrough: regenerable build output and non-regenerable ignored content are both non-deliverable,
    // matching `NOTHING_DELIVERABLE` in `merge/zero-commit-landing-proof.ts`. A closure that refused on
    // scratch files would refuse cards whose trees hold nothing a human would call work.
    // The next two cases are reached by intentional fallthrough, not by an omitted return.
    //
    /*
    FNXC:LintGate 2026-11-29-07:35 (pre-existing repair made while clearing the lint gate for RUFU-771):
    The word `Fallthrough:` is load-bearing, not stylistic. ESLint's `no-fallthrough` suppresses only a
    comment matching its `commentPattern`, so this empty-case chain — an intentional one, all three states
    return `"empty"` — was reported as an error whenever the explanatory comment did not begin with that
    token. RUFU-1144 authored the comment as prose and left `pnpm lint` red on `main` (measured on
    559933281f: the one lint error workspace-wide sits here, in a file no later task had touched).
    */
    case "regenerable-ignored":
    case "ignored-only":
      return "empty";
    case "deliverable":
      return "dirty";
    case "absent":
      return "leg-absent";
    case "unverifiable":
      return "git-unreadable";
    default:
      // An unknown state is not evidence of emptiness.
      return "git-unreadable";
  }
}

export type ClosureProofResult =
  | { refuse: false; proof: OutsideWorkflowClosureLegProof[] }
  | {
      refuse: true;
      /** The single code the caller refuses with, chosen by the precedence in `pickRefusalCode`. */
      code: OutsideWorkflowClosureRefusalCode;
      proof: OutsideWorkflowClosureLegProof[];
      /** The leg that decided the code, for the History line. */
      decider: OutsideWorkflowClosureLegProof;
    };

/*
FNXC:OutsideWorkflowClosure 2026-11-28-15:11 (RUFU-1144):
When several legs refuse, the code must name the MOST ACTIONABLE fact, not the first one measured.
A card whose workspace member holds uncommitted work AND whose own worktree probe timed out must be
told to land the work: naming the unreadable leg sends the reader to retry a measurement while real
undelivered work stays hidden, which is the exact failure a closure must never produce.
Ordering therefore is: real undelivered work (dirty, ahead) → unmeasurable legs (not-own-repository,
unreadable, absent).
*/
const REFUSAL_PRECEDENCE: readonly ClosureLegVerdict[] = [
  "dirty",
  "commits-ahead",
  "leg-not-own-repository",
  "git-unreadable",
  "leg-absent",
];

export interface ClosureProofInput {
  readonly legs: readonly ClosureLegObservation[];
  /**
   * Workspace member paths the card records that its workspace entry cannot resolve. Refuses outright:
   * an unresolvable member is a leg nobody measured, and an unmeasured leg cannot be called empty.
   */
  readonly unresolvedMembers?: readonly ClosureUnresolvedMember[];
}

/**
 * Prove a card's checkout holds nothing Fusion still owes, or refuse with the one code that names why.
 *
 * The returned `proof` is what gets written into the closure record, so the card carries the verdicts
 * it was closed on — a later reader can see `commits-ahead` was measured and refused even though the
 * record itself was never written.
 */
export function evaluateOutsideWorkflowClosureProof(input: ClosureProofInput): ClosureProofResult {
  const proof: OutsideWorkflowClosureLegProof[] = input.legs.map((leg) => ({
    surface: leg.surface,
    verdict: classifyClosureLeg(leg),
    ...(leg.repo ? { repo: leg.repo } : {}),
    ...(leg.basis ? { basis: leg.basis } : {}),
  }));

  if (input.unresolvedMembers && input.unresolvedMembers.length > 0) {
    const first = input.unresolvedMembers[0]!;
    const decider: OutsideWorkflowClosureLegProof = {
      surface: "workspace-member",
      verdict: "leg-absent",
      repo: first.repo,
    };
    return { refuse: true, code: "workspace-member-unknown", proof: [...proof, decider], decider };
  }

  const refusing = proof
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => CLOSURE_REFUSAL_CODE_BY_VERDICT[entry.verdict] !== null);
  if (refusing.length === 0) return { refuse: false, proof };

  const decided = REFUSAL_PRECEDENCE
    .map((verdict) => refusing.find(({ entry }) => entry.verdict === verdict))
    .find((found) => found !== undefined)!;
  const code = CLOSURE_REFUSAL_CODE_BY_VERDICT[decided.entry.verdict];
  // `code` is non-null exactly when the verdict refuses, which is what the filter above established.
  return { refuse: true, code: code as OutsideWorkflowClosureRefusalCode, proof, decider: decided.entry };
}
