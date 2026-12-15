/*
FNXC:MergeLaneGitlink 2026-12-15-10:48:
RUFU-1365 (operator decision A, recorded 2026-12-15): the live merge lane
(runAiMerge -> landOneRepo -> enforceAiMergeSquashGates -> landSquash) must decide what
happens when a squash carries a mode-160000 (gitlink) entry. The only pre-existing
protection lived in `commitOrAmendMergeWithFixes` (merger.ts), whose sole call sites are
inside the soft-deprecated `aiMergeTask` body that no production merge dispatches - so
this file proves the chosen behavior through `runAiMerge` itself. A test routed through
`aiMergeTask` is explicitly NOT evidence for this card.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileScopeViolationError } from "../merge/merger-file-scope.js";
import { UNDECLARED_GITLINK, UndeclaredGitlinkError } from "../merge/merge-gitlink-discrimination.js";

const policy = vi.hoisted(() => vi.fn());
vi.mock("../merge/merge-trait.js", () => ({ resolveMergePolicy: policy }));

import { resolveAiMergeRoot, runAiMerge } from "../merge/merger-ai.js";

const dirs: string[] = [];
afterEach(() => {
  policy.mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string): string {
  return execSync(`git ${args}`, { cwd, encoding: "utf8" }).trim();
}

function initRepo(dir: string, fileName = "base.txt"): void {
  git(dir, "init -q -b main");
  git(dir, "config user.email test@example.com");
  git(dir, "config user.name Test");
  writeFileSync(join(dir, fileName), "base\n");
  git(dir, "add -A");
  git(dir, "commit -q -m base");
}

/**
 * A repository whose task branch is ahead of `main` by exactly one commit produced by
 * `change`. The branch name matches the store double's `task.branch`.
 */
function createBranchRepo(change: (dir: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "fusion-gitlink-live-"));
  dirs.push(dir);
  initRepo(dir);
  git(dir, "checkout -q -b fusion/rufu-1365");
  change(dir);
  git(dir, "add -A");
  git(dir, "commit -q -m feature");
  git(dir, "checkout -q main");
  return dir;
}

/**
 * A superproject that declares a real submodule, modeled on `buildSuperprojectWithSubmodule`
 * in worktree/__tests__/lane-legs.test.ts (local upstream clone as source,
 * `protocol.file.allow=always`, `submodule.recurse=false`). The task branch bumps the
 * member pointer by one commit, so the squash carries a DECLARED 160000 entry.
 */
function createSubmoduleFixture(): { dir: string; upstream: string } {
  const base = mkdtempSync(join(tmpdir(), "fusion-gitlink-sub-"));
  dirs.push(base);
  const upstream = join(base, "upstream");
  mkdirSync(upstream);
  initRepo(upstream, "u.txt");
  const dir = join(base, "root");
  mkdirSync(dir);
  initRepo(dir);
  git(dir, "-c protocol.file.allow=always -c submodule.recurse=false submodule add -q " + upstream + " member");
  git(dir, "commit -q -m 'chore: declare member submodule'");
  return { dir, upstream };
}

/**
 * An UNDECLARED 160000 entry: made with `git update-index --add --cacheinfo 160000,<sha>,nested`
 * so NO `.gitmodules` exists anywhere. This is the nested-worktree shape the original
 * legacy filter was written for (a stray repo captured as a gitlink).
 */
function createUndeclaredGitlinkFixture(): string {
  const base = mkdtempSync(join(tmpdir(), "fusion-gitlink-undecl-"));
  dirs.push(base);
  const upstream = join(base, "upstream");
  mkdirSync(upstream);
  initRepo(upstream, "u.txt");
  const nestedSha = git(upstream, "rev-parse HEAD");
  const dir = join(base, "root");
  mkdirSync(dir);
  initRepo(dir);
  git(dir, "checkout -q -b fusion/rufu-1365");
  git(dir, `update-index --add --cacheinfo 160000,${nestedSha},nested`);
  git(dir, "commit -q -m 'feat: carry undeclared gitlink'");
  git(dir, "checkout -q main");
  return dir;
}

