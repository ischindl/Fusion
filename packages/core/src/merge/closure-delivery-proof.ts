import type {
  OutsideWorkflowClosureDeliveryEvidence,
  OutsideWorkflowClosureDeliveryTier,
} from "../workflows/closure-disposition.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
The pure three-tier delivery-proof ladder for outside-workflow closure.

This project lands by squash (`directMergeCommitStrategy="always-squash"`), so ref ancestry is the
wrong delivery test: a branch cut from `main` at acquisition and never committed has its tip equal to
a `main` commit (containment true by construction), while a card that DID deliver through a squash
merge has own commits that are NOT ancestors of `main`. The old single rule ("branch tip inside main,
zero commits ahead") was wrong in both directions — it passed 61 never-executed cards and refused
genuinely delivered ones.

The ladder, in tier order (the contract — a lower tier may never rescue a higher tier that was merely
unmeasurable without saying which fact was missing; `unknown` is never `proven`, AGENTS.md → RUFU-476):

1. `own-commit-contained` — the card's recorded branch resolves; `rev-list --count <creationBase>..<branch>`
   is at least 1 (creation base = the RECORDED revision, NOT the current trunk tip); `merge-base
   --is-ancestor <branch> <trunk>` answers 0; the branch's own reflog, WHEN IT ANSWERS, contains at
   least one `commit` selector; and the branch tip is not the tip of a different card's branch.

2. `attributed-trunk-commit` — a commit reachable from the resolved trunk ref is structurally attributed
   to this card id per the RUFU-594 shapes (configured attribution trailer on its own body line, or
   conventional-commit subject anchor with ID boundary), AND that commit is not simultaneously the tip
   of any branch other than this card's own. One commit cannot discharge two cards.

3. `content-probe` — available only when the actor NAMES the deliverable: `trunkPath` (must exist in the
   trunk tree via `git cat-file -e`), `trunkLiteral` (must be found via `git grep -l -F`), and/or
   `cardDocumentKey` (must return content through `store.getTaskDocument`). Exit-code discipline: 0 =
   present, 1 = genuinely absent, anything else = unmeasurable.

The classifier is PURE — it decides from supplied observations only, no git, no store, no clock. The
caller owns every read; this module owns the verdict, following the pure-classifier/pure-observation
split of `closure-worktree-proof.ts`.
*/

/** What the caller observed about the card's branch and the trunk. Every field is optional-by-design. */
export interface ClosureDeliveryObservation {
  /**
   * The card's recorded branch name (e.g. `fusion/RUFU-1279`), present ONLY when the ref resolves to
   * a commit. Absent means no branch recorded OR the ref is unresolvable — both read as
   * `branch-ref-unresolvable`, because tier (i) asks "does the recorded branch resolve".
   */
  readonly branch?: string | null;
  /** The branch tip sha (`rev-parse --verify <branch>^{commit}`); present exactly when `branch` is. */
  readonly branchTipSha?: string | null;
  /** The recorded creation base sha the branch was cut from (`task.baseCommitSha`). */
  readonly creationBaseSha?: string | null;
  /** `git rev-list --count <creationBase>..<branch>`. `null`/absent = unmeasurable. */
  readonly aheadCount?: number | null;
  /** `git merge-base --is-ancestor <branch> <trunk>`: 0 = contained, 1 = not, `null` = unmeasurable. */
  readonly containedInTrunk?: boolean | null;
  /** Branch reflog `commit` selector count. `null` = reflog cannot answer (pruned, disabled). */
  readonly reflogCommitCount?: number | null;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-19-23:10 (RUFU-1279):
  One `git for-each-ref` read over `refs/heads`, keyed by tip sha: sha → short branch names pointing
  at that sha. A SINGLE shared-tip list cannot serve the ladder — tier (i) asks about the BRANCH TIP
  sha while tier (ii) asks about the ATTRIBUTED TRUNK COMMIT sha, and the caller cannot know the
  latter before the pure function scans the trunk. The map answers both from one read. The card's
  own branch is excluded by the classifier, never by the caller: the guard refuses a proof commit
  that is the tip of any branch OTHER than this card's own (spec tier order).
  */
  readonly branchTipsBySha?: Readonly<Record<string, readonly string[]>>;
  /** The resolved trunk ref sha. `null` = trunk unreadable. */
  readonly trunkSha?: string | null;
  /** The ref NAME the trunk resolved through (`resolveIntegrationBase`'s `basis`) — RUFU-396 precedent: a name, never a tip. */
  readonly trunkBasis?: string | null;
  /** Commits reachable from the trunk within the bounded scan window (sha, subject, body). */
  readonly trunkCommits?: readonly { sha: string; subject: string; body: string }[];
  /** Configured attribution trailer names (`settings.taskAttributionTrailerNames`). */
  readonly trailerNames?: readonly string[];
  /*
  The probe carries the NAMED deliverable values alongside their measured results, so the proved
  verdict can echo the real path/literal/document key into the record evidence instead of a placeholder.
  */
  readonly probe?: {
    trunkPath?: string;
    trunkPathExists?: boolean | null;
    trunkLiteral?: string;
    trunkLiteralFound?: boolean | null;
    cardDocumentKey?: string;
    cardDocumentContent?: string | null;
  } | null;
}

/** The closed refusal vocabulary for the delivery ladder. */
export type ClosureDeliveryMissingFact =
  | "no-own-commit"
  | "own-commit-reflog-shows-no-commit"
  | "own-commit-not-contained"
  | "proof-commit-shared-tip"
  | "no-attributed-trunk-commit"
  | "trunk-unreadable"
  | "branch-ref-unresolvable"
  | "probe-not-requested"
  | "probe-absent"
  | "probe-unmeasurable";

export type ClosureDeliveryVerdict =
  | {
      proved: true;
      tier: OutsideWorkflowClosureDeliveryTier;
      evidence: OutsideWorkflowClosureDeliveryEvidence;
    }
  | {
      proved: false;
      code: "delivery-proof-branch-tautology";
      missing: readonly ClosureDeliveryMissingFact[];
    };

// ─── RUFU-594 attribution mirror (core-side) ──────────────────────────────────

/*
FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
Core mirrors the RUFU-594 structural attribution shapes rather than importing them: `@fusion/core`
must not import `@fusion/engine`, and the engine original is `commitMessageAttributesTask` in
`packages/engine/src/executor/workspace-main-checkout-guard.ts:188`. The shapes are:
- a configured attribution trailer: a whole body line `<trailerName>: <taskId>`, for every name in
  `taskAttributionTrailerNames` (user-configured strings, so they are escaped, never interpolated raw);
- a conventional-commit subject with the ID in the scope or subject-head position:
  `fix(<id>): …`, `feat(<id>)!: …`, `chore(<scope> <id>): …`;
- a bare subject prefix `<id>: …`.

Every pattern enforces an ID boundary (`\b`), so `RUFU-1001` never matches `RUFU-10011` or `RUFU-1001A`.
Case-insensitive. A prose mention, URL, or `See RUFU-1001` reference returns false by construction:
nothing here scans free text.
*/
function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FALLBACK_ATTRIBUTION_TRAILER_NAMES = ["Fusion-Task-Id"];

/** Mirror of the engine's `commitMessageAttributesTask` — core-side, no engine import. */
export function closureMessageAttributesTask(
  message: { subject: string; body: string },
  taskId: string,
  trailerNames?: readonly string[],
): boolean {
  const id = escapeForRegex(taskId);
  const names = (trailerNames ?? []).map((name) => name.trim()).filter(Boolean);
  for (const name of names.length ? names : FALLBACK_ATTRIBUTION_TRAILER_NAMES) {
    const trailer = new RegExp(`^[ \\t]*${escapeForRegex(name)}:[ \\t]*${id}[ \\t]*$`, "im");
    if (trailer.test(message.body)) return true;
  }
  const subjectAnchor = new RegExp(`^(?:[a-z]+\\((?:[^)]*)\\b${id}\\b[^)]*\\)!?:|${id}\\b[ \\t]*:)`, "i");
  return subjectAnchor.test(message.subject);
}

/*
FNXC:OutsideWorkflowClosure 2026-12-19-23:10 (RUFU-1279):
Branch names (other than the card's own `obs.branch`) whose tip is `sha`, per the single
`for-each-ref` observation map. An absent map means the read could not answer — sharing is then
unmeasurable and the check passes as "no sharing observed", exactly like a reflog that cannot
answer passes tier (i): the missing vocabulary has no "sharing-unmeasurable" code, and an
unmeasurable sub-fact never manufactures a proof on its own.
*/
function sharedTipSharers(obs: ClosureDeliveryObservation, sha: string | null | undefined): readonly string[] {
  if (!sha || !obs.branchTipsBySha) return [];
  return (obs.branchTipsBySha[sha] ?? []).filter((name) => name !== obs.branch);
}

// ─── The pure ladder ──────────────────────────────────────────────────────────

/**
 * Decide delivery from supplied observations. Tier order is the contract:
 * `own-commit-contained` → `attributed-trunk-commit` → `content-probe`.
 * A lower tier may never rescue a higher tier that was merely unmeasurable without saying which
 * fact was missing. `unknown` is never `proven`.
 */
export function evaluateOutsideWorkflowDeliveryProof(
  taskId: string,
  obs: ClosureDeliveryObservation,
): ClosureDeliveryVerdict {
  const missing: ClosureDeliveryMissingFact[] = [];

  // ── Tier (i): own-commit-contained ────────────────────────────────────────
  let tier1Missing = false;
  if (!obs.branch) {
    missing.push("branch-ref-unresolvable");
    tier1Missing = true;
  } else if (obs.aheadCount === null || obs.aheadCount === undefined) {
    // Unrecorded or unresolvable creation base → count unmeasurable → falls through to tier (ii).
    tier1Missing = true;
  } else if (obs.aheadCount < 1) {
    missing.push("no-own-commit");
    tier1Missing = true;
  } else if (obs.reflogCommitCount !== null && obs.reflogCommitCount !== undefined && obs.reflogCommitCount < 1) {
    // Reflog answers and shows NO commit selector: the branch never carried a commit of its own
    // (the RUFU-1162 reset-inherited shape — ahead-count positive but commits belong to somebody else).
    missing.push("own-commit-reflog-shows-no-commit");
    tier1Missing = true;
  } else if (obs.containedInTrunk === null || obs.containedInTrunk === undefined) {
    tier1Missing = true;
  } else if (!obs.containedInTrunk) {
    missing.push("own-commit-not-contained");
    tier1Missing = true;
  } else {
    // Tier (i) proof commit = the branch tip. Refuse when another branch points at the same sha.
    const tipSharers = sharedTipSharers(obs, obs.branchTipSha);
    if (tipSharers.length > 0) {
      missing.push("proof-commit-shared-tip");
      tier1Missing = true;
    }
  }

  if (!tier1Missing && obs.branch && obs.creationBaseSha) {
    return {
      proved: true,
      tier: "own-commit-contained",
      evidence: { branch: obs.branch, basis: obs.creationBaseSha },
    };
  }

  // ── Tier (ii): attributed-trunk-commit ─────────────────────────────────────
  if (obs.trunkSha === null || obs.trunkSha === undefined) {
    missing.push("trunk-unreadable");
  } else if (obs.trunkCommits && obs.trunkCommits.length > 0) {
    const attributed = obs.trunkCommits.find((c) =>
      closureMessageAttributesTask({ subject: c.subject, body: c.body }, taskId, obs.trailerNames),
    );
    if (attributed) {
      // Tier (ii) proof commit = the attributed trunk commit, a DIFFERENT sha from the branch tip.
      // One commit cannot discharge two cards: refuse when any other branch points at it.
      const proofSharers = sharedTipSharers(obs, attributed.sha);
      if (proofSharers.length > 0) {
        missing.push("proof-commit-shared-tip");
      } else {
        return {
          proved: true,
          tier: "attributed-trunk-commit",
          evidence: { sha: attributed.sha, ...(obs.trunkBasis ? { basis: obs.trunkBasis } : {}) },
        };
      }
    } else {
      missing.push("no-attributed-trunk-commit");
    }
  } else {
    // No trunk commits measured — could be empty window or unreadable. `unproven`, never `absent`.
    missing.push("no-attributed-trunk-commit");
  }

  // ── Tier (iii): content-probe ──────────────────────────────────────────────
  if (obs.probe) {
    const probe = obs.probe;
    let probeProved = false;
    if (probe.trunkPathExists === true || probe.trunkLiteralFound === true || (probe.cardDocumentContent !== null && probe.cardDocumentContent !== undefined && probe.cardDocumentContent.length > 0)) {
      probeProved = true;
    }
    if (probeProved) {
      // Echo the NAMED deliverable values into the evidence — the record must let a reviewer
      // challenge exactly what was probed, not a placeholder.
      const evidence: OutsideWorkflowClosureDeliveryEvidence = {
        ...(probe.trunkPathExists === true && probe.trunkPath ? { path: probe.trunkPath } : {}),
        ...(probe.trunkLiteralFound === true && probe.trunkLiteral ? { literal: probe.trunkLiteral } : {}),
        ...(probe.cardDocumentContent && probe.cardDocumentKey ? { documentKey: probe.cardDocumentKey } : {}),
      };
      return { proved: true, tier: "content-probe", evidence };
    }
    // Probe was requested but answered absent or unmeasurable.
    if (probe.trunkPathExists === false || probe.trunkLiteralFound === false || probe.cardDocumentContent === "") {
      missing.push("probe-absent");
    } else {
      missing.push("probe-unmeasurable");
    }
  } else {
    missing.push("probe-not-requested");
  }

  return { proved: false, code: "delivery-proof-branch-tautology", missing };
}
