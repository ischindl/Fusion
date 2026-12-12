import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execSync } from "node:child_process";

const createResolvedAgentSessionMock = vi.hoisted(() => vi.fn());
vi.mock("../agents/agent-session-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/agent-session-helpers.js")>();
  return {
    ...actual,
    createResolvedAgentSession: createResolvedAgentSessionMock,
  };
});
vi.mock("../pi.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pi.js")>();
  return {
    ...actual,
    promptWithFallback: vi.fn(async (session: { prompt: (prompt: string) => Promise<void> | void }, prompt: string) => {
      await session.prompt(prompt);
    }),
  };
});

import {
  runAiMerge,
  landSquash,
  parseReviewVerdict,
  buildMergeSystemPrompt,
  buildMergePrompt,
  buildReviewPrompt,
  buildReviewSystemPrompt,
  REVIEW_VERDICT_MARKER,
  RESOLVED_PRIOR_FINDINGS_MARKER,
  AiMergeBlockedError,
  AiMergeIntegrationTipAdvanceExhaustedError,
  MAX_TIP_ADVANCE_REBUILDS,
} from "../merge/merger-ai.js";
import { EXECUTOR_FAILED_INCOMPLETE_REASON } from "../overseer/planner-overseer.js";
import { finalizeProvenAutoMergeTask } from "../merge/auto-merge-finalization.js";
import { WorkflowGraphTaskRunner } from "../workflows/workflow-graph-task-runner.js";
import { getBuiltinWorkflow, LANDING_PROOF_UNPROVEN_ERROR_PREFIX } from "@fusion/core";
import { resolveAiMergeRootPath, resolveLegacyAiMergeRootPath } from "../worktree/worktree-paths.js";
import { withBranchWriteProvenance } from "./branch-write-provenance-store-stub.js";

const RM = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;
const tracked = new Set<string>();

/*
FNXC:TestPerf 2026-09-04-00:43:
This real-git suite creates a fresh repo per test, and each repo init previously spent two extra
git subprocess spawns on `git config user.email`/`user.name`. Provide the identity through the
inherited environment instead: the GIT_AUTHOR and GIT_COMMITTER name/email vars override any config, are inherited by
every execSync child (including the direct commits outside the git() helper), and reproduce the
exact same `t <t@t.t>` author/committer the config calls used — so commits stay byte-identical
while two process spawns per test disappear. Keep this env-based identity if you add new repo
helpers rather than reintroducing per-repo `git config`.
*/
process.env.GIT_AUTHOR_NAME = "t";
process.env.GIT_AUTHOR_EMAIL = "t@t.t";
process.env.GIT_COMMITTER_NAME = "t";
process.env.GIT_COMMITTER_EMAIL = "t@t.t";
afterAll(() => {
  for (const d of tracked) {
    try { rmSync(d, RM); } catch { /* best effort */ }
  }
});

function git(cwd: string, args: string): string {
  return execSync(`git ${args}`, { cwd, encoding: "utf-8" }).trim();
}

/** A repo on `main` with one base commit + a task branch carrying one change. */
function initRepoWithBranch(opts: { branch: string; conflict?: boolean; gitignore?: string } = { branch: "fusion/fn-1" }): { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "fusion-ai-merge-test-"));
  tracked.add(dir);
  git(dir, "init -q -b main");
  writeFileSync(join(dir, "base.txt"), "base\n");
  if (opts.gitignore) writeFileSync(join(dir, ".gitignore"), opts.gitignore);
  git(dir, "add -A");
  git(dir, "commit -q -m base");

  git(dir, `checkout -q -b ${opts.branch}`);
  writeFileSync(join(dir, "feature.txt"), "feature work\n");
  if (opts.conflict) writeFileSync(join(dir, "base.txt"), "base\nbranch-change\n");
  git(dir, "add -A");
  git(dir, "commit -q -m 'feat: work'");

  git(dir, "checkout -q main");
  if (opts.conflict) {
    writeFileSync(join(dir, "base.txt"), "base\nmain-change\n");
    git(dir, "add -A");
    git(dir, "commit -q -m 'main: divergent'");
  }
  return { dir };
}

