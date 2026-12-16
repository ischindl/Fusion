/*
FNXC:HeapRetention 2026-12-15-18:40:
RUFU-1438 synthetic burst harness. The :4042 engine (FULL owner RUFU) dies on V8 OOM every ~2.3-3 h
with a heap holding 139k duplicate planner-oversight steering strings, 132k/134k workflow node-id
strings ("code-review"/"optional-group"), and 3.2M plain objects (4.12 GB live). This harness drives
K consecutive overseer cycles of the REAL production structures (PlannerOverseerMonitor,
PlannerRecoveryController, TaskStorePlannerSteeringLedger) and the REAL read shapes of the two
whole-board consumers (pollPlannerOverseer's lane-role read and the capacity-admission snapshot read)
over a held-heavy board, and measures after every cycle:
  (a) the size of every nominated in-process structure (plateau = exonerated), and
  (b) the census of wide-payload string instances each read shape materializes per cycle (the
      read-hydration multiplicity the measured multiplicities represent).
Pre-fix shape: the admission read declares NO fields (it hydrates the comment pair - steering strings -
and every other wide payload for every card every cycle) and the poll read carries the shared
lane-role declaration (description/summary/steps/attachments, which its consumer never reads).
Post-fix shape: each read declares only the fields its audited consumer set proves it reads.
The store model is faithful to the measured write semantics: steering appends land in BOTH the
`comments` array (unbounded - comments-ops.ts addCommentImpl pushes with no cap) and the
`steeringComments` array (newest-N trim to MAX_STEERING_COMMENTS = 200, task-artifacts-ops.ts), with
the byte-identical-newest refusal. That unbounded comments family is the supply the pre-fix read
materializes every cycle; the write-side cap on it is the sibling class (RUFU-1421), not this card.
*/

import { PlannerOverseerMonitor } from "../overseer/planner-overseer.js";
import { PlannerRecoveryController } from "../overseer/planner-recovery-controller.js";
import { TaskStorePlannerSteeringLedger } from "../overseer/planner-steering-ledger.js";
import type { Task, TraitFlags } from "@fusion/core";

/*
FNXC:HeapRetention 2026-12-15-18:40:
The held-heavy board shape of the :4042 engine: ~373 non-terminal cards that never reach a terminal
lane, so the completion-time cleanup paths never run for them. K cycles advance a fake clock past
the 30-minute guidance dedupe window (PLANNER_OVERSEER_GUIDANCE_DEDUPE_MS) so every cycle's steering
instruction is a new episode decision, exactly like a long-running engine between OOM restarts.
*/
export const RETENTION_BOARD_CARDS = 373;
export const CYCLE_INTERVAL_MS = 31 * 60 * 1000;
export const DEFAULT_BURST_CYCLES = 12;

/* Sentinel strings mirroring the measured heap multiplicities: the workflow node-id vocabulary and
the planner-oversight steering sentence family. */
export const NODE_ID_SENTINELS = ["code-review", "optional-group"] as const;
export function steeringTextFor(cardIndex: number, cycle: number): string {
  return `[planner-oversight] Retention burst instruction for card ${cardIndex} at cycle ${cycle} - stage alternates so the reason class alternates (RUFU-586 documented alternation).`;
}

/* The wide-payload families a read may declare, mirroring TASK_LIST_READ_FIELD_COLUMNS membership
(the column ownership itself is core's; this harness only needs the family semantics for its fake
store projection and its census). */
const WIDE_FAMILIES = {
  log: ["log"],
  description: ["description"],
  summary: ["summary"],
  steps: ["steps"],
  attachments: ["attachments"],
  workflowStepResults: ["workflowStepResults"],
  comments: ["comments", "steeringComments"],
  source: ["sourceType", "sourceAgentId", "sourceRunId", "sourceSessionId", "sourceMessageId", "sourceParentTaskId", "sourceMetadata"],
} as const;
type WideFamily = keyof typeof WIDE_FAMILIES;

