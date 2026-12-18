/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
The operator-notice half of the durable engine-start failure carrier. Modeled on the RUFU-462
heap-ceiling notice: one composition point, three lanes, reuse - never invent.

  1. the dashboard runtime log (`warn`, one line per observed attempt);
  2. one `emitBoundedRunAudit` row per distinct `(projectId, failedAt)` PER PROCESS, latched by a
     module-level Set, so a 10-second status poll (`POLL_INTERVAL_MS = 10000` in useEngineStatus.ts)
     against a standing record cannot turn one failure into hundreds of rows;
  3. one Mailbox item per UTC day per project via the idempotent `sendMessageOnce` seam with a
     deterministic daily key - the same one-shot channel the retention and heap-ceiling notices use.

CHANNEL HONESTY: no new channel, no SSE event type, and NO wedge descriptor. RUFU-485 and RUFU-288
both record what reusing the generic `terminal-failed` wedge key costs (automatic recovery claims a
card it can only re-refuse, and the one alert that named the fix is withheld); this notice is a
per-project condition, not a card, so it gets neither.

The notice fires only where the outage is visible: the `/api/engine/status` handler, which is the
only place that has resolved the failure. The accepted limitation, stated rather than hidden: the
notice needs a board process that has the project open and polls its status - a board nobody opens
still gets the durable row, the banner on first visit, and the log lane of any engine-side report.

MAILBOX RESOLUTION: prefer the runtime's `getMessageStore()` (routes and SSE share one instance),
else build the project's `MessageStore` over the default store's already-open async layer exactly
as `routes/register-messaging-scripts.ts` does, cached per rootDir. Where neither exists the log
lane still fires and the notice lane resolves false.

PAYLOAD HONESTY: run-audit metadata is ids/counts/fixed enums only (`projectId`, `stage`,
`timedOut`, `failureCount`, `host`, `pid`); the failure MESSAGE is operator-facing prose that lives
in the Mailbox `content` and the log line, never in the row.

BEST-EFFORT: nothing here throws, rejects, or blocks the status read that observed it.
*/

import {
  DASHBOARD_USER_ID,
  MessageStore,
  emitBoundedRunAudit,
  type MessageCreateInput,
  type TaskStore,
} from "@fusion/core";
import { requireAsyncLayer } from "./require-async-layer.js";
import type { RuntimeLogger } from "./runtime-logger.js";
import type { EngineStatusPayload } from "./server.js";

/** The one mailbox method this notice needs; `MessageStore` structurally satisfies it. */
export interface EngineStartFailureMailbox {
  sendMessageOnce(
    input: MessageCreateInput,
    idempotencyKey: string,
  ): Promise<{ inserted?: boolean } | unknown>;
}

/** Idempotency bucket for the Mailbox notice: one engine-start-failure notice per project per UTC day. */
export const ENGINE_START_FAILURE_NOTICE_BUCKET_MS = 24 * 60 * 60 * 1000;

/** The run-audit row the board lane leaves behind. Declared in `@fusion/core`. */
export const ENGINE_START_FAILURE_MUTATION_TYPE = "project:engine-start-failed";

/** The facts one observed failed attempt carries; the carrier row's own fields plus the writer's identity. */
export interface EngineStartFailureNoticeFacts {
  projectId: string;
  /** ISO instant of the most recent failed attempt (the latch key's time axis). */
  at: string;
  /** The closed stage vocabulary member the attempt was blocked on. */
  stage: string;
  /** Bounded failure message, for the log line and the Mailbox content ONLY - never run-audit. */
  message: string;
  timedOut: boolean;
  /** Consecutive failed attempts, when known. */
  failureCount?: number;
  /** Hostname of the process that recorded the failure, when known. */
  host?: string | null;
  /** PID of the process that recorded the failure, when known. */
  pid?: number | null;
}

export interface EngineStartFailureNoticeDeps {
  logger: Pick<RuntimeLogger, "warn">;
  /** Anything holding `recordRunAuditEvent` (a `TaskStore`), fed straight to the bounded seam. */
  auditHost?: Parameters<typeof emitBoundedRunAudit>[0];
  resolveMailbox?: () => EngineStartFailureMailbox | null | undefined;
  nowMs?: number;
  noticeBucketMs?: number;
}

/** The result of one observation - which lanes actually ran, for tests and callers. */
export interface EngineStartFailureNoticeReport {
  /** True when the log lane ran. */
  logged: boolean;
  /** True when this process had not yet reported this `(projectId, failedAt)`. */
  auditEmitted: boolean;
  /** True when a Mailbox write was attempted and accepted (same-day duplicates collapse in the store). */
  noticeWritten: boolean;
}

