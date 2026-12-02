/**
 * FNXC:ReviewVerdictSurface 2026-11-28-06:34 (RUFU-1243):
 * THE PARITY LOCK between the three authorities that decide what a woken reviewer may do about a
 * `code-review` gate:
 *
 *   - the DISPATCH authority (`hasRecordedCodeReviewVerdict`, consumed by `classifyReviewCard`), which
 *     decides whether to wake a reviewer at all;
 *   - the OFFER authority (`heartbeatReviewVerdictGateOpens`), which decides whether to hand that reviewer
 *     `fn_record_review_verdict`;
 *   - the WRITE authority (`recordHeartbeatReviewVerdict`), which decides whether to persist a row.
 *
 * They used to be two independent conjunctions over the same row. Dispatch counted a `skipped` row as a
 * verdict only when it carried `bypassedBy`; the offer's status arm was `pending ||
 * isVerdictLessFailedGateRow(row)`, and that reused predicate requires `status === "failed"`. So RUFU-657's
 * terminal verdict-less `skipped` row was dispatched AND unwritable: 26 recorded reviewer wakes on
 * 2026-11-27, each ending in a task document plus a History line instead of a gate row, each burning one
 * of `DEFAULT_REVIEW_MAX_ATTEMPTS = 3`. Three live cards sat in that shape when planning measured them:
 * RUFU-947, RUFU-927, and RUFU-1015.
 *
 * This file pins the fixed shape: one classifier (`classifyReviewVerdictSurface`) answers candidacy, the
 * offer is a thin consumer of it, the write path admits exactly the same arm, and every withheld class
 * names the lane that owns the row instead of answering one coarse `gate-not-pending`. Non-vacuity is
 * proven by an injected-mutation run recorded in the task log, not asserted here: delete the
 * `isVerdictLessSkippedOwedVerdictRow` clause from either side and the cases below go red.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODE_REVIEW_GROUP_ID,
  evaluatePreMergeApprovals,
  hasNoCommitReviewExclusion,
  hasRecordedCodeReviewVerdict,
  isCodeReviewExcluded,
  isVerdictLessSkippedOwedVerdictRow,
  type Task,
  type WorkflowStepResult,
} from "@fusion/core";
import {
  classifyReviewVerdictSurface,
  liveCodeReviewRow,
  REVIEW_VERDICT_SURFACE_OWNERS,
} from "../review/review-verdict-surface.js";
import { heartbeatReviewVerdictGateOpens, recordHeartbeatReviewVerdict } from "../review/record-review-verdict.js";
import { appendHeartbeatReviewVerdictTool } from "../agent-heartbeat.js";
import { captureMergeContentDescriptor } from "../merge/merge-content-capture.js";

const TASK_ID = "RUFU-1243";
const REVIEWER = "agent-reviewer";
const BRANCH = "fusion/RUFU-1243";

/* ------------------------------------------------------------------ fixtures */

function gateRow(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: CODE_REVIEW_GROUP_ID,
    workflowStepName: "Code Review",
    phase: "pre-merge",
    source: "node",
    status: "pending",
    verdictRequired: true,
    reviewKind: "code",
    startedAt: "2026-11-27T10:00:00.000Z",
    ...overrides,
  };
}

/**
 * RUFU-947's live row, transcribed from the two sources planning measured (its `.fusion/tasks` mirror and
 * a read-only `project.tasks.workflow_step_results` query, which agree field-for-field): `skipped`, no
 * verdict, no `bypassedBy`, no `notRunReason`, no `remediationArchivedAt`, no `arbitrationDecision`, no
 * `reviewInputFingerprint`, `reviewKind: "code"`. This is the symptom fixture; `## Symptom Verification`
 * reproduces against exactly this shape.
 */
function owedVerdictSkippedRow(): Partial<WorkflowStepResult> {
  return {
    status: "skipped",
    verdict: null as never,
    verdictRequired: undefined,
    bypassedBy: undefined,
    notRunReason: undefined,
    remediationArchivedAt: undefined,
    arbitrationDecision: undefined,
    reviewInputFingerprint: undefined,
    reviewKind: "code",
    completedAt: "2026-11-27T10:30:00.000Z",
  };
}

function makeTask(rows: WorkflowStepResult[], extra: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    column: "in-review",
    worktree: "/tmp/does-not-need-to-exist-rufu-1243",
    branch: BRANCH,
    baseCommitSha: null,
    workflowStepResults: rows,
    ...extra,
  } as Task;
}

