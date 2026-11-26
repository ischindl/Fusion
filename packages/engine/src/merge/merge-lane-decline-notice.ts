/*
FNXC:MergeLaneDecline 2026-11-24-20:29 (RUFU-604):
The refusal-authoring seam on the engine side: a merge lane that refuses writes a RECORD, and only then a
log line.

Before this, a refusal was an `engineLog` sentence and nothing else, which is why the board could show a
green card while a lane was refusing it. RUFU-558's merge item refused at 2026-11-21T23:48:08Z and its
review work item closed `succeeded` at 23:48:12; RUFU-760's pair is 00:00:45 and 00:00:49. Six greens, zero
reviewer sessions, every following merge item `failed`. A record on the card is what makes the next green
answerable: the decline names the gate, the reason, and the row it was about, and it stays open until a row
is actually authored.

The notice is BOUNDED per episode (`mergeLaneDeclineEpisodeId`), never per pass: a sustained refusal has to
stay countable without becoming a mailbox flood, which is the same shape RUFU-318 and RUFU-372 had to learn.
Nothing here can fail the refusal it records - every write is best-effort around the caller's own durable
park, and no lane's decision changes because a notice sink exploded.
*/
import {
  declineFromGateRelease,
  evaluateGateRelease,
  isStaleContentApprovalBlocker,
  mergeLaneDeclineEpisodeId,
  mergeLaneDeclineRemedy,
  readMergeLaneDecline,
  requiresContentReviewProof,
  withMergeLaneDecline,
  type MergeLaneDecline,
  type MergeLaneDeclineCode,
  type RunMutationContext,
  type Task,
  type TaskStore,
} from "@fusion/core";

/*
 * The narrow seams this seam actually needs. Core owns no MessageStore, so the mailbox is one method with
 * an idempotency key - the same shape `TaskDeleteNoticeMailbox` uses - and a test fake is two lines.
 */
/*
 * `updateTaskAtomic` is optional because the seam must stay usable against a minimal fake, but wherever a real
 * store offers it the refusal is written through it - see the live-row note in `writeDecline`.
 */
export type MergeLaneDeclineStore =
  & Pick<TaskStore, "updateTask" | "logEntry">
  & Partial<Pick<TaskStore, "updateTaskAtomic">>;

export type MergeLaneDeclineMailbox = {
  sendMessageOnce(input: { subject: string; body: string }, idempotencyKey: string): Promise<unknown>;
};

export type RecordMergeLaneDeclineInput = {
  store: MergeLaneDeclineStore;
  task: Task;
  /** The refusal sentence the lane is about to write, used only to classify WHICH refusal it is. */
  reason: string;
  at?: string;
  runContext?: RunMutationContext;
  /** The mailbox, injected rather than reached for: a host with no message store simply gets no notice. */
  mailbox?: MergeLaneDeclineMailbox;
};

/**
 * Classifies a refusal WITHOUT deciding it, from the door's own named-constant sentences. Every arm mirrors a
 * classifier the lane already uses, so no new refusal is invented here; the CODE is what consumers read
 * afterwards, never the sentence again.
 */
export function declineCodeFromRefusal(reason: string): MergeLaneDeclineCode | undefined {
  if (isStaleContentApprovalBlocker(reason)) return "stale-content";
  if (reason.includes("no provable approval for the content being merged")) return "unprovable-content";
  if (reason.includes("without a verified callback receipt")) return "waiver-unverified";
  if (reason.includes("was not approved") || reason.includes("has no result recorded")) return "gate-not-approved";
  if (reason.includes("re-review budget")) return "revision-budget-exhausted";
  return undefined;
}

/*
 * The gate a refusal is about, read off the card's own evidence rather than guessed. The required-gate set
 * needs the workflow IR, which the merge lanes do not hold at refusal time, so the candidate list is derived
 * from the rows themselves.
 *
 * A CONTENT refusal is about the latest gate whose evidence binds content - asking the authority without the
 * content facts would answer `released` and lose the gate name, which is the exact disconnect RUFU-604 is
 * about. An EVIDENCE refusal is about the first gate the shared authority itself refuses. Anything left over
 * stays UNDEFINED rather than defaulting to a plausible-sounding gate: a record naming the wrong gate is
 * worse than one admitting it does not know, because the next lane would withhold or re-run the wrong thing.
 */
