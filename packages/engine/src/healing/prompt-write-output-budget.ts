/*
FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
A planner can be asked to republish a document its own author cannot emit. `fn_task_prompt_write` takes the
whole body as one tool-call argument, and when that argument exceeds what the model can produce in one
assistant message, the runtime refuses the CALL — our writer never runs, so no refusal reason exists, no
budget is charged, no park names the cause, and no lane owns the recovery. The only trace anywhere is a
`tool_error` row in the card's agent-log.

Measured 2026-11-16 on RUFU-1044: 226 such rows in 13.5 hours (00:08:29Z to 13:44:53Z — one every two
minutes) against a 59 973 B PROMPT.md that had ALREADY been approved at 09:45:52Z, while RUFU-402 sat
`queued — waiting on RUFU-1044 for file-scope delivery`. Every one of those attempts was a full planner
session carrying a 60 KB context, and every one was charged to no one.

This module is the missing MEASUREMENT, not the bound: it answers "did an attempt end with the writer never
reached, over these exact spec bytes?" from the agent-log rows the runtime leaves behind. The bound, the
sentinel, and the owner live in the same file so the number the park reads and the predicate that produced
it cannot drift apart.

Why the rows are the only possible source: the writer never ran, so the writer cannot testify. Every other
planning failure has a typed refusal recorded by `createTaskPromptWriteTool`'s `onWriteRefused`; this one has
a runtime sentence and nothing else. That makes the detector a matcher over foreign text, which it must
stay — a CLOSED needle list, documented below and verified against the installed runtime, never a regex that
adapts to whatever a new runtime version happens to say.

Lane boundaries this module must never blur: `DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED:` (RUFU-485) is the
checker refusing a spec; `PLANNING_RESEED_CYCLE_EXHAUSTED:` (RUFU-768) is a drifting planning failure;
`PLANNING_FENCE_UNAVAILABLE:` (RUFU-288) is infrastructure. This sentinel claims exactly one fact — the
author's output budget refused the write — and no other lane's counter is read or written here.
*/
import {
  PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY,
  agentLogRowCreditsTaskLane,
  type AgentLogEntry,
  type Task,
  type TaskPromptWriteOutputBudgetEpisode,
  type TaskStore,
} from "@fusion/core";
import { emitBoundedRunAudit, type RunAuditSinkHost } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";
import { computeSpecFingerprint } from "./deterministic-spec-rejection.js";

/** Re-exported so engine readers can name the episode without reaching past this lane's module. */
export type { TaskPromptWriteOutputBudgetEpisode } from "@fusion/core";

/**
 * Sentinel prefix of the terminal park error, with the colon, so `startsWith` on the stored error is the
 * one discriminator every consumer uses (owner-sweep candidacy, wedge matcher, tests). Precedents:
 * `DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED` and `PLANNING_RESEED_CYCLE_EXHAUSTED`.
 */
export const PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED = "PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED:";

/**
 * How many planning attempts may end with the writer never reached before the card is stopped. Small and
 * code-owned, mirroring `PLANNING_RESEED_CYCLE_LIMIT`: each attempt is a whole planner session over the
 * full spec context, so the honest bound is a handful, not a cadence. It is deliberately NOT a setting —
 * the fix is the staged channel, and a knob would only lengthen the money-burning interval.
 */
export const PROMPT_WRITE_OUTPUT_BUDGET_LIMIT = 3;

/** Window for the card's own History line about the park. RUFU-485's seven days, for RUFU-485's reason. */
export const PROMPT_WRITE_OUTPUT_BUDGET_HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The tool whose truncation this lane owns. The runtime records the refused tool's NAME in the agent-log
 * row's `text`, so a different tool that died the same way (`write`, `fn_task_document_write`) is a real
 * problem and NOT this episode's population: this card's remedy is the staged PROMPT.md channel, and advice
 * built for a spec author cannot fix anyone else.
 */