/** The fake store the injection seam and the write seam share. */
function createStore(task: Task | null) {
  return {
    getTask: vi.fn(async () => task),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      if (task) Object.assign(task, patch);
      return task;
    }),
    updateTaskAtomic: vi.fn(async (_id: string, compute: (current: Task) => Partial<Task> | null) => {
      if (!task) return null;
      const patch = compute(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    isBackendMode: vi.fn(() => false),
    recordAgentActivity: vi.fn(async () => undefined),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
  };
}

function storeAsTaskStore(task: Task | null) {
  return createStore(task) as never;
}

function ledgerOwning(agentId = REVIEWER) {
  return {
    findLiveRun: vi.fn(async () => ({ id: "run-1", reviewerAgentId: agentId })),
    completeRun: vi.fn(async () => true),
  };
}

async function offeredToolNames(task: Task | null): Promise<string[]> {
  const tools: Array<{ name: string }> = [];
  await appendHeartbeatReviewVerdictTool({
    tools: tools as never,
    taskStore: storeAsTaskStore(task),
    agentId: REVIEWER,
    taskId: TASK_ID,
  });
  return tools.map((tool) => tool.name);
}

/* ------------------------------------------------------------------ real git fixture (reused harness) */

const directories: string[] = [];
type Git = (...args: string[]) => string;

function openRepo(): { repo: string; git: Git; cleanup: () => void } {
  const repo = mkdtempSync(join(tmpdir(), "fusion-review-verdict-surface-"));
  directories.push(repo);
  const git: Git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "test@example.test");
  git("config", "user.name", "Test");
  return { repo, git, cleanup: () => rmSync(repo, { recursive: true, force: true }) };
}

function seedBase(git: Git, repo: string): string {
  writeFileSync(join(repo, "base.txt"), "base\n");
  git("add", "base.txt");
  git("commit", "-m", "base");
  return git("rev-parse", "HEAD");
}

function commitOnBranch(git: Git, repo: string, file: string): string {
  git("checkout", "-B", BRANCH);
  writeFileSync(join(repo, file), "card work\n");
  git("add", file);
  git("commit", "-m", `card work ${file}`);
  return git("rev-parse", "HEAD");
}

