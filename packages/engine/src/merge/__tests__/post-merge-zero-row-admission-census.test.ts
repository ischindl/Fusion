/*
FNXC:PostMergeZeroRowCensus 2026-12-15-12:54 (RUFU-1391):
RUFU-654 measured the shape this file pins: a landed card (mergeConfirmed true, commitSha an ancestor of
the integration tip, branch ref and worktree gone) whose enabled post-merge gate held ZERO rows, whose
finalize passes never seeded it (zero `task:merge-unrun-post-merge-gate-reseeded` rows ever), and whose
only surviving symptom was a completion-claim refusal repeating on the finalize lane's own cadence past
the merge-retry ceiling. The census named the state: core's requirement ladder exempts the gate as
`not-applicable` / `producer-unreachable`, the decision answers `finalizable`, and the blocker is
`undefined` — so the pass sails past the evidence arm to the completion-claim door, and the exemption
itself leaves no run-audit row.

The fixture drives the REAL `finalizeProvenAutoMergeTask` primitive against a real temp repository (every
leg of the decision is a git question) and a patch-applying fake store — a harness that only RECORDS
`updateTask` patches cannot measure this (the operator named that trap). The census assertions fail if
the named state is wrong: they read the same four readers the merge door uses, in the same order the
finalizer resolves them (contract, then producer surface, then statuses, then decision).

The five negative controls keep the evidence requirement honest: an unreadable surface, an unconfirmed
landing, a live producer, an advanceable continuation, and a divergent delivery ref each keep the gate
owed (or the pre-existing blocker) exactly as today, and none of them may ever grow an exemption record.
*/
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SETTINGS,
  getPostMergeEvidenceGateStatuses,
  getRequiredPostMergeEvidenceBlocker,
  getRequiredPostMergeEvidenceDecision,
  resolveRequiredPostMergeGateIds,
  resolveWorkflowIrForTask,
  type PostMergeProducerSurfaceObservation,
  type Task,
  type TaskStore,
} from "@fusion/core";

import { finalizeProvenAutoMergeTask } from "../auto-merge-finalization.js";
import { resolvePostMergeEvidenceContract } from "../post-merge-evidence-contract.js";
import { resolvePostMergeProducerSurface } from "../post-merge-producer-surface.js";
import { RUFU_355_CLAIM_TEXT } from "./completion-claim-fixture.js";

const describeIfGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "pipe" });
    return describe;
  } catch {
    return describe.skip;
  }
})();

const GATE_ID = "post-merge-verification";
const RESEED_EVENT = "task:merge-unrun-post-merge-gate-reseeded";
const EXEMPTED_EVENT = "task:post-merge-gate-exempted";
const CLAIM_EVENT = "task:completion-claim-evidence-refused";

interface AuditRow {
  mutationType: string;
  metadata?: Record<string, unknown>;
}

function git(cwd: string, command: string): string {
  return execFileSync("bash", ["-c", command], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/*
FNXC:PostMergeZeroRowCensus 2026-12-15-12:54 (RUFU-1391):
The shared reportable board lives until afterAll and is swept there. Every case reads it read-only (the
one exception, control 5, adds a divergent branch and is last), so no per-case sweep exists — and adding
one was the trap this file hit first: the next case's git() call then names a missing cwd and Node reports
ENOENT under the BINARY's name, which reads as a missing bash rather than a deleted directory.
*/
let sharedRepo = "";
afterAll(() => {
  if (sharedRepo) rmSync(sharedRepo, { recursive: true, force: true, maxRetries: 5 });
  sharedRepo = "";
});

/**
 * A board that CAN report — the only board where the producer surface is the question at all. With a GitHub
 * remote and a workflow file the contract resolves this gate as reportable, so the `no-evidence-reporter`
 * exemption (which fires earlier in the ladder) cannot mask the state under test. Remote and workflow file
 * are presence-only facts; nothing here reaches the network.
 */
function newRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  git(dir, "git init -q -b main .");
  git(dir, 'git config user.email "census@example.com"');
  git(dir, 'git config user.name "Census"');
  git(dir, 'git config commit.gpgsign false');
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "name: ci\n");
  git(dir, "git add -A");
  git(dir, 'git commit -q -m "chore: baseline with a CI reporter"');
  git(dir, "git remote add origin https://github.com/example/rufu-1391.git");
  return dir;
}

