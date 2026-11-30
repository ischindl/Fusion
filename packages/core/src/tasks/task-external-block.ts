import { redactSecrets } from "../secrets/redact-secrets.js";
import type { Task } from "../types.js";

export const EXTERNAL_BLOCK_STATUS = "blocked" as const;
export const EXTERNAL_BLOCK_PAUSE_REASON = "external-block" as const;

export type TaskExternalBlockOrigin =
  | "host-environment"
  | "model-provider"
  | "credentials"
  | "network"
  | "third-party-service"
  | "project-configuration"
  /*
  FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
  The seventh origin, and the only one whose remedy is a human CLOSE rather than a repaired
  environment. Measured 2026-10-12: eight cards whose own title/PROMPT.md said "already delivered /
  OPERATOR-ONLY / DO-NOT-DISPATCH" carried no durable engine state, so every planning poll and
  executor rediscovery re-admitted them — 63 to 2,038 agent-log rows each, each dispatch spending a
  real session plus one slot of the global running-agent cap that throttles planning for ~326 waiting
  cards. The six existing origins all mean "a machine condition must be repaired"; none of them can
  be written for "the work is already delivered and only a human may retire this card", because
  `classifyExternalObstacle` recognizes no host/network/provider/credential signal in that sentence
  and the honest exit is then refused ("not authorized to freeze the card") and the card loops.

  Prose is NEVER admission evidence. This origin is writable only through the explicit declaration
  surfaces (`fn_task_done({operatorClose: true})`, `fn_task_park_for_operator`); no lane ever derives
  it from a title, a PROMPT.md sentence, or any other diagnostic text.
  */
  | "operator-closure";

/**
 * FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
 * The canonical code carried by the `operator-closure` origin. One spelling so the dashboard notice,
 * the run-audit row, and every refusal sentence quote the same token an operator can grep.
 */
export const OPERATOR_CLOSE_REQUIRED = "OPERATOR_CLOSE_REQUIRED" as const;

/**
 * FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
 * The disposition sentence rendered on the card and quoted by every lever that refuses to lift this
 * park. It must name BOTH the disposition and the operator action that clears it, because the whole
 * point of the park is that no agent has a door — an operator who cannot see the door presses Retry
 * on a card that will not move and concludes the badge is a bug.
 */
export const OPERATOR_CLOSURE_MESSAGE =
  "Already delivered/withdrawn - operator action required: Retry on the Blocked panel re-admits this card; otherwise close it." as const;

/**
 * FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
 * The one sentence an agent-facing lever returns when it refuses to lift a closure park. Kept beside
 * the disposition sentence rather than spelled at each of the unpause/retry transports, so the five
 * human-facing transports (tool, pi extension, CLI, dashboard route, Retry surfaces) cannot drift
 * into five different remedies — a wrong remedy is worse than none, it sends the operator to a
 * button that leaves the fence standing.
 */
export const OPERATOR_CLOSURE_CLEAR_ACTION =
  "Blocked-panel Retry (or closing the card) is the only lever that clears this park - unpause and retry are refused by design." as const;

/*
FNXC:ExternalBlock 2026-09-13-06:25:
A proven-repeating dependency-init failure against an unchanged worktree is operator-recoverable
project configuration state. It deliberately bypasses narrow message-sniffing classification because
its durable engine evidence, not diagnostic prose, authorizes the freeze.

FNXC:ExternalBlock 2026-08-28-03:48:
An obstacle outside the worktree freezes the task at its exact durable resume point. The patch must
retain column, steps, current step, worktree, and branch, and must not write userPaused because an
external block is operator-recoverable lifecycle state rather than an operator-authored pause.
*/
export interface TaskExternalBlockReport {
  verifiedCondition: string;
  stopReason: string;
  unimplementedWork: string;
  unblockCondition: string;
}

export interface TaskExternalBlock {
  origin: TaskExternalBlockOrigin;
  code: string;
  message: string;
  source: "agent-declaration" | "session-failure" | "dependency-readiness";
  blockedAt: string;
  resume: {
    column: string;
    nodeId?: string;
    currentStep: number;
    worktree?: string;
    branch?: string;
  };
  /** Optional for legacy rows; consumers derive a conservative report when absent. */
  report?: TaskExternalBlockReport;
}

