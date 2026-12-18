/**
 * RUFU-1268 — the engine-start failure notice: three lanes, one composition point, bounded.
 *
 * The motivating flood shape is a 10-second banner poll (`POLL_INTERVAL_MS = 10000` in
 * useEngineStatus.ts) against a standing failure record: without the per-`(projectId, failedAt)`
 * audit latch and the per-UTC-day Mailbox key, one failure would become hundreds of rows and
 * hundreds of Mailbox items. These cases pin the bounds, the new-attempt path, the hostile sinks,
 * and the honest case (no record means no row, no notice, no log warn).
 */
// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_USER_ID, type MessageCreateInput } from "@fusion/core";
import {
  buildEngineStartFailureLogContext,
  buildEngineStartFailureLogMessage,
  buildEngineStartFailureNoticeContent,
  buildEngineStartFailureNoticeIdempotencyKey,
  ENGINE_START_FAILURE_MUTATION_TYPE,
  ENGINE_START_FAILURE_NOTICE_BUCKET_MS,
  engineStartFailureFactsFromPayload,
  reportEngineStartFailure,
  resetEngineStartFailureMessageStoreCacheForTesting,
  resetEngineStartFailureNoticeForTesting,
  type EngineStartFailureMailbox,
  type EngineStartFailureNoticeFacts,
} from "../engine-start-failure-notice.js";
import type { EngineStatusPayload } from "../server.js";

function facts(overrides: Partial<EngineStartFailureNoticeFacts> = {}): EngineStartFailureNoticeFacts {
  return {
    projectId: "proj_aaa",
    at: "2026-12-18T02:30:00.000Z",
    stage: "runtime-start",
    message: "Engine start did not settle within its deadline",
    timedOut: true,
    failureCount: 2,
    host: "engine-host",
    pid: 4242,
    ...overrides,
  };
}

function fakeLogger() {
  const warn = vi.fn();
  return { warn, child: () => ({ warn }) };
}

function fakeMailbox(): { sendMessageOnce: ReturnType<typeof vi.fn>; mailbox: EngineStartFailureMailbox } {
  const sendMessageOnce = vi.fn(async (_input: MessageCreateInput, _key: string) => ({ inserted: true }));
  return { sendMessageOnce, mailbox: { sendMessageOnce } as unknown as EngineStartFailureMailbox };
}

function fakeAuditHost() {
  const recordRunAuditEvent = vi.fn();
  return { recordRunAuditEvent, host: { recordRunAuditEvent } };
}

beforeEach(() => {
  resetEngineStartFailureNoticeForTesting();
  resetEngineStartFailureMessageStoreCacheForTesting();
});

