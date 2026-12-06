/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
A required pre-merge gate with ZERO result rows (the FN-9243 `missing` class) had no absolute stopping
condition at any seam. RUFU-489 was filed to fix that, was falsely finalized on an empty branch with all
10 steps `skipped`, and delivered nothing — its register module did not exist on this base. Measured on
RUFU-489 itself: 122 `re-seeded at unrun pre-merge gate` lines in one day, one every 4-6 minutes, each
costing a full reviewer session over an empty diff.

WHAT THE SHIPPED BOUNDS ACTUALLY COVER, re-measured on 331a0e143b before this module was written:

1. RUFU-588's rolling register (`MergeGateRerouteEpisode` in `types/task/task-core.ts`,
   `MERGE_GATE_REROUTE_EPISODE_METADATA_KEY`) bounds every seedable class by RATE: 3 accepted re-seeds per
   rolling `MERGE_GATE_REROUTE_WINDOW_MS`. Its `rerouteCount` is documented "inside the current window", and
   `mergeGateRerouteSeedPatch` opens a NEW window at `rerouteCount: 1` once `windowStartedAt + windowMs`
   passes, while `evaluateMergeGateRerouteBudget` returns `{ spent: false, countInWindow: 0 }` for a rolled
   window. It retains NO absolute per-gate total. Consequence this card exists for: a gate re-seeded every
   ~16 minutes never accumulates 3 in one window, so the park never fires and the loop is unbounded — and
   even at RUFU-489's measured 4-6 minute cadence the bound only caps the burst RATE (12 seeds/hour), it does
   not end the loop. Its park is terminal-until-Retry only on the passes where it fires at all.
2. RUFU-490's continuation-hold ledger bounds ABANDONED HOLDERS, not gate deaths.
3. RUFU-1258's `MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES` bounds by EVIDENCE — dispatches that died while the
   gate authored no report. A gate that authors a verdict-less row is outside that population.
4. RUFU-449/452's `MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS` counts log strikes, but the seam computed it behind
   `targetClass === "verdictless"` only, so a `missing` gate never consulted it.

So this module adds the one thing none of the four carry: an ABSOLUTE, durable, per-card-and-gate attempt
ceiling that survives a window rolling off, a log-window trim, and a process restart.

WHY A CARD-ROW REGISTER AND NOT THE IN-MEMORY NOTICE MAP. The inherited plan believed the loop's per-wait
bound was `lastNoticeByKey` in `executor/run-suspended-notice.ts`, and that the pass "announces itself" at
that notice's call site. THAT PREMISE IS FALSE ON THIS BASE and the correction is load-bearing:
`noteWorkflowRunSuspended` fires only on a SUSPENDED graph disposition (capacity, the principal-hold
sentinel, the structural `hold` barrier). A re-seed pass never suspends — the seed installs a `runnable`
continuation, the gate node then FAILS, and the pass announces itself through `store.logEntry` at the
re-seed History-line sites (`executor/handle-graph-failure.ts`'s two sinks and `project-engine.ts`'s merge
door). Stamping the floor at the suspend notice would therefore be inert for this loop, and worse than inert
where it did fire: a capacity or hold wait has nothing to do with gate re-seeding, so charging the
gate-reseed budget for it would park cards for unrelated pressure. That is a false charge, not a
conservative default, so this card does not do it. `run-suspended-notice.ts` is untouched, its Map and its
dead `resetWorkflowRunSuspendedNoticeState` (zero production callers) stay exactly as found, and its notice
bound remains an in-process throttle that is never a budget store and never read as one — the same
in-memory-throttle / durable-card-side-episode split `types/task/task-core.ts`'s FNXC:WipAdmissionPark block
already documents.

TWO WRITERS, ONE ATTEMPT PER PASS. The seam burns the attempt when a seed lands; an announce site then
ASSERTS A FLOOR (`gateReseedRegisterFloorPatch`) rather than incrementing. A floor assertion is idempotent:
the register is already at N after the seam's burn, so the stamp writes nothing, and where the seam's write
was declined (a lost optimistic-concurrency fence) the stamp repairs the count. That is why the register can
never read below the number of emitted passes while one loop pass still raises it by exactly one, and it
needs no dedupe key — a dedupe key would have to survive a restart too, and would then be a second budget
with a different name.

