/*
FNXC:LandingIndexDrift 2026-11-28-20:36 (RUFU-662):
A landing checkout whose index does not describe its HEAD refuses EVERY merge in its project, not
just the one that noticed. Measured 2026-10-14 in two repositories within hours: the `stash`
project carried 33 imported staged files (+153/-781, numstat `0/154`, `0/40`, `0/79` — deletions of
content already durable in HEAD) with an index untouched for ~3 days, and two cards parked
`AUTO_MERGE_RETRY_REJECTED: landing refused: … index does not match HEAD` while three more re-parked
under `In-review stall deadlock: merge-blocker repeated 3x without progress`. The Fusion project hit
the same guard hours earlier with 16 staged files (+195/-2030).

The gate is correct and stays exactly as it is: refusing is the only safe thing to do with an index
whose state nobody owns. What was missing is the CAUSE. Before this module the diagnosis existed only
inside each card's error text, so "which projects are wedged, and is the prescribed cleanup safe?"
required grepping git prose out of unrelated card failures.

This module is the observability half, and nothing else:
  * it classifies the SIGN of the staged delta so the prescribed repair is known to be safe or unsafe
    BEFORE anyone runs it (deleting content that survives in HEAD vs discarding the only copy);
  * it surfaces one card History line per (card, drift episode) per window and one countable audit row
    per merge attempt;
  * it NEVER resets, cleans, restores, or discards. Discarding staged content is a deliberate human
    act — the only repair text here is a pointer to the repair the refusal already prints.

Auto-cleaning was considered and rejected: an index is another agent's or the operator's work-in-
progress, and the difference between "imported deletion of shipped content" and "a commit-in-waiting"
is invisible to git. The sign is what makes the human's decision informed instead of blind.
*/

import type { TaskStore } from "@fusion/core";
import {
  diagnosticSignature,
  logDiagnosticOnce,
  type DiagnosticLogSink,
} from "../util/durable-diagnostic-log.js";
import { emitBoundedRunAudit, type RunAuditLogger } from "../util/emit-bounded-run-audit.js";

/** Run-audit event name. Emitted once per merge attempt that the landing guard refused for this cause. */
export const LANDING_INDEX_DRIFT_EVENT = "merge:landing-index-drift";

/**
 * The canonical half-sentence every landing index-drift refusal carries, quoted verbatim from
 * `describeIndexMismatch` (`merger-ref-update-advance.ts`). It is exported so a downstream lane can
 * recognise a refusal that crossed a stringification boundary (an error rebuilt from stored prose)
 * WITHOUT re-reading git — re-reading is what made this class undiagnosable in the first place.
 */
export const LANDING_INDEX_DRIFT_SENTENCE = "index does not match HEAD";

/**
 * Closed sign vocabulary for a staged delta. Exactly five values are legal; a sign outside this set
 * is a type error, because the operator's question — "does the prescribed cleanup throw away work?" —
 * has no sixth answer.
 *
 * `mixed` and `content-neutral` deliberately state what they are instead of guessing toward the safe
 * side: a delta that both deletes durable content and adds new lines, or that moves no lines at all
 * (mode-only, rename, binary), is not evidence that clearing is safe.
 */
export const LANDING_INDEX_DRIFT_SIGNS = [
  "rewinds-durable-content",
  "carries-new-work",
  "mixed",
  "content-neutral",
  "unmeasurable",
] as const;

export type LandingIndexDriftSign = (typeof LANDING_INDEX_DRIFT_SIGNS)[number];

/**
 * The structured drift state the landing guard reads and attaches to the refusal it throws anyway.
 * This is the payload that turns `landing refused: … index does not match HEAD` from prose into a
 * fact a surface can render, and it is the ONLY carrier that can produce a card History line — a
 * refusal that arrived as text alone has no file count and no sign to state.
 */
export interface LandingIndexDrift {
  /** The checkout at fault. For a workspace land this is the SUB-REPO's checkout, never the root. */
  worktreePath: string;
  /** Which moment read the mismatch, so a pre-landing refusal and a post-advance one stay distinct. */
  stage: string;
  headTree: string;
  indexTree: string;
  stagedFileCount: number;
  driftSign: LandingIndexDriftSign;
}

/** What `git diff --cached --numstat HEAD` totals to; the two numbers the sign is decided from. */
export interface StagedDeltaTotals {
  added: number;
  deleted: number;
}

