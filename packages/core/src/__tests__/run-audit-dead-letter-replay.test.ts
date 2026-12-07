/**
 * FNXC:RunAuditQuarantine 2026-12-07-04:35 (RUFU-969 / RUFU-963):
 * The shipped symptom, as an always-running portable fixture.
 *
 * `.fusion/logs/run-audit-dead-letter.jsonl` on the operator's host measured 3 568 rows / 1 670 978 bytes
 * at 2026-12-07, of which 2 348 (66 %) carry no `runId`. `project.run_audit_events` declares `run_id`
 * NOT NULL, so those rows are permanently uninsertable, and `replayRunAuditDeadLetter` offered them in
 * batches of 50 while counting a batch retained ONLY in its `catch`. With 66 % poison, every batch threw,
 * `retained === considered` always held, the pass printed "dead-letter replay recovered nothing" on every
 * boot and every `fn` invocation, and the file never shrank. That loop is the defect, not a symptom of it.
 *
 * The contract this fixture pins: every row the schema CAN accept becomes durable and leaves the file; a
 * row it never can is set aside in its own readable file with a named code and its own counter; nothing is
 * deleted, and a file of nothing-but-poison neither loops nor grows.
 */
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import {
  RUN_AUDIT_DEAD_LETTER_FILENAME,
  createRunAuditDeadLetterSink,
  readRunAuditDeadLetter,
  replayRunAuditDeadLetter,
  rewriteRunAuditDeadLetterFile,
  runAuditDeadLetterPath,
  runAuditDeadLetterQuarantinePath,
} from "../run-audit/run-audit-dead-letter.js";
import type { RunAuditSinkRow } from "../run-audit/audit-sink-writer.js";

let rootDir = "";
beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "fusion-run-audit-replay-"));
});

function row(overrides: Partial<RunAuditSinkRow> = {}): RunAuditSinkRow {
  return {
    id: "healthy-1",
    timestamp: "2026-12-07T04:35:00.000Z",
    taskId: "RUFU-963",
    agentId: "task-comment-delivery",
    runId: "task-comment-delivery:RUFU-963:c-1",
    domain: "database",
    mutationType: "task:comment-delivery",
    target: "task:RUFU-963",
    metadata: { commentId: "c-1" },
    ...overrides,
  };
}

/** An insert that reproduces the real constraint: a NOT NULL violation rejects the WHOLE batch. */
function constrainedInsert(alreadyDurable: Set<string> = new Set()) {
  const calls: string[][] = [];
  return {
    calls,
    insert: async (rows: RunAuditSinkRow[]) => {
      calls.push(rows.map((candidate) => candidate.id));
      const uninsertable = rows.filter((candidate) => !candidate.agentId?.trim() || !candidate.runId?.trim());
      if (uninsertable.length > 0) {
        // 23502 = not_null_violation, the code the live driver reports for `run_audit_events.run_id`.
        throw Object.assign(new Error('null value in column "run_id" violates not-null constraint'), { code: "23502" });
      }
      return rows.filter((candidate) => !alreadyDurable.has(candidate.id)).length;
    },
  };
}

/** The operator's mixed pile, exactly as the live file holds it. */
async function plantMixedPile(): Promise<void> {
  const sink = createRunAuditDeadLetterSink({ rootDir });
  await sink.append(row(), "batch-refused:Error");
  // The collateral classes from the live census, which died only because they shared a batch.
  await sink.append(row({ id: "healthy-2", mutationType: "store:read-attribution-window" }), "batch-refused:PostgresError");
  // (b) missing runId — 2 348 live rows; (c) missing agentId; (c2) missing BOTH (`merge:integration-land-acquired`).
  await sink.append(row({ id: "poison-no-run", runId: "" as never }), "batch-refused:Error");
  await sink.append(row({ id: "poison-no-agent", agentId: "" as never }), "batch-refused:Error");
  await sink.append(row({ id: "poison-neither", mutationType: "merge:integration-land-acquired" as never, agentId: "" as never, runId: "" as never }), "batch-refused:Error");
  // (d) already durable: it landed anyway and only ever LOOKED lost.
  await sink.append(row({ id: "already-durable", mutationType: "task:dispatch-latency-observed" }), "shutdown-drain");
  const path = runAuditDeadLetterPath(rootDir);
  const raw = await readFile(path, "utf8");
  // (e) one unparseable line, which must stay unread-and-counted rather than be cleaned up.
  await writeFile(path, `${raw.trimEnd()}\n{this line is not json\n`, "utf8");
}