GREATEST, NEVER SUM. The durable register counts EVERY seedable class; the legacy
`[verdictless-gate-rerun]` marker is written by only one of the two lanes. Their populations overlap without
adding up, so `readGateReseedAttempts` takes the GREATEST of the surviving authorities inside the active
re-arm boundary and never their sum. See that function for the measured shape this refuses.

WHY THE REGISTER, NOT A NEW STRIKE LINE, CARRIES THE CROSS-LANE SHARING. The inherited plan asked for a new
per-gate strike marker written by both classes and counted alongside the legacy one. On this base that
mechanism is redundant and one of its two placements is refused: the durable register is written by BOTH
seams and read by BOTH seams from the same fenced row write, so a burn from either lane is visible to the
other immediately — durably, restart-proof, and immune to the log trim that a marker line is not. And
`continuation-hold-rerun-budget.test.ts` (premise-bearing, read-only for this card) pins the `missing` class's
seed as writing NO new History line, so a second line per seed cannot be added there without destroying a
premise this card was told to leave alone. The invariant the marker was chosen to deliver — one budget, both
lanes see each other's spend — is carried by the register instead, which is the shipped mechanism RUFU-588
already proved in this exact lane.

KEY-LEVEL PATCHES ONLY. Both writers go through `sourceMetadataPatch` exactly as RUFU-246/273/393/395/588
do. A field-level `sourceMetadata` write would clear unrelated lane state — file-scope leases, the merge and
review retry ledgers, the other parks' registers — and silently break `leaseHolder`.

NO FRESH BUDGET AT UPGRADE. With no re-arm boundary key every marker the shipped rule already counted keeps
counting, so a card mid-loop when this ships is not handed a clean slate by the deploy.
*/
import type { Task, TaskLogEntry } from "../types.js";

/**
 * Absolute ceiling on re-seeds of one required pre-merge gate for one card, across every window and every
 * lane. Three matches the two shipped ceilings in this family (`MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS`,
 * `MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS`) and the stall park's three-strike threshold, and every
 * attempt is a real gated AI run.
 */
export const MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS = 3;

/** Durable per-(card, gate) attempt register. Key-level writes only; `null` at this key is the re-arm clear. */
export const GATE_RESEED_REGISTER_METADATA_KEY = "preMergeGateReseedRegister" as const;

/** Durable re-arm boundary written by an operator Retry. Its presence, not an absent register, is what excuses older log strikes. */
export const GATE_RESEED_REARM_METADATA_KEY = "preMergeGateReseedReArm" as const;

/**
 * The park's error prefix. Single-sourced here because the producer (`handle-graph-failure.ts`'s FN-9243
 * sink), the classifier (`isPreMergeGateReseedBudgetExhaustedPark`) and the wedge descriptor must recognise
 * the SAME sentence — a matcher that re-spells a producer's sentence drifts by one em dash and silently
 * stops matching (the FNXC:WorkflowDriftPark lesson, applied before the fact rather than after).
 */
export const PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED_PREFIX = "PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED: ";

/** The wedge descriptor's `reasonKey`. Deliberately its own key, never the generic `terminal-failed`. */
export const PRE_MERGE_GATE_RESEED_BUDGET_WEDGE_REASON_KEY = "pre-merge-gate-reseed-budget-exhausted" as const;

/** One gate's burned attempts, plus the evidence a reader quotes. */
export interface GateReseedGateRecord {
  /** Accepted re-seeds of this gate since the newest re-arm boundary. 1-based. */
  attempts: number;
  /** ISO instant of the first counted attempt. */
  firstAt: string;
  /** ISO instant of the most recent counted attempt. */
  lastAt: string;
  /** Lane that recorded the most recent attempt. Evidence for the reader, never a decision input. */
  lastLane: string;
}