function refusedGate(task: Task, code: MergeLaneDeclineCode): string | undefined {
  const rows = task.workflowStepResults ?? [];
  const contentBinding = [...rows].reverse().filter((r) => requiresContentReviewProof(r.workflowStepId, r));
  if (code === "stale-content" || code === "history-diverged" || code === "unprovable-content" || code === "waiver-unverified") {
    return contentBinding[0]?.workflowStepId;
  }
  for (const row of contentBinding) {
    if (!evaluateGateRelease(task, { workflowStepId: row.workflowStepId }).releases) return row.workflowStepId;
  }
  return undefined;
}

/**
 * The seam's own wall-clock bound. A refusal may never be delayed by the record that describes it: the
 * engine's bounded retry clock is running while this runs, and a sink that never settles would convert a
 * visible refusal into a wedged lane - the failure RUFU-558's card already survived once as a stall.
 */
export const MERGE_LANE_DECLINE_NOTICE_BOUND_MS = 2_000;

/*
FNXC:MergeLaneDecline 2026-11-25-15:40 (RUFU-604 Step 4):
A reroute the lane refused is authored here rather than classified from a sentence, because this refusal has
no blocker sentence to read: the reroute returns a STRUCTURED reason, and the card keeps its stale-content
blocker untouched. RUFU-760's measured trace is exactly this shape — the self-healing re-seed was refused
`active-continuation` and nothing on the card said a re-review had been asked for and denied, while the merge
door went on refusing the same content every pass.

Only the reasons that refuse a RE-REVIEW are recorded. `not-singular` and `operator-held` are ownership
verdicts (the card is not this lane's to touch) and `no-progress` is an inability to measure, so recording
those would blame the card for a fact about the lane.
*/
export type MergeLaneRerouteRefusal = "active-continuation" | "no-review-route";

/** Author the record for a refused re-review, through the same write, History line, and notice as a door refusal. */
export function recordMergeLaneRerouteDecline(
  input: Omit<RecordMergeLaneDeclineInput, "reason"> & { gate: string; refusal: MergeLaneRerouteRefusal },
): Promise<MergeLaneDecline | undefined> {
  const row = (input.task.workflowStepResults ?? []).filter((r) => r.workflowStepId === input.gate).at(-1);
  const decline: MergeLaneDecline = {
    code: "reroute-declined",
    gate: input.gate,
    at: input.at ?? new Date().toISOString(),
    ...(row?.startedAt || row?.status
      ? { row: { ...(row.startedAt ? { startedAt: row.startedAt } : {}), ...(row.status ? { status: row.status } : {}) } }
      : {}),
    topology: input.task.workspaceWorktrees?.length ? "workspace" : "singular",
    episodeId: mergeLaneDeclineEpisodeId({
      taskId: input.task.id,
      code: "reroute-declined",
      gate: input.gate,
      rowStartedAt: row?.startedAt,
    }),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), MERGE_LANE_DECLINE_NOTICE_BOUND_MS);
    timer.unref?.();
  });
  return Promise.race([bound, writeDecline(input, decline)]).finally(() => clearTimeout(timer));
}


/**
 * Writes the decline and its notice. Returns the record when a NEW episode was opened, undefined when the
 * card already carries this exact decline (idempotent repeat), the refusal is not a decline at all, or the
 * seam ran out of its own bound - each of those leaves the caller's refusal exactly as it was.
 */
export function recordMergeLaneDecline(
  input: RecordMergeLaneDeclineInput,
): Promise<MergeLaneDecline | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), MERGE_LANE_DECLINE_NOTICE_BOUND_MS);
    timer.unref?.();
  });
  // A late settlement after the bound is swallowed: the refusal already stands without it.
  return Promise.race([bound, recordMergeLaneDeclineInner(input)]).finally(() => clearTimeout(timer));
}

