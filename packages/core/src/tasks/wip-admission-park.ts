/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
The read/write contract for the durable withheld-hold->WIP-crossing episode, in the shape RUFU-273
established for `planAdmissionStall`: one module holding BOTH halves so a writer and the read path can
never drift, one fixed refresh floor owned by code rather than by a setting, and a decision function
that returns NOTHING when a write would add no information.

Why each rule below exists is measured on the card this task implements:

- **Signature stability.** RUFU-442 deployed a first cut of a bound that keyed on the continuation
  identity and re-reported every cycle of the loop it was meant to bound (SANE-556, 7 identical
  `(parse, capacity)` waits in 4 minutes) — in a re-dispatch loop the continuation row is re-installed
  each pass, so those fields churn by construction. `wipAdmissionParkSignature` therefore contains only
  node / reason / column boundary / refusing-source enum / pool id / occupancy VERDICT. RUFU-372
  separately proved counts fluctuate within one ongoing wait, so `occupants`/`limit` ride in the
  episode as forensics and are deliberately absent from the signature.
- **The floor.** The pre-fix emitter fired at the poll rate forever: ~3 refusals per minute for 2 d 19 h
  on one card (16 536 rows), 973 rows/32 cards/6 h on another. A refresh floor of
  `WIP_ADMISSION_STALL_REFRESH_FLOOR_MS` bounds an unchanged episode to 4 rows/hour/card — arithmetic a
  test pins, not a hope.
- **Age comes from `firstAt`, never `updatedAt`.** RUFU-350 measured that naming a card bumps the shared
  row clock, so an age claim built on `updatedAt` retracts its own badge one pass after it appeared.
- **Fail-open validation.** This episode is read on every task hydration. A stored payload with an
  unknown `code` or a non-ISO timestamp degrades to "no episode" rather than surfacing a code the
  dashboard has no copy for — the same posture `readPlanAdmissionStallEpisode` takes.
*/
import {
  WIP_ADMISSION_STALL_METADATA_KEY,
  isWipRefusalGate,
  isTaskWipAdmissionReadinessReason,
  type TaskWipAdmissionRefusalClass,
  type TaskWipRefusalGate,
  type TaskWipAdmissionReadinessReason,
  type TaskWipAdmissionStallCode,
  type TaskWipAdmissionStallEpisode,
} from "../types.js";

/**
 * How much a gate's label tells an operator. Used to stop a less informed observation from overwriting
 * a more informed one — see `wipAdmissionStallWrite`'s precedence arm.
 *
 * `scheduler-seam` is deliberately the least specific value: it means only "the graph declined to move",
 * which the hold/release sweep routinely refines into "the column is at its limit" or "the card is not
 * planned yet". The two writers observe the SAME wait at different precision, and whichever polls last
 * would otherwise own the label — so the label would flicker between "no pool was consulted" and "the
 * pool is full" on one unchanged condition, which is RUFU-372's two-shapes-one-label defect re-created
 * one level up.
 */
export const WIP_ADMISSION_GATE_SPECIFICITY: Record<TaskWipAdmissionStallCode, number> = {
  "scheduler-seam": 0,
  "capacity-rejection-without-facts": 1,
  "awaiting-planning": 2,
  "awaiting-approval": 2,
  "no-downstream-capacity-column": 3,
  "move-rejected-or-no-slot": 3,
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  Parity with `move-rejected-or-no-slot` by deliberate choice, so the code cannot flicker between the two:
  whichever arrives last keeps the other's label rather than out-ranking it. They are different claims — one
  says a slot was offered and the move refused, the other says a named gate refused the reservation — and a
  card cannot honestly be described by both for one crossing, so the tie is settled by not letting either
  writer win. A capacity-measured arm still sharpens it, because `downstream-full` and `column-capacity` sit
  at 4.
  */
  "reservation-gate-refused": 3,
  "downstream-full": 4,
  "column-capacity": 4,
  /*
  FNXC:WipAdmissionHeldReason 2026-11-20-22:52 (RUFU-758):
  PARITY with the two capacity gates, deliberately, and the reasoning is the ladder's own behaviour:
  `wipAdmissionSignatureFrom` passes the constant reason "capacity", so every WIP-admission refusal at one
  column boundary shares ONE signature and one clock, and `wipAdmissionStallWrite` refreshes it with
  `moreSpecificWipAdmissionGate`, which keeps an incoming code only when it is AT LEAST as sharp. The gate
  label is therefore sticky and its rank decides who wins.

  The sweep's capacity arm returns before `issueRelease` is ever called, so a pass reports either a capacity
  arm or a release refusal and never both — the two are mutually exclusive per pass. At parity the most
  recent refusal wins with no flicker. Ranked ABOVE the capacity gates, a plan problem would keep advertising
  itself after the plan had been fixed and the column had genuinely filled, which is the stale-label defect
  RUFU-372 and RUFU-393 exist to remove; ranked BELOW, one earlier `downstream-full` would mask a real
  premise refusal permanently. Parity is the only rank that is honest in both directions.
  */
  "plan-premise-unmet": 4,
};