/*
FNXC:HeapRetention 2026-12-15-18:40:
A faithful minimal TaskStore for the burst: the steering write semantics (unbounded comments append +
newest-N steeringComments trim + byte-identical-newest refusal), the ledger's key-level
sourceMetadataPatch write, and the declared-read projection semantics ("declared means the row minus
everything undeclared", RUFU-627/RUFU-871). It is NOT a production store: it exists so the retention
arithmetic is measurable without PostgreSQL, per the plan's sanctioned test seam.
*/
export interface RetentionFakeStore {
  rows: Map<string, Task>;
  clock(): number;
  advanceClock(ms: number): void;
  getTask(id: string): Promise<Task>;
  updateTaskAtomic(id: string, updater: (current: Task) => { sourceMetadataPatch?: Record<string, unknown> } | null): Promise<void>;
  addSteeringComment(id: string, text: string, author?: "user" | "agent"): Promise<void>;
  listTasks(options?: { fields?: readonly string[]; excludeLog?: boolean }): Promise<Task[]>;
  getSettings(): Promise<Record<string, unknown>>;
}

export function createRetentionFakeStore(cardCount: number, startClockMs: number): RetentionFakeStore {
  let clock = startClockMs;
  const rows = new Map<string, Task>();
  for (let i = 0; i < cardCount; i += 1) {
    const id = `RUFU-H${String(i).padStart(4, "0")}`;
    /* Every card carries the measured wide payload: a workflowStepResults history whose entries name
    the node-id sentinels (the 132k/134k multiplicity family), steering history in BOTH comment arrays
    (the 139k family), and the text/steps payloads the shared lane-role declaration hydrates. */
    const stepResults = Array.from({ length: 6 }, (_, j) => ({
      workflowStepId: NODE_ID_SENTINELS[j % NODE_ID_SENTINELS.length],
      phase: j % 2 === 0 ? "pre-merge" : "post-merge",
      status: j < 4 ? "passed" : "pending",
      startedAt: new Date(startClockMs - (j + 1) * 3_600_000).toISOString(),
      completedAt: j < 4 ? new Date(startClockMs - j * 3_600_000).toISOString() : undefined,
    }));
    const seededHistory = 8;
    const comments = Array.from({ length: seededHistory }, (_, j) => ({
      id: `${id}-c${j}`,
      text: steeringTextFor(i, -(seededHistory - j)),
      author: "agent" as const,
      createdAt: new Date(startClockMs - (seededHistory - j) * 86_400_000).toISOString(),
      updatedAt: new Date(startClockMs - (seededHistory - j) * 86_400_000).toISOString(),
    }));
    rows.set(id, {
      id,
      title: `Held card ${i}`,
      column: i % 3 === 0 ? "in-review" : "in-progress",
      status: undefined,
      createdAt: new Date(startClockMs - 30 * 86_400_000).toISOString(),
      updatedAt: new Date(startClockMs - 2 * 3_600_000).toISOString(),
      columnMovedAt: new Date(startClockMs - 5 * 86_400_000).toISOString(),
      paused: false,
      pausedReason: undefined,
      userPaused: false,
      autoMerge: true,
      description: `Held card ${i} description payload that the poll consumer never reads.`,
      summary: `Held card ${i} summary payload that the poll consumer never reads.`,
      steps: Array.from({ length: 4 }, (_, j) => ({ id: `${id}-s${j}`, description: `Step ${j} of card ${i}`, status: "pending" })),
      attachments: [],
      workflowStepResults: stepResults,
      comments: comments.map((c) => ({ ...c })),
      steeringComments: comments.map((c) => ({ id: c.id, text: c.text, author: c.author, createdAt: c.createdAt })),
      sourceMetadata: {
        plannerOversightSteering: {
          signature: "seed-episode",
          deliveredCount: 0,
          lastAt: new Date(startClockMs - 86_400_000).toISOString(),
        },
      },
      sourceType: "task",
    } as unknown as Task);
  }

  const cloneRow = (row: Task): Task => JSON.parse(JSON.stringify(row)) as Task;

  const store: RetentionFakeStore = {
    rows,
    clock: () => clock,
    advanceClock: (ms: number) => {
      clock += ms;
    },
    async getTask(id) {
      const row = rows.get(id);
      if (!row) throw new Error(`Task ${id} not found`);
      return cloneRow(row);
    },
    async updateTaskAtomic(id, updater) {
      const row = rows.get(id);
      if (!row) throw new Error(`Task ${id} not found`);
      const patch = updater(cloneRow(row));
      if (!patch) return;
      /* Key-level merge, exactly like the real sourceMetadataPatch seam: one key leaves every other
      provenance entry alone. */
      if (patch.sourceMetadataPatch) {
        row.sourceMetadata = { ...(row.sourceMetadata ?? {}), ...patch.sourceMetadataPatch };
      }
      row.updatedAt = new Date(clock).toISOString();
    },
    async addSteeringComment(id, text, author = "agent") {
      const row = rows.get(id);
      if (!row) throw new Error(`Task ${id} not found`);
      /* Faithful to addSteeringCommentImpl + addCommentImpl (task-artifacts-ops.ts:891,
      comments-ops.ts:78): the byte-identical NEWEST steering entry is refused; every accepted write
      appends to `comments` with NO cap (the measured unbounded family) and to `steeringComments`
      with the newest-N trim to 200. */
      const steering = (row.steeringComments ?? []) as Array<{ text?: string }>;
      if (steering.length > 0 && steering[steering.length - 1]?.text === text) return;
      const nowIso = new Date(clock).toISOString();
      const commentId = `${id}-steer-${clock}`;
      (row.comments ??= []).push({
        id: commentId,
        text,
        author,
        createdAt: nowIso,
        updatedAt: nowIso,
      } as never);
      (row.steeringComments ??= []).push({ id: commentId, text, author, createdAt: nowIso } as never);
      if (row.steeringComments.length > 200) {
        row.steeringComments = row.steeringComments.slice(-200);
      }
      row.updatedAt = nowIso;
    },
    async listTasks(options) {
      const fields = options?.fields;
      const declared = new Set<string>(fields ?? Object.keys(WIDE_FAMILIES));
      const out: Task[] = [];
      for (const row of rows.values()) {
        const projected: Record<string, unknown> = { ...row };
        for (const [family, columns] of Object.entries(WIDE_FAMILIES) as Array<[WideFamily, readonly string[]]>) {
          if (declared.has(family)) continue;
          for (const column of columns) {
            const value = projected[column];
            /* A dropped family arrives as the empty shape the mapper produces for an absent column:
            arrays empty, objects/strings undefined. The census counts what SURVIVES. */
            projected[column] = Array.isArray(value) ? [] : undefined;
          }
        }
        if (options?.excludeLog !== false) projected.log = [];
        out.push(projected as unknown as Task);
      }
      return out;
    },
    async getSettings() {
      return { autoMerge: true };
    },
  };
  return store;
}