/** A delivery ref that EXISTS and carries a commit `main` never took — the divergent shape. */
function divergentBranch(repo: string, branch: string): void {
  git(repo, `git checkout -q -b ${branch}`);
  writeFileSync(join(repo, "ahead.txt"), "ahead\n");
  git(repo, "git add -A");
  git(repo, `git commit -q -m "feat: unmerged work on ${branch}"`);
  git(repo, "git checkout -q main");
}

interface CensusStore {
  store: TaskStore;
  auditRows: AuditRow[];
  history: string[];
  notices: Array<{ content: string; key: string }>;
}
/**
 * The patch-applying fake store shared by both harnesses this census reuses: `updateTask` merges
 * `sourceMetadataPatch` at key level, `updateTaskAtomic` applies the updater's patch, and `moveTaskIf`
 * evaluates its predicate — a recording-only double would let a pass that wrote nothing look like one
 * that persisted a durable episode.
 */
function makeStore(
  task: Task,
  rootDir: string,
  seed: { workItems?: unknown[]; seeds?: boolean; refusal?: string; selectionThrows?: boolean } = {},
): CensusStore {
  const auditRows: AuditRow[] = [];
  const history: string[] = [];
  const notices: Array<{ content: string; key: string }> = [];
  const store = {
    getTask: vi.fn(async () => task),
    getRootDir: vi.fn(() => rootDir),
    getSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS })),
    // No claimant by default: no runnable, running, held, or retrying producer exists anywhere.
    listWorkflowWorkItemsForTask: vi.fn(async () => seed.workItems ?? []),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      const { sourceMetadataPatch, ...rest } = patch as Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> | null };
      if (sourceMetadataPatch === null) task.sourceMetadata = undefined;
      else if (sourceMetadataPatch !== undefined) task.sourceMetadata = { ...(task.sourceMetadata ?? {}), ...sourceMetadataPatch };
      return Object.assign(task, rest);
    }),
    updateTaskAtomic: vi.fn(async (_id: string, update: (current: Task) => Partial<Task> | Promise<Partial<Task>>) => Object.assign(task, await update(task))),
    moveTask: vi.fn(async (_id: string, column: string) => Object.assign(task, { column })),
    logEntry: vi.fn(async (_id: string, message: string) => { history.push(message); }),
    logEntryOnce: vi.fn(async (_id: string, input: { action: string }) => { history.push(input.action); return true; }),
    recordRunAuditEvent: vi.fn(async (input: AuditRow) => { auditRows.push(input); }),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: task.enabledWorkflowSteps ?? [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => {
      if (seed.selectionThrows) throw new Error("selection read unavailable");
      return { workflowId: "builtin:coding", stepIds: task.enabledWorkflowSteps ?? [] };
    }),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    sendMessageOnce: vi.fn(async (input: { content?: string }, key: string) => {
      notices.push({ content: String(input?.content ?? ""), key });
      return { inserted: true };
    }),
  } as unknown as TaskStore;
  (store as unknown as { moveTaskIf: unknown }).moveTaskIf = vi.fn(async (_id: string, column: string, predicate: (t: Task) => unknown) => {
    if (!await predicate(task)) return { task, moved: false };
    return { task: await (store as unknown as { moveTask: (id: string, c: string) => unknown }).moveTask(task.id, column), moved: true };
  });
  /*
  The idle-seed primitive the re-seed seam consults, installed on every fixture in the shape the sibling
  harness uses: the seam collapses any unrecognized refusal into `active-continuation`, so the stub's own
  answer is carried verbatim. The census fixture never reaches this seam (its blocker is undefined), which
  is exactly what the zero-reseed-rows assertion proves.
  */
  (store as unknown as { seedWorkspaceCodeReviewContinuationIfIdle: unknown }).seedWorkspaceCodeReviewContinuationIfIdle =
    vi.fn(async () => seed.seeds
      ? { seeded: true, workItemId: "post-merge-continuation" }
      : { seeded: false, reason: seed.refusal ?? "active-continuation" });
  return { store, auditRows, history, notices };
}

