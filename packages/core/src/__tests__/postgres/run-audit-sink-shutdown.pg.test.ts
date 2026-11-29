/**
 * RUFU-1093 — a one-shot `fn` exit must WRITE the run-audit row it accepted, not spill it unread.
 *
 * The saturation file proves the drain lands a row against a busy pool. This file proves the OTHER
 * half, the one RUFU-513 actually lost: `fn task comment` / `fn task steer` emit their
 * `task:comment-delivery` audit row through the buffered seam and then, microseconds later, close the
 * store on the way out. Before the fix, `stop()` saw a non-empty queue and spilled it under
 * `shutdown-drain` WITHOUT ever trying the insert, so the row the operator was told was recorded never
 * reached `run_audit_events`.
 *
 * The invariant is asserted through the REAL `store.close()` drain — the same boundary the CLI reaches
 * via `closeProjectStore` — never through a drain call this test invokes itself. A row that had been
 * spilled would not be in the table, so "both shapes are in `run_audit_events` after close" IS the
 * "written, not spilled" proof. Both entry points (cli-comment and cli-steer) are covered.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";

import { createTaskStoreForTest, pgDescribe, type PgTestHarness } from "../../__test-utils__/pg-test-harness.js";
import { emitBoundedRunAudit } from "../../run-audit/emit-bounded-run-audit.js";
import { runAuditDeadLetterPath } from "../../run-audit/run-audit-dead-letter.js";

/*
The exact row shape `deliverTaskComment` emits for each CLI entry point. `source` is the only field that
differs between `fn task comment` (`cli-comment`) and `fn task steer` (`cli-steer`), so both entry
points are distinguished by it. Ids/counts/metadata only, exactly like the real emit.
*/
function commentDeliveryRow(taskId: string, source: "cli-comment" | "cli-steer", commentId: string) {
  return {
    taskId,
    agentId: "task-comment-delivery",
    runId: `task-comment-delivery:${taskId}:${commentId}`,
    domain: "database" as const,
    mutationType: "task:comment-delivery",
    target: taskId,
    metadata: {
      source,
      kind: "comment",
      commentId,
      via: "assignee",
      outcome: "delivered",
      unroutedReason: "none",
      skippedRungs: 0,
      poolSize: 1,
      messageStoreAvailable: true,
    },
  };
}

interface LandedRow {
  mutation_type: string;
  metadata: { source?: string };
}

async function landedCommentRows(harness: PgTestHarness, taskId: string): Promise<LandedRow[]> {
  // Read on the harness's OWN admin connection: it is independent of the store runtime pool that
  // close() has just torn down, so this measures what landed, not whether the writer could still talk.
  const rows = await harness.adminSql`
    SELECT mutation_type, metadata FROM project.run_audit_events
    WHERE target = ${taskId} AND agent_id = 'task-comment-delivery'
  `;
  return rows as unknown as LandedRow[];
}

/** The dead-letter file, if one exists, parsed for the reason each spilled row carried. */
function spilledReasons(harness: PgTestHarness): string[] {
  const path = runAuditDeadLetterPath(harness.rootDir);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return (JSON.parse(line) as { reason?: string }).reason ?? "";
      } catch {
        return "";
      }
    });
}

pgDescribe("run-audit sink shutdown writes to the real table (PostgreSQL)", () => {
  let harness: PgTestHarness;

  beforeAll(async () => {
    // A per-test store (not the shared harness): this test's premise is closing the store, which would
    // tear down the async layer every later case in a shared harness depends on.
    harness = await createTaskStoreForTest();
  });

  afterAll(async () => {
    await harness?.teardown?.();
  });

  it("writes both CLI comment-delivery shapes to run_audit_events when the store closes, not to dead letter", async () => {
    const taskId = "RUFU-1093";

    // The two accepted emits are still inside the coalescing window when close runs — the exact race a
    // one-shot CLI exit loses. They are handed to the buffered seam, not awaited.
    emitBoundedRunAudit(harness.store, commentDeliveryRow(taskId, "cli-comment", "cmt-comment"));
    emitBoundedRunAudit(harness.store, commentDeliveryRow(taskId, "cli-steer", "cmt-steer"));

    // The real boundary: store.close() drains the sink. This is NOT flushRunAuditSinkForTests().
    await harness.store.close();

    const rows = await landedCommentRows(harness, taskId);
    const sources = rows.map((r) => r.metadata?.source).sort();

    // Both entry points landed, written rather than spilled: a spilled row is absent from the table.
    expect(rows.every((r) => r.mutation_type === "task:comment-delivery")).toBe(true);
    expect(sources).toEqual(["cli-comment", "cli-steer"]);

    // The spill half of the symptom is gone: no `shutdown-drain` dead-letter record for this store.
    expect(spilledReasons(harness)).not.toContain("shutdown-drain");
  });
});