/*
One audit row per distinct (projectId, failedAt) per process. A standing record polled every 10
seconds must stay one countable row per failed attempt, not one per poll; a NEW attempt (new `at`)
is a new row, which is what makes the streak countable after the fact.

FNXC:EngineStartFailureSurfacing 2026-12-18-03:40 (RUFU-1268):
named ceiling, so the latch cannot grow for the process lifetime. Entries are insertion-ordered,
so an over-ceiling eviction retires the OLDEST attempt's key - an attempt reported that long ago
is already durably recorded, and the cost of retiring it is at worst one extra audit row if that
exact attempt is somehow re-observed. The bound trades zero correctness for a fixed memory shape.
*/
// retention-bounded: AUDIT_LATCH_MAX_KEYS
const AUDIT_LATCH_MAX_KEYS = 256;
const auditLatch = new Set<string>();

/** Insert with the named ceiling enforced: over the bound, retire the oldest reported attempt. */
function latchAuditAttempt(key: string): void {
  if (auditLatch.has(key)) return;
  if (auditLatch.size >= AUDIT_LATCH_MAX_KEYS) {
    const oldest = auditLatch.values().next().value;
    if (oldest !== undefined) auditLatch.delete(oldest);
  }
  auditLatch.add(key);
}

/** Test-only seam: forget the per-process latch so a suite can re-report the same attempt. */
export function resetEngineStartFailureNoticeForTesting(): void {
  auditLatch.clear();
}

/**
 * Deterministic idempotency key: one Mailbox notice per project per UTC day. The bucket - not a
 * state transition - is what bounds the repeat, exactly as the heap-ceiling notice bounds its host.
 */
export function buildEngineStartFailureNoticeIdempotencyKey(
  projectId: string,
  nowMs: number = Date.now(),
  bucketMs: number = ENGINE_START_FAILURE_NOTICE_BUCKET_MS,
): string {
  const bucket = Math.floor(nowMs / Math.max(1, bucketMs));
  return `engine-start-failed:${projectId}:${bucket}`;
}

/** One-line log fact: ids and enums only in the structured context; the message rides the prose. */
export function buildEngineStartFailureLogMessage(facts: EngineStartFailureNoticeFacts): string {
  return [
    `Engine start for project ${facts.projectId} failed (stage: ${facts.stage}`,
    facts.timedOut ? ", timed out" : "",
    facts.failureCount !== undefined ? `, consecutive failures: ${facts.failureCount}` : "",
    `).`,
    facts.message ? ` ${facts.message}` : "",
  ].join("");
}

/** Numeric/enum context for the log line: never the raw failure prose. */
export function buildEngineStartFailureLogContext(
  facts: EngineStartFailureNoticeFacts,
): Record<string, string | number | boolean> {
  return {
    projectId: facts.projectId,
    stage: facts.stage,
    timedOut: facts.timedOut,
    ...(facts.failureCount !== undefined ? { failureCount: facts.failureCount } : {}),
  };
}

/** Operator-facing Mailbox prose: what failed, when, how many times, and where to act. */
export function buildEngineStartFailureNoticeContent(facts: EngineStartFailureNoticeFacts): string {
  const lines = [
    `**Engine start failed for project ${facts.projectId}**`,
    "",
    `The project's engine could not start. The board shows the project as not connected until a`,
    `start succeeds; nothing is scheduled or heartbeating for it in the meantime.`,
    "",
    `- Stage: \`${facts.stage}\``,
    `- Last attempt: ${facts.at}`,
  ];
  if (facts.failureCount !== undefined) lines.push(`- Consecutive failures: ${facts.failureCount}`);
  if (facts.host) lines.push(`- Recorded by host: \`${facts.host}\``);
  if (facts.timedOut) lines.push("- The attempt timed out at its deadline rather than being refused.");
  if (facts.message) {
    lines.push("", `Recorded message:`, "", "```", facts.message, "```");
  }
  lines.push(
    "",
    "Remedy: start (or restart) this project's engine from a board with an engine manager, or on",
    "the engine host itself. A successful start clears this record automatically. The durable",
    "record lives in `central.project_engine_start_failure`; the same fact is one audit row under",
    "`project:engine-start-failed`.",
  );
  return lines.join("\n");
}

/**
 * Report one observed engine-start failure. NEVER throws and NEVER rejects: every lane is either
 * swallowed or handed to a bounded seam, and the awaited part is only the Mailbox write, which
 * callers fire-and-forget (`void`).
 */
