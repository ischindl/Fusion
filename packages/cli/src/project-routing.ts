/**
 * Pure project-routing reporting surface for the CLI card-minting commands.
 *
 * FNXC:ProjectRoutingVisibility 2026-09-22-16:37:
 * `fn task create` (and its duplicate/refine siblings) silently filed cards into the central DEFAULT
 * project when the operator stood in a different project's checkout — GEDA-1057/1058 were created in
 * the gedapp project from cwd=git/Fusion, and the only routing hint in the output was an ambiguous
 * relative `.fusion/tasks/<ID>/` path. The fix reported the provenance recorded by `resolveProject()`
 * as a target line, plus a mismatch warning and an interactive confirm. It takes plain data and touches
 * no process state, no store, and no filesystem, which is what lets the acceptance matrix be tested as
 * a unit; the commands own the printing and the prompting.
 *
 * FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572):
 * The mismatch warning and the confirm prompt are DELETED, because the state they fired on can no
 * longer be reached. They existed for exactly one shape: the stored default winning while cwd belonged
 * to a different project. RUFU-572 removed the default from the router — a one-shot command targets
 * `--project` (including the `@default` token) or the current directory — so a cross-project card now
 * requires the operator to have typed the project themselves, and second-guessing that is not this
 * module's job. `evaluateProjectRouting` stays as the single shared target-line formatter so
 * create/duplicate/refine cannot drift, and `unregisteredCwdProjectWarning` stays because that hazard
 * is independent of the default project. With the prompt gone, `--yes` no longer answers a routing
 * question; it keeps parsing and forwarding for its other meanings.
 */

import { join } from "node:path";
import { describeBackendForLog, redactConnectionString, type ResolvedBackend } from "@fusion/core";
import type { ProjectResolutionSource } from "./project-context.js";

/** Everything the report needs; a hand-built context simply omits the provenance field. */
export interface ProjectRoutingInput {
  /** Name of the project that will receive the card. */
  projectName: string;
  /** Absolute path of the project that will receive the card. */
  projectPath: string;
  /** Provenance from `resolveProject()`; undefined keeps today's unreported behavior. */
  resolvedFrom?: ProjectResolutionSource;
}

export interface ProjectRoutingDecision {
  /** The indented `Project:` result line, built once so create/duplicate/refine cannot drift. */
  targetLine: string;
}

/**
 * Sentence-ready provenance labels, ordered like `ProjectResolutionSource`.
 *
 * FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): `default` is gone from the source union — the
 * stored default no longer chooses a target, so there is nothing left to label. `@default` arrives as an
 * explicit flag and is therefore reported as `the --project flag`, which is what the operator actually typed.
 */
const SOURCE_LABELS: Record<ProjectResolutionSource, string> = {
  flag: "the --project flag",
  cwd: "current-directory detection",
  "cwd-fallback": "an unregistered local project in the current directory",
};

/**
 * Decide what a card-minting command says about where the card is going.
 *
 * Reporting is unconditional and nothing else. An explicit `--project` is the operator's own instruction
 * and a `cwd` resolution derived its target from the folder they are standing in, so neither is
 * second-guessed; `cwd-fallback` has its own louder message below.
 */
export function evaluateProjectRouting(input: ProjectRoutingInput): ProjectRoutingDecision {
  const { projectName, projectPath, resolvedFrom } = input;
  const sourceLabel = resolvedFrom ? SOURCE_LABELS[resolvedFrom] : undefined;
  return {
    targetLine: sourceLabel
      ? `  Project: ${projectName}  ${projectPath}  (resolved via ${sourceLabel})`
      : `  Project: ${projectName}`,
  };
}

