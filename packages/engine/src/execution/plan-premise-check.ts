import { parsePlanPremises, type PlanPremisesContractReason, type PlanPremise, type Task, type TaskStore } from "@fusion/core";
import { createHash } from "node:crypto";
import { relative } from "node:path";
import { readFile } from "node:fs/promises";
import {
  attachCardCommitRange,
  describeCardGitIdentity,
  evaluatePremiseAtCommit,
  falsifyingCommitForPremise,
  invalidatedByCardDelivery,
  lastCommitTouching,
  resolveCardGitIdentity,
} from "./plan-premise-tree.js";
import { getPromptPath } from "./spec-staleness.js";

/*
FNXC:PlanPremises 2026-09-16-03:20:
Every verdict carries `promptFingerprint` (sha256 of the authoritative prompt the verdict was
computed from) so the RUFU-246 refusal-episode signature can bind a refusal to the exact plan
revision: once replanning rewrites PROMPT.md, the fingerprint changes and the escalation count
resets. An unreadable prompt fingerprints as the empty string.

FNXC:PlanPremises 2026-09-27-02:40:
`premise-invalidated-by-delivery` is a NEW verdict, not a synonym for `stale`. Both mean "a stated
fact no longer holds", but only `stale` means "the plan was written against a repository that has
moved on". When the commits that falsified the facts are the card's OWN (see plan-premise-tree.ts),
replanning is the wrong remedy — the planner would re-derive the same facts from a tree its own
delivery changed — so this verdict must not enter the refusal ladder at all.
*/
export type PlanPremiseCheckResult =
  | { outcome: "satisfied"; promptFingerprint: string; premiseViolations: [] }
  | { outcome: "premise-invalidated-by-delivery"; detail: string; promptFingerprint: string; premiseViolations: PlanPremiseViolation[] }
  /*
  FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
  A violated premise whose falsifying commit is PROVEN to belong to a different card is a third
classification, not drift. Drift means "the plan was written against a repository that has moved on"
and the plan ladder (hold, replan, park) exists to make the card re-derive its facts; a fact consumed
by ANOTHER card's delivery cannot be re-derived by this card at all, so charging this card's ladder
for it punishes the card for a fact it did not cause, can neither repair nor argue, and ends in a
permanent `PLAN PREMISE CONTRACT EXHAUSTED` park over correct work. The arm carries the same
`promptFingerprint` and `premiseViolations` fields the other arms carry so any consumer can report it
without a second query, and the violated premises stay LISTED - the fact is explained, not hidden.
  It is the case the own-delivery gate provably cannot reach: that gate requires EVERY violation to
  carry this card's delivery, so a single foreign flip fell through to `stale` and burned a ladder
  unit. Conservative directions are unchanged: an unavailable or unanswered probe stays `unavailable`,
  an unattributable flip stays the drift verdict, a violation with no provable flip stays drift, and a
  mixed set containing any genuine drift (unattributable or unprovable) stays `stale` - this arm only
  answers when every violated premise is explained by SOME card's delivery and at least one flip is
  proven foreign. Where own and foreign flips mix, the foreign arm wins as a STATED disposition (not
  evaluation order): the card can restore neither kind of fact, and foreign is the arm that must never
  charge the ladder.
  */
  | { outcome: "premise-invalidated-by-foreign-delivery"; detail: string; promptFingerprint: string; premiseViolations: PlanPremiseViolation[] }
  | { outcome: "stale"; detail: string; promptFingerprint: string; premiseViolations: PlanPremiseViolation[] }
  | { outcome: "invalid-contract"; detail: string; promptFingerprint: string; premiseViolations: [] }
  | { outcome: "unavailable"; detail: string; promptFingerprint: string; premiseViolations: [] };

/*
FNXC:PlanPremises 2026-09-16-02:49:
RUFU-246 lifts the violated premises out of the prose detail into a structured payload so the
rejection episode can hash exactly the fields that describe WHY the card was refused. Each entry
carries the violated premise JSON and a fixed human-readable reason naming what was found; the
premise's own `path` is its location. A verdict no longer stops reporting at the first violation:
the whole violated set is enumerated so a planner sees every fact that drifted. The shape is
deliberately unchanged by the commit-identity work — the culprit commit rides the prose detail, so
the episode signature of an existing refusal cannot shift under stored episodes.
*/
export interface PlanPremiseViolation {
  premise: PlanPremise;
  reason: string;
}