export const PROMPT_WRITE_OUTPUT_BUDGET_TOOL_NAME = "fn_task_prompt_write";

/*
FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
The CLOSED needle list. A repo-wide grep for these words across `packages/` returns zero matches: the
sentence is authored by the runtime, not by this repository. Verified against the installed runtime at
Step 0 — `@earendil-works/pi-agent-core@1.1.0`, `dist/agent-loop.js` — which emits, for every tool call of
an assistant message the output token limit truncated:

  `Tool call "<name>" was not executed: the response hit the output token limit, so its arguments may be
   truncated. Re-issue the tool call with complete arguments.`

and `AgentLogger.onToolEnd` persists that as `type: "tool_error"`, `text: "<tool name>"`, `detail:` the
JSON-encoded result — so the match runs against the JSON form, where the inner quotes are escaped as `\"`.
Every needle here is therefore a substring that survives JSON escaping; a needle containing the quoted tool
name would silently never match, which is the shape of detector that reads as "this never happens".

Adding a needle is a documented, deliberate act; a fuzzy matcher is not, because a false hit parks a card
whose specification is fine.
*/
export const PROMPT_WRITE_OUTPUT_BUDGET_NEEDLES: readonly string[] = [
  "the response hit the output token limit, so its arguments may be truncated",
];

/** True when one agent-log row is this lane's truncation. Never throws on a malformed payload. */
export function isPromptWriteOutputBudgetRow(
  entry: Pick<AgentLogEntry, "type" | "text"> & { detail?: string | null },
): boolean {
  if (entry.type !== "tool_error") return false;
  if (entry.text !== PROMPT_WRITE_OUTPUT_BUDGET_TOOL_NAME) return false;
  const detail = entry.detail;
  if (typeof detail !== "string" || detail.length === 0) return false;
  return PROMPT_WRITE_OUTPUT_BUDGET_NEEDLES.some((needle) => detail.includes(needle));
}

/** Count of truncation rows in a batch of agent-log entries. */
export function countPromptWriteOutputBudgetRows(
  entries: readonly (Pick<AgentLogEntry, "type" | "text"> & { detail?: string | null })[],
): number {
  let count = 0;
  for (const entry of entries) {
    if (isPromptWriteOutputBudgetRow(entry)) count += 1;
  }
  return count;
}

/** Agent-log rows read per scan. Bounded: the scan is a signal about the recent past, not a corpus read. */
const PROMPT_WRITE_OUTPUT_BUDGET_SCAN_ROWS = 400;

/**
 * Did THIS planning attempt end with the writer never reached?
 *
 * `sinceIso` is the attempt's own start. The runtime writes one refused call per row and the rows are
 * append-only, so scanning the whole card would re-charge an episode from history the lane already
 * accounted for — the durable form of the RUFU-395 mistake, where a count grown by re-reading its own
 * record eventually parks a card that never repeated anything.
 *
 * A store with no log reader answers `false`, the same fail-open `hasTrailingConsecutiveToolFailures`
 * chooses: absence of the reader is the absence of a question, not evidence of a truncation. A row whose
 * timestamp cannot be parsed still counts — refusing to count a row whose shape proves the event is how a
 * bound silently stops binding.
 */
