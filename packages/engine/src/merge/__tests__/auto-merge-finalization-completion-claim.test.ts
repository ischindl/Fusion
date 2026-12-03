import { afterEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task, TaskStore } from "@fusion/core";

import { finalizeProvenAutoMergeTask } from "../auto-merge-finalization.js";
import { hasGit } from "../../__tests__/_workspace-fixture.js";
import { RUFU_355_CLAIM_TEXT } from "./completion-claim-fixture.js";

const describeIfGit = hasGit ? describe : describe.skip;

/*
FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
Door B is asserted at the seam that matters: `finalizeProvenAutoMergeTask`, the one finalize primitive
every merge lane converges on (merger.ts, merger-ai.ts, the mergeConfirmed fast path,
merge-confirmed-finalize, the authoritative workflow primitives, and both self-healing lanes). The
harness is a real temp git repository, because every rung of the corroboration ladder is a git question
and a mocked git would prove nothing about a fabricated SHA.

The two symptoms pinned here are the pair the operator's criteria demand: the RUFU-355 fabrication is
refused by name and the card never advances, while an honest squash-landed claim — whose quoted
pre-squash commits are NON-ancestral to `main` by construction (asserted, so this case cannot pass by
accident through raw ancestry) — finalizes to the complete lane.
*/

const CLAIM_EVENT = "task:completion-claim-evidence-refused";

function git(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface TempRepo {
  dir: string;
}

const created: TempRepo[] = [];

afterEach(() => {
  for (const repo of created.splice(0)) rmSync(repo.dir, { recursive: true, force: true });
});

function newRepo(prefix: string): TempRepo {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  git(dir, "git init -q -b main .");
  git(dir, 'git config user.email "claim@example.com"');
  git(dir, 'git config user.name "Claim"');
  git(dir, "git config commit.gpgsign false");
  const repo: TempRepo = { dir };
  created.push(repo);
  return repo;
}

function commitFile(repo: TempRepo, relPath: string, message: string): string {
  const abs = join(repo.dir, relPath);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, `${relPath} ${Date.now()} ${Math.random()}\n`);
  git(repo.dir, `git add -- ${relPath}`);
  git(repo.dir, `git commit -q -m ${JSON.stringify(message)}`);
  return git(repo.dir, "git rev-parse HEAD");
}

function isAncestor(repo: TempRepo, sha: string, ref: string): boolean {
  try {
    git(repo.dir, `git merge-base --is-ancestor ${sha} refs/heads/${ref}`);
    return true;
  } catch {
    return false;
  }
}

/** Land `fusion/T-1` the way the merger does: `git merge --squash` + the canonical task trailer line. */
function landBySquash(repo: TempRepo): { squashSha: string; preSquash: string[] } {
  commitFile(repo, "README.md", "chore: baseline");
  git(repo.dir, "git branch fusion/T-1");
  git(repo.dir, "git checkout -q fusion/T-1");
  const preSquash = [
    commitFile(repo, "src/a.ts", "feat(T-1): first change"),
    commitFile(repo, "src/b.ts", "feat(T-1): second change"),
  ];
  git(repo.dir, "git checkout -q main");
  git(repo.dir, "git merge --squash fusion/T-1");
  git(repo.dir, 'git commit -q -m "feat(T-1): squash land" -m "Fusion-Task-Id: T-1"');
  return { squashSha: git(repo.dir, "git rev-parse HEAD"), preSquash };
}

interface AuditRow {
  mutationType: string;
  metadata?: Record<string, unknown>;
}

