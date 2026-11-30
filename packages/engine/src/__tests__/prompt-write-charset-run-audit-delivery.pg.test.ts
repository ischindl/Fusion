/**
 * RUFU-1025 — the charset warning's audit row must REACH the table, not the dead-letter file.
 *
 * FNXC:RunAuditEmitShape 2026-11-30-18:31 (RUFU-1025):
 * `task:agent-text-charset-warned` was emitted for its whole life without a `runId`, while
 * `project.run_audit_events.run_id` is NOT NULL and neither write lane defaults it (the sink writer passes
 * `runId: event.runId`; `recordRunAuditEventWithinTransaction` and `insertRunAuditEventsBatched` pass
 * `capped.runId`, and `applyRunAuditRunIdCap` returns its input untouched when nothing was truncated). The
 * server therefore refused every one of those rows, the sink spilled them, and the batch unit of 50 spilled
 * with them. Live census at the time of the fix: 2,905,434 audit rows spanning five months, ZERO of this
 * mutation type — the telemetry the guard promises existed only as bytes in a file nobody reads.
 *
 * Why this file exists next to `agent-tools-agent-text-charset.test.ts`: that file's `promptStore()` double
 * has no NOT NULL column to violate, so a green run there is compatible with a row the database refuses. An
 * emit-shape assertion sees the missing field; only a real store sees the refusal. This file is the delivery
 * half of that two-part proof, and it drives the real tool over the buffered lane that production uses.
 *
 *   Test 1 (`mechanism`) is the negative control: green BEFORE and AFTER the fix, and labelled as such below.
 *     It hands the store's own buffered seam a charset-shaped event with no run id and proves the refusal is
 *     the SERVER's act — the row is absent from the table, `spilledToDeadLetter` grows, and the harness-scoped
 *     spill file holds the row with a `batch-refused:` reason. Without this case, a green test 2 could mean
 *     the insert never ran at all.
 *
 *   Test 2 is the `## Symptom Verification` "assertion it is gone": red before the fix for the reported reason
 *     (zero rows for that target), green after it — exactly one row whose `run_id` is non-empty, nothing
 *     spilled for that target, and the warning sentence still returned to the planner.
 *
 * Bounded on purpose (no-slow-tests rule): two cases, no polling and no sleeps — the drain is the store's own
 * bounded `flushRunAuditSink()` — and counting is always by `target` plus `mutation_type`, never by file
 * length, because the spill file is shared for the whole harness root and grows from other rows.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { readRunAuditDeadLetter, type TaskStore } from "@fusion/core";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../../core/src/__test-utils__/pg-test-harness.js";
import { createTaskPromptWriteTool } from "../agent-tools.js";

const CHARSET_MUTATION = "task:agent-text-charset-warned";

/** Distinctive targets keep the two cases' evidence apart inside one shared spill file and one shared table. */
const MECHANISM_TARGET = "task:rufu1025-mechanism-no-runid";

/*
Two pool slots: the charset path needs one write and one read-back, and `docs/solutions/test-failures/
pg-harness-connection-budget.md` measures over-fanned pools as the harness failure mode under fan-out.
The harness store is built once as `new TaskStore(rootDir, undefined, { asyncLayer: layer })` over a temp
root, so its sink writer — and therefore its spill file — lives inside `h.rootDir()`. A second TaskStore
over the same layer would grow a second sink writer over the same pool for no benefit.
*/
const pgHarness: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
  prefix: "fusion_rufu1025_charset",
  poolMax: 2,
  projectId: "rufu1025-charset-delivery",
});

/** The offender written as an escape: `scripts/check-nonlatin-tracked-text.mjs` refuses a raw non-Latin letter. */
const OFFENDER = "\u521B";

type CharsetRow = { id: string; mutation_type: string; run_id: string | null };

/**
 * Reads on the harness's own admin pool, mirroring `run-audit-sink-saturation.pg.test.ts`: the runtime pool is
 * the one the sink queues behind, so counting through it would measure the harness rather than the delivery.
 */
async function charsetRowsFor(target: string): Promise<CharsetRow[]> {
  const rows = await pgHarness.adminSql()`
    SELECT id, mutation_type, run_id FROM project.run_audit_events WHERE target = ${target} AND mutation_type = ${CHARSET_MUTATION}
  `;
  return rows as unknown as CharsetRow[];
}

async function spilledRowsFor(target: string): Promise<ReturnType<typeof spillTargetFilter>> {
  const read = await readRunAuditDeadLetter({ rootDir: pgHarness.rootDir() });
  return spillTargetFilter(read).filter((row) => row.target === target);
}