function createTaskWorktreeWithIgnoredContent(dir: string, branch: string): string {
  const worktree = mkdtempSync(join(tmpdir(), "fusion-fn-251-worktree-"));
  rmSync(worktree, RM);
  tracked.add(worktree);
  git(dir, `worktree add -q ${JSON.stringify(worktree)} ${branch}`);
  mkdirSync(join(worktree, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(worktree, "dist"), { recursive: true });
  writeFileSync(join(worktree, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
  writeFileSync(join(worktree, "dist", "bundle.js"), "generated\n");
  writeFileSync(join(worktree, ".env"), "TOKEN=ignored\n");
  return worktree;
}

function branchExists(dir: string, branch: string): boolean {
  try {
    git(dir, `show-ref --verify --quiet refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

function makeStore(
  _dir: string,
  taskOverrides: Record<string, unknown> = {},
  settingsOverrides: Record<string, unknown> = {},
  branchGroup?: any,
) {
  const task: any = {
    id: "FN-1",
    column: "in-review",
    status: null,
    branch: "fusion/fn-1",
    worktree: null,
    title: "do the thing",
    steps: [],
    /*
    FNXC:RequiredPreMergeSteps 2026-08-23-00:20:
    These fixtures exercise AI-MERGE MECHANICS — clean-room setup, push, abort, cleanup, lease
    handling — not review gating. The merge door refuses any card whose enabled optional pre-merge
    groups have produced no result, and the built-in coding workflow enables Plan Review and Code
    Review by default, so an unspecified list made every fixture here fail the door before reaching
    the behaviour under test. Declaring an EXPLICIT empty list states the intent these tests always
    had: no optional gates are in play. A test that wants a gate opts in via `taskOverrides`.
    */
    enabledWorkflowSteps: [],
    baseBranch: undefined,
    ...taskOverrides,
  };
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const logs: string[] = [];
  const group = branchGroup ? { ...branchGroup } : undefined;
  const store: any = {
    getTask: vi.fn(async () => task),
    /*
    FNXC:StaleReviewCallbackWaiver 2026-10-02-17:05:
    FN-9429 made the merge gate read waiver receipts unconditionally. This mechanics fixture
    models the pre-waiver state so merge behavior tests reach their intended outcome.
    */
    getStaleReviewCallbackWaiverReceipts: vi.fn().mockResolvedValue([]),
    getProjectId: vi.fn().mockReturnValue("test-project"),
    getSettings: vi.fn(async () => ({ merger: { mode: "ai", maxReviewPasses: 1 }, ...settingsOverrides })),
    updateTask: vi.fn(withBranchWriteProvenance(async (_id: string, patch: Record<string, unknown>) => { Object.assign(task, patch); return task; })),
    updateTaskAtomic: vi.fn(async (_id: string, updater: (current: typeof task) => Record<string, unknown> | undefined) => {
      const patch = await updater(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    moveTask: vi.fn(async (_id: string, column: string) => { task.column = column; return task; }),
    /*
    FNXC:PostMergeFinalizationFixture 2026-09-23-11:11:
    FN-9370 moved terminal finalization behind a conditional durable move. This shared
    real-Git fixture must evaluate that live predicate so merger tests retain the production
    finalization fence instead of silently exercising the retired unconditional move path.
    */
    moveTaskIf: vi.fn(async (_id: string, column: string, predicate: (live: typeof task) => boolean | Promise<boolean>, options?: unknown) => {
      if (!await predicate(task)) return { moved: false, task };
      const movedTask = await store.moveTask(_id, column, options);
      return { moved: true, task: movedTask };
    }),
    emit: vi.fn((event: string, payload: unknown) => { emitted.push({ event, payload }); }),
    logEntry: vi.fn(async (_id: string, m: string) => { logs.push(m); }),
    appendAgentLog: vi.fn(async (_id: string, m: string) => { logs.push(m); }),
    emitUsageEvent: vi.fn().mockResolvedValue(undefined),
    getBranchGroup: vi.fn((id: string) => (group && id === group.id ? group : null)),
    recordBranchGroupMemberLanded: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      if (group && id === group.id) Object.assign(group, patch);
      return group;
    }),
    updateBranchGroup: vi.fn((id: string, patch: Record<string, unknown>) => {
      if (group && id === group.id) Object.assign(group, patch);
      return group;
    }),
    listTasksByBranchGroup: vi.fn(async () => [task]),
    recordRunAuditEvent: vi.fn(),
  };
  return { store, task, emitted, logs, group };
}

// A merge agent that actually performs the squash merge with git.
/*
FNXC:AIMergeTipAdvance 2026-11-21-16:15 (RUFU-1100):
Records every patch a fenced `updateTaskAtomic` author actually applied, so a test can tell a carry
(no `mergeRetries` key) from the cause (a) wipe (both keys) instead of inferring it from behavior.
*/
function recordAtomicPatches(store: { updateTaskAtomic: ReturnType<typeof vi.fn> }, task: unknown): Array<Record<string, unknown>> {
  const patches: Array<Record<string, unknown>> = [];
  const original = store.updateTaskAtomic.getMockImplementation()!;
  store.updateTaskAtomic.mockImplementation(async (id: string, updater: (current: unknown) => Record<string, unknown> | undefined) => {
    const patch = await updater(task);
    if (patch) patches.push(patch);
    return (original as (id: string, u: typeof updater) => unknown)(id, updater);
  });
  return patches;
}

function realMergeAgent(branch: string) {
  return vi.fn(async (cwd: string) => {
    try {
      execSync(`git merge --squash ${branch}`, { cwd, stdio: "pipe" });
    } catch {
      // conflict — resolve by taking the branch side, then continue
      execSync("git checkout --theirs . || true", { cwd, stdio: "pipe", shell: "/bin/bash" } as any);
      execSync("git add -A", { cwd, stdio: "pipe" });
    }
    execSync("git add -A", { cwd, stdio: "pipe" });
    execSync('git commit -q -m "squash: feature"', { cwd, stdio: "pipe" });
  });
}

describe("parseReviewVerdict", () => {
  it("approves cleanly", () => {
    expect(parseReviewVerdict("ok\nREVIEW_VERDICT: approve")).toEqual({ verdict: "approve", reasons: [], resolvedPriorReasons: [] });
  });
  it("rejects with blocking severity by default", () => {
    expect(parseReviewVerdict("REVIEW_VERDICT: reject\n- dropped a hunk")).toEqual({
      verdict: "reject", severity: "blocking", reasons: ["dropped a hunk"], resolvedPriorReasons: [],
    });
  });
  it("parses advisory severity and drops the SEVERITY line from reasons", () => {
    expect(parseReviewVerdict("REVIEW_VERDICT: reject\nSEVERITY: advisory\n- nit")).toEqual({
      verdict: "reject", severity: "advisory", reasons: ["nit"], resolvedPriorReasons: [],
    });
  });
  it("fails safe to blocking on empty/garbled output", () => {
    expect(parseReviewVerdict("").severity).toBe("blocking");
    expect(parseReviewVerdict("looks fine ship it").verdict).toBe("reject");
  });
  it("system prompts mention read-only review + the verdict marker", () => {
    expect(buildReviewSystemPrompt()).toContain(REVIEW_VERDICT_MARKER);
    expect(buildReviewSystemPrompt().toLowerCase()).toContain("read-only");
    expect(buildMergeSystemPrompt().toLowerCase()).toContain("conflict");
  });

  it("merge system prompt enforces new-breakage verification + commit body summary guidance", () => {
    expect(buildMergeSystemPrompt().toLowerCase()).toContain("type-check");
    expect(buildMergeSystemPrompt()).toMatch(/new failure/i);
    expect(buildMergeSystemPrompt()).toMatch(/bullet list of key changes/i);
    expect(buildMergeSystemPrompt()).toMatch(/Files changed:/i);
    // A custom 'merger' role prompt is incorporated as the base, while the hard
    // rules (verification + trailers) are still appended.
    const cfg = {
      templates: [{ id: "custom-merger", role: "merger", name: "Custom", prompt: "CUSTOM MERGER PERSONA" }],
      roleAssignments: { merger: "custom-merger" },
    } as any;
    const p = buildMergeSystemPrompt(cfg);
    expect(p).toContain("CUSTOM MERGER PERSONA");
    expect(p).toContain("Verify before committing");
  });

  it("merge prompt includes user comments when present and omits the section when absent", () => {
    const baseInput = {
      taskId: "FN-1",
      branch: "fusion/fn-1",
      integrationBranch: "main",
      tipSha: "abc1234567890",
      includeTaskId: true,
      trailers: ["Fusion-Task-Id: FN-1"],
    };

    const withComments = buildMergePrompt({
      ...baseInput,
      userComments: [{
        id: "c1",
        text: "Please keep the old API export",
        author: "user",
        createdAt: "2026-06-21T10:00:00.000Z",
      }],
    });
    const withoutComments = buildMergePrompt(baseInput);

    expect(withComments).toContain("## User Comments");
    expect(withComments).toContain("Please keep the old API export");
    expect(withoutComments).not.toContain("## User Comments");
  });

  it("review prompt includes user comments when present and omits the section when absent", () => {
    const baseInput = {
      taskId: "FN-1",
      branch: "fusion/fn-1",
      integrationBranch: "main",
      tipSha: "abc1234567890",
      squashSha: "def1234567890",
      diffStat: "file.ts | 1 +",
      priorReasons: [],
    };

    const withComments = buildReviewPrompt({
      ...baseInput,
      userComments: [{
        id: "c1",
        text: "Please preserve the public export",
        author: "user",
        createdAt: "2026-06-21T10:00:00.000Z",
      }],
    });
    const withoutComments = buildReviewPrompt(baseInput);

    expect(withComments).toContain("## User Comments");
    expect(withComments).toContain("Please preserve the public export");
    expect(withoutComments).not.toContain("## User Comments");
  });

  it("merge prompt requires subject, body summary, and diff-stat in commit message", () => {
    const prompt = buildMergePrompt({
      taskId: "FN-1",
      branch: "fusion/fn-1",
      integrationBranch: "main",
      tipSha: "0123456789abcdef0123456789abcdef01234567",
      taskTitle: "Do the thing",
      includeTaskId: true,
      trailers: ["Fusion-Task-Id: FN-1"],
    });
    expect(prompt).toMatch(/Build a merge body from the staged squash diff/i);
    expect(prompt).toMatch(/bullet list of key changes/i);
    expect(prompt).toMatch(/Files changed:/i);
    // The staged delta is the only instrument that answers at step 3: after `merge --squash` the whole delta is
    // staged, so a bare `git diff --stat` (worktree vs index) prints nothing and the body section gets improvised.
    // Reproduced 2026-12-06: bare form = 0 bytes, `--cached` = the real delta. See FNXC:MergeBodyEvidence.
    expect(prompt).toMatch(/git diff --cached --stat/i);
    expect(prompt).not.toMatch(/output of `git diff --stat`/);
    expect(prompt).toMatch(/git commit -m "FN-1: <concise imperative summary of the squashed changes>" -m/i);
  });
});

describe("runAiMerge", () => {
  /*
  FNXC:AIMergeReviewReconciliation 2026-08-20-22:14:
  FN-090 preserves an approval as approval. Two clean approvals must review the exact same
  candidate and land it without a corrective merger invocation or a rejected review log.
  */
  it("lands after two clean approvals of the same candidate without an empty corrective pass", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store, logs } = makeStore(dir);
    const mergeAgent = realMergeAgent("fusion/fn-1");
    const reviewedCandidates: string[] = [];
    const reviewAgent = vi.fn(async (_cwd: string, prompt: string) => {
      reviewedCandidates.push(prompt.match(/Squash commit:\s+([0-9a-f]+)/i)?.[1] ?? "");
      return "REVIEW_VERDICT: approve";
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, { mergeAgent, reviewAgent });

    expect(result.merged).toBe(true);
    expect(mergeAgent).toHaveBeenCalledOnce();
    expect(reviewAgent).toHaveBeenCalledTimes(2);
    expect(reviewedCandidates[0]).toBeTruthy();
    expect(reviewedCandidates[1]).toBe(reviewedCandidates[0]);
    expect(logs.some((line) => /rejected \(blocking\)/i.test(line))).toBe(false);
    expect(logs.some((line) => /reviewer reconciliation/i.test(line))).toBe(false);
  });

  /*
  FNXC:AIMergeReviewReconciliation 2026-08-20-22:38:
  A source push between clean confirmations invalidates the reviewed candidate. The direct second
  review must restart on the new identity instead of landing the candidate approved before push.
  */
  it("rebuilds when the source changes between clean confirmation reviews", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir);
    let changedSource = false;
    const reviewAgent = vi.fn(async () => {
      if (!changedSource) {
        changedSource = true;
        git(dir, "checkout -q fusion/fn-1");
        writeFileSync(join(dir, "after-review.txt"), "new source identity\n");
        git(dir, "add after-review.txt");
        git(dir, "commit -q -m 'feat: source moved during review'");
        git(dir, "checkout -q main");
      }
      return "REVIEW_VERDICT: approve";
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent,
    });

    expect(result.merged).toBe(true);
    expect(reviewAgent).toHaveBeenCalledTimes(3);
    expect(git(dir, "show main:after-review.txt")).toContain("new source identity");
  });

  /*
  FNXC:AIMergeTipAdvance 2026-11-21-17:15 (RUFU-1100):
  Symptom Verification RUFU-1100 groups the four cases the livelock needed into one class: the card that
  must now LAND after a foreign landing (the RUFU-702 shape), the History surface that must announce each
  accepted rebuild exactly once, the cause-(a) wipe that must survive the split, and the ceiling that must
  stop a faster trunk. The class list should show both halves of the fix - the carry and the refusal to
  carry - without grepping.
  */
  describe("Symptom Verification RUFU-1100 - the integration tip advances inside the merge window", () => {
    /*
    FNXC:AIMergeTipAdvance 2026-11-21-16:15 (RUFU-1100):
    The RUFU-702 livelock. Another card lands on main between this card's two clean approvals, so the
    reviewed candidate's base moved while its CONTENT did not. Before this fix the one identity predicate
    read that as an invalidation, threw away the approved squash and the retry race, and rebuilt — and the
    next landing lost the same race. Measured: three rebuilds, two approved squashes discarded, zero
    landings in 2h20m.

    The card must now LAND. It does so on two reviews rather than three precisely because the approval
    earned before the advance is credited forward: the rebuilt patch is byte-for-byte the content the
    reviewer was shown, proven by `git patch-id --stable`.
    */
    it("lands when the integration tip advances after a clean approval of a faithfully replayed diff", async () => {
      const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
      const { store, task, logs } = makeStore(dir);
      const patches = recordAtomicPatches(store, task);
      let advanced = false;
      const reviewAgent = vi.fn(async () => {
        if (!advanced) {
          advanced = true;
          // Another card publishes to the integration branch while this card is mid-review.
          writeFileSync(join(dir, "other-card.txt"), "landed by someone else\n");
          git(dir, "add other-card.txt");
          git(dir, "commit -q -m 'main: another card lands'");
        }
        return "REVIEW_VERDICT: approve";
      });

      const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
        mergeAgent: realMergeAgent("fusion/fn-1"),
        reviewAgent,
      });

      expect(result.merged).toBe(true);
      // Both contributions survive: the advance was carried, and the card's own work still landed.
      expect(git(dir, "show main:feature.txt")).toContain("feature work");
      expect(git(dir, "show main:other-card.txt")).toContain("landed by someone else");
      // The carried approval means the reviewer was asked again only for the rebuilt candidate, not from zero.
      expect(reviewAgent).toHaveBeenCalledTimes(2);
      /*
      The durable witness is read out of the patches the carry authored, because a successful landing clears
      the episode — asserting on the final row would assert on the absence the landing deliberately wrote.
      */
      const carry = patches
        .map((patch) => patch.aiMergeReviewReconciliation as Record<string, unknown> | null | undefined)
        .filter((state): state is Record<string, unknown> => !!state && typeof state === "object")
        .find((state) => state.tipAdvanceRebuilds === 1);
      expect(carry).toBeTruthy();
      expect(typeof carry!.tipAdvanceFirstAt).toBe("string");
      // Exactly one rebuild was accepted, it was tolerated, and it wrote exactly one audit row.
      const rebuildRows = store.recordRunAuditEvent.mock.calls
        .map(([event]) => event as { mutationType?: string; metadata?: Record<string, unknown> })
        .filter((event) => event.mutationType === "merge:ai-tip-advance-rebuild");
      expect(rebuildRows).toHaveLength(1);
      expect(rebuildRows[0].metadata).toMatchObject({ rebuildCount: 1, reason: "tip-advanced", outcome: "episode-carried" });
      /*
      The row is ids/counts/fixed enums ONLY, so the closed key set is asserted rather than sampled:
      a sentence, a path, or a diff that ever rides along would make this fail here rather than in a
      redaction review. The two tip SHAs are content-addressed identifiers, which is the one kind of
      free text this family permits.
      */
      expect(Object.keys(rebuildRows[0].metadata!).sort()).toEqual(["liveTipSha", "outcome", "priorTipSha", "reason", "rebuildCount", "taskId"]);
      // The rebuild is observable without querying the audit store.
      expect(logs.filter((line) => /Integration branch advanced while this card/.test(line))).toHaveLength(1);
      // The retry race a card already spent is never a side product of somebody else landing first: no
      // state-carrying patch here may touch `mergeRetries`. (The cause (a) wipe still writes both keys, and
      // this test never reaches cause (a).)
      expect(patches.filter((patch) => "aiMergeReviewReconciliation" in patch && "mergeRetries" in patch)).toHaveLength(0);
    });

    /*
    FNXC:AIMergeTipAdvance 2026-11-21-17:01 (RUFU-1100):
    The production History surface is the duck-typed once-seam, not `logEntry`: the merge harness above
    injects a store without it, so a test set that only used that harness would leave the leg production
    actually takes unexercised. This case injects the seam and asserts BOTH halves of its contract: the
    dedupe key is the accepted rebuild itself (tip SHA + counter), which is what makes a re-dispatch
    unable to announce the same drift twice, and the `logEntry` fallback is not reached when the seam exists.

    FNXC:AIMergeTipAdvance 2026-12-12-21:56 (RUFU-1403):
    An accepted rebuild whose upstream delta missed the candidate's files now writes a SECOND History
    sentence through the same seam — the named skip decision ("the cheap re-application ran"). The
    rebuild sentence and the cheap-rebuild sentence are different facts about the same rebuild, so the
    assertion reads the seam's calls by their outcome instead of counting them blindly.
    */
    it("writes the rebuild History line once per accepted rebuild through the once-seam when the store has it", async () => {
      const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
      const { store, logs } = makeStore(dir);
      const once = vi.fn(async () => true);
      store.logEntryOnce = once;
      let advanced = false;
      let advancedTip = "";
      const reviewAgent = vi.fn(async () => {
        if (!advanced) {
          advanced = true;
          writeFileSync(join(dir, "other-card.txt"), "landed by someone else\n");
          git(dir, "add other-card.txt");
          git(dir, "commit -q -m 'main: another card lands'");
          // The tip the carry must name: main after the foreign landing, before this card lands on top of it.
          advancedTip = git(dir, "rev-parse main");
        }
        return "REVIEW_VERDICT: approve";
      });

      const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
        mergeAgent: realMergeAgent("fusion/fn-1"),
        reviewAgent,
      });

      expect(result.merged).toBe(true);
      const rebuildNotices = once.mock.calls.filter(([, input]) => (input as { outcome?: string }).outcome === "AiMergeTipAdvance");
      const cheapNotices = once.mock.calls.filter(([, input]) => (input as { outcome?: string }).outcome === "AiMergeCheapRebuild");
      expect(rebuildNotices).toHaveLength(1);
      expect(rebuildNotices[0][1]).toEqual(expect.objectContaining({
        dedupeKey: `ai-tip-advance-rebuild:${advancedTip}:1`,
      }));
      // The cheap path ran (the foreign landing touched none of the candidate's files), so the named
      // skip decision is on the card too — a skip the operator cannot read is the silent skip this
      // family forbids.
      expect(cheapNotices).toHaveLength(1);
      expect((cheapNotices[0][1] as { dedupeKey: string }).dedupeKey).toBe(`ai-tip-advance-cheap-rebuild:${advancedTip}:1`);
      // The seam answered, so the append-only fallback must stay silent for the History lines. (The engine's
      // own merge-log sentence is a different string and is asserted by the sibling case.)
      expect(logs.filter((line) => /Integration branch advanced while this card/.test(line))).toHaveLength(0);
      expect(logs.filter((line) => /Cheap tip-advance rebuild/.test(line))).toHaveLength(0);
    });

    /*
    FNXC:AIMergeTipAdvance 2026-11-21-16:15 (RUFU-1100):
    Cause (a) must stay cause (a). A tip advance that arrives TOGETHER with a replaced source head is not
    a bare advance: the reviewer answered a contribution that no longer exists. The episode wipes, the
    retry race clears with it, and no rebuild record is written — the last clause is what proves the two
    causes were really separated rather than the carry arm swallowing both.
    */
    it("wipes the episode when the tip advances and the source head is replaced in the same window", async () => {
      const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
      const { store, task } = makeStore(dir);
      const patches = recordAtomicPatches(store, task);
      let drifted = false;
      const reviewAgent = vi.fn(async () => {
        if (!drifted) {
          drifted = true;
          writeFileSync(join(dir, "other-card.txt"), "landed by someone else\n");
          git(dir, "add other-card.txt");
          git(dir, "commit -q -m 'main: another card lands'");
          git(dir, "checkout -q fusion/fn-1");
          writeFileSync(join(dir, "late-source.txt"), "the author pushed again\n");
          git(dir, "add late-source.txt");
          git(dir, "commit -q -m 'feat: source identity replaced'");
          git(dir, "checkout -q main");
        }
        return "REVIEW_VERDICT: approve";
      });

      const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
        mergeAgent: realMergeAgent("fusion/fn-1"),
        reviewAgent,
      });

      expect(result.merged).toBe(true);
      expect(git(dir, "show main:late-source.txt")).toContain("the author pushed again");
      const wipe = patches.find((patch) => patch.aiMergeReviewReconciliation === null);
      expect(wipe).toBeTruthy();
      expect(Object.keys(wipe!)).toContain("mergeRetries");
      expect(store.recordRunAuditEvent.mock.calls.filter(([event]) => (event as { mutationType?: string }).mutationType === "merge:ai-tip-advance-rebuild")).toHaveLength(0);
      expect(task.aiMergeReviewReconciliation?.tipAdvanceRebuilds ?? 0).toBe(0);
    });

    /*
    FNXC:AIMergeTipAdvance 2026-11-21-16:15 (RUFU-1100):
    A trunk that moves faster than this card can review is not a reason to spin forever. Every review pass
    is met with a fresh landing, so the code-owned ceiling is reached and the card parks instead of
    rebuilding. The counters, the audit rows, and the History lines all have to answer for every one of
    those passes — a stop nobody can count is the same blind spot the livelock had.
    */
    it("parks at the ceiling when the integration tip advances on every pass, recording each rebuild", async () => {
      const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
      const { store, task, logs } = makeStore(dir);
      let pass = 0;
      const reviewAgent = vi.fn(async () => {
        pass++;
        writeFileSync(join(dir, `other-card-${String(pass)}.txt`), `pass ${pass}\n`);
        git(dir, `add other-card-${String(pass)}.txt`);
        git(dir, `commit -q -m 'main: trunk keeps moving ${String(pass)}'`);
        return "REVIEW_VERDICT: approve";
      });

      await expect(runAiMerge(store, dir, "FN-1", { manual: true }, {
        mergeAgent: realMergeAgent("fusion/fn-1"),
        reviewAgent,
      })).rejects.toBeInstanceOf(AiMergeIntegrationTipAdvanceExhaustedError);

      const rebuildRows = store.recordRunAuditEvent.mock.calls
        .map(([event]) => event as { mutationType?: string; metadata?: Record<string, unknown> })
        .filter((event) => event.mutationType === "merge:ai-tip-advance-rebuild")
        .map((event) => event.metadata!);
      expect(rebuildRows).toHaveLength(MAX_TIP_ADVANCE_REBUILDS);
      expect(rebuildRows.map((row) => row.rebuildCount)).toEqual([1, 2, 3, 4, 5]);
      expect(rebuildRows.slice(0, MAX_TIP_ADVANCE_REBUILDS - 1).every((row) => row.reason === "tip-advanced" && row.outcome === "episode-carried")).toBe(true);
      const last = rebuildRows[MAX_TIP_ADVANCE_REBUILDS - 1];
      expect(last.reason).toBe("ceiling-reached");
      expect(last.outcome).toBe("parked");
      // Every tip SHA pair is content-addressed into the row, so a reader can tell which two heads moved.
      expect(rebuildRows.every((row) => /^[0-9a-f]{40}$/.test(String(row.priorTipSha)) && /^[0-9a-f]{40}$/.test(String(row.liveTipSha)))).toBe(true);
      expect(logs.filter((line) => /Integration branch advanced/.test(line))).toHaveLength(MAX_TIP_ADVANCE_REBUILDS);
      // The ceiling is a stop, not a wipe: the durable episode keeps its counted history.
      expect(task.aiMergeReviewReconciliation?.tipAdvanceRebuilds).toBe(MAX_TIP_ADVANCE_REBUILDS);
    });

    /*
    FNXC:AIMergeTipAdvance 2026-11-21-17:20 (RUFU-1100):
    The livelock did not merely cost a rebuild: it refunded the corrective budget and forgot the finding
    ledger, so a card that had already spent a corrective pass got it back and a reviewer's recorded
    disposition vanished with the episode. This case advances the tip on a card that has a FINDING, a spent
    corrective pass, and one earned clean approval, then asserts the carry-forward preserved all three and
    still wrote no `mergeRetries`. A carry that quietly refunded the budget or dropped the ledger would keep
    every other test here green.
    */
    it("carries the finding ledger and the spent corrective budget across the advance", async () => {
      const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
      const { store, task } = makeStore(dir, {}, { merger: { mode: "ai", maxReviewPasses: 2 } });
      const patches = recordAtomicPatches(store, task);
      const blocker = "the settings route still reads the stale guard";
      let review = 0;
      const reviewAgent = vi.fn(async () => {
        review++;
        if (review === 1) return `${blocker}\nSEVERITY: blocking\nREVIEW_VERDICT: reject`;
        if (review === 2) {
          writeFileSync(join(dir, "other-card.txt"), "landed by someone else\n");
          git(dir, "add other-card.txt");
          git(dir, "commit -q -m 'main: another card lands'");
          return "PRIOR_FINDING_DISPOSITIONS:\nfinding-1-1: corrected\nREVIEW_VERDICT: approve";
        }
        return "REVIEW_VERDICT: approve";
      });

      const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
        mergeAgent: realMergeAgent("fusion/fn-1"),
        reviewAgent,
      });

      expect(result.merged).toBe(true);
      const carry = patches
        .map((patch) => patch.aiMergeReviewReconciliation as Record<string, unknown> | null | undefined)
        .filter((state): state is Record<string, unknown> => !!state && typeof state === "object")
        .find((state) => state.tipAdvanceRebuilds === 1);
      expect(carry).toBeTruthy();
      // The ledger survives with its disposition, the spent corrective pass stays spent, and the credit
      // earned before the advance is still credited.
      expect(carry!.findings).toHaveLength(1);
      expect((carry!.findings as Array<Record<string, unknown>>)[0].disposition).toBe("corrected");
      expect(carry!.correctivePasses).toBe(1);
      expect(carry!.consecutiveCleanApprovals).toBe(1);
      expect(patches.filter((patch) => "aiMergeReviewReconciliation" in patch && "mergeRetries" in patch)).toHaveLength(0);
    });

    /*
    FNXC:AIMergeTipAdvance 2026-11-21-19:05 (RUFU-1100):
    The mixed tip-plus-source case above cannot prove the SOURCE leg alone still invalidates: if the tip
    leg ever won the order, that case would carry and only this one would notice. A push to the author's
    own branch with `main` untouched is cause (a) on its own, and the durable shape must stay the pair
    the operator dismissal writes: the episode nulled AND `mergeRetries` cleared together, with no
    rebuild row of kind (b) anywhere.
    */
    it("wipes the episode together with the retry race when only the source head is replaced", async () => {
      const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
      const { store, task } = makeStore(dir);
      const patches = recordAtomicPatches(store, task);
      let changedSource = false;
      const reviewAgent = vi.fn(async () => {
        if (!changedSource) {
          changedSource = true;
          git(dir, "checkout -q fusion/fn-1");
          writeFileSync(join(dir, "late-source.txt"), "the author pushed again\n");
          git(dir, "add late-source.txt");
          git(dir, "commit -q -m 'feat: source identity replaced'");
          git(dir, "checkout -q main");
        }
        return "REVIEW_VERDICT: approve";
      });

      const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
        mergeAgent: realMergeAgent("fusion/fn-1"),
        reviewAgent,
      });

      expect(result.merged).toBe(true);
      expect(git(dir, "show main:late-source.txt")).toContain("the author pushed again");
      const wipe = patches.find((patch) => patch.aiMergeReviewReconciliation === null);
      expect(wipe).toBeTruthy();
      // Both keys travel together, exactly as `dismissAiMergeReviewFinding` writes them.
      expect(Object.keys(wipe!)).toContain("mergeRetries");
      expect(store.recordRunAuditEvent.mock.calls.filter(([event]) => (event as { mutationType?: string }).mutationType === "merge:ai-tip-advance-rebuild")).toHaveLength(0);
      expect(task.aiMergeReviewReconciliation?.tipAdvanceRebuilds ?? 0).toBe(0);
    });

    /*
    FNXC:AIMergeTipAdvance 2026-11-21-19:05 (RUFU-1100):
    The other half of the credit rule, and the half that makes the carry safe rather than a loophole.
    The sibling case above proves credit survives a faithful replay; this one proves a candidate whose
    patch is NOT the one the reviewer approved earns nothing. The occasion is the real one - the episode
    arrives already carried across a foreign landing, with one clean approval and an `approvedPatchId`
    that the rebuilt patch cannot match. Pre-rule the counter would have read 1, the next approval would
    have reached the landing gate of 2, and an unreviewed patch would have landed on one review call.
    */
    it("refuses to carry approval credit onto a rebuilt candidate whose patch differs from the approved one", async () => {
      const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
      const sourceSha = git(dir, "rev-parse fusion/fn-1");
      const tipBeforeLanding = git(dir, "rev-parse main");
      // Another card lands, so the episode this invocation loads names a tip it has already left.
      writeFileSync(join(dir, "other-card.txt"), "landed by someone else\n");
      git(dir, "add other-card.txt");
      git(dir, "commit -q -m 'main: another card lands'");
      const { store, task } = makeStore(dir, {
        aiMergeReviewReconciliation: {
          sourceSha,
          integrationTipSha: tipBeforeLanding,
          findings: [],
          consecutiveCleanApprovals: 1,
          correctivePasses: 0,
          tipAdvanceRebuilds: 0,
          // A patch identity no rebuilt candidate can answer to.
          approvedPatchId: "0".repeat(40),
        },
      });
      const patches = recordAtomicPatches(store, task);
      const reviewAgent = vi.fn(async () => "REVIEW_VERDICT: approve");

      const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
        mergeAgent: realMergeAgent("fusion/fn-1"),
        reviewAgent,
      });

      expect(result.merged).toBe(true);
      // The advance really was carried (the landing itself clears the episode, so the witness is the
      // patch the carry authored, not the final row).
      const carry = patches
        .map((patch) => patch.aiMergeReviewReconciliation as Record<string, unknown> | null | undefined)
        .filter((state): state is Record<string, unknown> => !!state && typeof state === "object")
        .find((state) => state.tipAdvanceRebuilds === 1);
      expect(carry).toBeTruthy();
      expect(carry!.consecutiveCleanApprovals).toBe(1);
      // The candidate rebuild authored the credit as ZERO even though the loaded episode held 1.
      const rebuilt = patches
        .map((patch) => patch.aiMergeReviewReconciliation as Record<string, unknown> | undefined)
        .filter((state) => !!state && typeof state === "object" && typeof state.candidateSha === "string")
        .find((state) => "consecutiveCleanApprovals" in state);
      expect(rebuilt).toBeTruthy();
      expect(rebuilt!.consecutiveCleanApprovals).toBe(0);
      expect(rebuilt!.approvedPatchId).toBeUndefined();
      // Two clean approvals were therefore needed; one would mean the unreviewed patch was credited.
      expect(reviewAgent).toHaveBeenCalledTimes(2);
    });
  });

  /*
  FNXC:AIMergeTipAdvance 2026-12-12-21:56 (RUFU-1403):
  Symptom Verification RUFU-1403 — the COST half of the tip-advance class. The carry (RUFU-1100) made
  the trunk stop DISCARDING the episode; it did not make the rebuild cheap: measured on RUFU-516, one
  episode spent 4 rebuilds × ~30-50 min, every one a full clean-room pipeline (dependency install,
  merge-agent pass, whole gate suite, whole post-squash audit), although the upstream delta touched
  none of the candidate's files in most of them. These two cases pin both sides of the discriminator
  at pipeline level: an empty overlap re-applies with git and skips the merge-agent pass (and the
  dependency install when no delta touched a manifest), a non-empty overlap pays the full price.
  */
  describe("Symptom Verification RUFU-1403 - the rebuild after a tip advance is cheap when the upstream missed the candidate's files", () => {
    it("re-applies the reviewed candidate with git and lands without a second merge-agent pass", async () => {
      const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
      const { store, logs } = makeStore(dir);
      const mergeAgent = realMergeAgent("fusion/fn-1");
      let advanced = false;
      const reviewAgent = vi.fn(async () => {
        if (!advanced) {
          advanced = true;
          // A foreign landing on a file the candidate does not touch: the overlap stays empty.
          writeFileSync(join(dir, "other-card.txt"), "landed by someone else\n");
          git(dir, "add other-card.txt");
          git(dir, "commit -q -m 'main: another card lands'");
        }
        return "REVIEW_VERDICT: approve";
      });

      const result = await runAiMerge(store, dir, "FN-1", { manual: true }, { mergeAgent, reviewAgent });

      expect(result.merged).toBe(true);
      // Both contributions survive, and the merge agent ran EXACTLY ONCE: the rebuild after the
      // advance was a git-level re-application, not a second LLM merge pass.
      expect(git(dir, "show main:feature.txt")).toContain("feature work");
      expect(git(dir, "show main:other-card.txt")).toContain("landed by someone else");
      expect(mergeAgent).toHaveBeenCalledOnce();
      // The review gate is untouched: the re-applied candidate is still reviewed (confirmation pass).
      expect(reviewAgent).toHaveBeenCalledTimes(2);
      // The rebuild family row is unchanged: one accepted rebuild, still counted.
      const rebuildRows = store.recordRunAuditEvent.mock.calls
        .map(([event]) => event as { mutationType?: string; metadata?: Record<string, unknown> })
        .filter((event) => event.mutationType === "merge:ai-tip-advance-rebuild");
      expect(rebuildRows).toHaveLength(1);
      // The cost decision is its own row, ids/counts/fixed enums only — the closed key set is asserted
      // so a path, a diff, or a file NAME can never ride along.
      const cheapRows = store.recordRunAuditEvent.mock.calls
        .map(([event]) => event as { mutationType?: string; metadata?: Record<string, unknown> })
        .filter((event) => event.mutationType === "merge:ai-cheap-rebuild");
      expect(cheapRows).toHaveLength(1);
      expect(cheapRows[0].metadata).toMatchObject({ outcome: "reapplied", reason: "overlap-empty", rebuildCount: 1, overlapFileCount: 0 });
      expect(Object.keys(cheapRows[0].metadata!).sort()).toEqual(["liveTipSha", "outcome", "overlapFileCount", "priorTipSha", "reason", "rebuildCount", "taskId"]);
      // The retained clean room is visible on the row that names it.
      const cleanRoomRows = store.recordRunAuditEvent.mock.calls
        .map(([event]) => event as { mutationType?: string; metadata?: Record<string, unknown> })
        .filter((event) => event.mutationType === "merge:ai-clean-room");
      expect(cleanRoomRows.some((row) => row.metadata?.reused === true)).toBe(true);
      // The dependency install was skipped by the lockfile gate, as a named decision.
      const depsRows = store.recordRunAuditEvent.mock.calls
        .map(([event]) => event as { mutationType?: string; metadata?: Record<string, unknown> })
        .filter((event) => event.mutationType === "merge:ai-deps-sync");
      expect(depsRows.some((row) => row.metadata?.skipped === true && row.metadata?.skipReason === "reused-cleanroom-lockfile-untouched")).toBe(true);
      // The card reads the skip without querying the audit store.
      expect(logs.filter((line) => /Cheap tip-advance rebuild/.test(line))).toHaveLength(1);
    });

    it("pays the full rebuild when the upstream delta touches the candidate's files", async () => {
      const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
      const { store } = makeStore(dir);
      const mergeAgent = realMergeAgent("fusion/fn-1");
      let advanced = false;
      const reviewAgent = vi.fn(async () => {
        if (!advanced) {
          advanced = true;
          // The foreign landing touches the SAME file the candidate modifies: overlap is non-empty.
          writeFileSync(join(dir, "feature.txt"), "feature work\nlanded by someone else too\n");
          git(dir, "add feature.txt");
          git(dir, "commit -q -m 'main: touches the candidate file'");
        }
        return "REVIEW_VERDICT: approve";
      });

      const result = await runAiMerge(store, dir, "FN-1", { manual: true }, { mergeAgent, reviewAgent });

      expect(result.merged).toBe(true);
      // The merge agent ran again: the cheap path refused, and the full pipeline is the contract.
      expect(mergeAgent).toHaveBeenCalledTimes(2);
      const cheapRows = store.recordRunAuditEvent.mock.calls
        .map(([event]) => event as { mutationType?: string; metadata?: Record<string, unknown> })
        .filter((event) => event.mutationType === "merge:ai-cheap-rebuild");
      expect(cheapRows).toHaveLength(1);
      expect(cheapRows[0].metadata).toMatchObject({ outcome: "full-rebuild", reason: "overlap-nonempty", overlapFileCount: 1 });
    });
  });

  it("passes explicit still-present findings to a corrective merger", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const blocker = "server pages still bypass the live authorization guard";
    const { store } = makeStore(dir, {}, { merger: { mode: "ai", maxReviewPasses: 2 } });
    const mergePrompts: string[] = [];
    let reviewCount = 0;

    await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: async (cwd, prompt) => {
        mergePrompts.push(prompt);
        await realMergeAgent("fusion/fn-1")(cwd, prompt);
      },
      reviewAgent: async () => {
        reviewCount++;
        if (reviewCount === 1) return blocker + "\nSEVERITY: blocking\nREVIEW_VERDICT: reject";
        if (reviewCount === 2) return "PRIOR_FINDING_DISPOSITIONS:\nfinding-1-1: still-present\nREVIEW_VERDICT: approve";
        if (reviewCount === 3) return "PRIOR_FINDING_DISPOSITIONS:\nfinding-1-1: corrected\nREVIEW_VERDICT: approve";
        return "REVIEW_VERDICT: approve";
      },
    });

    expect(mergePrompts).toHaveLength(3);
    expect(mergePrompts.slice(1).every((prompt) => prompt.includes("[finding-1-1] " + blocker))).toBe(true);
    expect(mergePrompts.slice(1).every((prompt) => !prompt.includes("reviewer reconciliation"))).toBe(true);
  });
  it("does not clear a re-confirmed blocker through a contradictory duplicate acknowledgement", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const blocker = "server pages still bypass the live authorization guard";
    const { store } = makeStore(dir, {}, { merger: { mode: "ai", maxReviewPasses: 1 } });
    let reviews = 0;
    await expect(runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: async () => ++reviews === 1
        ? `${blocker}\nREVIEW_VERDICT: reject`
        : "PRIOR_FINDING_DISPOSITIONS:\nfinding-1-1: still-present\nfinding-1-1: corrected\nREVIEW_VERDICT: approve",
    })).rejects.toMatchObject({ reasons: [blocker] } satisfies Partial<AiMergeBlockedError>);
  });

  it("converges after repeated unusable acknowledgements on the same candidate", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store, logs } = makeStore(dir);
    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: async () => "PRIOR_FINDING_DISPOSITIONS:\nunknown: still-present\nREVIEW_VERDICT: approve",
    });
    expect(result.merged).toBe(true);
    expect(logs.some((line) => /AI merge BLOCKED/.test(line))).toBe(false);
  });

  it("releases unreconfirmed blockers on approval and converges", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir, {}, { merger: { mode: "ai", maxReviewPasses: 2 } });
    let reviews = 0;
    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: async () => ++reviews === 1
        ? "actual squash fidelity defect\nREVIEW_VERDICT: reject"
        : "REVIEW_VERDICT: approve",
    });
    expect(result.merged).toBe(true);
    const persisted = await store.getTask("FN-1");
    expect(persisted?.aiMergeReviewReconciliation).toBeNull();
  });

  it("filters disposition protocol from a blocking rejection before corrective merge", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store, logs } = makeStore(dir, {}, { merger: { mode: "ai", maxReviewPasses: 2 } });
    const prompts: string[] = [];
    let reviews = 0;
    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: async (cwd, prompt) => { prompts.push(prompt); await realMergeAgent("fusion/fn-1")(cwd, prompt); },
      reviewAgent: async () => {
        reviews++;
        if (reviews === 1) return ["The squash adds an unaccounted 30 ms async teardown delay to", "`AddMarkerModal-info-service-runtime.spec.ts`.", "", "PRIOR_FINDING_DISPOSITIONS:", "finding-1-1: still-present", "REVIEW_VERDICT: reject"].join("\n");
        return "REVIEW_VERDICT: approve";
      },
    });
    expect(result.merged).toBe(true);
    expect(prompts[1]).toContain("The squash adds an unaccounted 30 ms async teardown delay to `AddMarkerModal-info-service-runtime.spec.ts`.");
    expect(prompts[1]).not.toMatch(/PRIOR_FINDING_DISPOSITIONS|finding-1-1: still-present/);
    expect(logs.some((line) => /AI merge BLOCKED/.test(line))).toBe(false);
  });

  it("merges a clean branch, advances main, and finalizes the task", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store, emitted } = makeStore(dir);
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(true);
    expect(result.commitSha).toBeTruthy();
    const mainAfter = git(dir, "rev-parse main");
    expect(mainAfter).not.toBe(mainBefore);
    // The squash landed the feature file.
    expect(existsSync(join(dir, "feature.txt"))).toBe(true);
    // The landed commit carries the board-association trailer AND its subject
    // starts with the task id, even though the (mock) merge agent committed
    // "squash: feature" without either — ensureCommitTaskMetadata adds both.
    const landedMsg = git(dir, "log -1 --pretty=%B main");
    expect(landedMsg).toContain("Fusion-Task-Id: FN-1");
    expect((landedMsg.match(/Co-authored-by:\s*Fusion <noreply@runfusion\.ai>/g) ?? []).length).toBe(1);
    expect(git(dir, "log -1 --pretty=%s main")).toMatch(/^FN-1: /);
    // Task finalizes through the guarded durable move before emitting its event.
    expect(store.moveTaskIf).toHaveBeenCalledWith(
      "FN-1",
      "done",
      expect.any(Function),
      expect.objectContaining({ moveSource: "engine", preserveProgress: true }),
    );
    expect(store.updateTaskAtomic).toHaveBeenCalled();
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));
    expect(emitted.some((e) => e.event === "task:merged")).toBe(true);
  });

  it.each([
    ["manual waiting-caller dispatch", { manual: true }],
    ["automatic dispatch", {}],
  ])("skips a second clean-room merge after interrupted finalization for %s", async (_label, retryOptions) => {
    const branch = "fusion/fn-1";
    const { dir } = initRepoWithBranch({ branch });
    const branchTip = git(dir, `rev-parse ${branch}`);
    const { store, task } = makeStore(dir);

    await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent(branch),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    const landedDetails = { ...task.mergeDetails };
    task.column = "in-review";
    task.status = null;
    git(dir, `branch ${branch} ${branchTip}`);
    const mainBeforeRetry = git(dir, "rev-parse main");
    store.recordRunAuditEvent.mockClear();
    const mergeAgent = vi.fn(async () => undefined);
    const reviewAgent = vi.fn(async () => "REVIEW_VERDICT: approve");

    const result = await runAiMerge(store, dir, "FN-1", retryOptions, { mergeAgent, reviewAgent });

    expect(result.merged).toBe(true);
    expect(mergeAgent).not.toHaveBeenCalled();
    expect(reviewAgent).not.toHaveBeenCalled();
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "merge:ai-clean-room" }),
    );
    expect(git(dir, "rev-parse main")).toBe(mainBeforeRetry);
    expect(task.column).toBe("done");
    expect(task.mergeDetails?.commitSha).toBe(landedDetails.commitSha);
    expect(task.mergeDetails?.mergedAt).toBe(landedDetails.mergedAt);
  });

  it("falls through to a full merge when the branch advances after recorded-landing proof", async () => {
    const branch = "fusion/fn-1";
    const { dir } = initRepoWithBranch({ branch });
    const branchTip = git(dir, `rev-parse ${branch}`);
    const { store, task, logs } = makeStore(dir);

    await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent(branch),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    task.column = "in-review";
    task.status = null;
    git(dir, `branch ${branch} ${branchTip}`);
    let branchAdvancedAfterProof = false;
    store.logEntry.mockImplementation(async (_id: string, message: string) => {
      logs.push(message);
      if (!branchAdvancedAfterProof && message.includes("has a recorded landing")) {
        branchAdvancedAfterProof = true;
        git(dir, `checkout -q ${branch}`);
        writeFileSync(join(dir, "post-landing.txt"), "new work after recorded landing\n");
        git(dir, "add post-landing.txt");
        git(dir, "commit -q -m 'feat: post-landing work'");
        git(dir, "checkout -q main");
      }
    });
    store.recordRunAuditEvent.mockClear();
    const mergeAgent = realMergeAgent(branch);
    const reviewAgent = vi.fn(async () => "REVIEW_VERDICT: approve");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, { mergeAgent, reviewAgent });

    expect(branchAdvancedAfterProof).toBe(true);
    expect(result.merged).toBe(true);
    expect(mergeAgent).toHaveBeenCalledOnce();
    expect(reviewAgent).toHaveBeenCalled();
    expect(readFileSync(join(dir, "post-landing.txt"), "utf-8")).toBe("new work after recorded landing\n");
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "merge:ai-clean-room" }),
    );
    expect(logs).toContainEqual(expect.stringContaining("advanced after its recorded landing was proven"));
  });

  it.each([
    "no mergeDetails",
    "missing commitSha",
    "mergeConfirmed false",
    "commit not reachable from target",
    "commit absent locally",
    "merge target mismatch",
    "live branch advanced beyond pinned tip",
    "missing pinned branch tip",
  ])("runs the full merge when already-landed proof is incomplete: %s", async (proofCase) => {
    const branch = "fusion/fn-1";
    const { dir } = initRepoWithBranch({ branch });
    const integrationBranch = proofCase === "merge target mismatch" ? "integration/v2" : "main";
    if (integrationBranch !== "main") git(dir, `branch ${integrationBranch} main`);
    const integrationTip = git(dir, `rev-parse ${integrationBranch}`);
    const branchTip = git(dir, `rev-parse ${branch}`);
    const mergeDetails: Record<string, unknown> | undefined = proofCase === "no mergeDetails"
      ? undefined
      : {
          mergeConfirmed: true,
          commitSha: integrationTip,
          mergeTargetBranch: integrationBranch,
          landedBranchTipSha: branchTip,
        };
    if (proofCase === "missing commitSha") delete mergeDetails!.commitSha;
    if (proofCase === "mergeConfirmed false") mergeDetails!.mergeConfirmed = false;
    if (proofCase === "commit not reachable from target") mergeDetails!.commitSha = branchTip;
    if (proofCase === "commit absent locally") mergeDetails!.commitSha = "f".repeat(40);
    if (proofCase === "merge target mismatch") mergeDetails!.mergeTargetBranch = "main";
    if (proofCase === "live branch advanced beyond pinned tip") mergeDetails!.landedBranchTipSha = integrationTip;
    if (proofCase === "missing pinned branch tip") delete mergeDetails!.landedBranchTipSha;
    const { store } = makeStore(dir, {
      ...(mergeDetails ? { mergeDetails } : {}),
      ...(integrationBranch !== "main" ? { baseBranch: integrationBranch } : {}),
    });
    const mergeAgent = realMergeAgent(branch);
    const reviewAgent = vi.fn(async () => "REVIEW_VERDICT: approve");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, { mergeAgent, reviewAgent });

    expect(result.merged).toBe(true);
    expect(mergeAgent).toHaveBeenCalled();
    expect(reviewAgent).toHaveBeenCalled();
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "merge:ai-clean-room" }),
    );
  });

  it("records a durable diagnostic and preserves the original post-landing finalization error", async () => {
    const branch = "fusion/fn-1";
    const { dir } = initRepoWithBranch({ branch });
    const { store, task, logs } = makeStore(dir);
    const finalizationError = new Error("simulated task move failure");
    store.moveTask.mockRejectedValue(finalizationError);

    await expect(runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent(branch),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    })).rejects.toBe(finalizationError);

    const landedSha = git(dir, "rev-parse main");
    expect(task.mergeDetails?.commitSha).toBe(landedSha);
    expect(logs).toContainEqual(expect.stringMatching(
      new RegExp(`landed ${landedSha.slice(0, 8)} on main, but post-landing finalization failed: simulated task move failure`),
    ));
    expect(logs).toContainEqual(expect.stringContaining("The landing is durable; a retry will finalize without re-merging."));
  });

  it.each([
    ["current repo-local root", "FN-1", (dir: string) => resolveAiMergeRootPath(dir, undefined)],
    ["legacy .fusion root", "FN-2", (dir: string) => resolveLegacyAiMergeRootPath(dir)],
    // This literal is deliberate: it is the historic layout the production resolver must retain.
    ["legacy .worktrees root", "FN-3", (dir: string) => join(dir, ".worktrees", ".ai-merge")],
    ["direct tmpdir root", "FN-4", (_dir: string) => tmpdir()],
  ])("recovers an approved pre-existing clean-room commit from the %s before pruning and re-merging", async (_label, taskId, resolveRoot) => {
    const branch = `fusion/${taskId.toLowerCase()}`;
    const { dir } = initRepoWithBranch({ branch });
    const mainBefore = git(dir, "rev-parse main");
    const aiMergeRoot = resolveRoot(dir);
    mkdirSync(aiMergeRoot, { recursive: true });
    if (aiMergeRoot === tmpdir()) {
      for (const entry of readdirSync(aiMergeRoot).filter((name) => name.startsWith(`fusion-ai-merge-${taskId.toLowerCase()}-`))) {
        rmSync(join(aiMergeRoot, entry), RM);
      }
    }
    const strandedRoot = mkdtempSync(join(aiMergeRoot, `fusion-ai-merge-${taskId.toLowerCase()}-`));
    tracked.add(strandedRoot);
    git(dir, `worktree add --detach ${strandedRoot} ${mainBefore}`);
    execSync(`git merge --squash ${branch}`, { cwd: strandedRoot, stdio: "pipe" });
    execSync("git add -A", { cwd: strandedRoot, stdio: "pipe" });
    execSync(`git commit -q -m "${taskId}: recovered clean-room" -m "Fusion-Task-Id: ${taskId}"`, { cwd: strandedRoot, stdio: "pipe" });
    const strandedSha = git(strandedRoot, "rev-parse HEAD");
    const { store, logs } = makeStore(dir, {
      id: taskId,
      branch,
      aiMergeReviewReconciliation: {
        sourceSha: git(dir, `rev-parse ${branch}`),
        integrationTipSha: mainBefore,
        candidateSha: strandedSha,
        candidateTreeSha: git(strandedRoot, "rev-parse HEAD^{tree}"),
        findings: [],
        consecutiveCleanApprovals: 2,
        correctivePasses: 0,
      },
      // Historical approval text is intentionally irrelevant to recovery.
      log: [{ action: "Task marked done by agent", timestamp: new Date(Date.now() - 20 * 60_000).toISOString() }],
    });
    const mergeAgent = vi.fn(async () => { throw new Error("should not re-merge"); });

    const result = await runAiMerge(store, dir, taskId, { manual: true }, {
      mergeAgent,
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(true);
    expect(result.commitSha).toBe(strandedSha);
    expect(git(dir, "rev-parse main")).toBe(strandedSha);
    expect(git(dir, "status --porcelain")).toBe("");
    expect(mergeAgent).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes("recovered approved pre-existing clean-room commit"))).toBe(true);
  });

  it("backfills custom AI-merge co-author trailer and respects commitAuthorEnabled false", async () => {
    const customRepo = initRepoWithBranch({ branch: "fusion/fn-1" });
    const custom = makeStore(customRepo.dir, {}, { commitAuthorName: "Fusion Bot", commitAuthorEmail: "bot@example.com" });

    await runAiMerge(custom.store, customRepo.dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    const customMsg = git(customRepo.dir, "log -1 --pretty=%B main");
    expect((customMsg.match(/Co-authored-by:\s*Fusion Bot <bot@example\.com>/g) ?? []).length).toBe(1);

    const disabledRepo = initRepoWithBranch({ branch: "fusion/fn-1" });
    const disabled = makeStore(disabledRepo.dir, {}, { commitAuthorEnabled: false });

    await runAiMerge(disabled.store, disabledRepo.dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    const disabledMsg = git(disabledRepo.dir, "log -1 --pretty=%B main");
    expect(disabledMsg).toContain("Fusion-Task-Id: FN-1");
    expect(disabledMsg).not.toContain("Co-authored-by:");
  });

  it("does not duplicate an identical AI-merge co-author trailer from the agent", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir);

    await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async (cwd: string) => {
        execSync("git merge --squash fusion/fn-1", { cwd, stdio: "pipe" });
        execSync("git add -A", { cwd, stdio: "pipe" });
        execSync('git commit -q -m "squash: feature" -m "Co-authored-by: Fusion <noreply@runfusion.ai>"', { cwd, stdio: "pipe" });
      }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    const msg = git(dir, "log -1 --pretty=%B main");
    expect((msg.match(/Co-authored-by:\s*Fusion <noreply@runfusion\.ai>/g) ?? []).length).toBe(1);
  });

  it("persists AI merge agent text/thinking/tool output to agent logs", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir, {}, { persistAgentToolOutput: true, persistAgentThinkingLog: true });

    createResolvedAgentSessionMock.mockImplementation(async (opts: any) => {
      const isReview = String(opts.systemPrompt ?? "").includes(REVIEW_VERDICT_MARKER);
      const session = {
        async prompt(prompt: string) {
          opts.onThinking?.("thinking-delta");
          opts.onToolStart?.("read", { path: "feature.txt" });
          opts.onToolEnd?.("read", false, "feature work");
          opts.onText?.(isReview ? "REVIEW_VERDICT: approve" : "merge-agent-output");
          if (!isReview) {
            try {
              execSync("git merge --squash fusion/fn-1", { cwd: opts.cwd, stdio: "pipe" });
            } catch {
              execSync("git checkout --theirs . || true", { cwd: opts.cwd, stdio: "pipe", shell: "/bin/bash" } as any);
              execSync("git add -A", { cwd: opts.cwd, stdio: "pipe" });
            }
            execSync("git add -A", { cwd: opts.cwd, stdio: "pipe" });
            execSync('git commit -q -m "squash: feature"', { cwd: opts.cwd, stdio: "pipe" });
          }
        },
        dispose: vi.fn(),
        getSessionStats: vi.fn(() => ({ tokens: { input: 1, output: 1 } })),
      };
      return { session };
    });

    await runAiMerge(store, dir, "FN-1", { manual: true });

    const mergerLogCalls = store.appendAgentLog.mock.calls.filter(
      ([id, _text, _type, _detail, agent]: [string, string, string, string | undefined, string | undefined]) =>
        id === "FN-1" && agent === "merger",
    );

    expect(mergerLogCalls.some(([, text, type]: [string, string, string]) => type === "tool" && text === "read")).toBe(true);
    expect(mergerLogCalls.some(([, text, type]: [string, string, string]) => type === "tool_result" && text === "read")).toBe(true);
    expect(mergerLogCalls.some(([, _text, type]: [string, string, string]) => type === "thinking")).toBe(true);
    expect(mergerLogCalls.some(([, _text, type]: [string, string, string]) => type === "text")).toBe(true);

    /*
    FNXC:CommandCenterActivity 2026-08-09-15:35:
    Exercise the live merger-ai factories, not just the shared helper, so each constructed merge and
    review session retains its own usage lifecycle boundary and tool callbacks after future refactors.
    */
    const usageEvents = store.emitUsageEvent.mock.calls.map(([event]: [{ kind: string; category?: string; agentId?: string | null; taskId?: string | null; toolName?: string }]) => event);
    // FNXC:AIMergeReviewReconciliation 2026-08-20-22:14: FN-090 directly confirms a clean candidate, so this run creates one merger and two reviewer sessions.
    expect(usageEvents.filter((event) => event.kind === "session_start" && event.category === "agent-session")).toHaveLength(3);
    expect(usageEvents.filter((event) => event.kind === "tool_call" && event.toolName === "read")).toHaveLength(3);
    expect(usageEvents.every((event) => event.agentId === null && event.taskId === "FN-1")).toBe(true);
    createResolvedAgentSessionMock.mockReset();
  });

  it("includes the lineage trailer when the task has a lineageId", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir, { lineageId: "lin-abc123" });

    await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    const msg = git(dir, "log -1 --pretty=%B main");
    expect(msg).toContain("Fusion-Task-Id: FN-1");
    expect(msg).toContain("lin-abc123"); // canonical lineage trailer
  });

  it("hard-fails (no advance) on a blocking veto past the budget", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir);
    const mainBefore = git(dir, "rev-parse main");

    await expect(runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: reject\nSEVERITY: blocking\n- dropped a hunk"),
    })).rejects.toBeInstanceOf(AiMergeBlockedError);

    // Integration branch must NOT have advanced.
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
  });

  it("lands an advisory veto past the budget (no human)", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir);
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: reject\nSEVERITY: advisory\n- naming nit"),
    });

    expect(result.merged).toBe(true);
    expect(git(dir, "rev-parse main")).not.toBe(mainBefore);
  });

  it("finalizes as a no-op when the branch has no net changes", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    // Make the branch identical to main (no net change) by merging it into main first.
    git(dir, "merge -q fusion/fn-1");
    const { store } = makeStore(dir);
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      // Empty merge: --squash reports up-to-date; leave HEAD unchanged.
      mergeAgent: vi.fn(async () => { /* nothing to do */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.noOp).toBe(true);
    expect(result.merged).toBe(false);
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
    expect(store.updateTaskAtomic).toHaveBeenCalled();
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));
  });

  /*
  FNXC:PostMergeEvidenceOrderingTest 2026-10-01-03:31:
  A direct merge request retains its transient merging status after required evidence blocks
  completion. The graph-owned requester is a separate production dispatch, so this regression
  must use a fresh lifecycle rather than treating that retained status as a retryable request.
  */
  it("defers no-op completion only to a graph requester that will traverse post-merge evidence", async () => {
    const selection = { workflowId: "builtin:coding", stepIds: ["post-merge-verification"] };
    const deps = {
      mergeAgent: vi.fn(async () => undefined),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    };

    const directRepository = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(directRepository.dir, "merge -q fusion/fn-1");
    const { store: directStore, task: directTask } = makeStore(directRepository.dir, {
      enabledWorkflowSteps: ["post-merge-verification"],
      workflowStepResults: [],
    });
    directStore.getTaskWorkflowSelection = vi.fn(() => selection);
    directStore.getTaskWorkflowSelectionAsync = vi.fn(async () => selection);

    await expect(runAiMerge(directStore, directRepository.dir, "FN-1", { manual: true }, deps))
      .rejects.toThrow("has not reported");
    expect(directTask.column).toBe("in-review");
    expect(directStore.moveTask).not.toHaveBeenCalledWith("FN-1", "done", expect.anything());
    expect(directStore.emit).not.toHaveBeenCalledWith("task:merged", expect.anything());

    const graphRepository = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(graphRepository.dir, "merge -q fusion/fn-1");
    const { store: graphStore, task: graphTask } = makeStore(graphRepository.dir, {
      enabledWorkflowSteps: ["post-merge-verification"],
      workflowStepResults: [],
    });
    graphStore.getTaskWorkflowSelection = vi.fn(() => selection);
    graphStore.getTaskWorkflowSelectionAsync = vi.fn(async () => selection);

    const result = await runAiMerge(graphStore, graphRepository.dir, "FN-1", {
      manual: true,
      graphOwnedPostMergeTraversal: true,
    }, deps);
    expect(result).toMatchObject({ noOp: true, mergeConfirmed: true });
    expect(graphTask.mergeDetails).toMatchObject({ mergeConfirmed: true, noOpMerge: true });
    expect(graphTask.column).toBe("in-review");
    expect(graphStore.moveTask).not.toHaveBeenCalledWith("FN-1", "done", expect.anything());
    expect(graphStore.emit).not.toHaveBeenCalledWith("task:merged", expect.anything());
  });

  /*
  FNXC:PostMergeEvidenceOrderingTest 2026-09-25-20:30:
  An ancestor/no-op proof and an approved graph gate must meet at the same durable task row.
  Keep this production-shaped sequence coupled so a future direct-finalization shortcut cannot
  pass isolated merger, graph, and finalizer tests while stranding the required evidence gate.
  */
  it("persists one graph-owned post-merge approval before exactly-once no-op finalization", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(dir, "merge -q fusion/fn-1");
    const { store, task } = makeStore(dir, {
      enabledWorkflowSteps: ["post-merge-verification"],
      workflowStepResults: [],
    });
    const selection = { workflowId: "builtin:coding", stepIds: ["post-merge-verification"] };
    store.getTaskWorkflowSelection = vi.fn(() => selection);
    store.getTaskWorkflowSelectionAsync = vi.fn(async () => selection);

    const merge = await runAiMerge(store, dir, "FN-1", {
      manual: true,
      graphOwnedPostMergeTraversal: true,
    }, {
      mergeAgent: vi.fn(async () => undefined),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(merge).toMatchObject({ noOp: true, mergeConfirmed: true });
    expect(task.column).toBe("in-review");
    expect(task.workflowStepResults).toEqual([]);
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-1", "done", expect.anything());

    const recordWorkflowStepResult = vi.fn(async (_taskId: string, result: Record<string, unknown>) => {
      const prior = task.workflowStepResults ?? [];
      task.workflowStepResults = [
        ...prior.filter((entry: { workflowStepId: string }) => entry.workflowStepId !== result.workflowStepId),
        result,
      ];
      return { scopeCurrent: true, persisted: true, disposition: "applied", persistedResult: result };
    });
    const runCustomNode = vi.fn(async () => ({
      outcome: "success" as const,
      value: "APPROVE",
      contextPatch: { notes: "The integrated no-op merge has the required post-merge evidence." },
    }));
    const graph = new WorkflowGraphTaskRunner({
      store: {
        ...store,
        getTaskWorkflowSelection: () => selection,
        getTaskWorkflowSelectionAsync: async () => selection,
        getWorkflowDefinition: async (id: string) => id === "builtin:coding" ? getBuiltinWorkflow("builtin:coding") : undefined,
      },
      seams: {
        planning: vi.fn(), execute: vi.fn(), review: vi.fn(), merge: vi.fn(), schedule: vi.fn(),
      },
      runCustomNode,
      recordWorkflowStepResult,
    });

    const graphResult = await graph.run(task, {
      experimentalFeatures: { workflowGraphExecutor: true, graphNativePostMerge: true },
    }, "post-merge-verification");
    expect(graphResult).toMatchObject({ disposition: "completed", outcome: "success" });
    expect(runCustomNode).toHaveBeenCalledTimes(1);
    expect(task.workflowStepResults).toEqual([
      expect.objectContaining({
        workflowStepId: "post-merge-verification",
        phase: "post-merge",
        status: "passed",
        verdict: "APPROVE",
      }),
    ]);

    const finalized = await finalizeProvenAutoMergeTask({
      store,
      taskId: "FN-1",
      result: merge,
      source: "workflow-graph-merge-finalize",
    });
    const converged = await finalizeProvenAutoMergeTask({
      store,
      taskId: "FN-1",
      result: merge,
      source: "workflow-graph-merge-finalize",
    });

    expect(finalized.outcome).toBe("done");
    expect(converged.outcome).toBe("already-done");
    expect(task.column).toBe("done");
    expect(store.moveTask).toHaveBeenCalledTimes(1);
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({
      workflowMoveSource: "auto-merge-finalization",
    }));
  });

  it("clears only a removed worktree pointer when an operator branch survives early no-op finalization", async () => {
    const { dir } = initRepoWithBranch({ branch: "operator/fn-213" });
    git(dir, "merge -q operator/fn-213");
    const worktree = mkdtempSync(join(tmpdir(), "fusion-fn-213-operator-worktree-"));
    rmSync(worktree, RM);
    tracked.add(worktree);
    git(dir, `worktree add -q ${JSON.stringify(worktree)} operator/fn-213`);
    const branchOverride = { by: "operator", at: "2026-08-28T06:41:00.000Z", branch: "operator/fn-213" };
    const { store, task } = makeStore(dir, {
      branch: "operator/fn-213",
      branchContext: { branchOverride },
      worktree,
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => undefined),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.noOp).toBe(true);
    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(false);
    const pointerClear = (store.updateTask as any).mock.calls.find((call: any[]) => call[1]?.worktree === null);
    expect(pointerClear?.[1]).toEqual({ worktree: null });
    expect(pointerClear?.[1]).not.toHaveProperty("branch");
    expect(task.worktree).toBeNull();
    expect(result.task.worktree).toBeNull();
    expect(task.branch).toBe("operator/fn-213");
    expect(result.task.branch).toBe("operator/fn-213");
    expect(task.branchContext?.branchOverride).toEqual(branchOverride);
  });

  it("removes ignored-only worktree content before done and deletes the Fusion branch after a landing", async () => {
    const branch = "fusion/fn-1";
    const { dir } = initRepoWithBranch({
      branch,
      gitignore: "node_modules/\ndist/\n.env\n",
    });
    const worktree = createTaskWorktreeWithIgnoredContent(dir, branch);
    const { store, task, logs } = makeStore(dir, { branch, worktree });
    const callOrder: string[] = [];
    const updateTask = store.updateTask.getMockImplementation();
    const moveTask = store.moveTask.getMockImplementation();
    store.updateTask.mockImplementation(async (id: string, patch: Record<string, unknown>) => {
      if (patch.worktree === null) callOrder.push("cleanup");
      return await updateTask(id, patch);
    });
    store.moveTask.mockImplementation(async (id: string, column: string, options?: unknown) => {
      callOrder.push("move");
      return await moveTask(id, column, options);
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent(branch),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(true);
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(worktree)).toBe(false);
    expect(branchExists(dir, branch)).toBe(false);
    const pointerPatches = store.updateTask.mock.calls
      .map(([, patch]: [string, Record<string, unknown>]) => patch)
      .filter((patch: Record<string, unknown>) => patch.worktree === null);
    expect(pointerPatches).toEqual([{ worktree: null }]);
    expect(store.recordRunAuditEvent.mock.calls.filter(([event]: [{ mutationType?: string }]) => event?.mutationType === "worktree:remove")).toHaveLength(1);
    expect(task.column).toBe("done");
    expect(callOrder.indexOf("cleanup")).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf("cleanup")).toBeLessThan(callOrder.indexOf("move"));
    expect(logs.some((line) => /post-landing finalization failed|preserving .*uncommitted or ignored content present/i.test(line))).toBe(false);
  });

  it("removes ignored-only worktree content on an intentional no-op finalize", async () => {
    const branch = "fusion/fn-1";
    const { dir } = initRepoWithBranch({
      branch,
      gitignore: "node_modules/\ndist/\n.env\n",
    });
    const worktree = createTaskWorktreeWithIgnoredContent(dir, branch);
    git(dir, `merge -q ${branch}`);
    const { store, task } = makeStore(dir, { branch, worktree });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => undefined),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.noOp).toBe(true);
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(worktree)).toBe(false);
    expect(branchExists(dir, branch)).toBe(false);
    expect(task.column).toBe("done");
  });

  it("cleans the recorded-landing short circuit before deleting its pinned branch", async () => {
    const branch = "fusion/fn-1";
    const { dir } = initRepoWithBranch({
      branch,
      gitignore: "node_modules/\ndist/\n.env\n",
    });
    const worktree = createTaskWorktreeWithIgnoredContent(dir, branch);
    git(dir, `merge -q ${branch}`);
    const branchTip = git(dir, `rev-parse ${branch}`);
    const landedSha = git(dir, "rev-parse main");
    const { store, task } = makeStore(dir, {
      branch,
      worktree,
      mergeDetails: {
        mergeConfirmed: true,
        commitSha: landedSha,
        landedBranchTipSha: branchTip,
        mergeTargetBranch: "main",
      },
    });
    const mergeAgent = vi.fn(async () => undefined);
    const reviewAgent = vi.fn(async () => "REVIEW_VERDICT: approve");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, { mergeAgent, reviewAgent });

    expect(result.merged).toBe(true);
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(worktree)).toBe(false);
    expect(branchExists(dir, branch)).toBe(false);
    expect(mergeAgent).not.toHaveBeenCalled();
    expect(reviewAgent).not.toHaveBeenCalled();
    expect(task.column).toBe("done");
  });

  it("preserves real unmerged content without preventing durable-landing finalization", async () => {
    const branch = "fusion/fn-1";
    const { dir } = initRepoWithBranch({ branch });
    const worktree = mkdtempSync(join(tmpdir(), "fusion-fn-251-deliverable-"));
    rmSync(worktree, RM);
    tracked.add(worktree);
    git(dir, `worktree add -q ${JSON.stringify(worktree)} ${branch}`);
    writeFileSync(join(worktree, "wip.txt"), "must survive\n");
    const { store, task, logs } = makeStore(dir, { branch, worktree });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent(branch),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(true);
    expect(result.worktreeRemoved).toBe(false);
    expect(task.column).toBe("done");
    expect(task.worktree).toBe(worktree);
    expect(existsSync(worktree)).toBe(true);
    expect(readFileSync(join(worktree, "wip.txt"), "utf-8")).toBe("must survive\n");
    expect(logs.some((line) => line.includes(`Post-landing worktree cleanup preserved ${worktree}: deliverable`))).toBe(true);
    expect(logs.some((line) => /post-landing finalization failed/i.test(line))).toBe(false);
  });

  it("short-circuits a zero-commits-ahead branch before the clean-room/merge-agent churn (empty-branch wedge)", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    // Move the task branch back onto main's tip → 0 commits ahead of the
    // integration branch (the empty-branch shape a coding agent that produced
    // no commits leaves behind).
    git(dir, "branch -f fusion/fn-1 main");
    const { store } = makeStore(dir);
    const mainBefore = git(dir, "rev-parse main");
    const mergeAgent = vi.fn(async () => { /* would build a squash if reached */ });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent,
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    // The zero-ahead short-circuit fires BEFORE the clean-room build + dep
    // install, so the merge agent is never invoked. In prod that dep install
    // throws and gets transient-retried to exhaustion, terminally parking the
    // card failed — skipping it is the wedge fix.
    expect(mergeAgent).not.toHaveBeenCalled();
    expect(result.noOp).toBe(true);
    expect(result.merged).toBe(false);
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));

    /*
    FNXC:EmptyLandEvidence 2026-10-15-12:21 (RUFU-293 acceptance 4c):
    `merge:ai-empty` is one event name over two causally different arms, and only the post-merge arm
    can hide an unapplied contribution. The closed `reason` enum is the only place the distinction
    survives into the audit store, so the arm that fires here must be pinned to `branch-truly-empty`.
    */
    const emptyArmRows = (store.recordRunAuditEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((entry) => entry.mutationType === "merge:ai-empty");
    expect(emptyArmRows).toHaveLength(1);
    expect(emptyArmRows[0]?.metadata).toMatchObject({ reason: "branch-truly-empty" });
  });

  it("demotes a no-commits task with skipped-out work instead of AI empty-merge finalizing done", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(dir, "merge -q fusion/fn-1");
    const { store, task } = makeStore(dir, {
      noCommitsExpected: true,
      steps: [
        { name: "Preflight", status: "done" },
        { name: "Dry-run", status: "skipped" },
        { name: "Execute", status: "skipped" },
        { name: "Verify", status: "skipped" },
        { name: "Testing", status: "skipped" },
        { name: "Documentation", status: "skipped" },
      ],
    });
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing to do */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(false);
    expect(result.noOp).toBe(false);
    // A skipped verification/QA step (here "Verify"/"Testing") blocks with a
    // precise reason naming the skipped step(s).
    expect(result.error).toContain("skipped verification step");
    expect(task).toMatchObject({ column: "in-review", status: "failed", error: expect.stringContaining("skipped verification step") });
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-1", "done");
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-1",
      expect.stringContaining("Finalize blocked (no-commits incomplete-work guard)"),
      expect.stringContaining("ai-empty-merge"),
    );
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
  });

  // FNXC:Lifecycle 2026-07-16-14:20:
  // FN-8141 was a COMMIT-expected task (noCommitsExpected falsy) whose branch was
  // empty because the SDK-bump work was reverted; 3 steps done, "Testing &
  // Verification" + "Documentation & Delivery" skipped. The FN-6461 guard skipped
  // it (not noCommitsExpected, done>skip), so the AI empty-merge lane laundered it
  // to done. The generalized guard must demote it to todo instead.
  it("demotes the FN-8141 reverted commit-expected task instead of AI empty-merge finalizing done", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(dir, "merge -q fusion/fn-1");
    const { store, task } = makeStore(dir, {
      // Intentionally NOT noCommitsExpected — this is a normal feature task.
      steps: [
        { name: "Update pi SDK", status: "done" },
        { name: "Wire runtime", status: "done" },
        { name: "Verify Kimi K3", status: "done" },
        { name: "Testing & Verification", status: "skipped" },
        { name: "Documentation & Delivery", status: "skipped" },
      ],
    });
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing to do */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(false);
    expect(result.noOp).toBe(false);
    expect(result.error).toContain("Testing & Verification");
    expect(task).toMatchObject({ column: "in-review", status: "failed", error: expect.stringContaining("Testing & Verification") });
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-1", "done");
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
  });

  it("still finalizes an all-done no-commits task on the AI empty-merge path", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(dir, "merge -q fusion/fn-1");
    const { store, task } = makeStore(dir, {
      noCommitsExpected: true,
      steps: [
        { name: "Preflight", status: "done" },
        { name: "Dry-run", status: "done" },
        { name: "Execute", status: "done" },
      ],
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing to do */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.noOp).toBe(true);
    expect(result.ok).toBe(true);
    expect(task.column).toBe("done");
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));
  });

  it("finalizes a verified intentional no-op instead of bouncing it back to todo", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(dir, "merge -q fusion/fn-1");
    const { store, task } = makeStore(dir, {
      noCommitsExpected: true,
      steps: [
        { name: "Preflight", status: "done" },
        { name: "Restore the invariant if needed", status: "skipped" },
        { name: "Apply the invariant everywhere", status: "skipped" },
        { name: "Add regressions if needed", status: "skipped" },
        { name: "Testing & Verification", status: "done" },
        { name: "Documentation & Delivery", status: "done" },
      ],
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing to do */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result).toMatchObject({ noOp: true, merged: false, ok: true });
    expect(task.column).toBe("done");
    expect(store.moveTask).toHaveBeenCalledWith(
      "FN-1",
      "done",
      expect.objectContaining({ moveSource: "engine", preserveProgress: true }),
    );
    expect(store.moveTask).not.toHaveBeenCalledWith(
      "FN-1",
      "todo",
      expect.anything(),
    );
  });

  /*
   * FN-8141 regression: the AI empty-merge lane laundered a task whose branch was empty ONLY because
   * the executor reverted its own work. A commit-expected empty branch must not finalize `done` without
   * POSITIVE already-landed proof. Invariant asserted across surfaces: reverted/lost work (no proof) →
   * blocked to todo; genuinely-integrated (ancestor) / prior-no-op-proof → still finalizes no-op done;
   * noCommitsExpected tasks keep their existing (separately-hardened) path.
   */
  /** A branch that committed work then reverted it: AHEAD of main (real commits) but net-zero, tip NOT an ancestor of main. */
  function revertBranchToNetZero(dir: string, branch: string): void {
    git(dir, `checkout -q ${branch}`);
    rmSync(join(dir, "feature.txt"));
    git(dir, "add -A");
    git(dir, "commit -q -m 'revert: undo the work (net-zero vs main)'");
    git(dir, "checkout -q main");
  }

  it("blocks a commit-expected empty branch with no landed proof (reverted work) to todo, not done", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    revertBranchToNetZero(dir, "fusion/fn-1");
    const { store, task } = makeStore(dir); // commit-expected (noCommitsExpected unset)
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      // Leave HEAD at the tip in the clean room → squash produces no net changes → empty outcome.
      mergeAgent: vi.fn(async () => { /* nothing lands */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(false);
    expect(result.noOp).toBe(false);
    expect(result.error).toContain("operator review required");
    expect(task).toMatchObject({ column: "in-review", status: "failed", error: expect.stringContaining("operator review required") });
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-1", "done");
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "task:empty-merge-finalize-blocked-no-landed-proof" }),
    );
    /*
     * RUFU-293 control: a branch that is genuinely ahead-but-net-zero is PROVEN empty, not
     * contradicted, so it must keep the FN-8141 sentence and event rather than the malfunction one.
     */
    expect(result.error).toContain("work may have been reverted or lost");
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "task:empty-land-contradiction-detected" }),
    );
    // The integration branch must NOT advance and NOT be marked done.
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
  });

  /*
   * RUFU-293 regression (RUFU-267): the merge agent committed nothing in the clean room while the
   * branch still carried its real unapplied contribution. The empty verdict is contradicted by git,
   * so the board must say "merge-lane malfunction, work is still on the branch" — never "reverted or
   * lost", which blamed the executor for a merge-lane failure and hid work that was recoverable.
   * Same containment as the FN-8141 lane: no finalize, integration branch untouched.
   */
  it("reports an honest merge-lane malfunction when an empty land verdict is contradicted by branch content", async () => {
    // Branch carries feature.txt and was never merged: real unapplied content, tip NOT an ancestor.
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store, task } = makeStore(dir); // commit-expected
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      // Merge agent applies nothing → empty outcome, even though the branch has real content.
      mergeAgent: vi.fn(async () => { /* nothing lands */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(false);
    expect(result.noOp).toBe(false);
    expect(result.error).toBe(
      "empty land verdict contradicted by branch content — merge-lane malfunction, work is still on the branch; operator review required",
    );
    // The lost-work accusation must not survive anywhere on the contradicted path.
    expect(result.error).not.toContain("had no net changes");
    expect(result.error).not.toContain("reverted or lost");
    expect(task).toMatchObject({ status: "failed", error: expect.stringContaining("merge-lane malfunction") });
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-1", "done", expect.anything());

    const auditCalls = (store.recordRunAuditEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const contradiction = auditCalls
      .map((call) => call[0] as Record<string, unknown>)
      .find((entry) => entry.mutationType === "task:empty-land-contradiction-detected");
    expect(contradiction).toBeDefined();
    expect(contradiction?.target).toBe("FN-1");
    // Ids/counts/enums only: branch and integration branch names stay out of run-audit.
    expect(contradiction?.metadata).toMatchObject({
      taskId: "FN-1",
      lane: "ai-empty-merge",
      evidence: "contradicted",
    });
    const metadata = contradiction?.metadata as Record<string, number>;
    expect(metadata.aheadCount).toBeGreaterThan(0);
    expect(metadata.filesChanged).toBeGreaterThan(0);
    expect(metadata.insertions).toBeGreaterThan(0);
    expect(contradiction?.metadata).not.toHaveProperty("branch");
    expect(contradiction?.metadata).not.toHaveProperty("integrationBranch");
    // The FN-8141 event belongs to the net-zero lane only.
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "task:empty-merge-finalize-blocked-no-landed-proof" }),
    );
    /*
    FNXC:EmptyLandEvidence 2026-10-15-12:21 (RUFU-293 acceptance 4c):
    The empty verdict this test contradicts was declared by the POST-merge arm — the branch was ahead
    and the merge agent still produced no squash — so its `merge:ai-empty` row must say so. Without
    the discriminator the audit store cannot tell this shape from a genuinely empty branch, which is
    what let RUFU-267's malfunction read as "nothing to land" for three weeks.
    */
    const emptyArm = auditCalls
      .map((call) => call[0] as Record<string, unknown>)
      .find((entry) => entry.mutationType === "merge:ai-empty");
    expect(emptyArm).toBeDefined();
    expect(emptyArm?.metadata).toMatchObject({ reason: "merge-agent-no-squash" });
    // The integration branch must NOT advance.
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
  });

  it("still finalizes an empty branch as no-op when a prior AI no-op finalization proof exists", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    revertBranchToNetZero(dir, "fusion/fn-1"); // no ancestor/classifier proof — only the log proof qualifies
    const { store, task } = makeStore(dir, {
      log: [
        { action: "AI merge: fusion/fn-1 had no net changes vs main — finalizing as no-op" },
        { action: "AI merge: finalized FN-1 (no-op), finalizing task row" },
      ],
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing lands */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.noOp).toBe(true);
    expect(result.merged).toBe(false);
    expect(task.column).toBe("done");
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "task:empty-merge-finalize-blocked-no-landed-proof" }),
    );
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));
  });

  it("still finalizes an empty branch as no-op when the branch tip is already an ancestor of main", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    // Fast-forward main to the branch tip: the work is genuinely integrated (branch ⊑ main).
    git(dir, "merge -q fusion/fn-1");
    const { store, task } = makeStore(dir); // commit-expected
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing lands */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.noOp).toBe(true);
    expect(result.merged).toBe(false);
    expect(task.column).toBe("done");
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "task:empty-merge-finalize-blocked-no-landed-proof" }),
    );
  });

  it("leaves a noCommitsExpected empty (net-zero, non-ancestor) branch on its existing done path — guard does not apply", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    revertBranchToNetZero(dir, "fusion/fn-1"); // would trip the commit-expected guard, but noCommitsExpected opts out
    const { store, task } = makeStore(dir, {
      noCommitsExpected: true,
      steps: [
        { name: "Preflight", status: "done" },
        { name: "Execute", status: "done" },
      ],
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing lands */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.noOp).toBe(true);
    expect(task.column).toBe("done");
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "task:empty-merge-finalize-blocked-no-landed-proof" }),
    );
  });

  /*
   * FN-8141 guard (3) — executor-signal veto — exercised IN ISOLATION.
   * The sibling guards (1) step-evidence and (2) already-landed-proof already
   * catch the exact FN-8141 shape (covered by the tests above). These two tests
   * prove guard (3) blocks independently on DIFFERENT evidence: a task that
   * PASSES guard (1) (all steps `done`, none skipped) and SKIPS guard (2)
   * (`noCommitsExpected`) — only the durable executor overseer signal reveals
   * the executor never finished green.
   */
  it("FN-8141: vetoes an empty no-op finalize when the last executor signal was failed-with-incomplete-work", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(dir, "merge -q fusion/fn-1"); // fold branch work into main → branch is now empty
    const { store, task } = makeStore(dir, {
      noCommitsExpected: true,
      steps: [
        { name: "Plan", status: "done" },
        { name: "Execute", status: "done" },
      ],
    });
    // Durable overseer timeline: newest executor observation is failed-incomplete.
    store.getRunAuditEventsAsync = vi.fn(async () => [
      {
        id: "ev-fail-2", taskId: "FN-1", target: "FN-1", timestamp: "2026-07-16T22:40:00.000Z",
        domain: "database", mutationType: "overseer:intervention", runId: "r2", agentId: "overseer",
        metadata: { stage: "executor", reason: EXECUTOR_FAILED_INCOMPLETE_REASON, action: "observe", outcome: "succeeded" },
      },
    ]);
    const auditDb: unknown[] = [];
    const priorRecord = store.recordRunAuditEvent;
    store.recordRunAuditEvent = vi.fn((e: any) => { auditDb.push(e); return priorRecord?.(e); });
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing to do */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    // Vetoed to todo — NOT laundered to done.
    expect(result.merged).toBe(false);
    expect(result.noOp).toBe(false);
    expect(task).toMatchObject({ column: "in-review", status: "failed" });
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-1", "done", expect.anything());
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-1",
      expect.stringContaining("Finalize blocked (overseer failed-executor veto)"),
      expect.stringContaining("ai-empty-merge"),
    );
    expect(auditDb.some((e: any) => e.mutationType === "overseer:no-op-finalize-vetoed-failed-executor")).toBe(true);
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
  });

  /*
   * FN-8141 follow-up 3 regression: a mid-execution `progressing` observation
   * newer than the failure park must NOT clear the veto (the overseer emits
   * `progressing` the instant a task re-enters execution, long before it
   * finishes). The empty no-op finalize is still blocked to todo.
   */
  it("FN-8141 follow-up 3: STILL vetoes when a later executor observation was only `progressing` (no completion)", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(dir, "merge -q fusion/fn-1");
    const { store, task } = makeStore(dir, { noCommitsExpected: true, steps: [{ name: "Execute", status: "done" }] });
    const mainBefore = git(dir, "rev-parse main");
    // Timeline newest-first: progressing sits AFTER the failure park but is not
    // "completed green" — it must not supersede the failure.
    store.getRunAuditEventsAsync = vi.fn(async () => [
      {
        id: "ev-progressing", taskId: "FN-1", target: "FN-1", timestamp: "2026-07-16T23:10:00.000Z",
        domain: "database", mutationType: "overseer:intervention", runId: "r3", agentId: "overseer",
        metadata: { stage: "executor", reason: "Task is actively executing in-progress work", action: "observe", outcome: "succeeded" },
      },
      {
        id: "ev-fail", taskId: "FN-1", target: "FN-1", timestamp: "2026-07-16T22:40:00.000Z",
        domain: "database", mutationType: "overseer:intervention", runId: "r2", agentId: "overseer",
        metadata: { stage: "executor", reason: EXECUTOR_FAILED_INCOMPLETE_REASON, action: "observe", outcome: "succeeded" },
      },
    ]);

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing to do */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    // Vetoed to todo — NOT laundered to done.
    expect(result.merged).toBe(false);
    expect(result.noOp).toBe(false);
    expect(task).toMatchObject({ column: "in-review", status: "failed" });
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-1", "done", expect.anything());
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-1",
      expect.stringContaining("Finalize blocked (overseer failed-executor veto)"),
      expect.stringContaining("ai-empty-merge"),
    );
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
  });

  /*
   * The escape hatch stays intact: a GENUINELY re-executed green task (a
   * clean-completion task-log marker NEWER than the failure park) is not vetoed
   * and finalizes to done.
   */
  it("FN-8141 follow-up 3: does NOT veto when a clean-completion task-log marker is newer than the failure park", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(dir, "merge -q fusion/fn-1");
    const { store, task } = makeStore(dir, {
      noCommitsExpected: true,
      steps: [{ name: "Execute", status: "done" }],
      log: [
        { action: "Executor stage parked failed with work incomplete", timestamp: "2026-07-16T22:40:00.000Z" },
        { action: "Task marked done by agent", timestamp: "2026-07-16T23:30:00.000Z" },
      ],
    });
    store.getRunAuditEventsAsync = vi.fn(async () => [
      {
        id: "ev-fail", taskId: "FN-1", target: "FN-1", timestamp: "2026-07-16T22:40:00.000Z",
        domain: "database", mutationType: "overseer:intervention", runId: "r2", agentId: "overseer",
        metadata: { stage: "executor", reason: EXECUTOR_FAILED_INCOMPLETE_REASON, action: "observe", outcome: "succeeded" },
      },
    ]);

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing to do */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.noOp).toBe(true);
    expect(task.column).toBe("done");
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));
  });

  it("fails loudly when an executed, never-merged task has no branch (possible lost work)", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    // branch points at a ref that doesn't exist; task was executed (baseCommitSha) and never merged.
    const { store } = makeStore(dir, { branch: "fusion/ghost", baseCommitSha: "0123456789abcdef" });

    await expect(runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(), reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    })).rejects.toThrow(/work appears lost/);
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  // FNXC:NoCommitsBranchMissing 2026-08-08-19:53:
  // RUFU-014 regression coverage for the no-commits escape hatch in the branch-missing
  // block of runAiMerge. A no-commits task (observational audit, non-code deliverable)
  // that was executed but whose git branch is missing must NOT throw "work appears lost":
  // all-done tasks finalize as a no-op to done; incomplete/skipped tasks demote to todo
  // with progress preserved. The commit-expected invariant above still throws (unchanged).
  it("finalizes a no-commits all-done task when the branch is missing", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    // branch points at a ref that doesn't exist; task was executed (baseCommitSha) and never merged.
    const { store, task } = makeStore(dir, {
      branch: "fusion/ghost",
      baseCommitSha: "0123456789abcdef",
      noCommitsExpected: true,
      steps: [
        { name: "Preflight", status: "done" },
        { name: "Report", status: "done" },
      ],
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(), reviewAgent: vi.fn(),
    });

    expect(result.noOp).toBe(true);
    expect(result.ok).toBe(true);
    expect(task.column).toBe("done");
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));
  });

  it("demotes a no-commits task with incomplete/skipped steps when the branch is missing", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    // A skipped verification/QA step blocks unconditionally (matching the empty-merge lane).
    const { store, task } = makeStore(dir, {
      branch: "fusion/ghost",
      baseCommitSha: "0123456789abcdef",
      noCommitsExpected: true,
      steps: [
        { name: "Preflight", status: "done" },
        { name: "Execute", status: "done" },
        { name: "Testing & Verification", status: "skipped" },
      ],
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(), reviewAgent: vi.fn(),
    });

    expect(result.merged).toBe(false);
    expect(result.noOp).toBe(false);
    expect(result.error).toContain("skipped verification step");
    expect(task.column).toBe("in-review");
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-1", "done");
  });

  it("recovers an executed missing-branch task with prior AI no-op finalization proof", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir, {
      branch: "fusion/ghost",
      baseCommitSha: "0123456789abcdef",
      log: [
        {
          timestamp: new Date().toISOString(),
          action: "AI merge: fusion/ghost had no net changes vs main — finalizing as no-op",
        },
        {
          timestamp: new Date().toISOString(),
          action: "AI merge: finalized FN-1 (no-op), finalizing task row",
        },
      ],
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(), reviewAgent: vi.fn(),
    });

    expect(result.noOp).toBe(true);
    expect(store.updateTaskAtomic).toHaveBeenCalled();
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));
  });

  it("finalizes as a no-op when an already-merged task's branch is gone (re-process)", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir, { branch: "fusion/ghost", baseCommitSha: "0123456789abcdef", mergeDetails: { mergeConfirmed: true } });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(), reviewAgent: vi.fn(),
    });
    expect(result.noOp).toBe(true);
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));
  });

  it("finalizes as a no-op when a never-executed task has no branch", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir, { branch: "fusion/ghost" }); // no baseCommitSha → never executed

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(), reviewAgent: vi.fn(),
    });
    expect(result.noOp).toBe(true);
    expect(store.moveTask).toHaveBeenCalledWith("FN-1", "done", expect.objectContaining({ moveSource: "engine", preserveProgress: true }));
  });

  it("materializes a remote-only target branch before merging", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const remoteTargetSha = git(dir, "rev-parse main");
    git(dir, `update-ref refs/remotes/origin/release/9.9 ${remoteTargetSha}`);
    const { store } = makeStore(dir, { baseBranch: "release/9.9" });
    let targetShaAtMerge = "";
    const mergeAgent = vi.fn(async (cwd: string) => {
      targetShaAtMerge = git(cwd, "rev-parse refs/heads/release/9.9");
      await realMergeAgent("fusion/fn-1")(cwd);
    });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent,
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(true);
    expect(git(dir, "rev-parse --verify refs/heads/release/9.9")).toMatch(/^[0-9a-f]+$/);
    expect(targetShaAtMerge).toBe(remoteTargetSha);
  });

  it("throws a clear error when the task's target branch has no local ref", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { store } = makeStore(dir, { baseBranch: "release/9.9" }); // never created locally

    await expect(runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    })).rejects.toThrow(/no local ref/);
  });

  it("only merges/advances the task's own target branch, leaving a default-branch checkout untouched", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    // Create a separate target branch the task should merge into.
    git(dir, "branch release");
    const releaseBefore = git(dir, "rev-parse release");
    const mainBefore = git(dir, "rev-parse main");
    // Stay checked out on main (NOT the task's target) → local sync must skip.
    const { store } = makeStore(dir, { baseBranch: "release" });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(true);
    // release advanced, main did not.
    expect(git(dir, "rev-parse release")).not.toBe(releaseBefore);
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
  });

  /*
  FNXC:DefaultBranchLandingProof 2026-11-18-14:58 (RUFU-702, operator decision 2026-11-17T23:2xZ):
  The declared-target proof kind has to be observable at the FINALIZE seam, not only inside the door. What the
  operator asked for is lane behaviour: a card pointed at its own declared target (`release`) finishes there —
  it reaches its complete lane — and nothing walks it back toward planning over a commit `main` legitimately
  never received. `default-branch-landing-proof-door.test.ts` pins the door's verdict; this pins what the card
  looks like afterwards. A wrongly-fired refusal would leave the card in review carrying the machine-matchable
  `LANDING_PROOF_UNPROVEN:` hold, so the row state below is the requirement, asserted as state and never as
  log prose.
  */
  it("finalizes a card that landed on its own declared target branch, with no hold and no backward move", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    git(dir, "branch release");
    const mainBefore = git(dir, "rev-parse main");
    const { store, task } = makeStore(dir, { baseBranch: "release" });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(true);
    // Delivery reached the card's own target and nowhere else; `main` holding nothing of it is legitimate.
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
    expect(task.mergeDetails?.mergeTargetBranch).toBe("release");
    expect(task.mergeDetails?.mergeTargetSource).toBe("task-base-branch");
    // The observable contract: terminal lane, no unproven-delivery hold, and no re-plan charge.
    expect(task.column).toBe("done");
    expect(String(task.error ?? "")).not.toContain(LANDING_PROOF_UNPROVEN_ERROR_PREFIX);
    expect(task.status).not.toBe("needs-replan");
  });

  /*
  FNXC:BranchGroupCompletion 2026-07-04-00:00:
  FN-7532 regression: runAiMerge is the SOLE merge path, so a shared-branch-group
  member landed through it must come out with mergeDetails.mergeTargetBranch/
  mergeTargetSource stamped to the group's own branch via "branch-group-integration" —
  exactly what isBranchGroupMemberLanded requires — not merged straight onto the
  project default branch mislabeled (or unlabeled).
  */
  it("routes a shared-branch-group member onto the group's branch and stamps mergeTargetSource: branch-group-integration", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const groupBranch = "fusion/groups/shared-x";
    const branchGroup = { id: "BG-1", branchName: groupBranch, sourceType: "planning", sourceId: "PS-1", status: "open", prState: "none" };
    const { store, task, group } = makeStore(
      dir,
      { branchContext: { assignmentMode: "shared", groupId: "BG-1" } },
      {},
      branchGroup,
    );
    const mainBefore = git(dir, "rev-parse main");

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: realMergeAgent("fusion/fn-1"),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(true);
    // Landed onto the GROUP's branch, not the project default.
    expect(git(dir, `rev-parse ${groupBranch}`)).not.toBe(git(dir, "rev-parse main"));
    expect(git(dir, "rev-parse main")).toBe(mainBefore);
    expect(task.mergeDetails).toEqual(
      expect.objectContaining({
        mergeConfirmed: true,
        mergeTargetBranch: groupBranch,
        mergeTargetSource: "branch-group-integration",
      }),
    );

    // The exact invariant the checklist/PR-body/dashboard/CLI serializers all
    // read from — prove the shared predicate now agrees the member landed.
    const { isBranchGroupMemberLanded } = await import("@fusion/core");
    expect(isBranchGroupMemberLanded(task, { branchName: groupBranch })).toBe(true);

    // Group-row landing bookkeeping (worktreePath/status) was updated best-effort.
    expect(store.recordBranchGroupMemberLanded).toHaveBeenCalledWith("BG-1", expect.objectContaining({ status: "open" }));
    expect(group?.status).toBe("open");
  });
});

describe("landSquash (advance + local-checkout sync)", () => {
  function auditStub() { return { git: vi.fn(async () => {}) } as any; }

  /** Build a squash commit that descends from the current main tip, leaving
   *  main checked out and clean AT the tip. Returns { tipSha, squashSha }. */
  function makeDescendantSquash(dir: string, mutate: () => void): { tipSha: string; squashSha: string } {
    const tipSha = git(dir, "rev-parse main");
    git(dir, "checkout -q -b squash-tmp");
    mutate();
    git(dir, "add -A");
    git(dir, "commit -q -m squash");
    const squashSha = git(dir, "rev-parse HEAD");
    git(dir, "checkout -q main"); // back on target, clean, at tipSha
    return { tipSha, squashSha };
  }

  it("fast-forwards a clean checkout on the target branch (advances ref + worktree)", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { tipSha, squashSha } = makeDescendantSquash(dir, () => writeFileSync(join(dir, "landed.txt"), "landed\n"));

    const res = await landSquash({ projectRootDir: dir, mergeRoot: dir, integrationBranch: "main", tipSha, squashSha, taskId: "FN-1", audit: auditStub() });
    expect(res).toEqual({ outcome: "advanced", localSync: "refreshed-worktree" });
    expect(git(dir, "rev-parse main")).toBe(squashSha);
    expect(existsSync(join(dir, "landed.txt"))).toBe(true);
    // The landing moved ref, HEAD, index and files as one unit, so the checkout cannot
    // report the just-landed work back as a staged revert (STAS-233 / STAS-238 class).
    expect(git(dir, "rev-parse HEAD")).toBe(squashSha);
    expect(git(dir, "write-tree")).toBe(git(dir, "rev-parse 'HEAD^{tree}'"));
    expect(git(dir, "status --porcelain")).toBe("");
  });

  it("advances the ref but does not touch a checkout on a different branch", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const tipSha = git(dir, "rev-parse main");
    git(dir, "checkout -q -b squash-tmp");
    writeFileSync(join(dir, "landed.txt"), "landed\n");
    git(dir, "add -A");
    git(dir, "commit -q -m squash");
    const squashSha = git(dir, "rev-parse HEAD");
    git(dir, "checkout -q -b somewhere-else main"); // NOT the target branch

    const res = await landSquash({ projectRootDir: dir, mergeRoot: dir, integrationBranch: "main", tipSha, squashSha, taskId: "FN-1", audit: auditStub() });
    expect(res.outcome).toBe("advanced");
    expect(res.localSync).toBe("no-checkout-advance");
    expect(git(dir, "rev-parse main")).toBe(squashSha); // ref advanced via update-ref
    // The user's checkout (somewhere-else) is untouched.
    expect(git(dir, "rev-parse --abbrev-ref HEAD")).toBe("somewhere-else");
  });

  it("refuses to land onto a dirty checked-out integration branch by default", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { tipSha, squashSha } = makeDescendantSquash(dir, () => writeFileSync(join(dir, "landed.txt"), "landed\n"));
    writeFileSync(join(dir, "mydraft.txt"), "local draft\n");

    const audit = auditStub();
    await expect(landSquash({ projectRootDir: dir, mergeRoot: dir, integrationBranch: "main", tipSha, squashSha, taskId: "FN-1", audit })).rejects.toThrow(/dirty integration checkout/i);
    expect(audit.git).toHaveBeenCalledWith(expect.objectContaining({
      type: "merge:ai-local-sync",
      metadata: expect.objectContaining({ outcome: "blocked-dirty-checkout", reason: "dirty-integration-checkout" }),
    }));
    expect(git(dir, "rev-parse main")).toBe(tipSha);
    expect(existsSync(join(dir, "landed.txt"))).toBe(false);
    expect(readFileSync(join(dir, "mydraft.txt"), "utf-8")).toContain("local draft");
  });

  it("stashes dirty edits, fast-forwards, and restores them when explicitly allowed", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { tipSha, squashSha } = makeDescendantSquash(dir, () => writeFileSync(join(dir, "landed.txt"), "landed\n"));
    writeFileSync(join(dir, "mydraft.txt"), "local draft\n"); // dirty, non-conflicting

    const res = await landSquash({ projectRootDir: dir, mergeRoot: dir, integrationBranch: "main", tipSha, squashSha, taskId: "FN-1", audit: auditStub(), allowDirtyLocalCheckoutSync: true });
    expect(res.localSync).toBe("stash-ff-restore");
    expect(existsSync(join(dir, "landed.txt"))).toBe(true);
    expect(readFileSync(join(dir, "mydraft.txt"), "utf-8")).toContain("local draft");
  });

  it("invokes the AI resolver when restoring the stash conflicts, then lands resolved when explicitly allowed", async () => {
    const { dir } = initRepoWithBranch({ branch: "fusion/fn-1" });
    const { tipSha, squashSha } = makeDescendantSquash(dir, () => writeFileSync(join(dir, "base.txt"), "base\nlanded-upstream\n"));
    writeFileSync(join(dir, "base.txt"), "base\nmy-local-edit\n"); // dirty edit on the same line → restore conflict

    const resolver = vi.fn(async (cwd: string) => {
      writeFileSync(join(cwd, "base.txt"), "base\nmy-local-edit\n");
      execSync("git add -A", { cwd, stdio: "pipe" });
    });

    const res = await landSquash({ projectRootDir: dir, mergeRoot: dir, integrationBranch: "main", tipSha, squashSha, taskId: "FN-1", audit: auditStub(), resolveConflicts: resolver, allowDirtyLocalCheckoutSync: true });
    expect(resolver).toHaveBeenCalled();
    expect(res.localSync).toBe("stash-ff-airesolved");
    expect(git(dir, "rev-parse main")).toBe(squashSha);
  });
});