const REPORT_FIELD_MAX_LENGTH = 320;
const UNSAFE_REPORT_CONTENT = /\b(?:system prompt|tool (?:output|log)|stack trace|\bat \S+ \([^)]*:\d+:\d+\))/i;

function fallbackReport(block: Pick<TaskExternalBlock, "origin" | "code">): TaskExternalBlockReport {
  const condition = `${block.origin} limitation (${block.code || "UNCLASSIFIED"})`;
  return {
    verifiedCondition: `Fusion verified an external ${condition}.`,
    stopReason: "The task is safely paused to preserve its current execution state.",
    unimplementedWork: "Remaining implementation work was not performed.",
    unblockCondition: `Resolve the ${condition} and retry the task.`,
  };
}

function sanitizeReportField(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const sanitized = redactSecrets(value.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim()).slice(0, REPORT_FIELD_MAX_LENGTH).trim();
  return sanitized.length > 0 && !UNSAFE_REPORT_CONTENT.test(sanitized) ? sanitized : fallback;
}

/**
 * FNXC:ExternalBlockMailbox 2026-09-22-02:24:
 * External-block reports are the only operator-facing evidence persisted with a freeze. Bound and
 * redact every field here so legacy and new delivery paths cannot serialize prompts, logs, stacks,
 * or credentials while lifecycle writers retain their existing freeze-only authority.
 */
export function buildTaskExternalBlockReport(
  block: Pick<TaskExternalBlock, "origin" | "code">,
  report?: Partial<TaskExternalBlockReport>,
): TaskExternalBlockReport {
  const fallback = fallbackReport(block);
  return {
    verifiedCondition: sanitizeReportField(report?.verifiedCondition, fallback.verifiedCondition),
    stopReason: sanitizeReportField(report?.stopReason, fallback.stopReason),
    unimplementedWork: sanitizeReportField(report?.unimplementedWork, fallback.unimplementedWork),
    unblockCondition: sanitizeReportField(report?.unblockCondition, fallback.unblockCondition),
  };
}

export function isTaskExternallyBlocked(task: Pick<Task, "status" | "externalBlock">): boolean {
  return task.status === EXTERNAL_BLOCK_STATUS && task.externalBlock !== undefined;
}

/**
 * The terminal-until-human disposition, read from the FENCE FIELD alone.
 *
 * FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
 * Deliberately NOT {@link isTaskExternallyBlocked}. That predicate is a conjunction over
 * `status === "blocked"` and `externalBlock !== undefined`, and the conjunction is the defect this
 * card removes: `pauseTaskImpl` clears the pause mirror on unpause and additionally wipes `status`
 * in the WIP and review lanes without ever consulting `externalBlock`, so a half-cleared row loses
 * both the operator badge and all thirty-six `isTaskExternallyBlocked` guards while the fence JSON
 * survives. A disposition whose only admission lever is a mirror an agent can erase is not a
 * disposition.
 *
 * So the fence field is the source of truth and `paused`/`status` are mirrors of it. Every admission,
 * capacity, review-lane, and self-healing surface consumes THIS predicate; none may re-derive the
 * origin from a string or read the pause flag as a proxy. Consequence enforced by
 * `operator-closure-fence-integrity.test.ts`: no lever may leave a row carrying `externalBlock`
 * with `paused` unset, because such a row still reads as parked here.
 */
export function isOperatorClosureDisposition(task: Pick<Task, "externalBlock">): boolean {
  return task.externalBlock?.origin === "operator-closure";
}

/** Who authored a standing pause, as the outside-workflow closure ladder must read it. */
export type ClosurePauseHold = "none" | "operator" | "engine" | "unattributed";