/** The review-lane card in RUFU-654's census shape: landed, zero-row post-merge gate, fabricated summary. */
function censusCard(id: string, repo: string, over: Partial<Task> = {}): Task {
  const landedSha = git(repo, "git rev-parse HEAD");
  return {
    id,
    column: "in-review",
    title: "Zero-row post-merge census card",
    description: "",
    steps: [{ name: "implementation", status: "done" }],
    enabledWorkflowSteps: ["plan-review", "code-review", GATE_ID],
    workflowStepResults: [
      { workflowStepId: "plan-review", workflowStepName: "Plan Review", status: "passed", verdict: "APPROVE", phase: "pre-merge", startedAt: "2026-11-13T05:44:16.316Z", completedAt: "2026-11-13T05:44:16.316Z" },
      { workflowStepId: "code-review", workflowStepName: "Code Review", status: "passed", verdict: "APPROVE_WITH_NOTES", phase: "pre-merge", startedAt: "2026-12-06T19:14:38.500Z", completedAt: "2026-12-06T19:14:38.500Z" },
    ],
    // RUFU-654's pointer shape: a stale branch string, no worktree. The probe DERIVES the ref from the id
    // only when the pointer is absent, so the stale string is the realistic landed shape.
    branch: `fusion/${id.toLowerCase()}`,
    worktree: null,
    autoMerge: true,
    // The frozen, fabricated claim the RUFU-654 finalize lane kept re-probing: citations no ref carries.
    summary: RUFU_355_CLAIM_TEXT,
    mergeDetails: { mergeConfirmed: true, mergedAt: "2026-12-06T21:28:06.943Z", commitSha: landedSha, mergeTargetBranch: "main" },
    ...over,
  } as unknown as Task;
}

function rowsOfType(rows: AuditRow[], mutationType: string): AuditRow[] {
  return rows.filter((row) => row.mutationType === mutationType);
}