/*
FNXC:HeapRetention 2026-12-15-18:40:
The per-cycle census of wide-payload string instances a read shape materializes. This is the
read-hydration multiplicity the measured heap multiplicities represent: how many steering-text and
node-id string instances one whole-board read brings into the process. A census that grows with K
while the card count is constant is the pre-fix growth the invariant test must show absent.
*/
export interface ReadCensus {
  nodeIds: number;
  steeringTexts: number;
  wideTexts: number;
  rows: number;
}

export function censusWidePayload(rows: readonly Task[]): ReadCensus {
  let nodeIds = 0;
  let steeringTexts = 0;
  let wideTexts = 0;
  const sentinelSet = new Set<string>(NODE_ID_SENTINELS);
  for (const row of rows) {
    for (const result of row.workflowStepResults ?? []) {
      if (sentinelSet.has(result.workflowStepId)) nodeIds += 1;
    }
    for (const comment of row.comments ?? []) {
      if (comment.text.startsWith("[planner-oversight]")) steeringTexts += 1;
    }
    for (const steering of row.steeringComments ?? []) {
      if (steering.text.startsWith("[planner-oversight]")) steeringTexts += 1;
    }
    if (typeof row.description === "string" && row.description.length > 0) wideTexts += 1;
    if (typeof row.summary === "string" && row.summary.length > 0) wideTexts += 1;
    wideTexts += (row.steps ?? []).length;
    wideTexts += (row.attachments ?? []).length;
  }
  return { nodeIds, steeringTexts, wideTexts, rows: rows.length };
}