/*
FNXC:PlanPremises 2026-09-16-02:49:
RUFU-246 requires a stale verdict's detail to enumerate the ENTIRE violated set AND the identity it
was evaluated against, so the bound must survive a few full premise JSONs plus a worker-scoped tmp
root; 320 truncated the root clause in tests. Still one line, still capped.

FNXC:PlanPremises 2026-09-27-02:40:
The clause now also names the commit responsible, which 640 clipped on a multi-premise card.
*/
const MAX_DETAIL = 1024;
const bounded = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL);

async function authoritativePrompt(store: TaskStore, task: Task): Promise<string> {
  if (typeof store.getTasksDir === "function") {
    return readFile(getPromptPath(store.getTasksDir(), task.id), "utf8");
  }
  if (typeof task.prompt === "string") return task.prompt;
  throw new Error("authoritative PROMPT.md is unavailable");
}

function enumerate(violations: Array<{ premise: PlanPremise; reason: string }>): string {
  return violations.map((violation) => `${JSON.stringify(violation.premise)} (${violation.reason})`).join("; ");
}

/*
FNXC:PlanPremiseWorkspaceReRoot 2026-10-05-19:14 (RUFU-570):
Name the workspace member the identity was resolved in, relative to the project root. Workspace
members are direct children of the container, so anything that is not exactly one path segment is not
a member and nothing is stripped — a card is never quietly measured against a sibling it did not name.
"" means "evaluate the path exactly as written", which is every single-repo card.
*/
function memberRepositoryName(rootDir: string, repo: string): string {
  if (repo === rootDir) return "";
  const rel = relative(rootDir, repo).split(/[\\/]/).filter(Boolean).join("/");
  return rel.length > 0 && !rel.startsWith("../") && !rel.includes("/") ? rel : "";
}

function reRootedPath(store: TaskStore, repo: string, premise: PlanPremise): { premise: PlanPremise; reRooted: boolean; member: string } {
  let rootDir: string;
  try {
    rootDir = store.getRootDir();
  } catch {
    return { premise, reRooted: false, member: "" };
  }
  const member = memberRepositoryName(rootDir, repo);
  if (member.length === 0) return { premise, reRooted: false, member: "" };
  const prefix = `${member}/`;
  if (!premise.path.startsWith(prefix)) return { premise, reRooted: false, member };
  const path = premise.path.slice(prefix.length);
  if (path.length === 0) return { premise, reRooted: false, member };
  return { premise: { ...premise, path } as PlanPremise, reRooted: true, member };
}