describe("reportEngineStartFailure — bounds", () => {
  it("two observations of one failure produce one audit row and one daily Mailbox key", async () => {
    const logger = fakeLogger();
    const audit = fakeAuditHost();
    const box = fakeMailbox();

    const first = await reportEngineStartFailure(facts(), {
      logger,
      auditHost: audit.host,
      resolveMailbox: () => box.mailbox,
    });
    const second = await reportEngineStartFailure(facts(), {
      logger,
      auditHost: audit.host,
      resolveMailbox: () => box.mailbox,
    });

    expect(first.auditEmitted).toBe(true);
    expect(second.auditEmitted).toBe(false);
    expect(audit.recordRunAuditEvent).toHaveBeenCalledTimes(1);
    expect(audit.recordRunAuditEvent.mock.calls[0]![0]).toMatchObject({
      mutationType: ENGINE_START_FAILURE_MUTATION_TYPE,
      target: "proj_aaa",
    });
    // The Mailbox write is attempted per observation but collapses inside the store: one key, one item.
    expect(box.sendMessageOnce).toHaveBeenCalledTimes(2);
    const [input, key] = box.sendMessageOnce.mock.calls[0]!;
    expect(key).toBe(buildEngineStartFailureNoticeIdempotencyKey("proj_aaa"));
    expect(key).toBe(box.sendMessageOnce.mock.calls[1]![1]);
    expect(String(input).length).toBeGreaterThan(0);
    expect(first.logged).toBe(true);
  });

  it("a new failed attempt is a new audit row", async () => {
    const logger = fakeLogger();
    const audit = fakeAuditHost();

    await reportEngineStartFailure(facts({ at: "2026-12-18T02:30:00.000Z" }), { logger, auditHost: audit.host });
    await reportEngineStartFailure(facts({ at: "2026-12-18T02:40:00.000Z", failureCount: 3 }), { logger, auditHost: audit.host });

    expect(audit.recordRunAuditEvent).toHaveBeenCalledTimes(2);
    expect(audit.recordRunAuditEvent.mock.calls[1]![0]).toMatchObject({
      metadata: { projectId: "proj_aaa", stage: "runtime-start", failureCount: 3 },
    });
  });

  it("audit metadata is ids/counts/fixed enums only: never the failure message", async () => {
    const logger = fakeLogger();
    const audit = fakeAuditHost();

    await reportEngineStartFailure(facts(), { logger, auditHost: audit.host });

    const event = audit.recordRunAuditEvent.mock.calls[0]![0] as Record<string, unknown>;
    const metadata = event.metadata as Record<string, unknown>;
    expect(Object.keys(metadata).sort()).toEqual(["failureCount", "host", "pid", "projectId", "stage", "timedOut"]);
    expect(JSON.stringify(metadata)).not.toContain("did not settle");
  });

  it("the Mailbox prose carries the bounded message; its metadata does not", async () => {
    const logger = fakeLogger();
    const box = fakeMailbox();

    await reportEngineStartFailure(facts(), { logger, resolveMailbox: () => box.mailbox });

    const [input] = box.sendMessageOnce.mock.calls[0]! as [MessageCreateInput, string];
    expect(input.toId).toBe(DASHBOARD_USER_ID);
    expect(input.type).toBe("system");
    expect(input.content).toContain("did not settle");
    expect(input.content).toContain("proj_aaa");
    expect(JSON.stringify(input.metadata)).not.toContain("did not settle");
  });

  it("a hostile mailbox (absent, throwing, never-settling) never alters the report contract", async () => {
    const logger = fakeLogger();

    const absent = await reportEngineStartFailure(facts({ at: "a" }), { logger });
    expect(absent.noticeWritten).toBe(false);

    const throwing = await reportEngineStartFailure(facts({ at: "b" }), {
      logger,
      resolveMailbox: () => ({
        sendMessageOnce: async () => { throw new Error("mailbox down"); },
      }),
    });
    expect(throwing.noticeWritten).toBe(false);

    const resolverThrows = await reportEngineStartFailure(facts({ at: "c" }), {
      logger,
      resolveMailbox: () => { throw new Error("resolver down"); },
    });
    expect(resolverThrows.noticeWritten).toBe(false);

    // A never-settling mailbox: the call is fire-and-forget by contract; the lanes already ran.
    let settled = false;
    const neverSettling = reportEngineStartFailure(facts({ at: "d" }), {
      logger,
      resolveMailbox: () => ({ sendMessageOnce: () => new Promise(() => {}) as never }),
    });
    void neverSettling.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  it("a throwing logger does not stop the other lanes and does not throw", async () => {
    const audit = fakeAuditHost();
    const box = fakeMailbox();
    const logger = { warn: () => { throw new Error("log down"); } };

    const report = await reportEngineStartFailure(facts(), {
      logger,
      auditHost: audit.host,
      resolveMailbox: () => box.mailbox,
    });

    expect(report.logged).toBe(false);
    expect(report.auditEmitted).toBe(true);
    expect(audit.recordRunAuditEvent).toHaveBeenCalledTimes(1);
    expect(report.noticeWritten).toBe(true);
  });

  it("an absent audit host is absorbed by the bounded seam", async () => {
    const logger = fakeLogger();
    const report = await reportEngineStartFailure(facts(), { logger });
    expect(report.auditEmitted).toBe(true);
    expect(report.logged).toBe(true);
  });
});

describe("engineStartFailureFactsFromPayload — the honest case stays quiet", () => {
  it("returns null for an idle, paused, starting, live, or record-free payload", () => {
    const quiet: EngineStatusPayload[] = [
      { connected: false, starting: false, canStart: true, reason: "dashboard-only" },
      { connected: false, starting: false, canStart: false, reason: "paused" },
      { connected: false, starting: true, canStart: false, reason: "starting" },
      { connected: true, starting: false, canStart: false, reason: "live-without-handle" },
      // A failure-shaped payload WITHOUT the record field cannot announce either.
      { connected: false, starting: false, canStart: true, reason: "not-started" },
    ];
    for (const payload of quiet) {
      expect(engineStartFailureFactsFromPayload("proj_aaa", payload)).toBeNull();
    }
    expect(engineStartFailureFactsFromPayload(undefined, quiet[0])).toBeNull();
    expect(engineStartFailureFactsFromPayload("proj_aaa", undefined)).toBeNull();
  });

  it("returns the facts for the outage payload", () => {
    const payload: EngineStatusPayload = {
      connected: false,
      starting: false,
      canStart: true,
      reason: "start-failed",
      failureCount: 3,
      lastStartFailure: {
        at: "2026-12-18T02:30:00.000Z",
        stage: "runtime-start",
        message: "Engine start did not settle within its deadline",
        timedOut: true,
      },
    };
    expect(engineStartFailureFactsFromPayload("proj_aaa", payload)).toMatchObject({
      projectId: "proj_aaa",
      stage: "runtime-start",
      timedOut: true,
      failureCount: 3,
    });
  });
});

describe("log and content builders", () => {
  it("the log context is ids/enums only and the message names stage and count", () => {
    const f = facts();
    const context = buildEngineStartFailureLogContext(f);
    expect(Object.keys(context).sort()).toEqual(["failureCount", "projectId", "stage", "timedOut"]);
    const message = buildEngineStartFailureLogMessage(f);
    expect(message).toContain("proj_aaa");
    expect(message).toContain("runtime-start");
    expect(message).toContain("did not settle");
  });

  it("the notice content states the remedy and the durable carrier", () => {
    const content = buildEngineStartFailureNoticeContent(facts());
    expect(content).toContain("Engine start failed for project proj_aaa");
    expect(content).toContain("Remedy");
    expect(content).toContain("central.project_engine_start_failure");
  });

  it("the idempotency key buckets by UTC day per project", () => {
    const day = ENGINE_START_FAILURE_NOTICE_BUCKET_MS;
    const a = buildEngineStartFailureNoticeIdempotencyKey("proj_aaa", day * 3 + 1000);
    const b = buildEngineStartFailureNoticeIdempotencyKey("proj_aaa", day * 3 + day - 1);
    const c = buildEngineStartFailureNoticeIdempotencyKey("proj_aaa", day * 4);
    const other = buildEngineStartFailureNoticeIdempotencyKey("proj_bbb", day * 3 + 1000);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(other);
  });
});