/* The production read option bags, verbatim from the two whole-board consumers:
- pollPlannerOverseer reads through listTasksInLaneRoles, whose shared declaration is
  ["description","summary","steps","attachments","workflowStepResults","source"] (RUFU-871);
- the capacity-admission snapshot read at project-engine.ts passes NO fields (slim:false,
  includeArchived:false, excludeLog:true).
The post-fix bags declare only the audited consumer sets. */
export const POLL_READ_FIELDS_SHARED = ["description", "summary", "steps", "attachments", "workflowStepResults", "source"] as const;
export const POLL_READ_FIELDS_NARROWED = ["workflowStepResults", "source"] as const;
export const ADMISSION_READ_FIELDS_NONE: readonly string[] | undefined = undefined;
export const ADMISSION_READ_FIELDS_NARROWED = ["workflowStepResults"] as const;

export interface CycleMeasurement {
  cycle: number;
  /* Structure sizes (the nominated in-process structures). */
  monitorObservations: number;
  monitorTasks: number;
  controllerAttempts: number;
  controllerPendingConfirmations: number;
  controllerGuidancePostedAt: number;
  controllerLastActions: number;
  steeringCommentsTotal: number;
  commentsTotal: number;
  /* Per-cycle read census for both shapes. */
  pollCensus: ReadCensus;
  admissionCensus: ReadCensus;
}

export interface RetentionBurstOptions {
  cycles?: number;
  cardCount?: number;
  cycleIntervalMs?: number;
  /* The field declarations under test. Defaults are the PRE-FIX production shapes. */
  pollFields?: readonly string[] | undefined;
  admissionFields?: readonly string[] | undefined;
  startClockMs?: number;
}

function privateSize(target: object, key: string): number {
  const value = (target as Record<string, unknown>)[key];
  if (value instanceof Map) return value.size;
  return -1;
}

