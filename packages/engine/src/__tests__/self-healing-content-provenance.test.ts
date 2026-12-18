/*
FNXC:MergeContentProvenance 2026-12-18-11:20 (RUFU-741):
Acceptance for the stranded clean-room recovery lane (Symptom Verification b): an APPROVED clean-room
squash whose content crosses the content-provenance guard must NOT be landed by the self-healing
sweep. The lane keeps its clean room HEAD and `aiMergeReviewReconciliation` byte-identical (it is the
only carrier of the reviewed candidate), writes no status/error/column field, narrates ONE deduped
History line per stranded SHA, and emits the audit row only when that narration is a fresh line — so
a second sweep on the same SHA produces neither a second History line nor a second audit row.
Driven through the PUBLIC sweep `recoverCompletionHandoffLimbo()`; the stranded recovery is private.
Real temp git repo; fake store; no network, no timers.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SelfHealingManager } from "../self-healing.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string): string {
  return execSync(`git ${args}`, { cwd, encoding: "utf8" }).trim();
}

const SECTION_LINES = [
  "## Section Alpha",
  "alpha line one",
  "alpha line two",
  "alpha line three",
  "alpha line four",
  "alpha line five",
  "alpha line six",
  "alpha line seven",
];
const SECTION = SECTION_LINES.join("\n");
const BASE_DOC = [
  "# Title",
  "intro text",
  "",
  SECTION,
  "",
  "## Footer",
  "trailing text",
  "",
].join("\n");

const TASK_ID = "FN-CP-1";

/*
FNXC:MergeContentProvenance 2026-12-18-11:20 (RUFU-741):
The repo carries the base document on main; the clean room is a detached worktree at the main tip
carrying ONE fabricated commit that repeats the base section verbatim at a non-adjacent location
(the RUFU-293 shape), stamped with the card's own attribution so the sweep's ownership check
admits it. The approval log entry names no SHA, so the candidate is selected by the clean room's
HEAD — exactly the stranded shape the recovery exists for.
*/
function createStrandedRepo(): { dir: string; cleanRoom: string; tipSha: string; strandedSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "fusion-sh-provenance-"));
  dirs.push(dir);
  git(dir, "init -q -b main");
  git(dir, "config user.email test@example.com");
  git(dir, "config user.name Test");
  writeFileSync(join(dir, "doc.md"), BASE_DOC);
  git(dir, "add -A && git commit -q -m base");
  const tipSha = git(dir, "rev-parse main");

  const aiMergeRoot = join(dir, ".fusion", "ai-merge");
  mkdirSync(aiMergeRoot, { recursive: true });
  const cleanRoom = join(aiMergeRoot, `fusion-ai-merge-${TASK_ID.toLowerCase()}-stranded`);
  git(dir, `worktree add --detach ${cleanRoom} ${tipSha}`);
  writeFileSync(join(cleanRoom, "doc.md"), `${BASE_DOC}\n${SECTION}\n`);
  git(cleanRoom, "add -A");
  // A per-fixture nonce keeps every fabricated commit's SHA unique: the narration fallback dedupes
  // process-locally on `content-provenance-refused:<sha>`, and two byte-identical commits built in
  // the same second would share a SHA and silently suppress the second test's first sweep.
  git(cleanRoom, `commit -q -m 'feat(${TASK_ID}): fabricated stranded squash ${Math.random().toString(36).slice(2)}' -m 'Fusion-Task-Id: ${TASK_ID}'`);
  const strandedSha = git(cleanRoom, "rev-parse HEAD");
  return { dir, cleanRoom, tipSha, strandedSha };
}

function makeTask(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: TASK_ID,
    title: "stranded approved squash",
    description: "d",
    column: "in-review",
    branch: "fusion/fn-cp-1",
    dependencies: [],
    steps: [{ id: "1", title: "s", status: "done" }],
    currentStep: 0,
    createdAt: new Date(now - 60 * 60_000).toISOString(),
    updatedAt: new Date(now - 60 * 60_000).toISOString(),
    log: [
      { action: "AI merge review (pass 1): approved", timestamp: new Date(now - 30 * 60_000).toISOString() },
      { action: "Task marked done by agent", timestamp: new Date(now - 6 * 60_000).toISOString() },
    ],
    // The durable reconciliation record names the very candidate this lane must preserve.
    aiMergeReviewReconciliation: {
      sourceSha: "0000000000000000000000000000000000000000",
      integrationTipSha: "0000000000000000000000000000000000000000",
      candidateSha: "0000000000000000000000000000000000000000",
      candidateTreeSha: "0000000000000000000000000000000000000000",
      findings: [],
      consecutiveCleanApprovals: 2,
      correctivePasses: 0,
    },
    ...overrides,
  };
}