/** Narrows the read result to the row shape this file asserts on, keeping the read itself untouched. */
function spillTargetFilter(
  read: Awaited<ReturnType<typeof readRunAuditDeadLetter>>,
): Array<{ target: string; runId?: string; reason: string }> {
  return read.rows.map((row) => ({ target: row.target, runId: row.runId, reason: row.reason }));
}

function spilledCount(store: TaskStore): number {
  const stats = store.getRunAuditSinkStats?.() as { spilledToDeadLetter?: number } | null;
  return Number(stats?.spilledToDeadLetter ?? 0);
}

pgDescribe("charset audit row delivery (real store)", () => {
  beforeAll(pgHarness.beforeAll);
  beforeEach(pgHarness.beforeEach);
  afterEach(pgHarness.afterEach);
  afterAll(pgHarness.afterAll);

  /*
  The harness must own the spill target. `runAuditDeadLetterPath(rootDir)` has no env override, so a store
  rooted at the repository would append into the operator's real pile and both file assertions below would
  be measuring a file this test does not own. Asserted before any write, not assumed.
  */
  it("roots its sink inside the harness temp dir before any file assertion is trusted", () => {
    expect(pgHarness.store().getRootDir()).toBe(pgHarness.rootDir());
  });

  it("mechanism (negative control, green before and after): the server refuses a charset row built without a run id and the sink spills it", async () => {
    const store = pgHarness.store();

    /*
    Byte-for-byte the pre-fix production event, including its metadata, minus the runId key. The cast is the
    point, not a convenience: the seam's loose event arm accepts this shape at runtime, which is exactly why
    typecheck never reported the missing NOT NULL column.
    */
    type BufferedInput = Parameters<TaskStore["recordRunAuditEventBuffered"]>[0];
    const preFixCharsetEvent = {
      taskId: "RUFU-1025",
      agentId: "agent",
      domain: "database",
      mutationType: CHARSET_MUTATION,
      target: MECHANISM_TARGET,
      metadata: {
        source: "fn_task_prompt_write",
        field: "content",
        disallowedCodePointCount: 1,
        disallowedCodePoints: ["U+521B"],
        persisted: true,
      },
    } as unknown as BufferedInput;

    const submit = store.recordRunAuditEventBuffered(preFixCharsetEvent);
    expect(submit.accepted, "the buffered lane must take the row, or this case measures nothing").toBe(true);
    const spilledBefore = spilledCount(store);

    await store.flushRunAuditSink();

    // The refusal is the database's, so the table stays empty for this target...
    expect(await charsetRowsFor(MECHANISM_TARGET)).toHaveLength(0);
    // ...the sink accounts for the loss as a spill rather than a write...
    expect(spilledCount(store)).toBeGreaterThan(spilledBefore);
    // ...and the spilled row carries no run id plus the server-refusal reason, not a shutdown reason.
    const spilled = await spilledRowsFor(MECHANISM_TARGET);
    expect(spilled).toHaveLength(1);
    expect(spilled[0].runId ?? null).toBeNull();
    expect(spilled[0].reason.startsWith("batch-refused:")).toBe(true);
  });

  it("symptom gone: the tool's own charset row lands in run_audit_events with a non-empty run_id", async () => {
    const store = pgHarness.store();
    // A real card is not exempt from the executable-steps guard, so the plan carries a real Step heading.
    const task = await store.createTask({ description: "card whose plan carries a disallowed code point" });
    const content = [
      `# Plan for ${task.id}`,
      "",
      "## What This Delivers",
      "",
      "- One audit row that the database accepts.",
      "",
      "### Step 0: Preflight",
      "",
      `Confirm the guard warns here. Offender in this sentence: ${OFFENDER}`,
      "",
    ].join("\n");

    const result = await createTaskPromptWriteTool(store, task.id).execute!("c1", { content });

    // The trigger and the operator-visible sentence are unchanged by the fix: the warning still fires.
    const responseText = (result.content as Array<{ type: string; text?: string }>)
      .map((part) => part.text ?? "")
      .join("");
    expect(responseText).toContain(`Updated PROMPT.md for ${task.id}.`);
    expect(responseText).toContain("WARNING");
    expect(responseText).toContain("U+521B");

    await store.flushRunAuditSink();

    const target = `task:${task.id}`;
    const rows = await charsetRowsFor(target);
    expect(rows, "the emit must land exactly one row, not zero (refused) and not two (a duplicate write)").toHaveLength(1);
    // The column this card exists to fill: a non-empty string, so the row answers "which run saved this?".
    expect(typeof rows[0].run_id).toBe("string");
    expect((rows[0].run_id ?? "").length).toBeGreaterThan(0);

    // Nothing for this target reached the spill file, and the count is by target — never by file length,
    // because the mechanism case above already put an unrelated row in the same file.
    expect(await spilledRowsFor(target)).toHaveLength(0);
  });
});