/**
 * Absolute directory the card actually lives in: `<projectPath>/.fusion/tasks/<taskId>/`.
 *
 * FNXC:ProjectRoutingVisibility 2026-09-22-23:26 (RUFU-269): every card-minting command printed the
 * cwd-relative `Path:   .fusion/tasks/<ID>/`, which is simply false when the card was filed into another
 * project — the operator looks in the directory they are standing in and the card is not there. The
 * absolute path is true by construction, and because that honesty is the point of the fix the helper is
 * shared by `create`, `duplicate` and `refine` instead of formatting the same path three ways.
 *
 * @param {string} projectPath - Absolute resolved project root
 * @param {string} taskId - Created task id
 * @returns {string} Absolute task card directory with a trailing separator
 */
export function cardDirectoryPath(projectPath: string, taskId: string): string {
  return `${join(projectPath, ".fusion", "tasks", taskId)}/`;
}

/**
 * Sentence for the unregistered-cwd local-store fallback: no registered project matched the cwd, so
 * reads and writes land under the folder's own `.fusion/` instead of a registered project. Worded for
 * every board command, since the fallback is shared by reads (`fn task list`) as well as card minting.
 */
export function unregisteredCwdProjectWarning(cwd: string, projectPath: string): string {
  return (
    `⚠ Project routing: no registered Fusion project was found for the current directory (${cwd}). ` +
    "This command will read and write an UNREGISTERED local project under " +
    `${projectPath}/.fusion/ — a card created here lands there, not in a registered project. ` +
    "Register it with `fn project add <name> <path>` or pass `--project <name>` to target a " +
    "registered one."
  );
}

/*
FNXC:BoardBackendIdentity 2026-12-12-16:20 (RUFU-997):
Measured incident: `fn task create` in the production checkout with DATABASE_URL unset booted the
per-user embedded PostgreSQL, minted ids the production board already used (RUFU-928/RUFU-929),
printed `Created RUFU-928` plus the production checkout's card path, and overwrote those ids'
task.json mirrors with foreign card bodies while the authoritative production row stayed intact.
Nothing in the output distinguished it from the good run; only an env var differed. The three
exports below are the CLI's single board-identity surface: one backend-line formatter (replacing
RUFU-795's two ad-hoc `describeBackendForLog(resolveBackend())` lines, which resolved a FRESH
backend instead of the one the store actually booted with), one pure tree-versus-database decision,
and one refusal/confirm text builder. Everything here is pure data-in/text-out so the acceptance
matrix is unit-testable without a database; the probe that gathers the facts lives in commands/task.ts.
*/

/**
 * Name the board database a command actually resolved to, concretely enough to be missed.
 *
 * External mode reuses `describeBackendForLog` so the migration-override and direct-session
 * facts stay one spelling. Embedded mode CANNOT: that formatter's embedded branch is one fixed
 * sentence that discards the runtime URL the lifecycle produced, so this formatter redacts and
 * prints `backend.runtimeUrl` itself — otherwise the "name the board" requirement is unmet
 * exactly where it matters (the incident's board was the embedded one). `undefined` backend
 * (test-injected or hand-built context) returns "": no line, no gate — a context that does not
 * know its board must not pretend otherwise.
 *
 * Never emits a password: every URL fragment goes through `redactConnectionString`.
 */
export function describeBoardBackendLine(backend: ResolvedBackend | undefined): string {
  if (!backend) return "";
  if (backend.mode === "embedded") {
    const target = backend.runtimeUrl
      ? redactConnectionString(backend.runtimeUrl)
      : "DATABASE_URL unset";
    return `Board: embedded backend - the personal per-user PostgreSQL cluster, started only because DATABASE_URL is unset: ${target}`;
  }
  return `Board: ${describeBackendForLog(backend)}`;
}

/** The closed verdict set of the tree-versus-database decision. */
export type BoardTreeOwnershipVerdict = "unknown" | "fresh-tree" | "owned" | "foreign-tree" | "id-collision";

