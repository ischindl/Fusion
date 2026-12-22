import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ApprovalRequestStore } from "../../agents/approval-request-store.js";
import { createApprovalRequest } from "../../async-stores/async-approval-request-store.js";
import * as schema from "../../postgres/schema/index.js";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

/*
FNXC:ApprovalRequestReadTtl 2026-12-22-00:59:
Pending requests expire lazily after 24 hours, but expiry used to be enforced only when a
decision was written. Read surfaces therefore counted and reused rows that were no longer
actionable, including an expired outside-workflow-closure request keeping an agent at
"Waiting for approval". This PostgreSQL contract covers the shared read seam: expired and
invalid pending rows stay as audit history, but are absent from pending counts, pending
lists, and dedupe reuse. Filtering happens before limit/offset so a corrupt row cannot hide
a valid pending request on a later page.
*/
pgDescribe("approval request pending-read TTL (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_approval_ttl_reads",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const requester = (actorId: string) => ({ actorId, actorType: "agent" as const, actorName: actorId });

  async function createAt(
    id: string,
    requestedAt: string,
    actorId: string,
    dedupeKey: string,
  ): Promise<void> {
    vi.setSystemTime(new Date(requestedAt));
    await createApprovalRequest(h.layer(), {
      id,
      requester: requester(actorId),
      taskId: "RUFU-1171",
      targetAction: {
        category: "outside_workflow_closure",
        action: "fn_task_close_external",
        summary: "Close an already delivered card",
        resourceType: "task",
        resourceId: "RUFU-1171",
        context: { approvalDedupeKey: dedupeKey },
      },
    });
  }

  it("hides expired and invalid pending rows from every actionable read without deleting history", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await createAt("apr-expired", "2026-12-18T00:00:00.000Z", "agent-audit", "closure:expired");
      await createAt("apr-fresh", "2026-12-19T23:30:00.000Z", "agent-audit", "closure:fresh");
      await createAt("apr-other", "2026-12-19T23:30:00.000Z", "agent-other", "closure:other");

      // A newer createdAt makes this row win a raw limit/offset read; invalid requestedAt must
      // still be treated as expired rather than becoming a live or pagination-hostile row.
      await h.adminDb().insert(schema.project.approvalRequests).values({
        projectId: h.layer().projectId ?? "",
        id: "apr-invalid",
        status: "pending",
        requesterActorId: "agent-audit",
        requesterActorType: "agent",
        requesterActorName: "agent-audit",
        targetActionCategory: "outside_workflow_closure",
        targetActionOperation: "fn_task_close_external",
        targetActionSummary: "Invalid legacy request",
        targetResourceType: "task",
        targetResourceId: "RUFU-1171",
        targetContext: { approvalDedupeKey: "closure:invalid" },
        taskId: "RUFU-1171",
        runId: null,
        requestedAt: "not-a-date",
        decidedAt: null,
        completedAt: null,
        createdAt: "2026-12-20T00:30:00.000Z",
        updatedAt: "2026-12-20T00:30:00.000Z",
      });

      vi.setSystemTime(new Date("2026-12-20T01:00:00.000Z"));
      const store = new ApprovalRequestStore(null, { asyncLayer: h.layer() });

      const counts = await store.getPendingCountsByActor();
      expect(counts.get("agent-audit")).toBe(1);
      expect(counts.get("agent-other")).toBe(1);

      expect((await store.list({ status: "pending", requesterActorId: "agent-audit" })).map((row) => row.id))
        .toEqual(["apr-fresh"]);
      expect((await store.list({ status: "pending", requesterActorId: "agent-audit", limit: 1, offset: 0 })).map((row) => row.id))
        .toEqual(["apr-fresh"]);

      expect(await store.findLatestByDedupeKey({
        requesterActorId: "agent-audit",
        taskId: "RUFU-1171",
        dedupeKey: "closure:expired",
      })).toBeNull();
      expect(await store.findLatestByDedupeKey({
        requesterActorId: "agent-audit",
        taskId: "RUFU-1171",
        dedupeKey: "closure:invalid",
      })).toBeNull();
      expect(await store.findLatestByDedupeKey({
        requesterActorId: "agent-audit",
        taskId: "RUFU-1171",
        dedupeKey: "closure:fresh",
      })).toMatchObject({ id: "apr-fresh", status: "pending" });

      // Expiry is a read-side decision, not a destructive migration of audit evidence.
      expect(await store.get("apr-expired")).toMatchObject({ id: "apr-expired", status: "pending" });
      expect((await store.list({})).map((row) => row.id)).toEqual(
        expect.arrayContaining(["apr-expired", "apr-invalid", "apr-fresh", "apr-other"]),
      );

      const replacement = await store.create({
        requester: requester("agent-audit"),
        taskId: "RUFU-1171",
        targetAction: {
          category: "outside_workflow_closure",
          action: "fn_task_close_external",
          summary: "Fresh request after expiry",
          resourceType: "task",
          resourceId: "RUFU-1171",
          context: { approvalDedupeKey: "closure:expired" },
        },
      });
      expect(replacement.status).toBe("pending");
      expect(await store.findLatestByDedupeKey({
        requesterActorId: "agent-audit",
        taskId: "RUFU-1171",
        dedupeKey: "closure:expired",
      })).toMatchObject({ id: replacement.id, status: "pending" });
    } finally {
      vi.useRealTimers();
    }
  });
});