/**
 * Which verdicts may carry an occupancy at all.
 *
 * `downstream-full` and `column-capacity` are the sweep measuring its own pool. `move-rejected-or-no-slot` is
 * the honest fallback for a pass that consulted the pool and got no finer verdict anywhere — no reservation
 * seam, or a host whose store supplies no `reserveSlot` — so the pool sample genuinely is the relevant
 * observation. `scheduler-seam` deliberately is NOT in the set: a structural hand-off never consulted a pool,
 * which RUFU-372 measured as 98 of 152 rows blaming capacity in a project with zero in-progress cards.
 */
const WIP_ADMISSION_COUNT_OWNERS: readonly TaskWipAdmissionStallCode[] = [
  "downstream-full",
  "column-capacity",
  "move-rejected-or-no-slot",
];

/*
FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
ONE predicate decides whether an occupancy belongs to a verdict, asked by the core writer that stores it and by
the engine loop that supplies it, so the two can never hold different opinions about who owns a number. The
second clause matters even though the two arms look disjoint: a gate name and a capacity-measured code arriving
on ONE observation is a contradiction about a single crossing, and the contradiction is resolved toward the
specific claim — the gate that refused — by dropping the count rather than by keeping both and hoping a reader
can tell which half is true. That hope is precisely what produced a card reading "3 of 10 slots held" while
waiting on a file-scope lease.
*/
export function wipAdmissionCountsAreOwn(
  code: TaskWipAdmissionStallCode,
  gate: TaskWipRefusalGate | undefined,
): boolean {
  if (gate !== undefined) return false;
  return WIP_ADMISSION_COUNT_OWNERS.includes(code);
}

/**
 * Same wait, better information: on a refresh the gate may be sharpened, never duller. Without this the
 * label an operator sees depends on which of the two writers polled last, and the graph's `scheduler-seam`
 * would repeatedly erase the arm the hold/release sweep actually measured.
 */
function moreSpecificWipAdmissionGate(
  existing: TaskWipAdmissionStallCode,
  incoming: TaskWipAdmissionStallCode,
): TaskWipAdmissionStallCode {
  return WIP_ADMISSION_GATE_SPECIFICITY[incoming] >= WIP_ADMISSION_GATE_SPECIFICITY[existing] ? incoming : existing;
}

/*
FNXC:WipAdmissionSampleConsistency 2026-11-23-06:30 (RUFU-942):
Which gate labels assert that a capacity pool has ZERO free slots. The list is an explicit allowlist, so a
new code defaults to NOT claiming exhaustion — the repo's convention for a predicate that must not acquire
an unproven member by omission. `no-downstream-capacity-column` is deliberately out: it says the boundary
has no pool to measure, which is not a claim that some pool is full.

Why the predicate exists at all: `moreSpecificWipAdmissionGate` lets a label survive a refresh it did not
re-measure (RUFU-393, so a lazy `scheduler-seam` witness cannot erase the arm the sweep measured), while
`occupants`/`limit`/`poolId` are replaced with the newest sample every accepted write. Those two rules were
individually justified and jointly unsound: the inherited claim and the numbers that refute it land in one
record. Measured on RUFU-524 (project Fusion, 2026-11-10 ~20:01Z) — `code: "downstream-full"`, `poolId:
"WF-001"`, `occupants: 1`, `limit: 4`, `stallCount: 5`. `1 >= 4` is false, so the label and the pair cannot
come from one measurement, and the card face rendered "The WF-001 limit of 4 is full (1 in use)".

RUFU-442 and RUFU-372 freeze the announcement's IDENTITY and its COUNTS so a sustained wait emits at most 4
records/hour/card. Neither rule authorizes freezing an INHERITED CLAIM past the sample that publishes it:
a frozen identity bounds the storm, a frozen verdict serves the lie. So the sharpening ladder stays exactly
as RUFU-393 built it, and `wipAdmissionPublishedCode` adds the one missing condition — a code that was not
measured by the publishing pass must still be true of that pass's own numbers.
*/
export const WIP_ADMISSION_POOL_EXHAUSTION_CODES: readonly TaskWipAdmissionStallCode[] = [
  "downstream-full",
  "column-capacity",
];