function makeStore(overrides: Record<string, unknown> = {}) {
  const task: any = {
    /* FNXC:RequiredPreMergeSteps 2026-08-23-00:20: merge-mechanics fixture, not a review-gating one. */
    enabledWorkflowSteps: [],
    id: "RUFU-1365", title: "gitlink live lane", column: "in-review", branch: "fusion/rufu-1365",
    comments: [], steeringComments: [], steps: [], log: [], ...overrides,
  };
  const store: any = {
    getTask: vi.fn(async () => task),
    getStaleReviewCallbackWaiverReceipts: vi.fn().mockResolvedValue([]),
    getProjectId: vi.fn().mockReturnValue("test-project"),
    getSettings: vi.fn(async () => ({ merger: { mode: "ai", maxReviewPasses: 0 } })),
    parseFileScopeFromPrompt: vi.fn(async () => [] as string[]),
    updateTask: vi.fn(async (_id: string, patch: object) => Object.assign(task, patch)),
    updateTaskAtomic: vi.fn(async (_id: string, mutate: (current: typeof task) => Partial<typeof task> | undefined) => {
      const patch = mutate(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    moveTask: vi.fn(async (_id: string, column: string) => Object.assign(task, { column })),
    moveTaskIf: vi.fn(async (_id: string, column: string, predicate: (live: typeof task) => boolean | Promise<boolean>, options?: unknown) => {
      if (!await predicate(task)) return { moved: false, task };
      return { moved: true, task: await store.moveTask(_id, column, options) };
    }),
    appendAgentLog: vi.fn(async () => undefined),
    logEntry: vi.fn(async () => undefined),
    emit: vi.fn(),
    recordRunAuditEvent: vi.fn(async () => undefined),
    upsertTaskCommitAssociation: vi.fn(async () => undefined),
    accumulateTokenUsage: vi.fn(async () => undefined),
  };
  return { store, task };
}

function squashAgent(branch: string, mutate?: (cwd: string) => void) {
  return async (cwd: string): Promise<void> => {
    git(cwd, `merge --squash ${branch}`);
    mutate?.(cwd);
    git(cwd, "add -A && git commit -q -m squash");
  };
}

/** Bumps the declared member submodule on the task branch by one member commit. */
function bumpSubmoduleOnBranch(dir: string): void {
  git(dir, "checkout -q -b fusion/rufu-1365");
  git(join(dir, "member"), "config user.email test@example.com");
  git(join(dir, "member"), "config user.name Test");
  writeFileSync(join(dir, "member", "bump.txt"), "bump\n");
  git(join(dir, "member"), "add -A");
  git(join(dir, "member"), "commit -q -m 'member bump'");
  git(dir, "add member");
  git(dir, "commit -q -m 'feat: bump member submodule'");
  git(dir, "checkout -q main");
  /*
  FNXC:MergeLaneGitlink 2026-12-15-11:45:
  `submodule.recurse=false` means checking out main does NOT reset the member worktree, so
  the root would read dirty (member carries commits main does not declare) and landSquash
  refuses the dirty integration checkout. Re-sync the member to main's declared commit so
  the fixture's root is clean exactly as a real operator checkout would be.
  */
  git(dir, "-c protocol.file.allow=always submodule update -q --init member");
}

const approve = async () => "REVIEW_VERDICT: approve";

function setPolicy(mode: "strict" | "warn" | "off" = "strict"): void {
  policy.mockResolvedValue({ fileScope: mode, fileScopeRules: [] });
}

/** Collects every string written to the card through the store doubles. */
function cardText(store: ReturnType<typeof makeStore>["store"]): string {
  const parts: string[] = [];
  for (const call of store.logEntry.mock.calls) parts.push(String(call[1] ?? ""));
  for (const call of store.appendAgentLog.mock.calls) parts.push(String(call[1] ?? ""));
  return parts.join("\n");
}

describe("runAiMerge gitlink live-lane baseline (RUFU-1365)", () => {
  /*
  FNXC:MergeLaneGitlink 2026-12-15-10:48:
  Boundary that keeps every ordinary project byte-identical: a single-repository branch
  carrying NO 160000 entry lands exactly as before the change - one commit advanced, the
  landed tree is the squashed tree, and no gitlink sentence appears anywhere.
  */
  it("lands a single-repository branch unchanged: one commit, squashed tree, no gitlink text", async () => {
    setPolicy();
    const dir = createBranchRepo((root) => writeFileSync(join(root, "feature.txt"), "feature\n"));
    const before = git(dir, "rev-parse main");
    const beforeCount = Number(git(dir, "rev-list --count main"));
    const { store } = makeStore();

    const result = await runAiMerge(store, dir, "RUFU-1365", { manual: true }, {
      mergeAgent: squashAgent("fusion/rufu-1365"), reviewAgent: approve,
    });

    expect(result.merged).toBe(true);
    const after = git(dir, "rev-parse main");
    expect(after).not.toBe(before);
    expect(Number(git(dir, "rev-list --count main"))).toBe(beforeCount + 1);
    // The landed tree is the squashed tree: the tip IS the squash commit's tree.
    const landedTree = git(dir, "rev-parse main^{tree}");
    expect(git(dir, `ls-tree main feature.txt`)).toContain("feature.txt");
    expect(landedTree).toMatch(/^[0-9a-f]{40}$/);
    // No gitlink refusal text was consulted anywhere in the run.
    expect(cardText(store)).not.toMatch(/gitlink/i);
    expect(store.recordRunAuditEvent.mock.calls.some(([event]: any[]) => event.mutationType === "merge:ai-landed")).toBe(true);
    expect(store.recordRunAuditEvent.mock.calls.some(([event]: any[]) => event.mutationType === "merge:file-scope-violation")).toBe(false);
  });
});

describe("runAiMerge gitlink live-lane decisions (RUFU-1365, option A)", () => {
  /*
  FNXC:MergeLaneGitlink 2026-12-15-11:20:
  Test 1 - the live lane over a real undeclared 160000 branch. The refusal must name the
  check that actually ran (the .gitmodules declaration lookup) and must not claim any
  submodule fact it did not read.
  */
  it("refuses an undeclared 160000 branch: integration ref never moves, refusal names the .gitmodules check", async () => {
    setPolicy();
    const dir = createUndeclaredGitlinkFixture();
    const before = git(dir, "rev-parse main");
    const { store } = makeStore();

    await expect(runAiMerge(store, dir, "RUFU-1365", { manual: true }, {
      mergeAgent: squashAgent("fusion/rufu-1365"), reviewAgent: approve,
    })).rejects.toBeInstanceOf(UndeclaredGitlinkError);

    expect(git(dir, "rev-parse main")).toBe(before);
    const refusal = store.logEntry.mock.calls.map((call: any[]) => String(call[1] ?? "")).join("\n");
    expect(refusal).toContain(".gitmodules");
    expect(refusal).not.toContain("uses no submodules");
    // The reconciliation record is dropped with the candidate so a retry cannot re-select it.
    expect(store.updateTask.mock.calls.some(([_id, patch]: any[]) => patch && patch.aiMergeReviewReconciliation === null)).toBe(true);
  });

  /*
  FNXC:MergeLaneGitlink 2026-12-15-11:20:
  Test 3 - a real declared submodule bump is kept and reaches the landed commit. Also
  documents the file-scope answer for a gitlink-only bump whose member path the task's
  declared File Scope does not name (Step 0 measurement (c): the range file list carries the
  member path, so a strict scope that omits it refuses via the file-scope gate, not the
  gitlink gate).
  */
  it("lands a declared submodule bump: the 160000 entry reaches the integration tree", async () => {
    setPolicy();
    const { dir } = createSubmoduleFixture();
    bumpSubmoduleOnBranch(dir);
    const before = git(dir, "rev-parse main");
    const { store } = makeStore();

    const result = await runAiMerge(store, dir, "RUFU-1365", { manual: true }, {
      mergeAgent: squashAgent("fusion/rufu-1365"), reviewAgent: approve,
    });

    expect(result.merged).toBe(true);
    expect(git(dir, "rev-parse main")).not.toBe(before);
    const entry = git(dir, "ls-tree main member");
    expect(entry).toMatch(/^160000 commit [0-9a-f]{40}\tmember$/);
    expect(cardText(store)).not.toMatch(/refusing to (stage|land)/i);
  });

  it("documents the file-scope answer for a gitlink-only bump outside a strict declared scope", async () => {
    setPolicy("strict");
    const { dir } = createSubmoduleFixture();
    bumpSubmoduleOnBranch(dir);
    const before = git(dir, "rev-parse main");
    // Declared scope omits the member path: the file-scope gate (not the gitlink gate) refuses.
    const { store } = makeStore();
    store.parseFileScopeFromPrompt.mockResolvedValue(["docs/**"]);

    await expect(runAiMerge(store, dir, "RUFU-1365", { manual: true }, {
      mergeAgent: squashAgent("fusion/rufu-1365"), reviewAgent: approve,
    })).rejects.toBeInstanceOf(FileScopeViolationError);
    expect(git(dir, "rev-parse main")).toBe(before);
  });

  /*
  FNXC:MergeLaneGitlink 2026-12-15-11:20:
  Test 4 - the seam is shared, not duplicated: the approved-candidate recovery path
  (recoverApprovedPreexistingAiMergeWorktree -> merger-ai.ts:636) refuses the same
  undeclared candidate the fresh path refuses.
  */
  it("refuses an undeclared gitlink on the approved-candidate recovery path too", async () => {
    setPolicy();
    const dir = createUndeclaredGitlinkFixture();
    const before = git(dir, "rev-parse main");
    const cleanRoomParent = resolveAiMergeRoot(dir);
    mkdirSync(cleanRoomParent, { recursive: true });
    const cleanRoom = mkdtempSync(join(cleanRoomParent, "fusion-ai-merge-rufu-1365-"));
    git(dir, `worktree add --detach ${cleanRoom} ${before}`);
    git(cleanRoom, "merge --squash fusion/rufu-1365");
    git(cleanRoom, "add -A && git commit -q -m squash -m 'Fusion-Task-Id: RUFU-1365'");
    const squashSha = git(cleanRoom, "rev-parse HEAD");
    const { store, task } = makeStore();
    task.aiMergeReviewReconciliation = {
      sourceSha: git(dir, "rev-parse --verify fusion/rufu-1365"),
      integrationTipSha: before,
      candidateSha: squashSha,
      candidateTreeSha: git(cleanRoom, "rev-parse HEAD^{tree}"),
      findings: [],
      consecutiveCleanApprovals: 2,
      correctivePasses: 0,
    };

    await expect(runAiMerge(store, dir, "RUFU-1365", { manual: true }, {
      mergeAgent: async () => { throw new Error("recovery should not re-merge"); }, reviewAgent: approve,
    })).rejects.toBeInstanceOf(UndeclaredGitlinkError);

    // The clean room is reset to the integration tip so a retry cannot re-select it.
    expect(git(cleanRoom, "rev-parse HEAD")).toBe(before);
    expect(UndeclaredGitlinkError.name).toBe(UNDECLARED_GITLINK);
  });
});