describeIfGit("RUFU-1391 census: a landed card's zero-row post-merge gate is exempted, silently", () => {
  beforeAll(() => {
    sharedRepo = newRepo("rufu-1391-census");
  });

  it("names the census state through the door's own readers: not-applicable / producer-unreachable, finalizable, no blocker", async () => {
    const task = censusCard("RUFU-1391-CENSUS", sharedRepo);
    const { store } = makeStore(task, sharedRepo);

    // The finalizer's resolution order, verbatim: contract first, then the producer surface, then both
    // statuses and the decision that consume them.
    const contract = await resolvePostMergeEvidenceContract(store, { auditHost: store });
    const producerSurface = await resolvePostMergeProducerSurface(store, task);
    const ir = await resolveWorkflowIrForTask(store, task.id);

    // Reader 1: the gate IS required and the reader IS post-merge-aware.
    expect(resolveRequiredPostMergeGateIds(task, ir)).toContain(GATE_ID);
    // Reader 2: the gate's state — the census's named state.
    const statuses = getPostMergeEvidenceGateStatuses(task, ir, contract, producerSurface);
    const gateStatus = statuses.find((status) => status.gateId === GATE_ID);
    expect(gateStatus).toMatchObject({ state: "not-applicable", notApplicableReason: "producer-unreachable" });
    // Reader 3: the decision.
    expect(await getRequiredPostMergeEvidenceDecision(store, task, contract, producerSurface)).toEqual({ outcome: "finalizable" });
    // Reader 4: the blocker the evidence arm consumes.
    expect(await getRequiredPostMergeEvidenceBlocker(store, task, contract, producerSurface)).toBeUndefined();
    // The observation the exemption rests on, recorded verbatim for the audit trail.
    expect(producerSurface).toMatchObject({ surface: "ref-absent", mergeConfirmed: true, producerCanRun: false });
  });

  it("reproduces the symptom: the pass reaches the completion-claim door and never seeds the gate", async () => {
    const task = censusCard("RUFU-1391-SYMPTOM", sharedRepo);
    const { store, auditRows } = makeStore(task, sharedRepo);

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "self-healing",
      rootDir: sharedRepo,
      messageStore: store as unknown as Parameters<typeof finalizeProvenAutoMergeTask>[0]["messageStore"],
    });

    // The pass sailed past the evidence arm (the blocker was undefined) and was stopped by the
    // completion-claim door — the RUFU-654 symptom, end to end.
    expect(result.outcome).toBe("blocked");
    expect(result.reason ?? "").toContain("976a2034d");
    expect(result.reason ?? "").toContain("completion-claim-evidence-unproven");
    // The refusal is the delivery-finalize class the operator measured.
    const claimRows = rowsOfType(auditRows, CLAIM_EVENT);
    expect(claimRows).toHaveLength(1);
    expect(claimRows[0]?.metadata).toMatchObject({ taskId: task.id, source: "delivery-finalize" });
    // The re-seed seam was NEVER reached: zero re-seed rows, ever — the census's decisive fact (b).
    expect(rowsOfType(auditRows, RESEED_EVENT)).toHaveLength(0);
    // And the exemption itself now leaves ONE audited record: the release is nameable after the fact,
    // quoting the same measurement the History sentence names.
    const exemptRows = rowsOfType(auditRows, EXEMPTED_EVENT);
    expect(exemptRows).toHaveLength(1);
    expect(exemptRows[0]?.metadata).toMatchObject({
      taskId: task.id,
      column: "in-review",
      workflowStepId: GATE_ID,
      notApplicableReason: "producer-unreachable",
      surface: "ref-absent",
      mergeConfirmed: true,
      outcome: "exempted",
    });
    // A refusal is a human WAIT: no column move, no completion.
    expect(task.column).toBe("in-review");
  });

  it("bounds the cadence: a second unchanged pass writes no additional exemption row", async () => {
    const task = censusCard("RUFU-1391-CADENCE", sharedRepo);
    const { store, auditRows } = makeStore(task, sharedRepo);
    const args = {
      store,
      taskId: task.id,
      source: "self-healing" as const,
      rootDir: sharedRepo,
    };

    await finalizeProvenAutoMergeTask(args);
    await finalizeProvenAutoMergeTask(args);
    await finalizeProvenAutoMergeTask(args);

    // Three passes on the same unchanged exemption: one row, not one per pass at the poll rate.
    expect(rowsOfType(auditRows, EXEMPTED_EVENT)).toHaveLength(1);
  });

  it("withholds the record when the card's own workflow IR cannot be resolved", async () => {
    const task = censusCard("RUFU-1391-WITHHELD", sharedRepo);
    // The selection read fails: the IR resolver degrades to the default coding IR, and an exemption read
    // against that degraded graph would name a gate set the card's own workflow may never have declared.
    const { store, auditRows, history } = makeStore(task, sharedRepo, { selectionThrows: true });

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "self-healing",
      rootDir: sharedRepo,
    });

    const exemptRows = rowsOfType(auditRows, EXEMPTED_EVENT);
    expect(exemptRows).toHaveLength(1);
    expect(exemptRows[0]?.metadata).toMatchObject({
      taskId: task.id,
      outcome: "withheld",
      reason: "ir-unresolvable",
      surface: "ref-absent",
      mergeConfirmed: true,
    });
    // The withheld twin names no gate it could not identify, and the pass writes no exemption History
    // sentence — today's behavior byte-identical, and the pass still proceeds (blocked at the
    // completion-claim door, exactly as the census symptom test shows).
    expect(exemptRows[0]?.metadata).not.toHaveProperty("workflowStepId");
    expect(history.join("\n")).not.toContain("Post-merge evidence was not required");
    expect(result.outcome).toBe("blocked");
    expect(result.reason ?? "").toContain("completion-claim-evidence-unproven");
  });

  /*
  FNXC:PostMergeZeroRowCensus 2026-12-15-12:54 (RUFU-1391, negative controls):
  The five shapes that must NEVER grow an exemption record. Each keeps the evidence requirement (or the
  pre-existing blocker) exactly as today, so a future exemption arm that fires on any of them is red.
  */
  it("control 1: an unreadable surface (surface: unknown) keeps the gate owed", async () => {
    const task = censusCard("RUFU-1391-CTL-UNKNOWN", sharedRepo);
    const { store } = makeStore(task, sharedRepo);
    const ir = await resolveWorkflowIrForTask(store, task.id);
    const observation: PostMergeProducerSurfaceObservation = { surface: "unknown", mergeConfirmed: true, producerCanRun: false };
    const statuses = getPostMergeEvidenceGateStatuses(task, ir, undefined, observation);
    expect(statuses.find((status) => status.gateId === GATE_ID)).toMatchObject({ state: "missing" });
    expect(await getRequiredPostMergeEvidenceBlocker(store, task, undefined, observation)).toBeDefined();
  });

  it("control 2: an unconfirmed landing (mergeConfirmed: false) keeps the gate owed", async () => {
    const task = censusCard("RUFU-1391-CTL-UNCONFIRMED", sharedRepo);
    const { store } = makeStore(task, sharedRepo);
    const ir = await resolveWorkflowIrForTask(store, task.id);
    const observation: PostMergeProducerSurfaceObservation = { surface: "ref-absent", mergeConfirmed: false, producerCanRun: false };
    const statuses = getPostMergeEvidenceGateStatuses(task, ir, undefined, observation);
    expect(statuses.find((status) => status.gateId === GATE_ID)).toMatchObject({ state: "missing" });
    expect(await getRequiredPostMergeEvidenceBlocker(store, task, undefined, observation)).toBeDefined();
  });

  it("control 3: a fresh checkout lease (producerCanRun: true) keeps the gate owed", async () => {
    const task = censusCard("RUFU-1391-CTL-LEASE", sharedRepo);
    const { store } = makeStore(task, sharedRepo);
    const ir = await resolveWorkflowIrForTask(store, task.id);
    const observation: PostMergeProducerSurfaceObservation = { surface: "ref-absent", mergeConfirmed: true, producerCanRun: true };
    const statuses = getPostMergeEvidenceGateStatuses(task, ir, undefined, observation);
    expect(statuses.find((status) => status.gateId === GATE_ID)).toMatchObject({ state: "missing" });
    expect(await getRequiredPostMergeEvidenceBlocker(store, task, undefined, observation)).toBeDefined();
  });

  it("control 4: an advanceable continuation keeps the gate owed at the finalize seam too", async () => {
    const task = censusCard("RUFU-1391-CTL-RUNNABLE", sharedRepo);
    const workItems = [{
      id: "wi-1", runId: "run-1", taskId: task.id, nodeId: GATE_ID, kind: "task", state: "runnable",
      attempt: 1, retryAfter: null, deferredSince: null, leaseOwner: null, leaseExpiresAt: null,
      lastError: null, blockedReason: null, updatedAt: new Date().toISOString(),
    }];
    const { store, auditRows } = makeStore(task, sharedRepo, { workItems });

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "self-healing",
      rootDir: sharedRepo,
    });

    // The requirement survives: the lane blocks on the unreported gate and still does the useful thing.
    expect(result).toMatchObject({ postMergeEvidenceBlocked: true });
    expect(result.reason ?? "").toMatch(/has not reported/);
    expect(task.column).toBe("in-review");
    expect(rowsOfType(auditRows, EXEMPTED_EVENT)).toHaveLength(0);
  });

  it("control 5: a divergent delivery ref keeps the pre-existing blocker and never exempts", async () => {
    divergentBranch(sharedRepo, "fusion/rufu-1391-ctl-divergent");
    const task = censusCard("RUFU-1391-CTL-DIVERGENT", sharedRepo, { branch: "fusion/rufu-1391-ctl-divergent" });
    const { store, auditRows } = makeStore(task, sharedRepo);

    const result = await finalizeProvenAutoMergeTask({
      store,
      taskId: task.id,
      source: "self-healing",
      rootDir: sharedRepo,
    });

    // The target still owes this card's commits: the evidence requirement is unchanged and no exemption
    // record may exist for it.
    expect(result).toMatchObject({ postMergeEvidenceBlocked: true });
    expect(result.reason ?? "").toMatch(/has not reported|post-merge gate unreachable/);
    expect(task.column).toBe("in-review");
    expect(rowsOfType(auditRows, EXEMPTED_EVENT)).toHaveLength(0);
  });
});