/**
 * True unless `code` claims an exhausted pool AND the sample disproves it.
 *
 * Absent or non-finite numbers are NOT disproving, which is RUFU-372's honest-absence rule read the other
 * way: an absent count means no pool was consulted, never an empty one, so the graph's fact-less
 * `scheduler-seam` witness keeps RUFU-393's ratchet untouched instead of dulling a measured label. Only a
 * real measurement can contradict a real claim.
 */
export function wipAdmissionPoolClaimProven(
  code: TaskWipAdmissionStallCode,
  occupants: number | undefined,
  limit: number | undefined,
): boolean {
  if (!(WIP_ADMISSION_POOL_EXHAUSTION_CODES as readonly string[]).includes(code)) return true;
  return !wipAdmissionCountsDisproveFullness(occupants, limit);
}

/*
FNXC:WipAdmissionSampleConsistency 2026-11-23-08:55 (RUFU-942):
The arithmetic half of the rule above, split out because the card face is handed the same pair of numbers
without the gate that produced them and must ask the identical question: "do the counts I am about to print
leave room?". Exported so that surface re-uses the writer's arithmetic instead of restating it — two copies
of `occupants < limit` drift the moment one of them grows a NaN branch. This is the ONLY authority on that
question and it answers nothing else: it never names a gate, so the RUFU-372 rule that a rendering surface
must not re-derive WHICH gate bound stays intact. Counts absent or unparseable answer "nothing is
disproven" — an unrecorded number is not evidence of a free slot (RUFU-372's honest absence), which is what
keeps a fact-less witness from dulling a genuine exhaustion claim.
*/
export function wipAdmissionCountsDisproveFullness(occupants: number | undefined, limit: number | undefined): boolean {
  if (typeof occupants !== "number" || typeof limit !== "number") return false;
  if (!Number.isFinite(occupants) || !Number.isFinite(limit)) return false;
  return occupants < limit;
}

/**
 * The code a write may publish: the specificity-resolved label, unless that label was inherited from an
 * earlier pass and the numbers being written right now refute it. A relabel never touches `firstAt`,
 * `stallCount`, or `signature` — the storm bound and the age claim are exactly what the identity protects.
 */
function wipAdmissionPublishedCode(
  resolved: TaskWipAdmissionStallCode,
  observation: WipAdmissionStallObservation,
): TaskWipAdmissionStallCode {
  if (resolved === observation.code) return resolved;
  return wipAdmissionPoolClaimProven(resolved, observation.occupants, observation.limit)
    ? resolved
    : observation.code;
}

/**
 * Minimum spacing between two records (row write + audit row) of one card's UNCHANGED withheld
 * crossing. A changed condition always records immediately; this bounds only repetition.
 *
 * The value matches RUFU-273's `PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS` deliberately: the two lanes are
 * the same fault class observed at a poll rate, and a floor that differs per lane would make the
 * operator-visible row budget depend on which gate refused rather than on the fault. At 15 min an
 * unbounded ~180 rows/hour/card becomes at most 4.
 */
export const WIP_ADMISSION_STALL_REFRESH_FLOOR_MS = 15 * 60_000;

/**
 * How long an unchanged withheld crossing must hold before it earns the card face.
 *
 * Deliberately LONGER than the refresh floor: the first park is normal scheduling and stays off the
 * chip (a capacity wait self-clears the moment a slot frees — branding routine work abnormal is how a
 * badge loses its meaning), while a refusal still holding an hour later is no longer a transient and has
 * no other announcer on the execution lane (RUFU-180's stall sweep is review-lane only, RUFU-273's is
 * planning-lane only).
 */