/**
 * One sampled mirror directory, with the two facts the decision needs from the store side.
 *
 * - `parseable: false` marks an unreadable/unparsable `task.json`; such mirrors are SKIPPED and
 *   never counted, because a corrupt mirror must never lock a legitimate rewrite.
 * - `present: false` marks an id the resolved store's presence read omitted. A soft-delete
 *   tombstone counts as PRESENT (the presence predicate returns tombstones rather than hiding
 *   them), so archive/soft-delete stragglers in this tree never read as foreign-board evidence.
 * - `createdAtMismatch: true` marks a present id whose row creation time disagrees with the
 *   mirror's at whole-second granularity; that also counts as disagreement.
 */
export interface SampledMirror {
  id: string;
  parseable: boolean;
  present: boolean;
  createdAtMismatch?: boolean;
}

export interface BoardTreeOwnershipInput {
  /** The booted backend's mode; `undefined` = unknown, never gated. */
  mode: "embedded" | "external" | undefined;
  /** Newest-first sample of the tree's card mirrors (the probe owns sampling; this stays pure). */
  sampledMirrors: SampledMirror[];
  /** The id this command is about to mint; a disagreeing mirror at exactly this id is a 1-of-1 collision. */
  mintedId?: string;
  /** True when the store's allocator has committed sequences PAST the tree's newest — the tree may be a stale snapshot of THIS board. */
  allocatorAhead?: boolean;
  /** FUSION_ALLOW_FOREIGN_BOARD_TREE=1: degrades a refusal to a warning, never upgrades one. */
  override?: boolean;
}

export interface BoardTreeOwnershipDecision {
  verdict: BoardTreeOwnershipVerdict;
  /** True when the command must stop BEFORE mutating. The override downgrades a refusal to a warning. */
  refuse: boolean;
  /** The disagreeing ids, newest-first, for the refusal text. */
  disagreeingIds: string[];
}

function mirrorDisagrees(mirror: SampledMirror): boolean {
  return !mirror.present || mirror.createdAtMismatch === true;
}

/**
 * Decide whether this checkout's card mirrors belong to the database the command resolved to.
 *
 * The unanimity rule is the design's centre: `foreign-tree` fires only when EVERY parseable
 * sampled mirror disagrees AND the store's allocator is not ahead of the tree's newest sequence.
 * A single agreeing mirror (a soft-delete tombstone, an archive straggler, a partially pruned
 * tree) collapses the verdict to `owned` — a false refusal on a live lane is as damaging as the
 * silence this card fixes, so the gate demands unanimous evidence. Only `embedded` mode is ever
 * gated: an external backend is the operator's explicit DATABASE_URL and an unknown backend is
 * a context that cannot answer, and neither may be refused on this evidence.
 */
export function evaluateBoardTreeOwnership(input: BoardTreeOwnershipInput): BoardTreeOwnershipDecision {
  const { mode, sampledMirrors, mintedId, allocatorAhead, override } = input;
  if (mode !== "embedded") {
    return { verdict: "unknown", refuse: false, disagreeingIds: [] };
  }
  const counted = sampledMirrors.filter((mirror) => mirror.parseable);
  if (counted.length === 0) {
    // A fresh project has no mirrors to disagree with; nothing to decide.
    return { verdict: "fresh-tree", refuse: false, disagreeingIds: [] };
  }
  const disagreeing = counted.filter(mirrorDisagrees);
  const disagreeingIds = disagreeing.map((mirror) => mirror.id);
  if (mintedId && disagreeing.some((mirror) => mirror.id === mintedId)) {
    // A mirror at the exact id being minted that describes another card is the RUFU-928/929
    // shape: 1-of-1, no unanimity threshold.
    return { verdict: "id-collision", refuse: override !== true, disagreeingIds };
  }
  if (disagreeing.length === counted.length && allocatorAhead !== true) {
    return { verdict: "foreign-tree", refuse: override !== true, disagreeingIds };
  }
  return { verdict: "owned", refuse: false, disagreeingIds };
}