export async function detectPromptWriteOutputBudgetAttempt(
  store: Partial<TaskStore>,
  taskId: string,
  sinceIso?: string,
): Promise<{ hit: boolean; rowCount: number }> {
  const reader = store.getAgentLogs;
  if (typeof reader !== "function") return { hit: false, rowCount: 0 };
  const sinceMs = sinceIso !== undefined ? Date.parse(sinceIso) : Number.NaN;
  let rows: Awaited<ReturnType<TaskStore["getAgentLogs"]>>;
  try {
    rows = await reader.call(store as TaskStore, taskId, {
      type: "tool_error",
      limit: PROMPT_WRITE_OUTPUT_BUDGET_SCAN_ROWS,
      /*
      FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
      A `limit: 400` window over the log is the shape the heartbeat defeats: the poll writes task-bound rows
      into the bound card's log, so the window can fill with polls and push the planning attempt's own refused
      rows out before the needle is ever tested. The exclusion is therefore placed HERE, inside the windowed
      request, not after the page was cut — a filter applied to the returned page cannot recover rows the limit
      already dropped. The count loop below composes the same lane test, so a reader that cannot honour the
      option still cannot charge another lane's rows.
      */
      excludeLane: "heartbeat",
    });
  } catch {
    return { hit: false, rowCount: 0 };
  }
  let rowCount = 0;
  for (const row of rows ?? []) {
    if (!agentLogRowCreditsTaskLane(row)) continue;
    if (!isPromptWriteOutputBudgetRow(row)) continue;
    if (Number.isFinite(sinceMs)) {
      const at = Date.parse(row.timestamp);
      if (Number.isFinite(at) && at < sinceMs) continue;
    }
    rowCount += 1;
  }
  return { hit: rowCount > 0, rowCount };
}

/**
 * Reads the durable episode from a task row. A malformed or legacy value reads as `null`, the same
 * fail-OPEN choice RUFU-485 makes: an unreadable episode must not park a card this lane cannot reason
 * about, so the card falls back to today's bounded retry cadence instead of parking on a corrupt read.
 */
export function readPromptWriteOutputBudgetEpisode(
  task: Pick<Task, "sourceMetadata"> | undefined,
): TaskPromptWriteOutputBudgetEpisode | null {
  const raw = task?.sourceMetadata?.[PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY];
  return isEpisodeShape(raw) ? raw : null;
}

function isEpisodeShape(value: unknown): value is TaskPromptWriteOutputBudgetEpisode {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.truncationCount === "number"
    && Number.isInteger(candidate.truncationCount)
    && candidate.truncationCount >= 0
    && typeof candidate.specFingerprint === "string"
    && (candidate.escalation === "hold" || candidate.escalation === "park")
    && typeof candidate.firstAt === "string"
    && typeof candidate.lastAt === "string";
}

/** One step of the episode ladder, with the verdict the caller must act on. */
export interface PromptWriteOutputBudgetStep {
  episode: TaskPromptWriteOutputBudgetEpisode;
  /** True when the durable bytes are the SAME ones the episode already records. */
  sameSpec: boolean;
  /** Why a prior episode was not carried: `input-changed` is the durable spec moving, which is a new fact. */
  resetReason?: "input-changed";
  /*
  FNXC:PromptWriteOutputBudget 2026-11-30-09:15 (RUFU-1067):
  True when the card arrived ALREADY PARKED over these same bytes. The caller must then write nothing at
  all: the disposition, the History sentence, and the audit row were all written once when the ceiling was
  reached, and a re-dispatch that re-emits them turns one bounded park into one record per poll - the exact
  RUFU-442/RUFU-523 cadence defect. The ladder can carry the episode without this flag and leave the lane
  unable to tell "first refusal" from "the fifth dispatch against a verdict already on the card".
  */
  carriedParked?: boolean;
}

/**
 * Advances the episode for one attempt that ended with the writer never reached, over `specContent`.
 *
 * Ladder:
 * - the first attempt records `escalation: "hold"` with `truncationCount: 1` and the lane keeps today's
 *   bounded cadence, because one truncation is information, not a verdict;
 * - each further attempt over the SAME durable bytes increments the count, and the count reaching
 *   `PROMPT_WRITE_OUTPUT_BUDGET_LIMIT` is the park;
 * - a card already parked that arrives over a CHANGED spec fingerprint gets exactly one fresh attempt
 *   (`resetReason: "input-changed"`) — the repair the park's own sentence promises;
 * - a parked card re-dispatched over UNCHANGED bytes is carried with its count untouched, because
 *   re-counting it would let each re-dispatch inflate a number the operator reads (RUFU-395's rule) and
 *   would eventually re-park a card that had already been written up.
 *
 * `task.status` is NOT an input: the escalation writes status, so a status-keyed identity would make every
 * dispatch a new episode and the bound unreachable (RUFU-246).
 */