/**
 * Attribute a standing pause to the authority that authored it, reading the FENCE FIELD and never the
 * mirror alone.
 *
 * FNXC:OutsideWorkflowClosure 2026-11-30-17:54 (RUFU-1273):
 * The closure ladder refused on `task.paused === true`, which asks the mirror who decided — and the
 * mirror cannot answer. Measured 2026-11-30 on twelve cards whose `merge_details.commitSha` is an
 * ancestor of `main`: all twelve carried
 * `{origin:"host-environment", source:"session-failure", code:"WORK_ITEM_CLAIM_PROOF_UNAVAILABLE"}`
 * in `external_block` — an FN-209 freeze authored by the MOTOR because its claim-proof read died, not a
 * human decision — yet the ladder answered `operator-held` and no surface could close them as delivered.
 * RUFU-648 already fixed the direction of that asymmetry once (`isOperatorClosureDisposition` reads
 * `externalBlock` because a mirror is not a decision); this is the same defect seen from the other side:
 * a mirror also cannot prove a human hold exists.
 *
 * The classifier is closed and fails closed on the shape it cannot attribute:
 * - `userPaused` is the operator's own flag and Retry is what clears it, so it is always `operator`.
 * - the `operator-closure` origin (RUFU-648's terminal-until-human park) is `operator` by definition,
 *   mirror set or not — the fence is what carries the disposition.
 * - every other origin is a machine condition (network, credential, billing, claim-proof, dependency
 *   readiness) whose remedy is a repaired environment, so it is `engine` — and closing a DELIVERED card
 *   over it destroys nothing, because the closure writes no lane re-entry and clears no fence.
 * - no pause state at all is `none`.
 * - a pause mirror with no fence is `unattributed`, and callers must treat it as held: absence of the
 *   fence is not proof that no human decided, whatever the mirror's age claims.
 */
export function classifyClosurePauseHold(
  task: Pick<Task, "paused" | "userPaused" | "externalBlock">,
): ClosurePauseHold {
  if (task.userPaused === true) return "operator";
  const origin = task.externalBlock?.origin;
  if (origin === "operator-closure") return "operator";
  if (task.paused !== true) return "none";
  if (origin !== undefined) return "engine";
  return "unattributed";
}

/**
 * Whether an unpause-style lever must REFUSE this row, and so must leave the fence standing.
 *
 * FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
 * Extracted from `pauseTaskImpl` so the rule has a truth table that can be asserted without a
 * database, because the failure it prevents is silent and asymmetric: a lever that clears `paused`
 * while the fence survives produces a row that is still dispositioned but has lost its badge and every
 * `isTaskExternallyBlocked` guard, so nothing downstream can tell it apart from a dispatchable card.
 *
 * Keyed on the ORIGIN, not on the presence of a fence. FN-209's network / credential / billing freezes
 * share this vehicle precisely because their cause SELF-CLEARS, and unpause is that family's documented
 * recovery — a blanket "never lift an external block" would strand every one of those cards. A
 * terminal-until-human park has no self-clearing cause, which is the whole distinction.
 *
 * FNXC:OperatorClosurePark 2026-11-20-23:58 (RUFU-648 step 7):
 * THE REQUESTED TRANSITION IS AN ARGUMENT, NOT A ROW FIELD. The first version of this predicate read
 * `task.paused === true` and the single consumer called it as `unpauseRefusedByOperatorClosure({...task,
 * paused})`, spreading the REQUESTED value over the row. On an unpause that spreads `paused: false` over
 * a parked row, so the predicate answered false on every one of its eleven call sites: the guard was
 * dead on arrival and the half-clear it exists to block went through unopposed. The unit truth table
 * stayed green because it handed the predicate a row whose `paused` was already true — the convention
 * the caller never used. A rule whose two halves disagree about which `paused` they mean cannot be
 * tested into correctness, so the direction of the transition is now a separate parameter the row has
 * no way to misrepresent.
 *
 * The row's own `paused` flag is deliberately absent from the decision: the fence is the source of
 * truth, and an unpause against a fenced row whose pause flag is already unset still has something to
 * refuse — `pauseTaskImpl` additionally wipes `status` in the WIP and review lanes, which is the second
 * mirror of the conjunction this card removes. A pause request (`requestedPaused: true`) against a
 * parked row is not refused: it changes nothing about the disposition and must not grow a History line.
 */
export function unpauseRefusedByOperatorClosure(
  task: Pick<Task, "externalBlock">,
  requestedPaused: boolean,
): boolean {
  return requestedPaused === false && isOperatorClosureDisposition(task);
}