/*
FNXC:HeapRetention 2026-12-15-18:40:
Drive K cycles of the real structures over a held-heavy board with a CONSTANT active-card count.
The steering instruction alternates its stage per cycle, which is the alternation RUFU-586's own
documentation names as the case the byte-identical guard does not absorb: a new reason class presents
a fresh budget, so the writer posts and the comments family grows - the measured supply. The monitor
ring buffer, the controller maps, the steeringComments trim, and the ledger's tracked-signature cap
are all driven for real and measured after every cycle.
*/
export async function runRetentionBurst(options: RetentionBurstOptions = {}): Promise<CycleMeasurement[]> {
  const cycles = options.cycles ?? DEFAULT_BURST_CYCLES;
  const cardCount = options.cardCount ?? RETENTION_BOARD_CARDS;
  const cycleIntervalMs = options.cycleIntervalMs ?? CYCLE_INTERVAL_MS;
  const startClockMs = options.startClockMs ?? Date.UTC(2026, 11, 12, 3, 33, 0);
  const pollFields = options.pollFields === undefined ? POLL_READ_FIELDS_SHARED : options.pollFields;
  const admissionFields = options.admissionFields === undefined ? ADMISSION_READ_FIELDS_NONE : options.admissionFields;

  const store = createRetentionFakeStore(cardCount, startClockMs);
  const advanceClock = () => store.advanceClock(cycleIntervalMs);

  const ledger = new TaskStorePlannerSteeringLedger(store as never, { now: () => store.clock() });
  const monitor = new PlannerOverseerMonitor();
  const controller = new PlannerRecoveryController({
    snapshotProvider: monitor,
    steeringLedger: ledger,
    handlers: {
      /* The production writer sequence: the guidance text is posted through the steering comment
      channel only after the ledger gate allowed it (RUFU-586: evaluate before dispatch, recordDelivery
      only after a real post). */
      injectGuidance: async (task, decision) => {
        await store.addSteeringComment(task.id, `[planner-oversight] ${decision.reason} (cycle instruction)`, "agent");
      },
    },
  });

  /* The reason classes a stalled card alternates between, cycling per cycle. RUFU-586's own
  documentation names the case this models: one watched stage renders at most three reason classes,
  and two flapping watched stages can present more classes than the episode tracks, so an evicted
  `prior` budget refills when its class returns - the documented supply of alternating steering
  writes the byte-identical-newest guard does not absorb. */
  const REASON_CLASSES = ["stuck", "blocked", "failed"] as const;
  let suppressedTotal = 0;
  let allowedTotal = 0;

  const wipFlags: TraitFlags = { countsTowardWip: true };
  const reviewFlags: TraitFlags = { mergeBlocker: true, humanReview: true };
  const measurements: CycleMeasurement[] = [];

  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    advanceClock();
    const rows = [...store.rows.values()];

    /* Phase A - the steering writer, driven per card with the ALTERNATING stage and reason class the
    overseer presents when a stalled card's watched stage flaps (RUFU-586's documented non-absorbed
    case). The real ledger gate decides; the writer posts only what the gate allows. */
    for (const row of rows) {
      const stage = cycle % 2 === 0 ? "execute" : "review";
      const reasonClass = REASON_CLASSES[cycle % REASON_CLASSES.length];
      const request = {
        taskId: row.id,
        action: "inject_guidance" as const,
        stage,
        reason: `Signal: ${reasonClass} - executor inactive for over ${cycle}h on a held card`,
        now: store.clock(),
      };
      const gate = await ledger.evaluate(request);
      if (gate.allowed) {
        allowedTotal += 1;
        await store.addSteeringComment(row.id, steeringTextFor(Number(row.id.slice(-4)), cycle), "agent");
        await ledger.recordDelivery(request);
      } else {
        suppressedTotal += 1;
      }
    }

    /* Phase B - the real observation and recovery structures, per card, exactly as the poll loop
    drives them (observeTask then tick), with the clock seam threaded. */
    for (const row of rows) {
      const flags = row.column === "in-review" ? reviewFlags : wipFlags;
      await monitor.observeTask(row, "autonomous", { now: () => store.clock(), executorStuckAfterMs: 60 * 60 * 1000, columnFlags: flags });
      await controller.tick(row, { now: () => store.clock(), settings: { autoMerge: true } });
    }

    /* Phase C - the two whole-board read shapes, measured as the production consumers issue them. */
    const pollRows = await store.listTasks({ fields: pollFields, excludeLog: true });
    const admissionRows = await store.listTasks({ fields: admissionFields, excludeLog: true });

    let steeringCommentsTotal = 0;
    let commentsTotal = 0;
    for (const row of store.rows.values()) {
      steeringCommentsTotal += (row.steeringComments ?? []).length;
      commentsTotal += (row.comments ?? []).length;
    }

    const observations = (monitor as unknown as { observations: Map<string, unknown[]> }).observations;
    let observationEntries = 0;
    for (const list of observations.values()) observationEntries += list.length;

    measurements.push({
      cycle,
      monitorObservations: observationEntries,
      monitorTasks: observations.size,
      controllerAttempts: privateSize(controller, "attempts"),
      controllerPendingConfirmations: privateSize(controller, "pendingConfirmations"),
      controllerGuidancePostedAt: privateSize(controller, "guidancePostedAt"),
      controllerLastActions: privateSize(controller, "lastActions"),
      steeringCommentsTotal,
      commentsTotal,
      pollCensus: censusWidePayload(pollRows),
      admissionCensus: censusWidePayload(admissionRows),
    });
  }

  /* The gate's own accounting rides along so the invariant test can assert the rate bound exists
  (the ledger suppressed the repeats even while the alternating classes kept the supply flowing). */
  (measurements as CycleMeasurement[] & { gateAccounting?: { allowed: number; suppressed: number } }).gateAccounting = {
    allowed: allowedTotal,
    suppressed: suppressedTotal,
  };
  return measurements;
}