export interface GateReseedRegister {
  gates: Record<string, GateReseedGateRecord>;
}

export interface GateReseedReArm {
  resetAt: string;
}

/** The fields the readers need; a `Task` satisfies it structurally. */
type TaskWithSourceMetadata = Pick<Task, "sourceMetadata">;

function isGateReseedGateRecord(value: unknown): value is GateReseedGateRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<GateReseedGateRecord>;
  return typeof record.attempts === "number"
    && Number.isFinite(record.attempts)
    && record.attempts >= 0
    && typeof record.lastAt === "string";
}

/**
 * Reads the register. Absent, `null`, or malformed reads as an EMPTY register — and an empty register is
 * only ever the FLOOR, never the whole answer, because `readGateReseedAttempts` also weighs the log
 * ledgers. That is what makes the tolerant read honest here: the shipped markers are a second authority a
 * malformed register cannot erase.
 */
export function readGateReseedRegister(task: TaskWithSourceMetadata | null | undefined): GateReseedRegister {
  const raw = task?.sourceMetadata?.[GATE_RESEED_REGISTER_METADATA_KEY];
  const gates: Record<string, GateReseedGateRecord> = {};
  if (raw && typeof raw === "object") {
    const candidate = (raw as Partial<GateReseedRegister>).gates;
    if (candidate && typeof candidate === "object") {
      for (const [gateId, record] of Object.entries(candidate)) {
        if (isGateReseedGateRecord(record)) gates[gateId] = record;
      }
    }
  }
  return { gates };
}

/**
 * The newest re-arm boundary as an epoch floor, or `undefined` when no operator has re-armed since this
 * module shipped. `undefined` means "count everything the shipped rule counts", which is what denies a
 * mid-loop card a fresh budget at upgrade.
 *
 * An unreadable stamp is `undefined`, NOT zero: a boundary that cannot be parsed must not silently
 * excuse every retained strike, because that is how a re-arm written by a future format would hand the
 * loop a fresh budget forever.
 */
export function readGateReseedReArmFloorMs(task: TaskWithSourceMetadata | null | undefined): number | undefined {
  const raw = task?.sourceMetadata?.[GATE_RESEED_REARM_METADATA_KEY];
  if (!raw || typeof raw !== "object") return undefined;
  const resetAt = (raw as Partial<GateReseedReArm>).resetAt;
  if (typeof resetAt !== "string") return undefined;
  const floor = Date.parse(resetAt);
  return Number.isFinite(floor) ? floor : undefined;
}

/** Gate a register names, newest attempt first. Evidence for a reader; never a decision input. */
export function gateReseedRegisteredGateIds(task: TaskWithSourceMetadata | null | undefined): string[] {
  const gates = readGateReseedRegister(task).gates;
  return Object.entries(gates)
    .sort((a, b) => (Date.parse(b[1].lastAt) || 0) - (Date.parse(a[1].lastAt) || 0))
    .map(([gateId]) => gateId);
}

/** Attempts already burned for one gate, per the card-side register alone. */
export function readGateReseedRegisterAttempts(
  task: TaskWithSourceMetadata | null | undefined,
  gateId: string,
): number {
  return readGateReseedRegister(task).gates[gateId]?.attempts ?? 0;
}

/** Key-level patch shape accepted by `updateTask` / `updateTaskAtomic`. */
type KeyLevelPatch = { sourceMetadataPatch: Record<string, unknown> };

function registerPatch(gates: GateReseedRegister["gates"]): KeyLevelPatch {
  return { sourceMetadataPatch: { [GATE_RESEED_REGISTER_METADATA_KEY]: { gates } } };
}

/**
 * Charge one landed re-seed: `attempts + 1` for this gate, everything else in the register untouched.
 *
 * The caller passes the register it read from the DURABLE row inside its own fenced update, so two lanes
 * racing one card cannot lose an increment to a stale snapshot — the same optimistic-concurrency shape
 * `recordMergeGateRerouteSeed` uses.
 */