const ALREADY_DURABLE = new Set(["already-durable"]);

describe("run-audit dead-letter replay — the shipped mixed pile drains", () => {
  it("lands every insertable row, quarantines every uninsertable one, and shrinks the file", async () => {
    await plantMixedPile();
    const before = (await stat(runAuditDeadLetterPath(rootDir))).size;
    const beforeRead = await readRunAuditDeadLetter({ rootDir });
    expect(beforeRead.rows).toHaveLength(6);
    const insert = constrainedInsert(ALREADY_DURABLE);
    const warnings: string[] = [];

    const result = await replayRunAuditDeadLetter({
      rootDir,
      insert: insert.insert,
      log: { warn: (message) => { warnings.push(message); } },
    });

    // Every insertable row is durable: the two collateral rows, the already-durable row, and the batch that
    // carried them. `replayed` stays "rows the insert reported as newly landed", so already-durable is 0.
    expect(result.considered).toBe(6);
    expect(result.replayed).toBe(2);
    expect(result.retained).toBe(0);
    // The three poison shapes are each named, and none of them is silently gone.
    expect(result.quarantined).toBe(3);
    expect(result.quarantineCodes).toMatchObject({ "missing-run-id": 1, "missing-agent-id": 2 });
    expect(result.malformed).toBe(1);
    expect(result.rewriteRefused).toBe(false);
    // The "recovered nothing" sentence no longer fires: something left the file, so it would be a lie.
    expect(warnings.join("\n")).not.toContain("recovered nothing");

    // The healthy rows never reached a batch with a poison row: the gate identified it before any INSERT.
    for (const call of insert.calls) {
      expect(call).not.toContain("poison-no-run");
      expect(call).not.toContain("poison-no-agent");
      expect(call).not.toContain("poison-neither");
    }
    expect(insert.calls[0]).toEqual(["healthy-1", "healthy-2", "already-durable"]);
    // No per-row degrade was needed, so exactly one transaction was spent on a healthy batch.
    expect(insert.calls).toHaveLength(1);

    // The spill file shrank: the healthy rows are durable and the poison rows moved to the quarantine
    // file. Nothing that is still owed stayed behind in this fixture, and the unparseable line survived.
    const afterRead = await readRunAuditDeadLetter({ rootDir });
    expect(afterRead.rows).toHaveLength(0);
    expect(afterRead.malformed).toBe(1);
    expect((await stat(runAuditDeadLetterPath(rootDir))).size).toBeLessThan(before);

    // The quarantine file holds the refused rows verbatim, with a code and a timestamp.
    const quarantine = (await readFile(runAuditDeadLetterQuarantinePath(rootDir), "utf8")).trimEnd().split("\n");
    expect(quarantine).toHaveLength(3);
    const parsed = quarantine.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed.map((entry) => entry.id).sort()).toEqual(["poison-neither", "poison-no-agent", "poison-no-run"]);
    expect(parsed[0]).toMatchObject({ quarantineCode: expect.stringMatching(/^(missing-agent-id|missing-run-id)$/) });
    expect(typeof parsed[0]!.quarantinedAt).toBe("string");
    // The envelope the row spilled with is preserved: the reason it spilled is still readable.
    expect(parsed.every((entry) => typeof entry.reason === "string" && typeof entry.spilledAt === "string")).toBe(true);
  });

  it("does not loop or grow on a file made of nothing but poison", async () => {
    const sink = createRunAuditDeadLetterSink({ rootDir });
    for (let i = 0; i < 5; i += 1) {
      await sink.append(row({ id: `poison-${i}`, agentId: "" as never, runId: "" as never }), "batch-refused:Error");
    }
    const insert = constrainedInsert();
    const warnings: string[] = [];

    const first = await replayRunAuditDeadLetter({
      rootDir,
      insert: insert.insert,
      log: { warn: (message) => { warnings.push(message); } },
    });
    // Every row was poison, so the canonical file has nothing left to hold and is not recreated.
    await expect(stat(runAuditDeadLetterPath(rootDir))).rejects.toThrow();
    // The second pass sees an empty canonical file: no second warn, no second quarantine append, no growth.
    const second = await replayRunAuditDeadLetter({
      rootDir,
      insert: insert.insert,
      log: { warn: (message) => { warnings.push(message); } },
    });

    expect(first.quarantined).toBe(5);
    expect(first.retained).toBe(0);
    expect(first.considered).toBe(5);
    // Nothing was offered to the database at all, because nothing in the file was insertable.
    expect(insert.calls).toHaveLength(0);
    expect((await readRunAuditDeadLetter({ rootDir })).rows).toHaveLength(0);
    expect(second.considered).toBe(0);
    // The quarantine file holds all five, once each — it is the accounting, not a second copy of a loss.
    const quarantined = (await readFile(runAuditDeadLetterQuarantinePath(rootDir), "utf8")).trimEnd().split("\n");
    expect(quarantined).toHaveLength(5);
    expect(second.quarantined).toBe(0);
    expect(warnings.filter((line) => line.includes("recovered nothing"))).toHaveLength(0);
    // A file with nothing insertable in it must not be re-considered forever: after one pass it is empty,
    // so the second pass does no work and the quarantine file stays at five rows rather than ten.
    expect((await readFile(runAuditDeadLetterQuarantinePath(rootDir), "utf8")).trimEnd().split("\n")).toHaveLength(5);
  });

  it("spends exactly one extra insert against a down database and retains everything", async () => {
    const sink = createRunAuditDeadLetterSink({ rootDir });
    for (let i = 0; i < 4; i += 1) await sink.append(row({ id: `healthy-${i}` }), "batch-refused:Error");
    const calls: string[][] = [];
    const down = async (rows: RunAuditSinkRow[]) => {
      calls.push(rows.map((candidate) => candidate.id));
      throw Object.assign(new Error("connection terminated"), { code: "CONNECTION_FAILURE" });
    };
    const warnings: string[] = [];

    const result = await replayRunAuditDeadLetter({
      rootDir,
      insert: down,
      log: { warn: (message) => { warnings.push(message); } },
    });

    expect(result.considered).toBe(4);
    expect(result.replayed).toBe(0);
    expect(result.retained).toBe(4);
    expect(result.quarantined).toBe(0);
    // Pool honesty: one batch + ONE probe row, then the pass stops. A down server is never re-pollled
    // row-by-row against a pool whose ceiling is single digits.
    expect(calls).toHaveLength(2);
    expect((await readRunAuditDeadLetter({ rootDir })).rows).toHaveLength(4);
    // With nothing able to leave the file, the unchanged-state sentence is still the honest answer.
    expect(warnings.join("\n")).toContain("recovered nothing");
    expect(result.archivedTo).toBeUndefined();
  });

  it("still archives a fully clean pass, as the saturation fixture asserts", async () => {
    const sink = createRunAuditDeadLetterSink({ rootDir });
    await sink.append(row({ id: "only-row" }), "shutdown-drain");
    const result = await replayRunAuditDeadLetter({
      rootDir,
      insert: async (rows) => rows.length,
    });

    expect(result.replayed).toBe(1);
    expect(result.retained).toBe(0);
    expect(result.quarantined).toBe(0);
    expect(result.archivedTo).toBeTruthy();
    expect(result.archivedTo!.endsWith(RUN_AUDIT_DEAD_LETTER_FILENAME)).toBe(false);
    await expect(readFile(runAuditDeadLetterPath(rootDir), "utf8")).rejects.toThrow();
  });

  it("preserves a line a sibling appended while the pass was in flight", async () => {
    const sink = createRunAuditDeadLetterSink({ rootDir });
    await sink.append(row({ id: "poison" }), "batch-refused:Error");
    await sink.append(row({ id: "healthy", mutationType: "task:updated" }), "batch-refused:Error");
    const insert = constrainedInsert();
    let planted = false;

    const result = await replayRunAuditDeadLetter({
      rootDir,
      insert: async (rows) => {
        const out = await insert.insert(rows);
        if (!planted) {
          planted = true;
          // A sibling `fn` process appends between the rename and the create — the race the O_EXCL create
          // exists for: its rows must not be overwritten by this pass's remainder.
          await createRunAuditDeadLetterSink({ rootDir }).append(row({ id: "sibling-row" }), "queue-overflow");
        }
        return out;
      },
    });

    // Removal is a rename aside, so the sibling's late line rode into the archive with the rest and the
    // rewrite put it back: the remainder is recomputed from the ARCHIVED bytes, not from this pass's read.
    expect(result.rewriteRefused).toBe(false);
    const survivor = await readRunAuditDeadLetter({ rootDir });
    expect(survivor.rows.map((entry) => entry.id)).toEqual(["sibling-row"]);
    expect(result.archivedTo).toBeTruthy();
    expect(await readFile(result.archivedTo!, "utf8")).toContain("healthy");
  });

  it("refuses to truncate a canonical file that already exists rather than overwrite it", async () => {
    // The other half of the same race: the canonical path is occupied at rewrite time. `wx` refuses, the
    // pre-existing bytes stay, and the remainder stays readable in the archive.
    const sink = createRunAuditDeadLetterSink({ rootDir });
    await sink.append(row({ id: "healthy-kept" }), "queue-overflow");
    const path = runAuditDeadLetterPath(rootDir);
    const archive = `${path}.replayed-test`;
    await writeFile(archive, `${(await readFile(path, "utf8")).trimEnd()}\n`, "utf8");
    const siblingLine = `${JSON.stringify({ ...row({ id: "sibling-owned" }), spilledAt: "2026-12-07T05:00:00.000Z", reason: "queue-overflow", pid: process.pid })}\n`;
    await writeFile(path, siblingLine, "utf8");

    const rewrite = await rewriteRunAuditDeadLetterFile({ rootDir, archivePath: archive, settledLines: new Set() });

    expect(rewrite.refused).toBe(true);
    expect(rewrite.remaining).toBe(1);
    // The sibling's file is byte-identical: no truncate, no merge, no loss.
    expect(await readFile(path, "utf8")).toBe(siblingLine);
  });

  it("defers the tail past the per-pass bound rather than sweeping an unbounded file", async () => {
    const sink = createRunAuditDeadLetterSink({ rootDir });
    for (let i = 0; i < 3; i += 1) await sink.append(row({ id: `row-${i}` }), "batch-refused:Error");
    const insert = constrainedInsert();

    const result = await replayRunAuditDeadLetter({ rootDir, insert: insert.insert, maxRows: 2 });

    expect(result.considered).toBe(2);
    expect(result.replayed).toBe(2);
    // The third row was never considered, so it is still owed — and still byte-identical on disk.
    const after = await readRunAuditDeadLetter({ rootDir });
    expect(after.rows.map((entry) => entry.id)).toEqual(["row-2"]);
    expect(after.rows[0]!.runId).toBe(row().runId);
  });
});