export const WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS = 60 * 60_000;

/** Fixed vocabulary guard: a stored code outside this set is treated as no episode at all. */
/*
FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
The table is exported so a surface reads the ranking instead of restating it, and the code-exists test can ask
the registry rather than a hard-coded list that drifts the first time a code is added.
*/
export const WIP_ADMISSION_STALL_CODES: readonly TaskWipAdmissionStallCode[] = [
  "scheduler-seam",
  "column-capacity",
  "capacity-rejection-without-facts",
  "downstream-full",
  "move-rejected-or-no-slot",
  "no-downstream-capacity-column",
  "awaiting-planning",
  "awaiting-approval",
  /*
  FNXC:WipAdmissionHeldReason 2026-11-20-22:52 (RUFU-758): added deliberately, NOT compiler-forced.
  `WIP_ADMISSION_GATE_SPECIFICITY` and `WIP_ADMISSION_STALL_SENTENCES` are `Record<TaskWipAdmissionStallCode,…>`,
  so a new union member fails the typecheck until it is updated. This one is a plain array: forgetting it
  leaves the typecheck green and silently degrades every stored episode carrying the code to NO EPISODE AT ALL
  (`readWipAdmissionStallEpisode` fail-closes on an unknown code), i.e. the card would lose its badge, its
  History line and its record — the exact regression RUFU-758 exists to avoid. `isWipAdmissionStallCode` is
  the only reader of this set.
  */
  "plan-premise-unmet",
  "reservation-gate-refused",
];

/** True when `code` is one the row may carry. Keeps the union the single source of truth. */
export function isWipAdmissionStallCode(code: unknown): code is TaskWipAdmissionStallCode {
  return typeof code === "string" && (WIP_ADMISSION_STALL_CODES as readonly string[]).includes(code);
}

/**
 * The one signature shape for a withheld hold->WIP crossing: the boundary itself and nothing else.
 *
 * What is deliberately NOT in the identity is the whole design, and the rule is one sentence: a field may
 * enter the identity only if it cannot change while the SAME wait continues. Three candidates fail that
 * test, and each of them re-creates the row flood or destroys the age claim when included:
 *
 * - the refusing GATE and the POOL: two writers observe one wait at different precision. The graph can only
 *   ever report that the seam declined; the hold/release sweep reads the pool and the readiness probes and
 *   names the actual arm. If either were identity, arriving at better information would read as a brand-new
 *   wait — resetting `firstAt`, so a card refused for two days would suddenly report fifteen minutes.
 * - the OBSERVING NODE: the graph reports the node that declined (`parse`, say) and the release sweep has no
 *   node at all, so a sweep-authored episode would carry a sentinel and the graph's later park would look
 *   like a different wait. The node names WHO saw the refusal, not WHICH wait it is.
 *
 * Node, pool, occupants, limit, and gate therefore live on the episode as PROPERTIES that a refresh may
 * sharpen in place, while the identity stays the crossing. The engine's own regression test
 * (`wip-admission-park.test.ts > publishes a measured sweep verdict under the graph's node`) is what proved
 * the pool had to come out: with it in, the sweep's first measurement of a pool the graph never consulted
 * split one two-day wait into a fresh fifteen-minute episode.
 */
export function wipAdmissionParkSignature(input: {
  reason: string;
  fromColumn: string | null;
  toColumn: string | null;
}): string {
  return [input.reason, `${input.fromColumn ?? "-"}->${input.toColumn ?? "-"}`].join("|");
}