export function advancePromptWriteOutputBudgetEpisode(
  task: Pick<Task, "sourceMetadata"> | undefined,
  input: { specContent: string; now?: () => Date },
): PromptWriteOutputBudgetStep {
  const specFingerprint = computeSpecFingerprint(input.specContent);
  const now = (input.now ?? (() => new Date()))().toISOString();
  const prior = readPromptWriteOutputBudgetEpisode(task);
  const sameSpec = prior !== null && prior.specFingerprint === specFingerprint;

  if (prior && sameSpec && prior.escalation === "park") {
    // Already parked over these bytes — including bytes the owner re-admitted once and that failed again:
    // the terminal write happened once, so neither the count nor `lastAt` moves.
    return { episode: prior, sameSpec: true, carriedParked: true };
  }

  if (prior && !sameSpec) {
    return {
      // The reset is about the SPEC, never about the repair stamp. Dropping `staleSpecFingerprint` here
      // would let the owner grant a SECOND re-admission for content it already re-admitted once: the card
      // re-parks three sessions later, the sweep finds no stamp, lifts it again, and the pair oscillates -
      // one planner session per ceiling, forever. A content that once earned a repair never earns another,
      // however many documents were tried in between.
      episode: { ...freshEpisode(specFingerprint, now), ...(prior.staleSpecFingerprint !== undefined ? { staleSpecFingerprint: prior.staleSpecFingerprint } : {}) },
      sameSpec: false,
      resetReason: "input-changed",
    };
  }

  if (prior) {
    const truncationCount = prior.truncationCount + 1;
    return {
      episode: {
        truncationCount,
        specFingerprint,
        escalation: truncationCount >= PROMPT_WRITE_OUTPUT_BUDGET_LIMIT ? "park" : "hold",
        firstAt: prior.firstAt,
        lastAt: now,
        ...(truncationCount >= PROMPT_WRITE_OUTPUT_BUDGET_LIMIT ? { parkedAt: now } : {}),
        ...(prior.staleSpecFingerprint !== undefined ? { staleSpecFingerprint: prior.staleSpecFingerprint } : {}),
      },
      sameSpec: true,
    };
  }

  return { episode: freshEpisode(specFingerprint, now), sameSpec: false };
}

function freshEpisode(specFingerprint: string, now: string): TaskPromptWriteOutputBudgetEpisode {
  return {
    truncationCount: 1,
    specFingerprint,
    escalation: "hold",
    firstAt: now,
    lastAt: now,
  };
}

/** True when this episode is the terminal disposition. */
export function isPromptWriteOutputBudgetPark(episode: TaskPromptWriteOutputBudgetEpisode | null): boolean {
  return episode?.escalation === "park";
}

/**
 * The operator/planner-facing terminal-park sentence. Every remedy it names is reachable from the card:
 * the staged channel (`fn_task_prompt_write` with `stage`), `fn_task_update` (rewrite the description the
 * spec is generated from), or an operator edit of the on-disk PROMPT.md. It never names raising a model's
 * output limit — the operator forbade that lever, and a sentence that points at it teaches the planner to
 * ask for something no lane here can grant.
 */
export function buildPromptWriteOutputBudgetError(input: {
  attempts: number;
  specBytes: number;
  limit: number;
}): string {
  return `${PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED} the specification writer was never reached on `
    + `${input.attempts} consecutive planning attempts because the document (${input.specBytes} B) is larger `
    + `than one assistant message's output budget. Repeating the single call cannot pass. Publish the `
    + `document in parts with fn_task_prompt_write using stage "start", then stage "append", then stage `
    + `"commit"; or rewrite the description this card is planned from (fn_task_update); or an operator can `
    + `edit the on-disk PROMPT.md. This card is re-admitted automatically once its spec changes.`;
}