export async function reportEngineStartFailure(
  facts: EngineStartFailureNoticeFacts,
  deps: EngineStartFailureNoticeDeps,
): Promise<EngineStartFailureNoticeReport> {
  // Lane 1: the log. Swallowed like every other lane: reporting must never become the failure.
  let logged = false;
  try {
    deps.logger.warn(
      buildEngineStartFailureLogMessage(facts),
      buildEngineStartFailureLogContext(facts),
    );
    logged = true;
  } catch {
    // Swallowed on purpose.
  }

  // Lane 2: one audit row per distinct (projectId, failedAt) per process, through the bounded seam.
  let auditEmitted = false;
  const latchKey = `${facts.projectId}:${facts.at}`;
  if (!auditLatch.has(latchKey)) {
    latchAuditAttempt(latchKey);
    void emitBoundedRunAudit(
      deps.auditHost,
      {
        agentId: "dashboard-engine-status",
        runId: `${ENGINE_START_FAILURE_MUTATION_TYPE}:${facts.projectId}:${facts.at}`,
        domain: "database",
        mutationType: ENGINE_START_FAILURE_MUTATION_TYPE,
        target: facts.projectId,
        // ids/counts/fixed enums only - the failure MESSAGE is never metadata.
        metadata: {
          projectId: facts.projectId,
          stage: facts.stage,
          timedOut: facts.timedOut,
          failureCount: facts.failureCount ?? null,
          host: facts.host ?? null,
          pid: facts.pid ?? null,
        },
      },
      { log: { warn: (message: string) => { try { deps.logger.warn(message); } catch { /* swallowed */ } } } },
    );
    auditEmitted = true;
  }

  // Lane 3: one Mailbox item per project per UTC day.
  let mailbox: EngineStartFailureMailbox | null | undefined;
  try {
    mailbox = deps.resolveMailbox?.();
  } catch {
    mailbox = null;
  }
  let noticeWritten = false;
  try {
    if (mailbox) {
      await mailbox.sendMessageOnce(
        {
          fromId: "system",
          fromType: "system",
          toId: DASHBOARD_USER_ID,
          toType: "user",
          type: "system",
          content: buildEngineStartFailureNoticeContent(facts),
          // ids/counts/fixed enums only - the prose is the `content` field, never the metadata.
          metadata: {
            kind: "engine-start-failure-notice",
            projectId: facts.projectId,
            stage: facts.stage,
            timedOut: facts.timedOut,
            failureCount: facts.failureCount ?? null,
          },
        },
        buildEngineStartFailureNoticeIdempotencyKey(
          facts.projectId,
          deps.nowMs ?? Date.now(),
          deps.noticeBucketMs,
        ),
      );
      noticeWritten = true;
    }
  } catch {
    // Swallowed on purpose: a notice about a dead engine must not itself degrade the process.
    noticeWritten = false;
  }

  return { logged, auditEmitted, noticeWritten };
}

/**
 * Route-level trigger: report ONLY when the resolved status names a recorded failure
 * (`reason:"start-failed"` with a populated `lastStartFailure`). An idle, paused, starting, live,
 * or record-free project produces no row, no notice, and no log warn - the honest case stays
 * quiet by construction, because this function is the only caller and it refuses to fire without
 * the two facts.
 */
export function engineStartFailureFactsFromPayload(
  projectId: string | undefined,
  payload: EngineStatusPayload | undefined,
): EngineStartFailureNoticeFacts | null {
  if (!projectId || !payload) return null;
  if (payload.reason !== "start-failed" || !payload.lastStartFailure) return null;
  return {
    projectId,
    at: payload.lastStartFailure.at,
    stage: payload.lastStartFailure.stage,
    message: payload.lastStartFailure.message,
    timedOut: payload.lastStartFailure.timedOut,
    ...(payload.failureCount !== undefined ? { failureCount: payload.failureCount } : {}),
  };
}

/*
Mailbox resolution for the no-engine-manager shape: prefer the runtime's MessageStore (the same
instance routes and SSE share), else build the project's MessageStore over the default store's
already-open async layer, exactly as `routes/register-messaging-scripts.ts` does, cached per
rootDir. Where neither exists the notice lane resolves false and the log lane still fires.
*/
// retention-config-keyed: keyed by project rootDir - one cached MessageStore per configured root, same owner shape as project-store-resolver's storeCache
const messageStoreCache = new Map<string, EngineStartFailureMailbox>();

/** Test-only seam: forget the cached MessageStore doubles between cases. */
export function resetEngineStartFailureMessageStoreCacheForTesting(): void {
  messageStoreCache.clear();
}

export function resolveEngineStartFailureMailbox(
  store: Pick<TaskStore, "getAsyncLayer" | "getRootDir"> | undefined,
  engine?: { getMessageStore?: () => EngineStartFailureMailbox | null | undefined } | undefined,
): EngineStartFailureMailbox | null {
  const runtime = engine?.getMessageStore?.();
  if (runtime) return runtime;
  if (!store) return null;
  const rootDir = store.getRootDir();
  const cached = messageStoreCache.get(rootDir);
  if (cached) return cached;
  try {
    /*
    FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
    `requireAsyncLayer` throws when the store has no PostgreSQL layer (the documented shape for a
    headless dashboard); the throw collapses to null so the log lane is the survivor, matching the
    "where neither exists, the notice lane resolves false" contract.
    */
    const layer = requireAsyncLayer(store, "Dashboard EngineStartFailure MessageStore");
    const msgStore = new MessageStore(null, { asyncLayer: layer });
    messageStoreCache.set(rootDir, msgStore);
    return msgStore;
  } catch {
    return null;
  }
}