/** The observation a writer supplies; `signature` is computed by the caller from stable facts only. */
export interface WipAdmissionStallObservation {
  code: TaskWipAdmissionStallCode;
  signature: string;
  nodeId: string;
  fromColumn: string;
  toColumn: string;
  poolId?: string;
  occupants?: number;
  limit?: number;
  /*
  FNXC:CapacityGateFacts 2026-11-02-22:12 (RUFU-372): who holds the refused pool, and how long its
  longest-held occupant has been there. Both are forensic like `occupants`/`limit` — they never enter
  `signature` (see `wipAdmissionParkSignature`) because a holder list churns whenever any card on the
  board moves, which would restart the age of a wait that has not changed. They exist so the card face
  can answer "who is holding my slot, and for how long" from the board payload alone; absent means the
  refusal carried no holder set, which the notice renders as UNRECORDED, never as an empty pool.
  */
  heldBy?: string[];
  oldestHolderAgeMs?: number;
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  Which gate refused, from the reservation seam. Like the counts it is NOT identity and it does NOT spread:
  `shape` is rebuilt from each observation, so an observation that cannot name a gate drops the gate a
  previous one named. That is deliberate and is the same posture the pool counts already take — a claim a
  writer cannot currently support must not survive on the strength of an older observation, which is how a
  two-day-old `occupants` figure ended up decorating a refusal it had nothing to do with.
  */
  gate?: TaskWipRefusalGate;
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  Which readiness probe refused, for the two readiness-class gates. Like `gate` it is NOT identity and it does
  NOT spread: `shape` is rebuilt from each observation, so an observation that cannot name an arm drops the
  arm a previous one named, and the newest measurement is the only claim the record carries.

  The refresh floor bounds the arm's refresh exactly as it bounds the code's, and that is a deliberate cost:
  an arm that changed mid-wait becomes durable, announced, and rendered at the next accepted write (at most
  one floor later) rather than at the next pass, because forcing a write per arm change would put this
  episode back on the per-pass cadence RUFU-393 was written to bound (measured there: ~3 writes per minute
  per card for 2 d 19 h).
  */
  readinessReason?: TaskWipAdmissionReadinessReason;
  /*
  FNXC:AssignedAgentLaneDown 2026-11-28-12:20 (RUFU-1224):
  The card's own owner's live lane-down episode, passed by the caller when it read one off the card it is
  refusing. Present means "this crossing was withheld from a card whose execution lane is not running", and
  this author records NOTHING: a capacity episode would claim a measurement (a full pool) that no lane made.
  */
  ownerLaneDownEpisode?: AssignedAgentLaneDownEpisode;
}

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
Which refusals are READINESS refusals (a plan, an approval, a premise) rather than capacity ones (a slot). The
class picks the sentence family and the card's badge, and it is DERIVED here from the episode's own gate code
rather than stored as a second field every writer would have to remember to declare.

That derivation is sound because of two rules this file already enforces, and those rules are what make it so:
`moreSpecificWipAdmissionGate` sharpens a refreshing episode UPWARD ONLY over `WIP_ADMISSION_GATE_SPECIFICITY`,
where `awaiting-planning` and `awaiting-approval` rank 2 — BELOW `move-rejected-or-no-slot` (3) and the
capacity-measured gates (4) — so a slot-bound refusal can never leave an episode labelled as readiness: it
out-ranks that label and keeps its own. And `wipAdmissionCountsAreOwn` refuses to store any occupancy under a
non-count-owning code, so an episode labelled readiness can never carry the `occupants`/`limit` its sentence must
not quote. RUFU-958's upward sharpening is therefore the mechanism that makes the class readable from the label,
not a reason it is unreadable.

These are also exactly the two gates `wipAdmissionGateHasInLaneRemedy` (engine) refuses to treat as
dispatch-deferring: a card refused for readiness is a card with an OPEN OWNERSHIP QUESTION. The two vocabularies
stay separate on purpose — this set answers "which copy family does the refusal need", that one answers "may this
card be dispatched", and neither becomes a second opinion about the other.
*/
const WIP_ADMISSION_READINESS_CLASS_CODES: ReadonlySet<TaskWipAdmissionStallCode> = new Set([
  "awaiting-planning",
  "awaiting-approval",
]);

/**
 * Whether a refusal episode is a readiness refusal or a capacity one — the single owner of that verdict, read by
 * the wire row's `readinessClass` and by the card face. Derived from the gate code under the two rules documented
 * above rather than stored, so a row written before this class existed answers the question too: RUFU-954's
 * already-parked episode becomes readable on the next render instead of waiting for a writer that may not come
 * for another refresh floor.
 */
export function wipAdmissionEpisodeIsReadiness(
  episode: Pick<TaskWipAdmissionStallEpisode, "code">,
): TaskWipAdmissionRefusalClass {
  return WIP_ADMISSION_READINESS_CLASS_CODES.has(episode.code) ? "readiness" : "capacity";
}