/** True when a stored task error is this lane's terminal park. One discriminator for every reader. */
export function isPromptWriteOutputBudgetParkError(error: string | null | undefined): boolean {
  return typeof error === "string" && error.startsWith(PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED);
}

/** Patch fragment that records the episode. Merge is KEY-level, like every other episode marker. */
export function promptWriteOutputBudgetPatch(
  episode: TaskPromptWriteOutputBudgetEpisode,
): { sourceMetadataPatch: Record<string, TaskPromptWriteOutputBudgetEpisode> } {
  return { sourceMetadataPatch: { [PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY]: episode } };
}

/**
 * The parked shape this lane's OWNER selects: the sentinel error AND a readable episode at
 * `escalation: "park"`. Both halves are required because each alone over-accepts — a `failed` card whose
 * error names the sentinel but whose episode is unreadable has no recorded fingerprint, so the owner
 * cannot prove the spec moved and must leave it parked rather than re-admit on a guess.
 *
 * Sibling of `readDeterministicSpecRejectionPark`: the park and its owner read the SAME predicate, so the
 * two lanes cannot disagree about whether a card is still parked.
 */
export function readPromptWriteOutputBudgetPark(
  task: Pick<Task, "status" | "error" | "sourceMetadata"> | undefined,
): TaskPromptWriteOutputBudgetEpisode | null {
  if (!task || task.status !== "failed") return null;
  if (!isPromptWriteOutputBudgetParkError(task.error)) return null;
  const episode = readPromptWriteOutputBudgetEpisode(task);
  return episode?.escalation === "park" ? episode : null;
}

/**
 * Patch fragment for the owner's single re-admission: the episode returns to `"hold"` and stamps
 * `staleSpecFingerprint` with the bytes that earned the repair, so the SAME content can never earn another.
 *
 * `truncationCount` deliberately SURVIVES (RUFU-485's reasoning, verbatim): the next identical attempt then
 * parks immediately instead of spending two more full sessions, which is the bound this card exists to
 * enforce.
 */
export function promptWriteOutputBudgetRepairPatch(
  episode: TaskPromptWriteOutputBudgetEpisode,
  staleSpecFingerprint: string,
): { sourceMetadataPatch: Record<string, TaskPromptWriteOutputBudgetEpisode> } {
  const repaired: TaskPromptWriteOutputBudgetEpisode = {
    truncationCount: episode.truncationCount,
    specFingerprint: episode.specFingerprint,
    escalation: "hold",
    firstAt: episode.firstAt,
    lastAt: episode.lastAt,
    staleSpecFingerprint,
  };
  return { sourceMetadataPatch: { [PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY]: repaired } };
}

/*
FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
One row per terminal park. Before it the only trace of the stop was the History line, and a `failed` card
has no automatic planning claimant (RUFU-768), so the park would be invisible to every discovery pass.
Metadata is ids/counts/digests/fixed enums only — the runtime's sentence lives on the card's agent log, and
the spec bytes live on disk. Emission is the FN-9175 bounded seam, so telemetry can never prevent the park
it records.
*/
export function emitPromptWriteOutputBudgetParkAudit(
  store: RunAuditSinkHost,
  input: {
    taskId: string;
    runContext?: { agentId?: string; runId?: string };
    truncationCount: number;
    specFingerprint: string;
  },
): Promise<void> {
  return emitBoundedRunAudit(store, {
    taskId: input.taskId,
    agentId: input.runContext?.agentId ?? "triage",
    runId: input.runContext?.runId ?? generateSyntheticRunId("prompt-write-output-budget", input.taskId),
    domain: "database",
    mutationType: "task:prompt-write-output-budget-parked",
    target: input.taskId,
    metadata: {
      taskId: input.taskId,
      // The digest of the durable spec the attempts failed over. It is an id, not prose, and it is the only
      // way a reader can ask two parks "was this the same document?".
      specFingerprint: input.specFingerprint,
      truncationCount: input.truncationCount,
      attemptLimit: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
      outcome: "parked",
    },
  });
}
