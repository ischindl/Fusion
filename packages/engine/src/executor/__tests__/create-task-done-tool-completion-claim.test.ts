import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { createTaskDoneTool, type CreateTaskDoneToolDeps } from "../create-task-done-tool.js";
import { RUFU_355_CLAIM_TEXT } from "../../merge/__tests__/completion-claim-fixture.js";
import { COMPLETION_CLAIM_EVIDENCE_REFUSAL_PREFIX } from "../../merge/completion-claim-evidence-guard.js";

/*
FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
Door A — fn_task_done claim intake. Four shapes that could not be told apart before this card: the
fabricated claim naming a SHA that resolves to no commit object; the honest claim citing a commit that
exists only on the task branch, which is the shape EVERY pre-merge claim has under this repo's squash-land
default (KTD3 in `merge/workspace-land-predicate.ts`), so a reachability demand here would refuse honest
completions; the citation-free claim, which must stay exactly as silent as it is today; and the retry after
a refusal, which must not accumulate a record per attempt. The worktree is a real repository because the
question this door asks is a git question, and an honest claim must survive the answer.
*/

const tempRoots: string[] = [];

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  } catch (error) {
    throw new Error(`git ${args.join(" ")} failed: ${String(error)}`);
  }
}

function newRepo(name: string): { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), `rufu484-${name}-`));
  tempRoots.push(dir);
  git(dir, ["init", "-q", "-b", "main", "."]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  return { dir };
}

function newDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `rufu484-${name}-`));
  tempRoots.push(dir);
  return dir;
}

function commitFile(repoDir: string, rel: string, subject: string): string {
  mkdirSync(join(repoDir, dirname(rel)), { recursive: true });
  writeFileSync(join(repoDir, rel), `${subject}\n`, { flag: "a" });
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-q", "-m", subject]);
  return git(repoDir, ["rev-parse", "HEAD"]);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "T-1",
    title: "Claim intake test",
    description: "",
    type: "task",
    column: "in-progress",
    log: [],
    steps: [],
    depends: [],
    ...overrides,
  } as unknown as Task;
}

type AuditRow = { mutationType: string; metadata?: Record<string, unknown> };

/*
FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
A narrow call surface for the tool under test. The real `execute` takes the full pi call context, which no
assertion here depends on, and its content items are a text|image union; the existing suites reach the
same shape by typing the tool `any`. Named locally so this file still checks the params it sends.
*/
type DoneToolCall = (toolCallId: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }> }>;

function textOf(result: { content: Array<{ text?: string }> }): string {
  return result.content.map((item) => item.text ?? "").join(" ");
}

function claimRows(rows: AuditRow[]): AuditRow[] {
  return rows.filter((row) => row.mutationType === "task:completion-claim-evidence-refused");
}

/** The real deps bag, with the neighbouring gates stubbed to pass so this file measures only Door A. */
function makeHarness(task: Task) {
  const rows: AuditRow[] = [];
  const history: string[] = [];
  const onceKeys = new Map<string, number>();
  const store = {
    getTask: vi.fn(async () => task),
    updateTask: vi.fn(async (_id: string, updates: Record<string, unknown>) => Object.assign(task, updates)),
    moveTask: vi.fn(async () => undefined),
    logEntry: vi.fn(async (_id: string, message: string) => {
      history.push(message);
    }),
    // The real TaskStore dedupes a diagnostic line inside a window by key; mirror that so the fixture
    // exercises the guard's key/window threading rather than a store that never repeats.
    logEntryOnce: vi.fn(async (_id: string, input: { action: string; dedupeKey: string; windowMs: number }) => {
      const now = Date.now();
      const prior = onceKeys.get(input.dedupeKey);
      if (prior !== undefined && now - prior < input.windowMs) return false;
      onceKeys.set(input.dedupeKey, now);
      history.push(input.action);
      return true;
    }),
    getSettings: vi.fn(async () => ({})),
    getProject: vi.fn(async () => null),
    findCheckoutByTask: vi.fn(async () => null),
    getCheckout: vi.fn(async () => null),
    recordRunAuditEvent: vi.fn(async (event: { mutationType: string; metadata?: Record<string, unknown> }) => {
      rows.push({ mutationType: event.mutationType, metadata: event.metadata });
    }),
    flushRunAuditSink: vi.fn(async () => undefined),
  };
  const deps = {
    store: store as unknown as TaskStore,
    getRunContextFor: () => undefined,
    workflowLifecycleMovesInFlight: new Set<string>(),
    persistTokenUsage: async () => undefined,
    getTaskCompletionBlocker: async () => undefined,
    evaluateTaskVerdictProviders: async () => ({ ok: true as const }),
    verifyWorktreeInvariants: async () => ({ ok: true as const }),
    evaluateTaskDoneScopeLeak: async () => ({ blocked: false as const }),
    scheduleCompletedTaskWatchdog: () => undefined,
    finalizeAcceptedNoOpCompletion: async () => ({ completed: true, hardPauseActive: false }),
  } as unknown as CreateTaskDoneToolDeps;
  const tool = (worktreePath: string, onDone = vi.fn()): DoneToolCall => {
    const definition = createTaskDoneTool(deps, task.id, worktreePath, "", new Map(), onDone);
    // The real `execute` also takes pi's call context (signal/options/agent), which no assertion here needs;
    // the existing suites reach the same call shape by holding the tool as `any`.
    const execute = definition.execute as unknown as (id: string, params: unknown) => Promise<{ content: Array<{ text?: string }> }>;
    return (toolCallId, params) => execute(toolCallId, params);
  };
  return { store, deps, rows, history, tool };
}