/**
 * Total a `--numstat HEAD` body.
 *
 * Git prints `<added>\t<deleted>\t<path>`; for a binary entry both numeric fields are `-`. A `-` is
 * zero LINES and the file still counts toward `stagedFileCount` — the count is taken from the
 * name-only read the refusal already lists, so the two reads can never disagree about how many files
 * are staged and a binary-only drift still reports its file with a line delta of zero.
 *
 * A malformed row is skipped rather than counted: half a number must not become a sign.
 */
export function parseNumstatTotals(raw: string): StagedDeltaTotals {
  let added = 0;
  let deleted = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const [addedField, deletedField] = line.split("\t");
    if (addedField === undefined || deletedField === undefined) continue;
    const addedLines = Number(addedField);
    const deletedLines = Number(deletedField);
    if (Number.isFinite(addedLines)) added += addedLines;
    if (Number.isFinite(deletedLines)) deleted += deletedLines;
  }
  return { added, deleted };
}

/**
 * Decide the sign, or state that it could not be decided.
 *
 * `null` is the input for "the read failed" and for an unmergeable index (git cannot diff a stage that
 * holds unmerged entries). Reporting `unmeasurable` rather than defaulting to either sign is the whole
 * point: defaulting toward `rewinds-durable-content` would tell an operator the cleanup is safe on the
 * strength of a failed subprocess.
 */
export function classifyLandingIndexDriftSign(totals: StagedDeltaTotals | null): LandingIndexDriftSign {
  if (!totals) return "unmeasurable";
  const added = Math.max(0, totals.added);
  const deleted = Math.max(0, totals.deleted);
  if (added === 0 && deleted === 0) return "content-neutral";
  if (added === deleted) return "mixed";
  return deleted > added ? "rewinds-durable-content" : "carries-new-work";
}

/**
 * The sign in the operator's words — specifically the words that answer "what does the repair cost?".
 * Kept beside the enum so a new sign cannot ship without its sentence.
 */
const DRIFT_SIGN_OPERATOR_WORDS: Record<LandingIndexDriftSign, string> = {
  "rewinds-durable-content": "deletes content already durable in HEAD",
  "carries-new-work": "carries work that exists only in the index",
  mixed: "both deletes content already durable in HEAD and carries work that exists only in the index",
  "content-neutral": "changes no line content (mode, rename or binary only)",
  unmeasurable: "could not be measured, so its cost is unknown",
};

export function describeLandingIndexDriftSign(sign: LandingIndexDriftSign): string {
  return DRIFT_SIGN_OPERATOR_WORDS[sign];
}

/**
 * Is this value a landing index-drift refusal?
 *
 * True for a typed refusal carrying `indexDrift`, and for anything whose text contains the canonical
 * sentence — a lane holding a stringified failure can still recognise the cause. The typed check is
 * STRUCTURAL on purpose: importing `IntegrationLandingRefusedError` here would make the guard module
 * and this one import each other, and a guard that needs the observer to load is the wrong direction.
 */
export function isLandingIndexDriftRefusal(value: unknown): boolean {
  if (value instanceof Error && value.message.includes(LANDING_INDEX_DRIFT_SENTENCE)) return true;
  if (typeof value === "string") return value.includes(LANDING_INDEX_DRIFT_SENTENCE);
  if (value && typeof value === "object" && "indexDrift" in value) {
    return (value as { indexDrift?: LandingIndexDrift | null }).indexDrift != null;
  }
  return false;
}

/** Read the structured drift off a refusal; `undefined` when the value carries text only. */
export function readLandingIndexDrift(value: unknown): LandingIndexDrift | undefined {
  if (!value || typeof value !== "object" || !("indexDrift" in value)) return undefined;
  const drift = (value as { indexDrift?: LandingIndexDrift }).indexDrift;
  return drift && typeof drift.worktreePath === "string" ? drift : undefined;
}

/** The card History sentence. Names the checkout, the count, the sign, and who may clear it. */
export function landingIndexDriftHistoryLine(drift: LandingIndexDrift): string {
  return (
    `Abandoned staging in the landing checkout ${drift.worktreePath} is blocking every merge in this project: `
    + `${drift.stagedFileCount} staged file(s), ${describeLandingIndexDriftSign(drift.driftSign)}. `
    + `Clearing it is a deliberate act — run the repair from the merge error only if that staged content is yours to discard.`
  );
}