async function recordMergeLaneDeclineInner(
  input: RecordMergeLaneDeclineInput,
): Promise<MergeLaneDecline | undefined> {
  const code = declineCodeFromRefusal(input.reason);
  if (!code) return undefined;
  const gate = refusedGate(input.task, code);
  const row = gate ? (input.task.workflowStepResults ?? []).filter((r) => r.workflowStepId === gate).at(-1) : undefined;
  const decision = evaluateGateRelease(input.task, { workflowStepId: gate ?? code });

  const decline = declineFromGateRelease(decision, {
    taskId: input.task.id,
    at: input.at ?? new Date().toISOString(),
    code,
    ...(gate ? { gate } : {}),
    ...(row?.startedAt || row?.status
      ? { row: { ...(row.startedAt ? { startedAt: row.startedAt } : {}), ...(row.status ? { status: row.status } : {}) } }
      : {}),
    topology: input.task.workspaceWorktrees?.length ? "workspace" : "singular",
    ...(row?.verdict ? { lastVerdict: String(row.verdict) } : {}),
  });
  if (!decline) return undefined;

  return writeDecline(input, decline);
}

/**
 * The shared durable half: patch the card, narrate the refusal on its History, and offer one notice per
 * episode. Both authoring shapes — a door blocker classified from its sentence and a reroute refused by
 * structure — land through here so the three surfaces can never disagree about the same refusal.
 */
async function writeDecline(
  input: Omit<RecordMergeLaneDeclineInput, "reason">,
  decline: MergeLaneDecline,
): Promise<MergeLaneDecline | undefined> {
  const patch = withMergeLaneDecline(input.task, decline);
  if (!patch) return undefined; // the same episode already stands; re-noticing is the failure mode

  /*
  FNXC:MergeLaneDecline 2026-11-25-16:20 (RUFU-604 Step 4):
  The patch is key-level (`sourceMetadataPatch`), so it cannot clobber another lane's key - but the episode
  identity check inside `withMergeLaneDecline` is what decides whether to write at all, and that check has to
  run against the LIVE row. Two shapes make that load-bearing here: a record another lane already wrote since
  this sweep read its candidate would otherwise be re-noticed, and a record that a fresh evidence row had
  already retired (`clearedMergeLaneDeclinePatch`) would be resurrected by a caller holding a pre-clearance
  copy. `updateTaskAtomic` re-runs the decision on the live row; `updateTask` remains for stores that own no
  atomic seam. The reroute this refusal reports already prefers the same primitive for the same reason.
  */
  try {
    let wrote = false;
    if (input.store.updateTaskAtomic) {
      await input.store.updateTaskAtomic(input.task.id, (live: Task) => {
        const livePatch = withMergeLaneDecline(live, decline);
        if (!livePatch) return null;
        wrote = true;
        return livePatch;
      });
      // The live row already carries this episode: no record, no History line, no second notice.
      if (!wrote) return undefined;
    } else {
      await input.store.updateTask(input.task.id, patch);
    }
  } catch {
    // The caller's own park write is what refuses the card; a record that cannot land must not change that.
    return undefined;
  }

  try {
    await input.store.logEntry(
      input.task.id,
      `[merge-lane-decline] ${input.task.id}: gate '${decline.gate ?? "unnamed"}' refused (${decline.code}) `
      + `- ${mergeLaneDeclineRemedy(decline.code)}`,
      undefined,
      input.runContext,
    );
  } catch {
    /* the record on the card is the durable half; a dead log sink cannot unwrite it */
  }

  if (input.mailbox) {
    try {
      // One notice per episode: the key is the episode identity, so a sustained refusal stays countable.
      await input.mailbox.sendMessageOnce(
        {
          subject: `${input.task.id}: merge lane refused (${decline.code})`,
          body: `Gate '${decline.gate ?? "unnamed"}' is refusing the merge: ${mergeLaneDeclineRemedy(decline.code)}.`,
        },
        `system:merge-lane-decline:${decline.episodeId}`,
      );
    } catch {
      /* a mailbox outage leaves the record and the History line standing */
    }
  }
  return decline;
}

/** True when a card claims progress while its refusal still stands - the green that was never earned. */
export function cardCarriesOpenDecline(task: Task): MergeLaneDecline | undefined {
  const decline = readMergeLaneDecline(task);
  return decline;
}