/**
 * Whether a durable park means "do not re-admit, re-seed, or re-dispatch this card".
 *
 * FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
 * This is the question every recovery, rediscovery and review-lane guard actually asks, and the
 * conjunction in {@link isTaskExternallyBlocked} does not answer it. That conjunction requires
 * `status === "blocked"`, which is a MIRROR: a card that fails a step afterwards carries
 * `status: "failed"`, and the measured RUFU-292 shape is exactly that - `in-review` + `failed` - so
 * fourteen `isTaskExternallyBlocked` guards in `self-healing.ts` were all blind to a card whose fence
 * was standing.
 *
 * A disposition that only holds while one status string survives is not a disposition: the first failed
 * step would erase it, and the sweep that re-seeds failed review cards would re-dispatch a card whose
 * work has already landed.
 *
 * Use this at guards whose answer is "leave the card alone". Do NOT use it where the code needs FN-209
 * semantics specifically - the merger, the push lane, and the external-block resume route all ask about
 * that family by name, and widening those would change unrelated behavior.
 *
 * FNXC:OperatorClosurePark 2026-11-23-00:40 (RUFU-648 step 8 - a trap this line has already fallen into once):
 * This predicate answers "parked", NOT "refuse". Where it is used is load-bearing, and one place proves
 * it: an earlier revision added it to the heartbeat's `declineable` list, which reads as a natural fit and
 * is wrong. That list is a list of SUPPRESSIONS - an entry says "do not evaluate a capability decline for
 * this card", which falls back to the pre-existing wake and STILL RUNS the card. The revision shipped with
 * a comment claiming the opposite, and it took a test that counts sessions to see it
 * (`engine/src/__tests__/operator-closure-wake-decline.test.ts`). So: put a predicate where the refusal
 * actually happens, and when a name like `declineable` or `suppressible` meets a predicate naming a STATE,
 * read what a true entry makes the code do, not what the predicate is called.
 */
export function isTaskParkedAgainstRediscovery(
  task: Pick<Task, "status" | "externalBlock">,
): boolean {
  return isTaskExternallyBlocked(task) || isOperatorClosureDisposition(task);
}

export function formatTaskExternalBlockReason(block: Pick<TaskExternalBlock, "origin" | "code" | "message">): string {
  const code = block.code.trim() || "UNCLASSIFIED";
  const message = block.message.trim() || "External obstacle requires operator action";
  return `BLOCKED: ${block.origin}/${code}: ${message}`;
}

export function buildTaskExternalBlockPatch(externalBlock: TaskExternalBlock): Partial<Task> {
  return {
    status: EXTERNAL_BLOCK_STATUS,
    error: formatTaskExternalBlockReason(externalBlock),
    paused: true,
    pausedReason: EXTERNAL_BLOCK_PAUSE_REASON,
    pausedByAgentId: null as unknown as Task["pausedByAgentId"],
    externalBlock,
  };
}

/**
 * FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
 * The one patch factory that writes a terminal-until-human park. It wraps
 * {@link buildTaskExternalBlockPatch} rather than forking it, so the freeze inherits the existing
 * contract unchanged: `status: "blocked"` + `paused: true` + `pausedReason: "external-block"` are
 * the mirrors, the column/steps/worktree/branch are retained, and `userPaused` is never written —
 * that flag stays operator-only per the Move-Task contract in AGENTS.md, which is exactly why an
 * agent lane needed a different vehicle for "a human must close this".
 *
 * A re-park over an existing park is a refresh: it rewrites `externalBlock` (message, `blockedAt`,
 * resume point) over the same fence rather than stacking a second one.
 */
export function buildOperatorClosurePatch(params: {
  source: TaskExternalBlock["source"];
  resume: TaskExternalBlock["resume"];
  message?: string;
  report?: Partial<TaskExternalBlockReport>;
}): Partial<Task> {
  const origin = "operator-closure" as const;
  const externalBlock: TaskExternalBlock = {
    origin,
    code: OPERATOR_CLOSE_REQUIRED,
    message: params.message?.trim() || OPERATOR_CLOSURE_MESSAGE,
    source: params.source,
    blockedAt: new Date().toISOString(),
    resume: params.resume,
    report: buildTaskExternalBlockReport({ origin, code: OPERATOR_CLOSE_REQUIRED }, params.report),
  };
  return buildTaskExternalBlockPatch(externalBlock);
}

export function buildTaskExternalBlockClearPatch(): Partial<Task> {
  return {
    status: null as unknown as Task["status"],
    error: null as unknown as Task["error"],
    paused: false,
    pausedReason: null as unknown as Task["pausedReason"],
    pausedByAgentId: null as unknown as Task["pausedByAgentId"],
    externalBlock: null as unknown as Task["externalBlock"],
  };
}