/**
 * Episode identity: `landing-index-drift:` plus a digest over the checkout and the two trees.
 *
 * The trees, not the staged file list, are the episode: after the operator's repair the HEAD tree and
 * the index tree both move, so the next drift in the same checkout is a NEW episode and announces
 * itself again, while the same stuck state re-landing on every retry stays silent. The digest keeps
 * the key short — it is stored on the log entry, and tree hashes never enter a payload.
 */
export function landingIndexDriftDedupeKey(drift: LandingIndexDrift): string {
  return `landing-index-drift:${diagnosticSignature(`${drift.worktreePath}|${drift.headTree}|${drift.indexTree}`)}`;
}

/** Attribution the merge lane's own emitters use; a lane may override it when it has a richer run id. */
export interface LandingIndexDriftAttribution {
  agentId?: string;
  runId?: string;
  phase?: string;
}

export interface SurfaceLandingIndexDriftArgs {
  store: TaskStore & Partial<DiagnosticLogSink>;
  taskId: string;
  /** Names the audit target, matching the `merge:ai-local-sync` precedent. Never a file path. */
  integrationBranch: string;
  error: unknown;
  attribution?: LandingIndexDriftAttribution;
  log?: RunAuditLogger;
}

/**
 * Surface an abandoned-staging refusal once per card per episode, plus one audit row per attempt.
 *
 * Deliberately silent, byte for byte, for anything that is not this cause: an unrelated merge failure
 * must not gain a History line or an audit row from this helper, or the row stops meaning "this
 * project is wedged on its landing checkout". It is also silent for a refusal whose structured drift
 * is missing — a drift read from prose cannot state a file count or a sign, and inventing either
 * would be the false-green this card exists to remove.
 *
 * Never throws and never mutates: no `reset`, `clean`, `restore`, no discard. A missing, throwing,
 * rejecting or hanging History/audit sink changes the refusal, the retry budget, and the lane's
 * outcome by exactly nothing — both seams it writes through are the project's bounded ones
 * (`logDiagnosticOnce`, `emitBoundedRunAudit`).
 */
export async function surfaceLandingIndexDrift(args: SurfaceLandingIndexDriftArgs): Promise<void> {
  if (!args.taskId || !isLandingIndexDriftRefusal(args.error)) return;
  const drift = readLandingIndexDrift(args.error);
  if (!drift) return;

  const agentId = args.attribution?.agentId ?? "merger";
  const runId = args.attribution?.runId ?? `merge-${args.taskId}`;
  const phase = args.attribution?.phase;

  const appended = await logDiagnosticOnce(args.store, args.taskId, {
    action: landingIndexDriftHistoryLine(drift),
    dedupeKey: landingIndexDriftDedupeKey(drift),
    runContext: { runId, agentId },
    onWarn: (message) => args.log?.warn(`[landing-index-drift] history append refused: ${message}`),
  });

  /*
  FNXC:LandingIndexDrift 2026-11-28-20:36 (RUFU-662):
  The outcome enum is CLOSED to two values, and the collapse is deliberate. `logDiagnosticOnce` answers
  only "did a row get written?", so a sink that REFUSED the append is indistinguishable from a windowed
  dedupe at this seam and both report `suppressed-duplicate` — "this attempt added no History line".
  That is honest rather than lossy: the per-attempt row is what keeps the attempts countable either
  way, the append refusal itself is already on the engine log through the warn hook above, and a third
  value would make the row's meaning depend on which seam was asked.
  */
  const outcome = appended ? "surfaced" : "suppressed-duplicate";

  const emitArgs = { ...(args.log ? { log: args.log } : {}) };
  await emitBoundedRunAudit(args.store, {
    taskId: args.taskId,
    agentId,
    runId,
    ...(phase ? { phase } : {}),
    // `git` and not `merge`: RUFU-430 lost every row of an event whose domain was outside the closed
    // set, and the missing NOT NULL `target` is the sibling defect — the branch names it.
    domain: "git",
    mutationType: LANDING_INDEX_DRIFT_EVENT,
    target: args.integrationBranch?.trim() || "integration-branch",
    metadata: {
      taskId: args.taskId,
      // The checkout identifier the operator asked for; never a staged file's path.
      worktreePath: drift.worktreePath,
      stagedFileCount: drift.stagedFileCount,
      driftSign: drift.driftSign,
      outcome,
    },
  }, emitArgs);
}