/*
FNXC:MergeContentProvenance 2026-12-18-11:20 (RUFU-741):
The fake store deliberately OMITS `logEntryOnce` so the narration exercises the bounded
process-local fallback dedupe (RUFU-318/RUFU-371 shape), and OMITS `parseFileScopeFromPrompt`
so the file-scope gate early-returns and the provenance gate is the one under test.
*/
function createStore(task: Record<string, unknown>) {
  let current = { ...task } as Record<string, unknown>;
  return {
    getSettings: vi.fn(async () => ({
      globalPause: false,
      enginePaused: false,
      autoMerge: true,
      integrationBranch: "main",
      postMergeAuditMode: "block",
    })),
    listTasks: vi.fn(async () => [current]),
    getTask: vi.fn(async () => current),
    getBranchGroup: vi.fn(async () => null),
    updateTask: vi.fn(async (_id: string, updates: Record<string, unknown>) => {
      current = { ...current, ...updates } as Record<string, unknown>;
      return current;
    }),
    moveTask: vi.fn(async () => undefined),
    enqueueMergeQueue: vi.fn(async () => undefined),
    peekMergeQueue: vi.fn(() => []),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    appendAgentLog: vi.fn(async () => undefined),
    workflowDefinitionEpoch: vi.fn(() => 0),
    _get: () => current,
  } as any;
}

function provenanceRows(store: ReturnType<typeof createStore>) {
  return store.recordRunAuditEvent.mock.calls
    .map(([event]: any[]) => event)
    .filter((event) => event.mutationType === "merge:content-provenance-violation");
}

describe("stranded clean-room recovery content provenance (RUFU-741)", () => {
  it("refuses the fabricated squash: no landing, clean room and record preserved, one narrated line and row", async () => {
    const { dir, cleanRoom, tipSha, strandedSha } = createStrandedRepo();
    const task = makeTask();
    const store = createStore(task);
    const requeueForAutoMerge = vi.fn(() => false);
    const manager = new SelfHealingManager(store, { rootDir: dir, requeueForAutoMerge });

    await manager.recoverCompletionHandoffLimbo();

    // The integration ref is byte-identical: the fabricated squash was NOT landed.
    expect(git(dir, "rev-parse refs/heads/main")).toBe(tipSha);
    expect(git(dir, "rev-parse refs/heads/main")).not.toBe(strandedSha);

    // The clean room is the only carrier of the reviewed candidate: its HEAD is untouched.
    expect(git(cleanRoom, "rev-parse HEAD")).toBe(strandedSha);

    // The durable reconciliation record survives (the lane never clears it on refusal).
    expect(store._get().aiMergeReviewReconciliation).toBe(task.aiMergeReviewReconciliation);

    // No lifecycle write: no status/error patch, no column move.
    for (const [id, patch] of store.updateTask.mock.calls as Array<[string, Record<string, unknown>]>) {
      expect(id).toBe(TASK_ID);
      expect(patch).not.toHaveProperty("status");
      expect(patch).not.toHaveProperty("error");
      expect(patch).not.toHaveProperty("column");
    }
    expect(store.moveTask).not.toHaveBeenCalled();

    // Exactly one History line, narrated by the lane (deduped per stranded SHA).
    const historyLines = (store.logEntry.mock.calls as Array<[string, string]>).filter(([id, message]) =>
      id === TASK_ID && typeof message === "string" && message.includes("[content-provenance]"),
    );
    expect(historyLines.length).toBe(1);

    // Exactly one audit row, emitted because the narration was a fresh line.
    const rows = provenanceRows(store);
    expect(rows.length).toBe(1);
    expect(rows[0]!.target).toBe(TASK_ID);
    expect(rows[0]!.metadata).toMatchObject({
      mode: "block",
      action: "refused",
      source: "stranded-clean-room-recovery",
      cleanRoomReset: false,
    });
    expect(rows[0]!.metadata.findingCount).toBeGreaterThanOrEqual(1);
    // No block text, diff content, or file contents in run-audit metadata.
    const serialized = JSON.stringify(rows[0]!.metadata);
    expect(serialized).not.toContain("alpha line one");
    expect(serialized).not.toContain("Section Alpha");

    // The agent log still carries the actionable detail (file + both line ranges).
    const agentLogCall = (store.appendAgentLog.mock.calls as Array<any[]>).find((call) =>
      typeof call[3] === "string" && call[3].includes("doc.md"),
    );
    expect(agentLogCall).toBeTruthy();
    expect(String(agentLogCall![3])).toContain("landed lines");
    expect(String(agentLogCall![3])).toContain("base original at lines");
  });

  it("a second sweep on the same stranded SHA adds no second History line and no second audit row", async () => {
    const { dir, cleanRoom, strandedSha } = createStrandedRepo();
    const task = makeTask();
    const store = createStore(task);
    const manager = new SelfHealingManager(store, { rootDir: dir, requeueForAutoMerge: vi.fn(() => false) });

    await manager.recoverCompletionHandoffLimbo();
    const firstRows = provenanceRows(store).length;
    const firstLines = (store.logEntry.mock.calls as Array<[string, string]>).filter(([id, message]) =>
      id === TASK_ID && typeof message === "string" && message.includes("[content-provenance]"),
    ).length;
    expect(firstRows).toBe(1);
    expect(firstLines).toBe(1);

    await manager.recoverCompletionHandoffLimbo();

    expect(git(dir, "rev-parse refs/heads/main")).not.toBe(strandedSha);
    expect(git(cleanRoom, "rev-parse HEAD")).toBe(strandedSha);
    expect(provenanceRows(store).length).toBe(1);
    const lines = (store.logEntry.mock.calls as Array<[string, string]>).filter(([id, message]) =>
      id === TASK_ID && typeof message === "string" && message.includes("[content-provenance]"),
    );
    expect(lines.length).toBe(1);
  });
});