/** Environment variable that degrades a foreign-board refusal to a warning (the deliberate-case door). */
export const FOREIGN_BOARD_OVERRIDE_ENV = "FUSION_ALLOW_FOREIGN_BOARD_TREE";

export interface BoardOwnershipRefusalFacts {
  /** The booted backend identity; rendered through `describeBoardBackendLine` so the line cannot drift. */
  backend: ResolvedBackend | undefined;
  /** Absolute path of the tree whose mirrors disagreed. */
  treePath: string;
  /** The disagreeing ids (from the decision). */
  disagreeingIds: string[];
  /** The tree's newest id per prefix, so the operator can see the sequence the tree stopped at. */
  newestPerPrefix: Array<{ prefix: string; id: string; sequence: number }>;
  /** The store allocator's own high-water state for the tree's prefix, when it answered. */
  allocator?: { prefix: string; nextSequence: number };
  /** Set when the command was minting: the id whose mirror collided. */
  mintedId?: string;
  verdict: "foreign-tree" | "id-collision";
}

/**
 * Build the refusal/confirm sentence. It must name: the resolved backend WITH instance identity;
 * the tree path; the disagreeing ids and the tree's newest id per prefix; the allocator's own
 * nextSequence for that prefix when it answered (absent state must never fail the command, so it
 * is simply omitted); that the board the operator actually runs already knows those ids; the
 * remedy (run with the same environment as the service that owns this board — its
 * EnvironmentFile, meaning DATABASE_URL and DATABASE_MIGRATION_URL when the runtime URL is a
 * pooler — then verify with `fn task list`); and the explicit override. The operator's private
 * file paths never enter shipped source: the remedy names the mechanism (the service unit's
 * EnvironmentFile), not one operator's file.
 */
export function describeBoardOwnershipRefusal(facts: BoardOwnershipRefusalFacts): string {
  const lines: string[] = [];
  const backendLine = describeBoardBackendLine(facts.backend);
  if (backendLine) lines.push(backendLine);
  lines.push(
    facts.verdict === "id-collision"
      ? `Board write refused: card ${facts.mintedId ?? facts.disagreeingIds[0]} is being minted, but this checkout already holds a DIFFERENT card in that id's folder.`
      : "Board write refused: this checkout's card mirrors belong to a different board than the database this command resolved to.",
  );
  lines.push(`  Tree: ${facts.treePath}`);
  if (facts.disagreeingIds.length > 0) {
    lines.push(`  Ids the resolved board does not know (or whose row disagrees): ${facts.disagreeingIds.join(", ")}`);
  }
  for (const newest of facts.newestPerPrefix) {
    lines.push(`  Tree's newest ${newest.prefix} id: ${newest.id} (sequence ${newest.sequence})`);
  }
  if (facts.allocator) {
    lines.push(`  This board's id allocator for ${facts.allocator.prefix} sits at nextSequence ${facts.allocator.nextSequence}.`);
  }
  lines.push(
    "  The board you actually run - the one that owns this checkout's card mirrors - already knows these card ids. " +
    "Writing here would mint duplicate ids into a board nobody operates and overwrite the mirrors of the real cards.",
  );
  lines.push(
    "  Remedy: run this command with the same environment as the service that owns this board " +
    "(its EnvironmentFile: DATABASE_URL, and DATABASE_MIGRATION_URL when the runtime URL is a pooler), " +
    "then verify with `fn task list`.",
  );
  lines.push(
    `  Deliberate override: ${FOREIGN_BOARD_OVERRIDE_ENV}=1 proceeds anyway. ` +
    "Note: --yes does NOT override this refusal.",
  );
  return lines.join("\n");
}

/** The interactive confirm question paired with the refusal text (TTY-only; non-interactive refuses). */
export function boardOwnershipConfirmPrompt(): string {
  return "Proceed against the resolved board anyway? [y/N] ";
}