export function gateReseedRegisterIncrementPatch(input: {
  gateId: string;
  lane: string;
  now?: number;
  prior?: GateReseedRegister;
}): KeyLevelPatch & { attempts: number } {
  const { gateId, lane } = input;
  const now = input.now ?? Date.now();
  const at = new Date(now).toISOString();
  const gates = { ...(input.prior?.gates ?? {}) };
  const previous = gates[gateId];
  const attempts = (previous?.attempts ?? 0) + 1;
  gates[gateId] = {
    attempts,
    firstAt: previous?.firstAt ?? at,
    lastAt: at,
    lastLane: lane,
  };
  return { ...registerPatch(gates), attempts };
}

/**
 * Assert that at least `attempt` passes of this gate have been counted. Idempotent — a no-op patch-free
 * `null` when the register already sits at or above the floor.
 *
 * `null` on the no-op path rather than a redundant write, so an announce site that follows a landed seam
 * burn provably writes NOTHING. That is the half of "one loop pass raises the register by exactly one"
 * that a plain increment could not give: a stamp must repair a lost charge without ever adding an
 * unearned one.
 */
export function gateReseedRegisterFloorPatch(input: {
  gateId: string;
  lane: string;
  attempt: number;
  now?: number;
  prior?: GateReseedRegister;
}): KeyLevelPatch | null {
  const { gateId, lane, attempt } = input;
  const now = input.now ?? Date.now();
  const gates = { ...(input.prior?.gates ?? {}) };
  const previous = gates[gateId];
  if ((previous?.attempts ?? 0) >= attempt) return null;
  const at = new Date(now).toISOString();
  gates[gateId] = {
    attempts: attempt,
    firstAt: previous?.firstAt ?? at,
    lastAt: previous?.lastAt && Date.parse(previous.lastAt) > now ? previous.lastAt : at,
    lastLane: lane,
  };
  return registerPatch(gates);
}

/**
 * The operator's re-arm: clear the register AND open a new episode boundary in ONE key-level patch.
 *
 * Both halves are required and neither is sufficient alone. Clearing the register without a boundary
 * would be undone on the next pass — the retained `[verdictless-gate-rerun]` strikes still read three and
 * the card re-parks itself, which is RUFU-395's "a park that reads a number Retry cannot reset has no
 * door" in its third form. Writing a boundary without clearing the register would leave the card-side
 * count standing for the life of the card, because a boundary only excuses LOG strikes.
 *
 * A whole-field `metadata` wipe is forbidden: it would destroy file-scope leases, the merge/review retry
 * ledgers and the other parks' registers alongside this one number.
 */
export function gateReseedReArmPatch(now?: number): KeyLevelPatch {
  return {
    sourceMetadataPatch: {
      [GATE_RESEED_REGISTER_METADATA_KEY]: null,
      [GATE_RESEED_REARM_METADATA_KEY]: { resetAt: new Date(now ?? Date.now()).toISOString() } satisfies GateReseedReArm,
    },
  };
}

/**
 * Count log strikes for one gate: lines starting with ANY of `strikeMarkers`, restricted to the newest
 * episode boundary the caller names and to the operator re-arm floor.
 *
 * Deliberately parameterised rather than hard-coded: the marker literals belong to the lanes that write
 * them (`verdictlessGateRerunLogMarker` in the engine), and the engine owns the episode-marker vocabulary
 * RUFU-452 established. What lives HERE is the arithmetic, so the two packages cannot grow two opinions of
 * it.
 *
 * Fail-closed on the window, fail-open on nothing: an entry with a missing or unparseable timestamp is not
 * counted when a re-arm floor exists (the floor is the only reason to distrust a retained marker), and is
 * counted when no floor exists — which keeps the shipped rule's answer byte-identical for every card that
 * has never been re-armed.
 */