/** Upper bound on persisted holder ids. A pool's occupants can exceed any display budget, so the stored
 *  set is capped at write time — an unbounded id array in `sourceMetadata` would ride along on every
  task hydration for a card that needs five names at most. */
export const WIP_ADMISSION_HOLDER_ID_CAP = 20;

/** Normalize a writer-supplied holder list to the storable shape: task ids only, capped, `undefined`
 *  when nothing provable was supplied. An EMPTY array survives as empty — "full at zero occupancy" is a
 *  real refusal shape (limit 0) and collapsing it to undefined would erase the distinction. */
function normalizeHeldBy(heldBy: string[] | undefined): string[] | undefined {
  if (!Array.isArray(heldBy)) return undefined;
  const ids = heldBy.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  return ids.slice(0, WIP_ADMISSION_HOLDER_ID_CAP);
}

/** Normalize a holder age: a finite non-negative number, or undefined. A negative or non-finite sample
 *  (a clock skew between the writer and a holder's own row) is dropped rather than stored, because a
 *  nonsense age is worse than an unrecorded one — the notice would render it as a fact. */
function normalizeHolderAgeMs(ms: number | undefined): number | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined;
  return Math.floor(ms);
}

/**
 * Read the persisted withheld-crossing episode off a row. Validation is structural, not permissive: a
 * malformed or hand-edited value degrades to silence (see the module FNXC).
 */