/*
FNXC:PlanPremises 2026-09-27-02:40:
Release evaluates plan facts against the CARD's own committed content — its worktree HEAD, else its
branch tip, else its declared base — never against the project root or common directory. See
plan-premise-tree.ts for the identity ladder and for why every read is a git object read.

FNXC:PlanPremises 2026-09-16-05:35:
The identity is resolved only when the plan actually states a premise, and an unresolvable identity
yields the fail-closed `unavailable` verdict instead of escaping checkPlanPremises as a TypeError:
premise evaluation must never throw at the caller, and a plan stating no facts needs no repository
to prove them (FN-8304's planless Fast cards legitimately state none).
*/
export async function checkPlanPremises(store: TaskStore, task: Task): Promise<PlanPremiseCheckResult> {
  let prompt: string;
  try {
    prompt = await authoritativePrompt(store, task);
  } catch (error) {
    return { outcome: "unavailable", detail: bounded(`Cannot read authoritative plan: ${error instanceof Error ? error.message : String(error)}`), promptFingerprint: "", premiseViolations: [] };
  }
  const promptFingerprint = createHash("sha256").update(prompt).digest("hex");
  const parsed = parsePlanPremises(prompt);
  /*
  FNXC:PlanPremises 2026-09-16-04:08:
  RUFU-246 — the release gate verifies the facts a plan STATES; a plan that states none has nothing
  to falsify, so a missing or empty `## Plan Premises` section releases as vacuously satisfied (the
  behavior every pre-gate spec and its tests encode). Only a section with content that cannot be
  trusted — invalid line, invalid JSON, disallowed premise — is a contract refusal. The parser keeps
  refusing absent/empty sections; this pass-through lives in the checker, which is the surface that
  decides release, so parser strictness and release behavior cannot drift into each other.
  */
  /*
  FNXC:PlanPremises 2026-11-25-15:20 (RUFU-894):
  The class name rides in the sentence, not just in the discriminated `outcome`. `detail` is the only
  thing that reaches History (`outcome:` of the refusal log action), the episode's `lastDetail`, the
  terminal park's error, and the wire's `detail`, and none of those carriers keep the `outcome` field -
  so a reader looking at a card saw a parser sentence ("Plan Premises line 60 is not an allowed atomic
  premise") with no indication of WHICH of the four premise failures it was, which is what made an
  intake-shadowed card look like a plan that needed rewriting when nothing about its plan was wrong.
  The prefix is one bounded line over the parser's own sentence: the per-line sentences stay byte-identical
  (they are pinned, and the line number is the fact the planner needs), and only the classifier is added.
  Vacuous `missing-section` / `empty-section` never reach this arm, so no vacuous release gains a refusal
  sentence, and the RUFU-485 episode identity moves with the detail it was already keyed on.
  */
  if (!parsed.ok && parsed.reason !== "missing-section" && parsed.reason !== "empty-section") {
    const reason: PlanPremisesContractReason = parsed.reason;
    return { outcome: "invalid-contract", detail: bounded(`invalid-contract (parser reason=${reason}): ${parsed.detail}`), promptFingerprint, premiseViolations: [] };
  }
  const premises = parsed.ok ? parsed.premises : [];
  if (premises.length === 0) return { outcome: "satisfied", promptFingerprint, premiseViolations: [] };

  const identity = await resolveCardGitIdentity(store, task);
  if (!identity.ok) {
    return { outcome: "unavailable", detail: bounded(identity.detail), promptFingerprint, premiseViolations: [] };
  }

  const violations: PlanPremiseViolation[] = [];
  /*
  The premise AS GIT WAS ASKED ABOUT IT: re-rooted into the workspace member the identity resolved in.
  Attribution must probe the same path the evaluation probed, while the violation itself keeps the
  written path so a refusal-episode signature cannot shift under a running card (see the re-root note).
  */
  const evaluatedPremises: PlanPremise[] = [];
  for (const premise of premises) {
    /*
    FNXC:PlanPremiseWorkspaceReRoot 2026-10-05-19:14 (RUFU-570):
    Round 1 made the identity ladder resolve the declared base inside a workspace MEMBER, because a
    workspace root is a container and not a git repository. A premise path is written from the project
    root, so `lager-manager/src/main/java/X.java` is the SAME file the member repo calls
    `src/main/java/X.java`. Reading the written path out of the member's tree would ask that repo for a
    path it has never had and would call a true fact false. The path is therefore re-rooted at the
    member the identity resolved in — and ONLY when its first segment is exactly that member, because
    guessing which sibling a bare path meant is how a premise stops being falsifiable. A single-repo
    card has no member prefix and takes the untouched path.

    The violation keeps the WRITTEN path and only the git read is re-rooted: the refusal-episode
    signature is hashed from the premise as the plan states it, and shifting it under a running card
    would silently reset an escalation count the operator is watching. Both paths are named in the
    reason, because an operator reading only the card must be able to tell whether the plan named the
    wrong file or the resolved-in-member file is what went missing.

    An unresolvable re-rooted path stays `stale`, deliberately and not `unavailable`. We DID measure
    it: `git ls-tree` answered definitively inside the right repository at the right commit, and the
    answer was "not there" — which is the same physical fact that has always produced `stale` for a
    single-repo card, so a card must not get a different kind for the same fact depending on how its
    project is laid out. `unavailable` is the shape reserved for "the engine could not look", and
    claiming that here is what would wedge the card: `hold-release` treats it as a retryable refusal
    with NO episode, NO escalation, and NO replan, so the card would be re-measured forever, produce
    the same definitive negative every time, and never be handed the one remedy that clears a wrong
    path — a replan. `stale` is self-clearing by construction: it rewrites PROMPT.md, the prompt
    fingerprint changes, and the refusal count resets. Only a planner that keeps writing the same
    missing path escalates on, and that refusal is the correct loud one.
    */
    const written = premise.path;
    const resolved = reRootedPath(store, identity.identity.repo, premise);
    const evaluation = await evaluatePremiseAtCommit(identity.identity, resolved.premise);
    /*
    STAS-301: a premise git could not answer is neither satisfied nor violated. It stops the whole
    check right here — a verdict assembled from the premises that happened to be readable would release
    or replan a card on a partial read — and it leaves as `unavailable`, the verdict the release door
    already holds the card for: no episode, no escalation, no replan.
    */
    if (!evaluation.ok) {
      return { outcome: "unavailable", detail: bounded(`Plan premise ${JSON.stringify(premise)} could not be evaluated. ${evaluation.detail} Evaluated at ${describeCardGitIdentity(identity.identity)}.`), promptFingerprint, premiseViolations: [] };
    }
    const verdict = evaluation.value;
    if (!verdict.satisfied) {
      violations.push({ premise, reason: resolved.reRooted ? `${verdict.reason} (written "${written}", resolved inside workspace member "${resolved.member}" as "${resolved.premise.path}")` : verdict.reason });
      /*
      FNXC:PlanPremiseFalsifier 2026-10-19-08:59 (RUFU-727):
      The attribution loop below walks `violations` and indexes this array by the SAME position, so the
      two must be appended together or a card with any satisfied premise before a violated one would
      have its falsifier looked for in the wrong file — and the answer it gets then belongs to a premise
      nobody violated. Satisfaction is exactly the case that shifts the indexes, so the push belongs
      inside the violated branch rather than beside it.
      */
      evaluatedPremises.push(resolved.premise);
    }
  }
  if (violations.length === 0) return { outcome: "satisfied", promptFingerprint, premiseViolations: [] };

  /*
  FNXC:PlanPremises 2026-09-27-02:40:
  Attribution decides WHO falsified the facts. A violation whose path was last changed by a commit in
  the card's own `base..tip` set is the card's doing; anything else (an upstream commit, or a path
  the history never carried) is drift the planner has to reconcile. The split is deliberately
  conservative: ONE unattributable violation keeps the whole verdict `stale`, because a card with a
  genuinely outdated plan deserves its replan even if other facts drifted on its own watch.
  */
  const withRange = await attachCardCommitRange(store, task, identity.identity);
  const cardTaskId = identity.identity.taskId.toUpperCase();
  const attributed = [];
  for (const [index, violation] of violations.entries()) {
    const premise = evaluatedPremises[index] ?? violation.premise;
    const path = premise.path;
    let delivery = await invalidatedByCardDelivery(withRange, path);
    let upstream: string | null = null;
    /*
    FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
    The PROVEN owner of the flipping commit when the falsifier names a different card. Set ONLY from a
    proven falsifier attribution - never from the recency probe or the last-commit fallback, because
    "last touched this file" is not authorship and the conservative direction for an unprovable flip is
    the drift verdict this card leaves untouched.
    */
    let foreignOwner: string | null = null;
    if (!delivery) {
      /*
      FNXC:PlanPremiseFalsifier 2026-10-19-08:59 (RUFU-727):
      The probes above answer "what last touched this file". When that answer is not the card, the
      falsifier is still provable from git's own presence-transition history, and WHO wrote the
      falsifying commit decides the verdict: the card's own commit is delivery evidence (which releases,
      STAS-282) and a stranger's is the upstream name the `stale` sentence should have carried all
      along. An unprovable flip falls through to the historical naming, so this probe only ever sharpens
      an attribution — never a release.
      */
      const falsifier = await falsifyingCommitForPremise(withRange, premise);
      if (falsifier.ok && falsifier.value) {
        if (falsifier.value.cardOwned) delivery = falsifier.value.commit;
        else {
          upstream = falsifier.value.commit;
          // RUFU-975: a flip PROVEN to belong to another card is the foreign class, distinct from an
          // unattributed flip which stays drift.
          if (falsifier.value.ownerTaskId !== null && falsifier.value.ownerTaskId !== cardTaskId) {
            foreignOwner = falsifier.value.ownerTaskId;
          }
        }
      }
      if (!delivery && upstream === null) {
        const commit = await lastCommitTouching(withRange, path);
        /*
        STAS-301: an unanswered `git log` used to be reported as "<path> is absent from this history" —
        git never said that. The verdict stays `stale`, the pre-existing fail-closed direction, but the
        detail now says which probe failed instead of asserting a fact nobody observed.
        */
        upstream = commit.ok
          ? (commit.value ?? `${path} is absent from this history`)
          : `${path}'s last commit could not be read (${commit.detail})`;
      }
    }
    attributed.push({ ...violation, delivery, upstream, foreignOwner });
  }
  const evaluatedAt = `Evaluated at ${describeCardGitIdentity(withRange)}.`;

  if (attributed.every((violation) => violation.delivery !== null)) {
    const culprits = [...new Set(attributed.map((violation) => violation.delivery as string))].join(", ");
    return {
      outcome: "premise-invalidated-by-delivery",
      detail: bounded(`Plan premises falsified by this card's own delivery — ${enumerate(attributed)}. Falsified by ${culprits}. ${evaluatedAt} Replanning cannot restore these facts.`),
      promptFingerprint,
      premiseViolations: violations,
    };
  }

  /*
  FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
  The third classification. Reached only when the own-delivery gate above did NOT take every violation
  (at least one flip is not this card's), no violation is unexplained (no genuine drift: every
  remaining flip is either proven foreign or this card's own), and at least one flip is PROVEN foreign.
  Any unattributable or unprovable flip keeps the whole verdict `stale` below — the conservative
  direction this card leaves untouched — so a mixed set of foreign delivery plus real drift still
  refuses loudly and still walks the ladder it earned.

  Where own and foreign flips mix, the foreign arm wins as a STATED disposition: the card can restore
  neither kind of fact, and the foreign arm is the one that must never charge the ladder. The own
  delivery is still named in the sentence so the explanation stays complete.
  */
  const foreignViolations = attributed.filter((violation) => violation.delivery === null && violation.foreignOwner !== null);
  const driftViolations = attributed.filter((violation) => violation.delivery === null && violation.foreignOwner === null);
  if (foreignViolations.length > 0 && driftViolations.length === 0) {
    const foreignCards = [...new Set(foreignViolations.map((violation) => violation.foreignOwner as string))].join(", ");
    const foreignCommits = [...new Set(foreignViolations.flatMap((violation) => (violation.upstream ? [violation.upstream] : [])))].join(", ");
    const ownCulprits = [...new Set(attributed.flatMap((violation) => (violation.delivery ? [violation.delivery] : [])))].join("; ");
    const ownClause = ownCulprits.length > 0 ? ` Part of it is this card's own delivery: ${ownCulprits}.` : "";
    return {
      outcome: "premise-invalidated-by-foreign-delivery",
      detail: bounded(`Plan premises falsified by another card's delivery — ${enumerate(attributed)}. Consumed by ${foreignCards}${foreignCommits.length > 0 ? ` in ${foreignCommits}` : ""}. ${evaluatedAt} This card's plan is not at fault and will not be re-planned for it: amend this card's Plan Premises or re-scope the card.${ownClause}`),
      promptFingerprint,
      premiseViolations: violations,
    };
  }

  const upstreamCulprits = attributed
    .filter((violation) => violation.delivery === null)
    .map((violation) => violation.upstream ?? `${violation.premise.path} is absent from this history`);
  /*
  A mixed premise set refuses loudly, but the refusal also has to say which of its own facts the card
  already delivered: the re-plan this verdict triggers is what re-implements them if the two classes
  are not named separately. The all-delivered case returns above, so this clause only ever appears
  when both classes are present.
  */
  const deliveredCulprits = [...new Set(attributed.flatMap((violation) => (violation.delivery ? [violation.delivery] : [])))].join("; ");
  const alreadyDelivered = deliveredCulprits.length > 0 ? ` Part of it is this card's own delivery: ${deliveredCulprits}.` : "";
  return {
    outcome: "stale",
    detail: bounded(`Plan premise${violations.length === 1 ? "" : "s"} no longer true${violations.length === 1 ? ":" : " —"} ${enumerate(attributed)}. ${evaluatedAt} Falsified by: ${[...new Set(upstreamCulprits)].join("; ")}.${alreadyDelivered}`),
    promptFingerprint,
    premiseViolations: violations,
  };
}
