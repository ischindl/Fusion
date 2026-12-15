/*
FNXC:StoredTextCharset 2026-12-15-14:40 (RUFU-1098):
Engine-sweep contract tests for `report-stored-text-nonlatin-census`. The sweep is report-only by
contract: it announces counts on both operator surfaces (one mailbox notice per window, one deduped
History line per affected card) and moves no column, changes no status, rewrites no record. The
fixture root is a temp directory the test owns; the offenders are written as real code points at
fixture-setup time only (the test file itself stays inside the tracked-file gate via \u escapes).
*/

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageStore, Settings, TaskStore } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";

const baseSettings = {
  globalPause: false,
  enginePaused: false,
  autoMerge: true,
  taskStuckTimeoutMs: 60_000,
} as Settings;

const OFFENDER = "\u4F9D"; // Han, the RUFU-294 mid-word contamination class.

let rootDir: string;

async function makeFixtureRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rufu-1098-census-"));
  await mkdir(join(dir, ".fusion", "tasks", "RUFU-SWEEP1"), { recursive: true });
  await mkdir(join(dir, ".fusion", "memory"), { recursive: true });
  await writeFile(
    join(dir, ".fusion", "tasks", "RUFU-SWEEP1", "task.json"),
    JSON.stringify({
      id: "RUFU-SWEEP1",
      title: "Clean title",
      description: "Clean description.",
      comments: [{ id: "c1", text: `stale written as ${OFFENDER}${OFFENDER} in one comment`, author: "agent-x" }],
      steeringComments: [],
    }),
    "utf-8",
  );
  await writeFile(join(dir, ".fusion", "memory", "MEMORY.md"), `A contaminated memory line: ${OFFENDER}\n`, "utf-8");
  return dir;
}

afterEach(async () => {
  if (rootDir) {
    await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeStore(audit: ReturnType<typeof vi.fn>) {
  const store = {
    getSettings: vi.fn(async () => baseSettings),
    getRootDir: vi.fn(() => rootDir),
    recordRunAuditEvent: audit,
    logEntryOnce: vi.fn(async () => true),
    // FNXC:StoredTextCharset 2026-12-15-15:30 (RUFU-1098): the merge-fixture store-surface guard
    // (RUFU-919) requires every SelfHealingManager fake to carry workflowDefinitionEpoch; without it
    // the sweep's own catch could die inside the guard before the census body runs.
    workflowDefinitionEpoch: vi.fn(() => 0),
    updateTask: vi.fn(async () => undefined),
    updateTaskAtomic: vi.fn(async () => null),
  } as unknown as TaskStore;
  return store;
}

function makeMessageStore(sent: ReturnType<typeof vi.fn>) {
  return {
    sendMessageOnce: sent,
  } as unknown as MessageStore;
}

describe("report-stored-text-nonlatin-census (engine sweep)", () => {
  it("reports findings on both operator surfaces and mutates nothing", async () => {
    rootDir = await makeFixtureRoot();
    const audit = vi.fn(async () => undefined);
    const sent = vi.fn(async () => ({ inserted: true }));
    const store = makeStore(audit);
    const manager = new SelfHealingManager(store, {
      rootDir,
      messageStore: makeMessageStore(sent),
    });

    const recorded = await manager.reportStoredTextNonlatinCensus();

    // One card with findings (the memory file is not a card).
    expect(recorded).toBe(1);

    // The bounded census row: ids/counts/enums only, never prose.
    const censusRows = audit.mock.calls
      .map((call) => call[0] as { mutationType?: string; metadata?: Record<string, unknown> })
      .filter((row) => row.mutationType === "task:stored-text-nonlatin-census");
    expect(censusRows).toHaveLength(1);
    const metadata = censusRows[0].metadata ?? {};
    expect(metadata.cardsWithFindings).toBe(1);
    expect(metadata.outcome).toBe("findings-recorded");
    expect(JSON.stringify(metadata)).not.toContain(OFFENDER);

    // One mailbox notice per window, ids/counts only.
    expect(sent).toHaveBeenCalledTimes(1);
    const [noticeInput, noticeKey] = sent.mock.calls[0] as [{ content: string; metadata?: Record<string, unknown> }, string];
    expect(noticeKey).toMatch(/^system:stored-text-nonlatin:\d+$/);
    expect(noticeInput.content).not.toContain(OFFENDER);

    // One deduped History line for the affected card.
    const logStore = store as unknown as { logEntryOnce: ReturnType<typeof vi.fn> };
    expect(logStore.logEntryOnce).toHaveBeenCalledTimes(1);
    const [cardId, logInput] = logStore.logEntryOnce.mock.calls[0] as [string, { dedupeKey: string; windowMs: number }];
    expect(cardId).toBe("RUFU-SWEEP1");
    expect(logInput.dedupeKey).toBe("stored-text-nonlatin-census:RUFU-SWEEP1");
    expect(logInput.windowMs).toBeGreaterThan(0);

    // Report-only: no lifecycle mutation of any kind.
    expect(store.updateTask as unknown as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic as unknown as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it("a clean tree emits the census row with a clean outcome and no notice", async () => {
    rootDir = await makeFixtureRoot();
    await writeFile(
      join(rootDir, ".fusion", "tasks", "RUFU-SWEEP1", "task.json"),
      JSON.stringify({ id: "RUFU-SWEEP1", title: "Clean", description: "Clean.", comments: [], steeringComments: [] }),
      "utf-8",
    );
    await writeFile(join(rootDir, ".fusion", "memory", "MEMORY.md"), "Clean memory line.\n", "utf-8");

    const audit = vi.fn(async () => undefined);
    const sent = vi.fn(async () => ({ inserted: true }));
    const store = makeStore(audit);
    const manager = new SelfHealingManager(store, { rootDir, messageStore: makeMessageStore(sent) });

    const recorded = await manager.reportStoredTextNonlatinCensus();

    expect(recorded).toBe(0);
    expect(sent).not.toHaveBeenCalled();
    const censusRows = audit.mock.calls
      .map((call) => call[0] as { mutationType?: string; metadata?: Record<string, unknown> })
      .filter((row) => row.mutationType === "task:stored-text-nonlatin-census");
    expect(censusRows).toHaveLength(1);
    expect(censusRows[0].metadata?.outcome).toBe("clean");
  });
});