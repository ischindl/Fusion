/*
 * FNXC:WorkspaceFinalization 2026-12-04-05:00 (RUFU-653):
 * Durable recording of an ALREADY-LANDED workspace main checkout.
 *
 * SANE-400 proved containment in git and got `main_checkout_edit` anyway. The fix's other half is what a
 * human can read afterward: a guard that accepts on a measurement nobody can inspect leaves the next
 * reader with "the guard let a main-checkout commit through" and no way to tell landing from a hole.
 * So the observation gets two surfaces, from one measurement:
 *
 * - `sourceMetadata.mainCheckoutLanded`, written at KEY level (`sourceMetadataPatch`, never a
 *   whole-object `sourceMetadata` write, which would clobber the episodes other lanes own), carrying
 *   counts and the source label only. It is an EPISODE RECORD, not a delivery verdict: nothing reads it
 *   to settle a card. The reconcile-side discharge `evaluateWorkspaceReconcileDischarge` stays the only
 *   predicate that may settle delivery, and `entry.landedSha` / `mergeDetails.workspaceLandedShas` stay
 *   the merge lane's to write. An episode that claimed either would be a second delivery predicate
 *   wearing a metadata field, and a squash merge recorded here that never happened would outlive the
 *   guard that measured it.
 * - one History line naming both tips with their shas, the repository, and where the checkout was found,
 *   because run-audit is counts-only and no board surface can read it.
 *
 * Neither surface may fail the completion it reports: the work is already accepted, and refusing after
 * acceptance would strand a delivered card on a telemetry error. Both writes are therefore contained.
 */
import type { Task, TaskStore } from "@fusion/core";
import { executorLog } from "../logger.js";
import type { EngineRunContext } from "../util/run-audit.js";
import type { MainCheckoutLandedProof } from "./worktree-verify-invariants.js";

/** Durable episode key. Key-level patch only; the value shape is closed to the fields below. */
export const MAIN_CHECKOUT_LANDED_EPISODE_KEY = "mainCheckoutLanded";

/*
FNXC:WorkspaceFinalization 2026-12-04-05:14 (RUFU-653):
Every episode in this namespace says WHO wrote it (`planAdmissionStall` names its sweep, `wipAdmissionStall`
names its gate), because a metadata key with no author cannot be attributed after the fact once two lanes
could plausibly have written it. `source` is that author token and it is a constant, never a measurement:
it can only ever read `main_checkout_landed`, which is what tells the guard's containment proof apart from
a landing record the merge lane wrote. Step 5 prescribed this field and the first implementation dropped it.
*/
export const MAIN_CHECKOUT_LANDED_EPISODE_SOURCE = "main_checkout_landed";

/** Dedupe floor for the History line: a retry storm over an unchanged measurement says it once. */
const LANDED_HISTORY_FLOOR_MS = 15 * 60 * 1000;

type MainCheckoutLandedEpisode = {
  repos: string[];
  repoCount: number;
  commitCount: number;
  checkoutSource: string;
  firstAt: string;
  lastAt: string;
  /** Author token; always `MAIN_CHECKOUT_LANDED_EPISODE_SOURCE`. */
  source: typeof MAIN_CHECKOUT_LANDED_EPISODE_SOURCE;
};

function short(sha: string | null): string {
  return sha ? sha.slice(0, 8) : "unresolved";
}

/** One member clause of the History sentence: what was measured, where, and against which two tips. */
function describeMember(member: MainCheckoutLandedProof["members"][number], branchRef: string): string {
  const where = member.checkoutSource === "git-registration"
    ? "git's registered main checkout"
    : "the configured member path (unproven registration)";
  const commits = member.commits.map((sha) => short(sha)).join(", ");
  return `${member.repo}: ${member.commits.length} task-attributed commit(s) [${commits}] already contained in both ${branchRef} at ${short(member.branchTip)} and this checkout's HEAD at ${short(member.mainHead)}, measured at ${member.checkoutPath ?? "an unreadable path"} (${where})`;
}

/** Build the History sentence. Exported so its wording is testable without a full completion run. */
export function formatMainCheckoutLandedHistory(proof: MainCheckoutLandedProof, task: Task): string {
  const branchOf = (repo: string) => task.workspaceWorktrees?.[repo]?.branch ?? task.branch ?? `fusion/${task.id}`;
  const members = proof.members.map((member) => describeMember(member, branchOf(member.repo))).join("; ");
  return `Workspace main checkout already held this delivery, so completion was accepted: ${members}. `
    + `This is a landing, not a direct edit of the shared checkout: the commits are on the reviewable branch, `
    + `nothing was moved, restored, or re-landed, and no landing was recorded here.`;
}

/**
 * Record the observation. Idempotent per measurement on the History surface (deduped by a signature over
 * repos + commit count + source), and an overwrite at the episode key by identical content.
 */
export async function recordMainCheckoutLanded(input: {
  store: TaskStore;
  taskId: string;
  task: Task;
  proof: MainCheckoutLandedProof;
  runContext?: EngineRunContext;
}): Promise<void> {
  const { store, taskId, task, proof, runContext } = input;
  const now = new Date().toISOString();
  const prior = (task.sourceMetadata as Record<string, unknown> | null | undefined)?.[MAIN_CHECKOUT_LANDED_EPISODE_KEY] as
    { firstAt?: unknown } | undefined;
  const episode: MainCheckoutLandedEpisode = {
    repos: proof.repos,
    repoCount: proof.repoCount,
    commitCount: proof.commitCount,
    checkoutSource: proof.checkoutSource,
    source: MAIN_CHECKOUT_LANDED_EPISODE_SOURCE,
    // An episode that cannot say when it started cannot tell a fresh landing from a weeks-old one, and a
    // repeated fn_task_done over the same state must not restart the clock.
    firstAt: typeof prior?.firstAt === "string" ? prior.firstAt : now,
    lastAt: now,
  };

  try {
    await store.updateTask(taskId, {
      sourceMetadataPatch: { [MAIN_CHECKOUT_LANDED_EPISODE_KEY]: episode },
    }, runContext);
  } catch (error) {
    // Never fail the completion over its own telemetry, but never silently either.
    executorLog.warn(`${taskId}: could not record the already-landed main-checkout episode: ${error instanceof Error ? error.message : String(error)}`);
  }

  const sentence = formatMainCheckoutLandedHistory(proof, task);
  const signature = `main-checkout-landed:${proof.checkoutSource}:${proof.repos.join(",")}:${proof.commitCount}`;
  try {
    const onceCapable = store as unknown as {
      logEntryOnce?: (id: string, opts: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => Promise<boolean>;
    };
    if (typeof onceCapable.logEntryOnce === "function") {
      await onceCapable.logEntryOnce(taskId, { action: sentence, dedupeKey: signature, windowMs: LANDED_HISTORY_FLOOR_MS });
    } else {
      await store.logEntry(taskId, sentence, undefined, runContext);
    }
  } catch (error) {
    executorLog.warn(`${taskId}: could not narrate the already-landed main-checkout acceptance: ${error instanceof Error ? error.message : String(error)}`);
  }
}