/** Fake store in the shape the finalize harness already uses (see confirmed-merge-must-finalize.test.ts). */
function makeStore(task: Task) {
  const auditRows: AuditRow[] = [];
  const history: string[] = [];
  const notices: Array<{ content: string; key: string }> = [];
  const store = {
    getTask: vi.fn(async () => task),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      const { sourceMetadataPatch, ...rest } = patch as Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> | null };
      if (sourceMetadataPatch === null) task.sourceMetadata = undefined;
      else if (sourceMetadataPatch !== undefined) task.sourceMetadata = { ...(task.sourceMetadata ?? {}), ...sourceMetadataPatch };
      return Object.assign(task, rest);
    }),
    updateTaskAtomic: vi.fn(async (_id: string, update: (current: Task) => Partial<Task> | Promise<Partial<Task>>) => Object.assign(task, await update(task))),
    moveTask: vi.fn(async (_id: string, column: string) => Object.assign(task, { column })),
    logEntry: vi.fn(async (_id: string, message: string) => {
      history.push(message);
    }),
    recordRunAuditEvent: vi.fn(async (input: AuditRow) => {
      auditRows.push(input);
    }),
    getSettings: vi.fn(async () => ({})),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: task.enabledWorkflowSteps ?? [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: task.enabledWorkflowSteps ?? [] })),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    sendMessageOnce: vi.fn(async (input: { content?: string }, key: string) => {
      notices.push({ content: String(input?.content ?? ""), key });
      return { inserted: true };
    }),
  } as unknown as TaskStore;
  store.moveTaskIf = vi.fn(async (_id, column, predicate, options) => {
    if (!await predicate(task)) return { task, moved: false };
    return { task: await store.moveTask(task.id, column, options), moved: true };
  });
  return { store, auditRows, history, notices };
}

/** A review-lane card with durable merge proof, the shape every finalize caller receives. */
function reviewCard(over: Partial<Task>): Task {
  return {
    id: "T-1",
    column: "in-review",
    title: "Claim evidence card",
    description: "",
    steps: [{ name: "implementation", status: "done" }],
    enabledWorkflowSteps: [],
    workflowStepResults: [],
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...over,
  } as unknown as Task;
}

function claimRows(rows: AuditRow[]): AuditRow[] {
  return rows.filter((row) => row.mutationType === CLAIM_EVENT);
}