export function readWipAdmissionStallEpisode(
  sourceMetadata: Record<string, unknown> | undefined,
): TaskWipAdmissionStallEpisode | undefined {
  const raw = sourceMetadata?.[WIP_ADMISSION_STALL_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Partial<TaskWipAdmissionStallEpisode>;
  if (!isWipAdmissionStallCode(candidate.code)) return undefined;
  if (typeof candidate.signature !== "string" || candidate.signature.length === 0) return undefined;
  if (typeof candidate.nodeId !== "string" || candidate.nodeId.length === 0) return undefined;
  if (typeof candidate.fromColumn !== "string" || typeof candidate.toColumn !== "string") return undefined;
  if (typeof candidate.lastAt !== "string" || typeof candidate.firstAt !== "string") return undefined;
  if (Number.isNaN(Date.parse(candidate.lastAt)) || Number.isNaN(Date.parse(candidate.firstAt))) return undefined;
  if (typeof candidate.stallCount !== "number" || !Number.isFinite(candidate.stallCount)) return undefined;
  /*
  FNXC:CapacityGateFacts 2026-11-02-22:12 (RUFU-372):
  The holder forensics are the ONE place this reader degrades a FIELD instead of the whole episode, and
  the asymmetry is deliberate. The episode's identity fields are load-bearing for a lifecycle bound, so
  a malformed one means the payload is not an episode at all. A holder list or age is decoration on a
  valid episode: an older writer, a hand-edited row, or a partial JSON round-trip must not silence the
  wait notice itself — it loses the names and keeps the truth that the card is being refused. Dropped
  values read back as absent, which every consumer renders as "not recorded".
  */
  const heldBy = Array.isArray(candidate.heldBy)
    ? candidate.heldBy.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : undefined;
  const oldestHolderAgeMs = typeof candidate.oldestHolderAgeMs === "number"
      && Number.isFinite(candidate.oldestHolderAgeMs)
      && candidate.oldestHolderAgeMs >= 0
    ? candidate.oldestHolderAgeMs
    : undefined;
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  The gate degrades as a FIELD alongside the holder forensics, on the same grounds: a stored value outside
  the closed vocabulary means the writer predates it or the payload was hand-edited, and losing the gate
  name must not silence the fact that the card is being refused. An unreadable gate reads back as absent,
  which every surface renders as "not from the reservation seam", never as `"unknown"` — that member is
  reserved for a branch that ran and could not identify itself, and substituting it here would invent a
  measurement out of a parse failure.
  */
  const gate = isWipRefusalGate(candidate.gate) ? candidate.gate : undefined;
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  The readiness arm degrades as a FIELD beside `gate`, on the identical grounds: a stored value outside the
  closed vocabulary means the writer predates it or the payload was hand-edited, and losing the arm name must
  not silence the fact that the card is being refused. An unreadable arm reads back as absent, which every
  surface renders as neutral copy - never as a guessed reason, because a rendered guess is how the card face
  came to say "planned and idle" about a card whose Plan Review had never run.
  */
  const readinessReason = isTaskWipAdmissionReadinessReason(candidate.readinessReason)
    ? candidate.readinessReason
    : undefined;
  const {
    heldBy: _rawHeldBy,
    oldestHolderAgeMs: _rawAge,
    gate: _rawGate,
    readinessReason: _rawReadiness,
    ...rest
  } = candidate;
  return {
    ...(rest as TaskWipAdmissionStallEpisode),
    ...(heldBy ? { heldBy } : {}),
    ...(oldestHolderAgeMs !== undefined ? { oldestHolderAgeMs } : {}),
    ...(gate !== undefined ? { gate } : {}),
    ...(readinessReason !== undefined ? { readinessReason } : {}),
  };
}

/**
 * Decide whether an observation justifies a record, and produce the episode to write.
 *
 * Returns `undefined` when the write must be skipped — an unchanged episode inside the refresh floor.
 * The caller writes the returned episode through `sourceMetadataPatch` keyed by
 * `WIP_ADMISSION_STALL_METADATA_KEY`, which is what keeps every unrelated provenance key alive.
 *
 * `stallCount` resets when the SIGNATURE changes (a genuinely different wait, which must record
 * immediately) and `firstAt` is preserved across refreshes of the same signature, so an episode that
 * has run for two days reads as two days old rather than as fifteen minutes old.
 */
/*
FNXC:AssignedAgentLaneDown 2026-11-28-12:20 (RUFU-1224):
A card whose assigned durable owner is a stopped lane must never carry a CAPACITY-labelled episode. The
observation carries the owner's own lane record (the caller reads it off the card it is refusing) so this
single author can refuse to stamp a capacity cause it did not measure — the same honest-absence discipline as
RUFU-1059's `poolId` rule above, applied to a whole episode rather than to one field. Type-only import: the
runtime dependency stays one-directional from here to `assigned-agent-lane-down.ts`.
*/
import type { AssignedAgentLaneDownEpisode } from "./assigned-agent-lane-down.js";

/**
 * Whether this refusal must not be recorded as an admission stall: the card's own owner is a downed lane,
 * so no slot was ever sought and a capacity label would send the operator to a column limit that is not the
 * binding constraint. Deliberately narrow — it refuses the RECORD, not the refusal itself, which stays
 * whatever the caller's own lane decided.
 */
export function wipAdmissionRefusedByDownedOwner(
  code: TaskWipAdmissionStallCode,
  ownerLaneDownEpisode: AssignedAgentLaneDownEpisode | undefined,
): boolean {
  return ownerLaneDownEpisode !== undefined && WIP_ADMISSION_POOL_EXHAUSTION_CODES.includes(code);
}

export function wipAdmissionStallWrite(
  existing: TaskWipAdmissionStallEpisode | undefined,
  observation: WipAdmissionStallObservation,
  observedAt: number = Date.now(),
): TaskWipAdmissionStallEpisode | undefined {
  const now = new Date(observedAt).toISOString();
  /*
  A downed owner outranks this recorder entirely. The refusal is real — the card genuinely did not cross into
  WIP — but the CAUSE is a lane nobody is polling, and RUFU-393's own rule is that precedence decides which
  remedy an operator is handed. A capacity episode here would render "No execution slot" with Retry offered
  while the owner sat paused with its retries spent, which is the exact dead end this feature removes.
  */
  if (wipAdmissionRefusedByDownedOwner(observation.code, observation.ownerLaneDownEpisode)) return undefined;
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  The occupancy is copied only for a verdict whose own author measured it. This line is where the measured
  defect died: the release sweep concluded there was ROOM, and the collapse that turned that pass into
  "the move was refused" stapled the room-proving sample (3 of 10) onto the refusal anyway, for 159 passes
  over 2 d 20 h, beside a history line naming a file-scope lease. A refusal that names its gate therefore
  carries that gate's holder set and NO pool count, because the gate that refused was never the pool.
  */
  const countsAreOwns = wipAdmissionCountsAreOwn(observation.code, observation.gate);
  const forensics = {
    /*
    FNXC:CapacityAttribution 2026-11-24-16:20 (RUFU-1059):
    The pool IDENTITY travels under the same predicate as the counts, not outside it. `poolId` beside a refusal
    is an instruction to go look at that pool for the blocker, and for a gate-named refusal the blocker is not
    there - it is a lease, a lock, or a pause. RUFU-372's honest-absence rule is about what an absent field
    claims, and `poolId` without counts claims "this pool, but no numbers", which is the same half-truth that
    shipped as "3 of 10 slots held" next to a file-scope lease. Silence is the answer that cannot mislead.
    */
    ...(countsAreOwns && observation.poolId !== undefined ? { poolId: observation.poolId } : {}),
    ...(countsAreOwns && observation.occupants !== undefined ? { occupants: observation.occupants } : {}),
    ...(countsAreOwns && observation.limit !== undefined ? { limit: observation.limit } : {}),
    ...(normalizeHeldBy(observation.heldBy) !== undefined ? { heldBy: normalizeHeldBy(observation.heldBy) } : {}),
    ...(normalizeHolderAgeMs(observation.oldestHolderAgeMs) !== undefined
      ? { oldestHolderAgeMs: normalizeHolderAgeMs(observation.oldestHolderAgeMs) }
      : {}),
    ...(observation.gate !== undefined ? { gate: observation.gate } : {}),
    /*
    FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
    The readiness arm travels UNCONDITIONALLY on its own presence, deliberately NOT under the
    `wipAdmissionCountsAreOwn` predicate that gates the pool counts. That predicate exists because a pool
    sample is another gate's measurement; an arm is the SAME refusal's own report, produced by the readiness
    probe that decided to refuse, so no ownership question arises. It is withheld only when the writer has no
    arm to report (a capacity or graph observation), and then it is absent rather than inherited.
    */
    ...(observation.readinessReason !== undefined ? { readinessReason: observation.readinessReason } : {}),
  };
  const shape = {
    signature: observation.signature,
    nodeId: observation.nodeId,
    fromColumn: observation.fromColumn,
    toColumn: observation.toColumn,
    ...forensics,
  };

  // A different wait is a new episode: it restarts the clock and resets the repeat counter.
  if (existing && existing.signature !== observation.signature) {
    // The publishing pass measured this arm itself, so `wipAdmissionPublishedCode` is a no-op here: the
    // writer never invents a code no observer reported (RUFU-942).
    return {
      ...shape,
      code: wipAdmissionPublishedCode(observation.code, observation),
      lastAt: now,
      firstAt: now,
      stallCount: 1,
    };
  }

  const lastAtMs = existing ? Date.parse(existing.lastAt) : Number.NaN;
  if (existing && Number.isFinite(lastAtMs) && observedAt - lastAtMs < WIP_ADMISSION_STALL_REFRESH_FLOOR_MS) {
    return undefined;
  }

  return {
    ...shape,
    // Same wait, better information: the gate may be sharpened, never duller (RUFU-393) — but a label this
    // pass did NOT measure is published only while this pass's own counts still support it (RUFU-942).
    code: wipAdmissionPublishedCode(
      existing ? moreSpecificWipAdmissionGate(existing.code, observation.code) : observation.code,
      observation,
    ),
    lastAt: now,
    firstAt: existing?.firstAt ?? now,
    stallCount: (existing?.stallCount ?? 0) + 1,
  };
}

/**
 * The key-preserving clear patch for the episode. Writers must use this rather than touching
 * `sourceMetadata` wholesale — a whole-field wipe would orphan `duplicateOf`, `handoffFrom`, and the
 * RUFU-273 planning episode alongside it.
 */
export function clearWipAdmissionStallPatch(): Record<string, unknown> {
  return { [WIP_ADMISSION_STALL_METADATA_KEY]: null };
}

/** Elapsed wait of an episode, measured from the ONE field that proves the start. Never `updatedAt`. */
export function wipAdmissionStallAgeMs(
  episode: TaskWipAdmissionStallEpisode,
  now: number = Date.now(),
): number {
  const first = Date.parse(episode.firstAt);
  if (!Number.isFinite(first)) return 0;
  return Math.max(0, now - first);
}

/** Compact, translator-free elapsed rendering (`2 d 4 h`, `53 m`) shared by every surface. */
export function formatWipAdmissionStallWait(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} m`;
  const days = Math.floor(hours / 24);
  return `${days} d ${hours % 24} h`;
}