export function countGateReseedStrikesInLog(input: {
  log: readonly TaskLogEntry[];
  strikeMarkers: readonly string[];
  episodeMarkers?: readonly string[];
  reArmFloorMs?: number;
}): number {
  const { log, strikeMarkers, episodeMarkers = [], reArmFloorMs } = input;
  let start = 0;
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const action = log[index]?.action;
    if (typeof action !== "string") continue;
    if (episodeMarkers.some((marker) => action.startsWith(marker))) {
      start = index + 1;
      break;
    }
  }
  let count = 0;
  for (let index = start; index < log.length; index += 1) {
    const entry = log[index];
    const action = entry?.action;
    if (typeof action !== "string") continue;
    if (!strikeMarkers.some((marker) => action.startsWith(marker))) continue;
    if (reArmFloorMs !== undefined) {
      const stamp = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
      if (!Number.isFinite(stamp) || stamp < reArmFloorMs) continue;
    }
    count += 1;
  }
  return count;
}

/**
 * The exhausted decision. The GREATEST of the surviving authorities, never their sum.
 *
 * The two authorities measure overlapping populations and do not add up. A card whose gate was re-seeded
 * twice as `missing` and then twice as `verdictless` holds register 4 (every class pays it) and legacy 2
 * (only the verdict-less lane writes that marker); the truth is 4 real attempts, not 6. Summing would
 * refuse at `MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS` before the operator has seen the declared number of real
 * gate runs — RUFU-449's one-counter semantics, restated for a second ledger.
 *
 * Weighing a durable register against a log ledger is also what makes the count survive a trim:
 * `DEFAULT_TASK_ACTIVITY_LOG_ENTRY_LIMIT` already destroyed RUFU-196's history once, and an evicted strike
 * is invisible to a log-only budget while the register still holds it.
 */
export function readGateReseedAttempts(authorities: {
  registerAttempts: number;
  legacyStrikeCount?: number;
}): number {
  return Math.max(
    Math.max(0, authorities.registerAttempts),
    Math.max(0, authorities.legacyStrikeCount ?? 0),
  );
}

/** True when `attempts` has reached the ceiling. */
export function isGateReseedBudgetExhausted(attempts: number): boolean {
  return attempts >= MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS;
}

/**
 * The operator-facing park sentence: names the gate, the exhausted count, and BOTH remedies. It never
 * names a node the run did not report, and carries no blocker prose, verdict, finding, or path.
 */
export function preMergeGateReseedBudgetParkError(input: {
  gateId: string;
  attempts: number;
  max?: number;
}): string {
  const max = input.max ?? MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS;
  return `${PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED_PREFIX}required pre-merge gate '${input.gateId}' was re-seeded `
    + `${input.attempts} of ${max} allowed attempts and produced no gate result, so the automatic re-seed lane is `
    + `stopped for this card. Retry the task to re-arm this gate's budget, or bypass the named gate `
    + `(fn_task_bypass_review) when its review is known to be non-blocking.`;
}

/** The card's History line for the same event — the park's own words, never a duplicate of the merge blocker. */
export function preMergeGateReseedBudgetHistoryLine(input: {
  gateId: string;
  attempts: number;
  max?: number;
}): string {
  const max = input.max ?? MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS;
  return `[gate-reseed-budget] required pre-merge gate '${input.gateId}' re-seeded ${input.attempts} of ${max} `
    + `allowed attempts with no gate result; automatic re-seeding is stopped — retry the task to re-arm the `
    + `budget, or bypass the named gate.`;
}

/**
 * True only for the park this lane authored. Derived from the PARK SHAPE (`status: "failed"` plus this
 * class's error prefix), never from the metadata register alone: a card that has moved on keeps its
 * register for the life of the card, and prose that merely mentions the class is not a disposition
 * (the rule RUFU-288 and RUFU-485 both state).
 *
 * Structurally distinct from `PRE_MERGE_STEPS_NOT_RUN_BLOCKER`, so `isRecoverableUnrunGatePark` and
 * `classifyUnrunGatePark` cannot read an exhausted card as a fresh unbudgeted seed candidate.
 */
export function isPreMergeGateReseedBudgetExhaustedPark(
  task: Pick<Task, "status" | "error">,
): boolean {
  return task.status === "failed"
    && typeof task.error === "string"
    && task.error.startsWith(PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED_PREFIX);
}