describe("door A: fn_task_done validates a cited completion claim", () => {
  it("refuses a cited commit that resolves to no commit object, records it, and leaves the card alone", async () => {
    const repo = newRepo("intake-fabricated");
    commitFile(repo.dir, "README.md", "chore: baseline");
    const task = makeTask({ worktree: repo.dir, branch: "fusion/t-1" });
    const { store, rows, history, tool } = makeHarness(task);
    const onDone = vi.fn();

    const result = await tool(repo.dir, onDone)("id", { summary: RUFU_355_CLAIM_TEXT });

    expect(textOf(result)).toContain("COMPLETION CLAIM REFUSED");
    expect(textOf(result)).toContain("976a2034d");
    expect(textOf(result)).toContain("59c633591");
    // The in-place shape this tool already uses for a scope leak: the session continues and can self-correct.
    expect(onDone).not.toHaveBeenCalled();
    expect(task.column).toBe("in-progress");
    expect(task.summary).toBeUndefined();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(history.filter((line) => line.includes(COMPLETION_CLAIM_EVIDENCE_REFUSAL_PREFIX))).toHaveLength(1);
    expect(history.join(" ")).toContain("976a2034d");
    expect(claimRows(rows)[0]?.metadata).toMatchObject({
      source: "claim-intake",
      outcome: "refused",
      shaUnresolvableCount: 2,
      shaOnIntegrationRefCount: 0,
      pathNotOnIntegrationRefCount: 0,
    });
    // ids/counts/enums only: no claim prose, no commit message, no diff text on the row.
    expect(JSON.stringify(claimRows(rows)[0]?.metadata)).not.toContain("landed on main");
  });

  it("accepts an honest claim whose commit exists only on the task branch (rung A is existence, not reachability)", async () => {
    const repo = newRepo("intake-branch-only");
    commitFile(repo.dir, "README.md", "chore: baseline");
    git(repo.dir, ["checkout", "-q", "-b", "fusion/t-1"]);
    const branchSha = commitFile(repo.dir, "src/feature.ts", "feat(T-1): the real work");
    // Prove the premise the squash-land default makes universal: this commit is on no integration ref.
    git(repo.dir, ["checkout", "-q", "main"]);
    expect(() => git(repo.dir, ["merge-base", "--is-ancestor", branchSha, "refs/heads/main"])).toThrow();

    const task = makeTask({ worktree: repo.dir, branch: "fusion/t-1" });
    const { rows, tool } = makeHarness(task);

    const result = await tool(repo.dir)("id", {
      summary: `Implemented the feature in commit ${branchSha} on fusion/t-1; see src/feature.ts.`,
    });

    expect(textOf(result)).not.toContain("COMPLETION CLAIM REFUSED");
    expect(claimRows(rows)).toEqual([]);
  });

  it("stays silent for a citation-free completion, and defers for a worktree that is not a repository", async () => {
    const repo = newRepo("intake-inert");
    commitFile(repo.dir, "README.md", "chore: baseline");
    const task = makeTask({ worktree: repo.dir, branch: "fusion/t-1" });
    const { rows, tool } = makeHarness(task);
    await tool(repo.dir)("id", { summary: "Implemented the feature and ran the scoped tests." });
    expect(claimRows(rows)).toEqual([]);

    // A workspace root or a vanished worktree is not a repository. The door must not refuse on a probe it
    // cannot run; the finalize door stays the authoritative re-check of the persisted text.
    const notARepo = newDir("intake-notrepo");
    const wsTask = makeTask({ id: "T-2", worktree: notARepo, workspaceWorktrees: [{ repoPath: notARepo }] as never });
    const ws = makeHarness(wsTask);
    const wsResult = await ws.tool(notARepo)("id", { summary: "Delivered as commit 976a2034d." });
    expect(textOf(wsResult)).not.toContain("COMPLETION CLAIM REFUSED");
    expect(claimRows(ws.rows).every((row) => row.metadata?.outcome === "deferred")).toBe(true);
  });

  it("bounds the record when the session retries the identical claim after a refusal", async () => {
    const repo = newRepo("intake-repeat");
    commitFile(repo.dir, "README.md", "chore: baseline");
    const task = makeTask({ worktree: repo.dir, branch: "fusion/t-1" });
    const { rows, history, tool } = makeHarness(task);
    const summary = "Delivered as commit 976a2034d.";

    await tool(repo.dir)("id", { summary });
    await tool(repo.dir)("id", { summary });

    expect(claimRows(rows)).toHaveLength(2);
    expect(claimRows(rows)[1]?.metadata).toMatchObject({
      outcome: "refused",
      claimFingerprint: claimRows(rows)[0]?.metadata?.claimFingerprint,
    });
    // One History line per (card, claim, window): a retry re-records the row, it does not re-announce the
    // same failure in the card's own history.
    expect(history.filter((line) => line.includes(COMPLETION_CLAIM_EVIDENCE_REFUSAL_PREFIX))).toHaveLength(1);
  });
});