describeIfGit("door B: finalization validates a completion claim's citations", () => {
  it("refuses RUFU-355's fabricated claim by naming both SHAs and the missing path, and never advances the card", async () => {
    const repo = newRepo("rufu484-finalize-fake");
    commitFile(repo, "README.md", "chore: baseline");
    const landedSha = git(repo.dir, "git rev-parse HEAD");

    const task = reviewCard({
      summary: RUFU_355_CLAIM_TEXT,
      mergeDetails: { mergeConfirmed: true, mergeTargetBranch: "main", commitSha: landedSha, landedFiles: [] },
    });
    const before = JSON.stringify(task.mergeDetails);
    const { store, auditRows, history, notices } = makeStore(task);

    const first = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "direct-ai-merge",
      rootDir: repo.dir,
      // Lanes that own a mailbox pass it (project-engine's mergeConfirmed fast path, self-healing);
      // the refusal does not depend on it, which the case below pins separately.
      messageStore: store as unknown as Parameters<typeof finalizeProvenAutoMergeTask>[0]["messageStore"],
    });

    expect(first.outcome).toBe("blocked");
    // The refusal is the queryable lane reason and it names every blocking citation.
    expect(first.reason).toContain("976a2034d");
    expect(first.reason).toContain("59c633591");
    expect(first.reason).toContain("packages/engine/src/prompts/heartbeat.ts");
    // A refusal is a human WAIT: no column move, no status write, no mergeDetails mutation.
    expect(first.task?.column).toBe("in-review");
    expect(task.column).toBe("in-review");
    expect(store.updateTask).not.toHaveBeenCalledWith(task.id, expect.objectContaining({ status: expect.anything() }));
    expect(JSON.stringify(task.mergeDetails)).toBe(before);
    // Durable evidence: one bounded audit row whose metadata carries ids/counts only, and a History line.
    const rows = claimRows(auditRows);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metadata).toMatchObject({
      taskId: "T-1",
      source: "delivery-finalize",
      outcome: "refused",
      shaUnresolvableCount: 2,
      pathNotOnIntegrationRefCount: 1,
      blockingFindingCount: 3,
      integrationRef: "main",
    });
    expect(String(rows[0]?.metadata?.claimFingerprint)).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(rows[0]?.metadata)).not.toContain("DELIVERED");
    expect(history.some((line) => line.includes("976a2034d"))).toBe(true);
    // The operator is told once per (card, claim, window); the notice never carries claim prose.
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toContain("T-1");
    expect(notices[0]!.content).not.toContain("DELIVERED");

    // A re-probe of the same persisted summary refuses identically and never advances the card.
    const second = await finalizeProvenAutoMergeTask({ store, taskId: task.id, source: "self-healing", rootDir: repo.dir });
    expect(second.outcome).toBe("blocked");
    expect(second.reason).toBe(first.reason);
    expect(task.column).toBe("in-review");
  });

  it("refuses the same claim on a lane that has no mailbox, so the notice is never a precondition", async () => {
    const repo = newRepo("rufu484-finalize-nomb");
    commitFile(repo, "README.md", "chore: baseline");
    const landedSha = git(repo.dir, "git rev-parse HEAD");
    const task = reviewCard({
      summary: "commit 976a2034d landed on main.",
      mergeDetails: { mergeConfirmed: true, mergeTargetBranch: "main", commitSha: landedSha },
    });
    const { store, auditRows, history } = makeStore(task);

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "workflow-graph-merge-finalize",
      rootDir: repo.dir,
    });

    expect(result.outcome).toBe("blocked");
    expect(result.reason).toContain("976a2034d");
    expect(task.column).toBe("in-review");
    expect(history.some((line) => line.includes("976a2034d"))).toBe(true);
    expect(claimRows(auditRows)[0]?.metadata).toMatchObject({ notice: "unavailable", outcome: "refused" });
  });

  it("accepts an honest squash-landed claim (the repo's default land) and finalizes to the complete lane", async () => {
    const repo = newRepo("rufu484-finalize-squash");
    const { squashSha, preSquash } = landBySquash(repo);
    // Prove the ladder's lower rungs do NOT apply, so this case cannot pass by raw ancestry.
    for (const sha of preSquash) expect(isAncestor(repo, sha, "main")).toBe(false);

    const task = reviewCard({
      branch: "fusion/T-1",
      summary: `Landed the change. commit ${preSquash[0]} and commit ${preSquash[1]} carry the work; see src/a.ts and src/b.ts.`,
      mergeDetails: {
        mergeConfirmed: true,
        mergeTargetBranch: "main",
        commitSha: squashSha,
        landedFiles: ["src/a.ts", "src/b.ts"],
      },
    });
    const { store, auditRows } = makeStore(task);

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "direct-ai-merge",
      rootDir: repo.dir,
      result: { task, mergeConfirmed: true, commitSha: squashSha } as never,
    });

    expect(claimRows(auditRows)).toEqual([]);
    expect(result.outcome).toBe("done");
    expect(task.column).toBe("done");
  });

  it("accepts an ancestor-landed claim (the history-preserving land) through ref ancestry", async () => {
    const repo = newRepo("rufu484-finalize-ancestor");
    commitFile(repo, "README.md", "chore: baseline");
    git(repo.dir, "git checkout -q -b fusion/T-1 main");
    const branchSha = commitFile(repo, "src/a.ts", "feat(T-1): on history");
    git(repo.dir, "git checkout -q main");
    git(repo.dir, "git merge -q --no-ff -m 'merge: fusion/T-1' fusion/T-1");
    const landedSha = git(repo.dir, "git rev-parse HEAD");
    expect(isAncestor(repo, branchSha, "main")).toBe(true);

    const task = reviewCard({
      branch: "fusion/T-1",
      summary: `Merged with history; commit ${branchSha} is on main.`,
      mergeDetails: { mergeConfirmed: true, mergeTargetBranch: "main", commitSha: landedSha, landedFiles: ["src/a.ts"] },
    });
    const { store, auditRows } = makeStore(task);

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "direct-ai-merge",
      rootDir: repo.dir,
      result: { task, mergeConfirmed: true, commitSha: landedSha } as never,
    });

    expect(claimRows(auditRows)).toEqual([]);
    expect(result.outcome).toBe("done");
  });

  it("refuses a real commit that is not this card's landed work, naming it", async () => {
    const repo = newRepo("rufu484-finalize-foreign");
    const { squashSha } = landBySquash(repo);
    git(repo.dir, "git checkout -q -b fusion/T-9 main");
    const foreignSha = commitFile(repo, "src/other.ts", "feat(T-9): another card's work");

    const task = reviewCard({
      branch: "fusion/T-1",
      summary: `Delivered as commit ${foreignSha}.`,
      mergeDetails: { mergeConfirmed: true, mergeTargetBranch: "main", commitSha: squashSha, landedFiles: ["src/a.ts"] },
    });
    const { store, auditRows } = makeStore(task);

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "direct-ai-merge",
      rootDir: repo.dir,
    });

    expect(result.outcome).toBe("blocked");
    expect(result.reason).toContain(foreignSha);
    expect(task.column).toBe("in-review");
    expect(claimRows(auditRows)[0]?.metadata).toMatchObject({ shaNotOnIntegrationRefCount: 1 });
  });

  it("stays inert for a citation-free summary: it finalizes and records no claim row at all", async () => {
    const repo = newRepo("rufu484-finalize-inert");
    const { squashSha } = landBySquash(repo);
    const task = reviewCard({
      branch: "fusion/T-1",
      summary: "Implemented the guard, ran the impacted suites, all green.",
      mergeDetails: { mergeConfirmed: true, mergeTargetBranch: "main", commitSha: squashSha, landedFiles: ["src/a.ts", "src/b.ts"] },
    });
    const { store, auditRows } = makeStore(task);

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "direct-ai-merge",
      rootDir: repo.dir,
      result: { task, mergeConfirmed: true, commitSha: squashSha } as never,
    });

    // Zero rows of any kind (a probe that could not be evaluated would have written a deferred row),
    // which is the observable proof that an inert claim forked no git process.
    expect(claimRows(auditRows)).toEqual([]);
    expect(result.outcome).toBe("done");
  });

  it("proceeds on today's rules when the repository cannot be measured, recording a deferral not a refusal", async () => {
    const repo = newRepo("rufu484-finalize-retry");
    const { squashSha } = landBySquash(repo);
    const logged: string[] = [];
    const task = reviewCard({
      branch: "fusion/T-1",
      summary: "commit 976a2034d landed on main; see packages/engine/src/prompts/heartbeat.ts",
      mergeDetails: { mergeConfirmed: true, mergeTargetBranch: "main", commitSha: squashSha, landedFiles: ["src/a.ts", "src/b.ts"] },
    });
    const { store, auditRows } = makeStore(task);

    // A directory that is not a repository: the probe cannot answer, so the door must abstain.
    const notARepo = mkdtempSync(join(tmpdir(), "rufu484-not-a-repo-"));
    created.push({ dir: notARepo });

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "direct-ai-merge",
      rootDir: notARepo,
      result: { task, mergeConfirmed: true, commitSha: squashSha } as never,
      log: async (message: string) => {
        logged.push(message);
      },
    });

    expect(result.outcome).toBe("done");
    expect(claimRows(auditRows).map((row) => row.metadata?.outcome)).toEqual(["deferred"]);
    expect(logged.some((line) => line.includes("without a completion-claim probe"))).toBe(true);
  });

  it("skips workspace cards, whose root is not a repository to probe", async () => {
    const repo = newRepo("rufu484-finalize-workspace");
    const { squashSha } = landBySquash(repo);
    const task = reviewCard({
      summary: "commit 976a2034d landed on main; see packages/engine/src/prompts/heartbeat.ts",
      workspaceWorktrees: { "repo-a": { worktreePath: join(repo.dir, "repo-a"), branch: "fusion/T-1" } },
      mergeDetails: { mergeConfirmed: true, mergeTargetBranch: "main", commitSha: squashSha },
    });
    const { store, auditRows } = makeStore(task);

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "workflow-graph-merge-finalize",
      rootDir: repo.dir,
      result: { task, mergeConfirmed: true, commitSha: squashSha } as never,
    });

    expect(claimRows(auditRows)).toEqual([]);
    expect(result.outcome).toBe("done");
  });
});