afterEach(() => {
  while (directories.length) {
    const dir = directories.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ the symptom, closed */

describe("owed-verdict skipped gate - the reported symptom is closed end to end", () => {
  it("offers the verdict surface to a wake whose live row is RUFU-657's verdict-less skipped shape", async () => {
    const task = makeTask([gateRow(owedVerdictSkippedRow())]);
    // The divergence itself, stated as facts rather than narrative.
    expect(isVerdictLessSkippedOwedVerdictRow(liveCodeReviewRow(task)!)).toBe(true);
    expect(hasRecordedCodeReviewVerdict(task)).toBe(false); // dispatch therefore wakes a reviewer
    expect(await offeredToolNames(task)).toEqual(["fn_record_review_verdict"]);
    expect(heartbeatReviewVerdictGateOpens(task)).toBe(true);
    expect(classifyReviewVerdictSurface(task)).toEqual({
      writable: true,
      code: "owed-verdict-skipped",
      owner: "heartbeat-review-lane",
    });
  });

  it("records a real gate row whose fingerprint the live merge door accepts", async () => {
    const { repo, git, cleanup } = openRepo();
    try {
      const base = seedBase(git, repo);
      const branchTip = commitOnBranch(git, repo, "card.txt");
      const task = makeTask([gateRow(owedVerdictSkippedRow())], { worktree: repo, baseCommitSha: base });
      const store = createStore(task);

      const result = await recordHeartbeatReviewVerdict(
        { store: store as never, ledger: ledgerOwning() },
        { task, callingAgentId: REVIEWER, input: { verdict: "APPROVE", summary: "Reviewed the card's own diff; clean." } },
      );

      expect(result.outcome).toBe("recorded");
      if (result.outcome !== "recorded") return;
      expect(result.verdict).toBe("APPROVE");
      expect(result.reviewInputFingerprint).toBeTruthy();

      const rows = (task.workflowStepResults ?? []).filter((row) => row.workflowStepId === CODE_REVIEW_GROUP_ID);
      /*
      MEASURED persistence truth, not what this card's spec assumed. The shipped seam is
      `upsertWorkflowStepResult`: it upserts IN PLACE per gate id rather than appending a sibling, and it
      snapshots the displaced row into the survivor's `priorAttempts` only when `isTerminalFailure(previous)`
      or superseded planning evidence holds. A `skipped` row is neither, so recording a verdict over RUFU-657's
      owed-verdict row replaces it outright with no `priorAttempts` entry. Asserted rather than smoothed over,
      because that is the fact a later reader needs: the burned dispatch attempts of an owed-verdict card live
      in the reviewer-run ledger, NOT in the gate row, and nothing this card touches claims otherwise. What IS
      guaranteed, and what the merge door depends on, is one live `passed` row carrying the verdict and the
      door's own fingerprint, with no sibling `code-review` row left behind for a reader to resolve twice.
      */
      expect(rows.map((row) => row.status)).toEqual(["passed"]);
      expect(rows.at(-1)?.priorAttempts).toBeUndefined();
      expect(rows.at(-1)?.verdict).toBe("APPROVE");
      expect(rows.at(-1)?.reviewInputFingerprint).toBe(result.reviewInputFingerprint);

      // The row is readable through the store afterwards, and the door that gates the merge approves it.
      expect((await store.getTask(TASK_ID))?.workflowStepResults).toHaveLength(1);
      const door = await captureMergeContentDescriptor(task, { workspaceRootDir: repo, settings: {} });
      expect(
        evaluatePreMergeApprovals(task, {
          requiredPreMergeStepIds: new Set([CODE_REVIEW_GROUP_ID]),
          mergeContent: door,
        }).map((gate) => gate.state),
      ).toEqual(["approved"]);
      expect(git("rev-parse", BRANCH)).toBe(branchTip);
    } finally {
      cleanup();
    }
  });
});

/* ------------------------------------------------------------------ offer / write parity */

interface SurfaceCase {
  name: string;
  task: Task;
  writable: boolean;
  code: string;
  owner: string;
  /**
   * The refusal the WRITE path answers, where its vocabulary names the same thing. It is deliberately
   * coarser than the classifier's (it has one `gate-not-pending` where the classifier distinguishes an
   * honest skip, a waiver, and a residual) - that gap is exactly what the classifier's `code` + `owner`
   * pair closes, and Step 2 narrates the finer name onto the card.
   */
  writeCode?: string;
}

const SURFACE_CASES: SurfaceCase[] = [
  {
    name: "pending gate",
    task: makeTask([gateRow()]),
    writable: true,
    code: "pending",
    owner: "heartbeat-review-lane",
  },
  {
    name: "FN-8492 verdict-less failed gate",
    task: makeTask([gateRow({ status: "failed", verdict: null as never, completedAt: "2026-11-27T10:00:00.000Z" })]),
    writable: true,
    code: "verdictless-failed",
    owner: "heartbeat-review-lane",
  },
  {
    name: "RUFU-657 owed-verdict skipped gate",
    task: makeTask([gateRow(owedVerdictSkippedRow())]),
    writable: true,
    code: "owed-verdict-skipped",
    owner: "heartbeat-review-lane",
  },
  {
    name: "zero code-review rows",
    task: makeTask([]),
    writable: false,
    code: "gate-row-absent",
    owner: "merge-gate-seed",
    writeCode: "no-live-gate",
  },
  {
    name: "every row superseded (content moved)",
    task: makeTask([gateRow({ status: "failed", verdict: null as never, supersededAt: "2026-11-27T11:00:00.000Z" })]),
    writable: false,
    code: "all-superseded",
    owner: "review-dispatch-sweep",
    writeCode: "no-live-gate",
  },
  {
    name: "FN-295 archived remediation carrier",
    task: makeTask([gateRow({ status: "failed", verdict: null as never, remediationArchivedAt: "2026-11-27T11:00:00.000Z" })]),
    writable: false,
    code: "archived-carrier",
    owner: "remediation-restore-or-bypass",
    writeCode: "archived-carrier",
  },
  {
    name: "verdict-less row that already carries content proof (FN-279's class)",
    task: makeTask([gateRow({ status: "failed", verdict: null as never, reviewInputFingerprint: "a".repeat(40) })]),
    writable: false,
    code: "already-proven",
    owner: "no-verdict-reseed",
    writeCode: "already-proven",
  },
  {
    name: "RUFU-375 honest not-run refusal",
    task: makeTask([gateRow({ status: "skipped", verdict: null as never, notRunReason: "tooling-unavailable" })]),
    writable: false,
    code: "honest-not-run",
    owner: "not-run-refusal",
    writeCode: "gate-not-pending",
  },
  {
    name: "unregistered notRunReason discriminator",
    task: makeTask([gateRow({ status: "skipped", verdict: null as never, notRunReason: "someone-invented-this" as never })]),
    writable: false,
    code: "not-run-reason-unregistered",
    owner: "skipped-writer-inventory",
    writeCode: "gate-not-pending",
  },
  {
    name: "skipped carrying an audited operator waiver",
    task: makeTask([gateRow({ status: "skipped", verdict: null as never, bypassedBy: "operator@example.test" })]),
    writable: false,
    code: "waived",
    owner: "operator-waiver",
    writeCode: "gate-not-pending",
  },
  {
    name: "row that proves its input and already carries its verdict",
    task: makeTask([gateRow({ status: "passed", verdict: "APPROVE_WITH_NOTES", reviewInputFingerprint: "b".repeat(40) })]),
    writable: false,
    code: "already-proven",
    owner: "review-remediation",
    writeCode: "already-proven",
  },
  {
    name: "authored non-approval verdict with no content proof",
    task: makeTask([gateRow({ status: "skipped", verdict: "REVISE", completedAt: "2026-11-27T10:30:00.000Z" })]),
    writable: false,
    code: "authored-verdict",
    owner: "review-remediation",
    // The write path names the collision it detected rather than the state it read.
    writeCode: "verdict-contradiction",
  },
  {
    name: "verdict-less advisory_failure residual",
    task: makeTask([gateRow({ status: "advisory_failure", verdict: null as never })]),
    writable: false,
    code: "gate-state-not-writable",
    owner: "failed-gate-remediation",
    writeCode: "gate-not-pending",
  },
  {
    name: "workspace card (per-repository rollup gate)",
    task: makeTask([gateRow()], {
      worktree: undefined,
      workspaceWorktrees: { "repo-a": { path: "/tmp/a", branch: BRANCH } as never },
    }),
    writable: false,
    code: "workspace-unsupported",
    owner: "workspace-review-lane",
    writeCode: "workspace-unsupported",
  },
  {
    name: "Plan-Only card (explicit step list without code-review)",
    task: makeTask([gateRow()], { enabledWorkflowSteps: ["plan-review"], reviewLevel: 1 }),
    writable: false,
    code: "review-excluded",
    owner: "plan-contract",
  },
  {
    name: "reviewLevel 0 card",
    task: makeTask([gateRow()], { reviewLevel: 0 }),
    writable: false,
    code: "review-excluded",
    owner: "plan-contract",
  },
  {
    name: "card declaring No commits expected",
    task: makeTask([gateRow()], { noCommitsExpected: true }),
    writable: false,
    code: "no-commits-expected",
    owner: "plan-contract",
  },
];

describe("review verdict surface - offer, write, and classifier agree on every state", () => {
  for (const testCase of SURFACE_CASES) {
    it(`${testCase.name}: classifies ${testCase.code} / owned by ${testCase.owner}`, () => {
      const decision = classifyReviewVerdictSurface(testCase.task);
      expect(decision.code).toBe(testCase.code);
      expect(decision.writable).toBe(testCase.writable);
      expect(decision.owner).toBe(testCase.owner);
      expect(REVIEW_VERDICT_SURFACE_OWNERS).toContain(decision.owner);
    });
  }

  it("the offer is a thin consumer: it opens exactly when the classifier says writable", async () => {
    for (const testCase of SURFACE_CASES) {
      expect(heartbeatReviewVerdictGateOpens(testCase.task), testCase.name).toBe(testCase.writable);
      const names = await offeredToolNames(testCase.task);
      expect(names, testCase.name).toEqual(testCase.writable ? ["fn_record_review_verdict"] : []);
    }
  });

  it("the write path refuses exactly what the offer withholds, with the named code", async () => {
    for (const testCase of SURFACE_CASES.filter((entry) => !entry.writable && entry.writeCode)) {
      const store = createStore(testCase.task);
      const result = await recordHeartbeatReviewVerdict(
        { store: store as never, ledger: ledgerOwning() },
        {
          task: testCase.task,
          callingAgentId: REVIEWER,
          input: { verdict: "APPROVE_WITH_NOTES", summary: "Reviewed; clean." },
        },
      );
      expect(result.outcome, testCase.name).toBe("refused");
      if (result.outcome !== "refused") continue;
      expect(result.code, testCase.name).toBe(testCase.writeCode);
    }
  });

  it("a wake that cannot read the card classifies its own failure and offers nothing", async () => {
    expect(classifyReviewVerdictSurface(null)).toEqual({
      writable: false,
      code: "task-read-failed",
      owner: "task-store-read",
    });
    expect(heartbeatReviewVerdictGateOpens(null as never)).toBe(false);
    expect(await offeredToolNames(null)).toEqual([]);
    const store = createStore(null);
    const result = await recordHeartbeatReviewVerdict(
      { store: store as never, ledger: ledgerOwning() },
      { task: { id: TASK_ID }, callingAgentId: REVIEWER, input: { verdict: "APPROVE", summary: "clean" } },
    );
    expect(result.outcome).toBe("refused");
  });
});

/* ------------------------------------------------------------------ AC1 + AC4 */

describe("review verdict surface - no dispatched wake ends silent, and no excluded card becomes noise", () => {
  /**
   * AC1, stated as the invariant rather than as a list: whenever the DISPATCH authority would wake a
   * reviewer (no recorded verdict, and the card did not exclude review), the wake is either handed the
   * write surface or handed a named owning lane. There is no third state, so a verdict-less outcome can no
   * longer be both absent and unexplained.
   */
  it("every dispatchable state is writable or names a non-heartbeat owner", () => {
    for (const testCase of SURFACE_CASES) {
      if (isCodeReviewExcluded(testCase.task) || hasNoCommitReviewExclusion(testCase.task)) continue;
      if (hasRecordedCodeReviewVerdict(testCase.task)) continue;
      const decision = classifyReviewVerdictSurface(testCase.task);
      if (decision.writable) continue;
      expect(decision.owner, `${testCase.name} must name an owner`).not.toBe("heartbeat-review-lane");
      expect(decision.owner, testCase.name).toBeTruthy();
    }
  });

  /**
   * AC4. Keyed on `isCodeReviewExcluded` / `hasNoCommitReviewExclusion`, never on a review-level NUMBER:
   * the intake's own exemplars carried "Review Level: 1 (Plan and Code)" and "Review Level: 1 (Plan Only)"
   * under the same number 1, and RUFU-1015 was labelled Plan Only while its `enabledWorkflowSteps`
   * actually contained `code-review` - so a numeric guard would have excluded a card that owed a verdict.
   */
  it("an excluded card is withheld by the exclusion predicate, not by a level number", () => {
    const planOnly = makeTask([gateRow()], { enabledWorkflowSteps: ["plan-review"], reviewLevel: 1 });
    expect(isCodeReviewExcluded(planOnly)).toBe(true);
    expect(classifyReviewVerdictSurface(planOnly).writable).toBe(false);

    // Same declared NUMBER as RUFU-1015 measured: code-review enabled, reviewLevel unset. It must be writable.
    const codeReviewEnabled = makeTask([gateRow(owedVerdictSkippedRow())], {
      enabledWorkflowSteps: ["plan-review", "code-review", "post-merge-verification"],
      reviewLevel: null,
    });
    expect(isCodeReviewExcluded(codeReviewEnabled)).toBe(false);
    expect(classifyReviewVerdictSurface(codeReviewEnabled).writable).toBe(true);

    const noCommits = makeTask([gateRow()], { noCommitsExpected: true });
    expect(hasNoCommitReviewExclusion(noCommits)).toBe(true);
    expect(classifyReviewVerdictSurface(noCommits).writable).toBe(false);
  });
});

/* ------------------------------------------------------------------ shared row resolution */

describe("review verdict surface - one live-row resolution", () => {
  it("resolves the live row as the last non-superseded pre-merge code-review result", () => {
    const rows = [
      gateRow({ status: "failed", verdict: null as never, supersededAt: "2026-11-27T09:00:00.000Z" }),
      gateRow({ status: "pending", startedAt: "2026-11-27T10:00:00.000Z" }),
    ];
    const task = makeTask(rows);
    expect(liveCodeReviewRow(task)).toBe(rows[1]);
    expect(classifyReviewVerdictSurface(task).code).toBe("pending");
  });

  it("ignores post-merge rows and other gates when resolving the live row", () => {
    const task = makeTask([
      { ...gateRow({ status: "failed", verdict: null as never }), phase: "post-merge" },
      { ...gateRow({ status: "passed", verdict: "APPROVE" }), workflowStepId: "plan-review" },
    ]);
    expect(liveCodeReviewRow(task)).toBeUndefined();
    expect(classifyReviewVerdictSurface(task).code).toBe("gate-row-absent");
  });
});
