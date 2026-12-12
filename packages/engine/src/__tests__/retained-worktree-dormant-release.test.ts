/*
FNXC:DormantRetainedRelease 2026-12-12-06:30 (RUFU-753):
Symptom verification for the retained-worktree capacity freeze, reproduced with the PRODUCTION
derivations on a real temporary git repository - never a replica.

Measured 2026-10-20 06:49Z on the live board: four consecutive scheduler ticks reported capacity
suspends (97/23, 80/21, 96/27, 90/27 cards) with live execution at zero and 0-1 moves per 30
minutes; one hour of audit held 185 task:workflow-run-suspended rows, every one reason=capacity on
the first node `parse`, across 27 distinct cards. The retained population was 28 present worktree
paths - 16 in-review, 8 todo, 3 parked, 1 in-progress - against the default ceiling of 4.

The fixture exercises the OPERATOR'S tree shape, not an empty temp worktree: each holder worktree
carries a generated ignored directory that is deliberately NOT in REGENERABLE_IGNORED_DIR_NAMES and
is shaped like this repository's real one (a dot-prefixed generated output directory holding
generated files, produced by a committed ignore rule, mirroring packages/core/.gate-bundle/), because
that is the state the operator's 16 in-review cards are in and the state the removal door classifies
ignored-only.

Measured conclusion this file pins (verification item 2, computed by the product, not guessed):
an unmerged review card can NEVER reach the proven-empty downgrade - clean-but-one-commit-ahead is
`occupied` by construction (the emptiness proof requires zero commits ahead), so the retained-path
clause of isWorktreeCapacityHolder keeps counting it in any non-terminal lane. The only release is
removing the redundant directory, which is what the release layer does.
*/
import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { exec, execSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import type { Task } from "@fusion/core";
import { persistedWorktreeHolderTaskIdsFromStore } from "../concurrency/concurrency.js";
import { computeConcurrencyGateDiagnostic, formatConcurrencyLimitReason } from "../scheduler.js";
import { CheckoutEmptinessProver, proveRetainedCheckoutDisposability } from "../worktree/checkout-emptiness.js";
import { releaseDormantRetainedWorktree } from "../worktree/retained-worktree-release.js";
import { probeWorktreeRemovalContent } from "../worktree/worktree-backend.js";
import { acquireTaskWorktree, acquireWorkspaceRepoWorktree } from "../worktree/worktree-acquisition.js";
import { ActiveSessionRegistry } from "../agents/active-session-registry.js";
import { createWorkspaceFixture } from "./_workspace-fixture.js";

const execAsync = promisify(exec);

const hasGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0;
const describeIfGit = hasGit ? describe : describe.skip;

async function run(command: string, cwd: string): Promise<string> {
  const { stdout } = await execAsync(command, { cwd, encoding: "utf-8" });
  return stdout.trim();
}

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const testIr = {
  version: "v2",
  id: "custom:test",
  nodes: [],
  edges: [],
  columns: [
    { id: "todo", name: "Backlog", traits: [{ trait: "intake" }] },
    { id: "in-progress", name: "Doing", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "in-review", name: "Review", traits: [{ trait: "review" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
} as any;

const store = {
  getTaskWorkflowSelection: () => ({ workflowId: "custom:test", stepIds: [] }),
  getWorkflowDefinition: async () => ({ ir: testIr }),
} as any;

function card(overrides: Record<string, unknown> = {}): Task {
  return {
    id: "RUFU-753",
    title: "t",
    description: "",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    log: [],
    ...overrides,
  } as unknown as Task;
}

/**
 * A repo-realistic holder worktree: its branch is ONE commit ahead of main, its tree is otherwise
 * clean, and it carries a generated ignored directory shaped like packages/core/.gate-bundle/ -
 * a committed ignore rule producing a dot-prefixed generated output directory.
 */
async function setupHolderRepo(attributionFor?: (name: string) => string): Promise<{
  repoDir: string;
  todoWorktree: string;
  reviewWorktree: string;
  todoBranch: string;
  reviewBranch: string;
}> {
  const repoDir = await mkdtemp(path.join(tmpdir(), "rufu-753-freeze-"));
  tempDirs.push(repoDir);
  await run("git init -b main", repoDir);
  await run("git config user.email test@example.com", repoDir);
  await run("git config user.name 'Test User'", repoDir);
  await writeFile(path.join(repoDir, "note.txt"), "base\n", "utf-8");
  await run("git add note.txt && git commit -m 'chore: base'", repoDir);

  const makeHolder = async (name: string): Promise<{ worktree: string; branch: string }> => {
    const branch = `fusion/rufu-753-${name}`;
    const worktree = path.join(repoDir, "wt", name);
    await run(`git worktree add ${JSON.stringify(worktree)} -b ${branch} main`, repoDir);
    // The committed ignore rule mirrors the repo's real .gitignore rule for packages/core/.gate-bundle/.
    await writeFile(path.join(worktree, ".gitignore"), ".gate-bundle/\n", "utf-8");
    /*
    FNXC:BranchAttribution 2026-12-12-09:20 (RUFU-753):
    The trailer names the card whose commits the branch carries. The re-acquisition tests pass an
    attributionFor whose ID is token-valid ([A-Z][A-Z0-9]*-\d+ per TASK_ID_TOKEN_SOURCE): a suffixed
    pseudo-id like RUFU-753-REVIEW is NOT a task-id token, so extractAttributedTaskId reads the
    commit as unattributed and the collision guard refuses the bare branch as foreign-unmerged.
    */
    const attribution = attributionFor ? attributionFor(name) : `RUFU-753-${name.toUpperCase()}`;
    await run(`git add .gitignore && git commit -m 'chore: ignore gate bundle' -m 'Fusion-Task-Id: ${attribution}'`, worktree);
    // The generated ignored directory: dot-prefixed, generated files, NOT in the regenerable allowlist.
    await mkdir(path.join(worktree, ".gate-bundle"), { recursive: true });
    await writeFile(path.join(worktree, ".gate-bundle", "bundle.js"), "// generated by the gate bundle build\n", "utf-8");
    return { worktree, branch };
  };

  const todo = await makeHolder("todo");
  const review = await makeHolder("review");
  return { repoDir, todoWorktree: todo.worktree, reviewWorktree: review.worktree, todoBranch: todo.branch, reviewBranch: review.branch };
}

describeIfGit("RUFU-753 symptom verification — retained-population freeze (real git)", () => {
  it("reproduces the freeze: retained clean-and-ahead worktrees saturate the gate and admission refuses", async () => {
    const { repoDir, todoWorktree, reviewWorktree, todoBranch, reviewBranch } = await setupHolderRepo();
    const prover = new CheckoutEmptinessProver({ rootDir: repoDir, integrationBranch: "main" });

    const todoCard = card({ id: "RUFU-753-TODO", column: "todo", worktree: todoWorktree, branch: todoBranch });
    const reviewCard = card({ id: "RUFU-753-REVIEW", column: "in-review", worktree: reviewWorktree, branch: reviewBranch });

    // The emptiness proof answers `occupied` for both: clean, but one commit ahead of main. This is
    // the measured conclusion - an unmerged review card can NEVER reach the proven-empty downgrade.
    const todoProof = await prover.proveTask({ id: "RUFU-753-TODO", worktree: todoWorktree, branch: todoBranch });
    const reviewProof = await prover.proveTask({ id: "RUFU-753-REVIEW", worktree: reviewWorktree, branch: reviewBranch });
    expect(todoProof.get("")).toBe("occupied");
    expect(reviewProof.get("")).toBe("occupied");

    // The production capacity derivation counts both cards as holders.
    const holderIds = await persistedWorktreeHolderTaskIdsFromStore(
      store,
      [todoCard, reviewCard],
      { rootDir: repoDir, settings: { integrationBranch: "main" }, prover },
    );
    expect(holderIds.sort()).toEqual(["RUFU-753-REVIEW", "RUFU-753-TODO"]);

    // The production gate derivation, ceiling 2 (the default is 4; the arithmetic is the same):
    // usage AT the limit, the worktree gate binding, admission refused. The reported freeze, rebuilt.
    const diagnostic = computeConcurrencyGateDiagnostic({
      agentSlots: 0,
      maxConcurrent: 10,
      activeWorktrees: holderIds.length,
      maxWorktrees: 2,
      worktreeHolderTaskIds: holderIds,
      inProgressTaskIds: [],
    });
    expect(diagnostic.maxWorktreesGate).toBeDefined();
    expect(diagnostic.maxWorktreesGate!.used).toBeGreaterThanOrEqual(diagnostic.maxWorktreesGate!.limit);
    expect(diagnostic.bindingGates).toContain("maxWorktrees");
    const reason = formatConcurrencyLimitReason(diagnostic);
    expect(reason).toContain("maxWorktrees");
    expect(reason).toContain("RUFU-753-TODO");
    expect(reason).toContain("RUFU-753-REVIEW");
  }, 60_000);

  it("the fixture's ignored directory classifies ignored-only (NOT regenerable-ignored) at the door", async () => {
    const { repoDir, todoWorktree, todoBranch } = await setupHolderRepo();

    // The door's own probe (porcelain with the ignored flag ON) sees the generated directory.
    const probe = await probeWorktreeRemovalContent(todoWorktree);
    expect(probe.status).toBe("classified");
    expect(probe.classification).toBe("ignored-only");
    expect(probe.classification).not.toBe("regenerable-ignored");
    // The load-bearing measurement: both counts are computed over NON-ignored entries only, so an
    // ignored-only tree reads zero/zero - which is exactly what excludes a deliverable tree.
    expect(probe.modifiedCount).toBe(0);
    expect(probe.untrackedCount).toBe(0);

    // The door's classification is the BINDING one: a plain porcelain read without the ignored flag
    // reports nothing, and would call this tree clean. That is why the proof must use the door's
    // classifier and never a private porcelain read.
    const plain = await run("git status --porcelain", todoWorktree);
    expect(plain).toBe("");

    // The branch is reachable from the main repository (the durability half's premise).
    const resolved = await run(`git rev-parse --verify ${JSON.stringify(todoBranch)}`, repoDir);
    expect(resolved).toMatch(/^[0-9a-f]{7,40}$/);
  }, 60_000);

  it("releasing the redundant directory frees the slot without losing the branch: the waiting card is admitted and re-acquires", async () => {
    const { repoDir, todoWorktree, reviewWorktree, todoBranch, reviewBranch } = await setupHolderRepo();
    const prover = new CheckoutEmptinessProver({ rootDir: repoDir, integrationBranch: "main" });

    const todoCard = card({ id: "RUFU-753-TODO", column: "todo", worktree: todoWorktree, branch: todoBranch });
    // One hour old: outside the release primitive's 30-minute grace window (a just-touched card
    // may still be about to use its checkout, so the primitive refuses it there).
    const stale = new Date(Date.now() - 60 * 60_000).toISOString();
    const reviewCard = card({ id: "RUFU-753-REVIEW", column: "in-review", worktree: reviewWorktree, branch: reviewBranch, updatedAt: stale });
    const tasksById = new Map<string, Task>([["RUFU-753-TODO", todoCard], ["RUFU-753-REVIEW", reviewCard]]);

    // Before: both cards hold slots; with a ceiling of 1 the gate binds and nothing can be admitted.
    const before = await persistedWorktreeHolderTaskIdsFromStore(
      store,
      [todoCard, reviewCard],
      { rootDir: repoDir, settings: { integrationBranch: "main" }, prover },
    );
    expect(before).toHaveLength(2);

    // Prove disposability through the sanctioned entry point, then release the review card's directory.
    const disposability = await proveRetainedCheckoutDisposability(repoDir, [reviewCard]);
    const releaseStore = {
      getTask: async (id: string) => tasksById.get(id) ?? null,
      getSettings: async () => ({ worktreeLimitEnabled: true }),
      updateTask: async (id: string, patch: Record<string, unknown>) => {
        const live = tasksById.get(id)!;
        Object.assign(live, patch);
        return live;
      },
      mergeWorkspaceWorktreeEntry: async () => null,
      logEntry: async () => undefined,
      logEntryOnce: async () => true,
    } as any;
    const result = await releaseDormantRetainedWorktree(
      { store: releaseStore, rootDir: repoDir },
      "RUFU-753-REVIEW",
      disposability.get("RUFU-753-REVIEW")!,
    );
    expect(result.outcome).toBe("released");
    expect(result.releasedEntries).toBe(1);
    expect(result.ignoredOnlyDiscarded).toBe(true);

    // The directory is gone, the path field is cleared, and the BRANCH SURVIVES with its commits.
    expect(existsSync(reviewWorktree)).toBe(false);
    expect(tasksById.get("RUFU-753-REVIEW")!.worktree).toBeNull();
    expect(tasksById.get("RUFU-753-REVIEW")!.branch).toBe(reviewBranch);
    const branchSha = await run(`git rev-parse --verify ${JSON.stringify(reviewBranch)}`, repoDir);
    expect(branchSha).toMatch(/^[0-9a-f]{7,40}$/);

    // After: the released card no longer holds a slot, so the ceiling of 1 is no longer saturated.
    const after = await persistedWorktreeHolderTaskIdsFromStore(
      store,
      [todoCard, tasksById.get("RUFU-753-REVIEW")!],
      { rootDir: repoDir, settings: { integrationBranch: "main" }, prover: new CheckoutEmptinessProver({ rootDir: repoDir, integrationBranch: "main" }) },
    );
    expect(after).toEqual(["RUFU-753-TODO"]);
    const diagnostic = computeConcurrencyGateDiagnostic({
      agentSlots: 1,
      maxConcurrent: 10,
      activeWorktrees: after.length,
      // Ceiling 2: BEFORE the release the two holders saturated it (2 >= 2, the reported freeze);
      // AFTER, one holder sits below it and the worktree gate no longer binds.
      maxWorktrees: 2,
      worktreeHolderTaskIds: after,
      inProgressTaskIds: [],
    });
    expect(diagnostic.bindingGates).not.toContain("maxWorktrees");
    // The operator-visible reason no longer names the worktree gate as the binding one: its gate
    // list reads empty (before the release it read `gate=maxWorktrees`).
    const reason = formatConcurrencyLimitReason(diagnostic);
    expect(reason.match(/gate=([^;]*)/)?.[1].trim()).toBe("");

    // Re-acquisition through the real acquisition path: the surviving branch accepts a fresh worktree.
    const reacquired = path.join(repoDir, "wt", "review-reacquired");
    await run(`git worktree add ${JSON.stringify(reacquired)} ${reviewBranch}`, repoDir);
    expect(existsSync(path.join(reacquired, ".gate-bundle", "bundle.js"))).toBe(false); // ignored output is regenerable
    expect(existsSync(path.join(reacquired, ".gitignore"))).toBe(true); // authored content survived
  }, 60_000);

  /*
  FNXC:DormantRetainedRelease 2026-12-12-08:50 (RUFU-753, Step 5 reachability contract):
  "prove reachability, not just deletion": the re-acquisition runs through the PRODUCTION acquisition
  entry points (acquireTaskWorktree / acquireWorkspaceRepoWorktree), never a raw `git worktree add`
  stand-in, for both the singular and the workspace shape. A released card must come back as a usable
  checkout carrying the surviving branch's commits; the ignored directory does not come back with it.
  */
  it("a released singular card re-acquires through acquireTaskWorktree with its commit present", async () => {
    // The requesting card's ID must be a real task-id token for the collision guard's attribution
    // to read the branch's commits as its own (see setupHolderRepo's FNXC note).
    const { repoDir, reviewWorktree, reviewBranch } = await setupHolderRepo(() => "RUFU-753");
    const stale = new Date(Date.now() - 60 * 60_000).toISOString();
    const live = card({ id: "RUFU-753", column: "in-review", worktree: reviewWorktree, branch: reviewBranch, updatedAt: stale });
    const tasksById = new Map<string, Task>([["RUFU-753", live]]);
    const disposability = await proveRetainedCheckoutDisposability(repoDir, [live]);
    const releaseStore = {
      getTask: async (id: string) => tasksById.get(id) ?? null,
      getSettings: async () => ({ worktreeLimitEnabled: true }),
      updateTask: async (id: string, patch: Record<string, unknown>) => {
        const row = tasksById.get(id)!;
        Object.assign(row, patch);
        return row;
      },
      mergeWorkspaceWorktreeEntry: async () => null,
      logEntry: async () => undefined,
      logEntryOnce: async () => true,
    } as any;
    const released = await releaseDormantRetainedWorktree(
      { store: releaseStore, rootDir: repoDir },
      "RUFU-753",
      disposability.get("RUFU-753")!,
    );
    expect(released.outcome, JSON.stringify(released)).toBe("released");
    expect(existsSync(reviewWorktree)).toBe(false);

    // The REAL acquisition path re-creates a usable checkout on the surviving branch.
    const acquire = makeAcquisitionStore(tasksById);
    const acquired = await acquireTaskWorktree({
      task: tasksById.get("RUFU-753")!,
      rootDir: repoDir,
      store: acquire.store as any,
      settings: {},
      runInitCommand: false,
    });
    expect(acquired.worktreePath).toBeTruthy();
    expect(existsSync(path.join(acquired.worktreePath, ".gitignore"))).toBe(true); // authored commit survived
    const log = await run("git log --oneline", acquired.worktreePath);
    expect(log).toContain("chore: ignore gate bundle"); // the branch's commits are present
    expect(existsSync(path.join(acquired.worktreePath, ".gate-bundle", "bundle.js"))).toBe(false); // ignored output was discarded with the old directory
  }, 60_000);

  it("a released workspace entry re-acquires through acquireWorkspaceRepoWorktree with its commit present", async () => {
    const fixture = await createWorkspaceFixture(["repo-a"]);
    try {
      const wsRoot = fixture.rootDir;
      const repoA = fixture.repoPath("repo-a");
      /*
      FNXC:BranchAttribution 2026-12-12-10:05 (RUFU-753):
      The workspace entry carries the card's canonical working branch, which is the shape the
      production acquisition resolves for a workspace card without an operator branch
      (resolveTaskWorkingBranchWithOrigin falls back to fusion/<id>). A re-acquisition cuts on the
      task's working branch, so the surviving ref must BE that branch for the authored commit to
      be reachable after a release - a sibling-suffixed name would be preserved but never reused.
      */
      const branch = "fusion/rufu-753";
      const holderDir = path.join(wsRoot, ".fusion", "worktrees", "holder", "repo-a");
      execSync(`git worktree add -b ${branch} ${JSON.stringify(holderDir)} main`, {
        cwd: repoA, stdio: "pipe", encoding: "utf-8",
      });
      execSync("git config user.email t@t && git config user.name T", { cwd: holderDir, stdio: "pipe" });
      execSync("echo authored > ws.txt && git add -A && git commit -m 'feat: workspace authored work' -m 'Fusion-Task-Id: RUFU-753'", {
        cwd: holderDir, stdio: "pipe", encoding: "utf-8",
      });

      const stale = new Date(Date.now() - 60 * 60_000).toISOString();
      const wsTask = {
        id: "RUFU-753",
        title: "ws",
        description: "ws",
        column: "in-review",
        status: null,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: stale,
        workspaceWorktrees: { "repo-a": { worktreePath: holderDir, branch } },
      } as unknown as Task;
      const tasksById = new Map<string, Task>([["RUFU-753", wsTask]]);

      const disposability = await proveRetainedCheckoutDisposability(wsRoot, [wsTask]);
      // proveDisposabilityTasks answers a per-task map of ENTRY-KEYED verdicts (the workspace shape
      // keys entries by repository), so the disposable assertion reads the entry verdicts.
      const verdictMap = disposability.get("RUFU-753")!;
      expect([...verdictMap.values()].map((v) => v.disposable)).toEqual([true]);

      const patches: Array<Record<string, unknown>> = [];
      const releaseStore = {
        getTask: async (id: string) => tasksById.get(id) ?? null,
        getSettings: async () => ({ worktreeLimitEnabled: true }),
        updateTask: async (id: string, patch: Record<string, unknown>) => {
          const row = tasksById.get(id)!;
          Object.assign(row, patch);
          return row;
        },
        mergeWorkspaceWorktreeEntry: async (
          id: string,
          key: string,
          patch: Record<string, unknown>,
        ) => {
          patches.push({ id, key, patch });
          const row = tasksById.get(id)!;
          row.workspaceWorktrees = {
            ...row.workspaceWorktrees,
            [key]: { ...row.workspaceWorktrees?.[key], ...patch },
          };
          return row;
        },
        logEntry: async () => undefined,
        logEntryOnce: async () => true,
      } as any;
      const released = await releaseDormantRetainedWorktree(
        { store: releaseStore, rootDir: wsRoot },
        "RUFU-753",
        verdictMap,
      );
      expect(released.outcome, JSON.stringify(released)).toBe("released");
      expect(released.releasedEntries).toBe(1);
      expect(existsSync(holderDir)).toBe(false);
      // The entry's path field is cleared and its BRANCH survives (the ref lives in the member repo).
      expect(patches).toEqual([{ id: "RUFU-753", key: "repo-a", patch: { worktreePath: "" } }]);
      const liveEntry = tasksById.get("RUFU-753")!.workspaceWorktrees?.["repo-a"];
      expect(liveEntry?.branch).toBe(branch);

      // The REAL per-repo acquisition path re-creates the checkout on the surviving branch.
      const acquire = makeAcquisitionStore(tasksById);
      const reacquired = await acquireWorkspaceRepoWorktree({
        repoRelPath: "repo-a",
        workspaceRootDir: wsRoot,
        task: tasksById.get("RUFU-753")!,
        store: acquire.store as any,
        settings: {},
        registry: new ActiveSessionRegistry(),
        runInitCommand: false,
      });
      expect(reacquired.worktreePath).toBeTruthy();
      expect(existsSync(path.join(reacquired.worktreePath, "ws.txt"))).toBe(true); // authored commit survived
      const log = execSync("git log --oneline", { cwd: reacquired.worktreePath, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
      expect(log).toContain("feat: workspace authored work");
    } finally {
      fixture.cleanup();
    }
  }, 120_000);
});

/*
FNXC:DormantRetainedRelease 2026-12-12-08:50 (RUFU-753):
Store shape for the production acquisition entry points, mirroring the in-memory harness the
worktree-pointer-symptom suite uses (getSettings/listTasks/getTask/updateTask/updateTaskAtomic/
audit/history/moveTask plus the RUFU-919 epoch method).
*/
function makeAcquisitionStore(tasksById: Map<string, Task>) {
  const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const store = {
    getSettings: async () => ({ worktreeLimitEnabled: true }),
    listTasks: async () => [...tasksById.values()],
    getTask: async (id: string) => tasksById.get(id) ?? null,
    updateTask: async (id: string, patch: Record<string, unknown>) => {
      patches.push({ id, patch });
      const live = tasksById.get(id);
      if (!live) return null;
      Object.assign(live, patch);
      return live;
    },
    updateTaskAtomic: async (
      id: string,
      update: (live: Task) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
    ) => {
      const live = tasksById.get(id);
      if (!live) return null;
      const patch = await update(live);
      if (!patch) return null;
      patches.push({ id, patch });
      Object.assign(live, patch);
      return live;
    },
    recordRunAuditEvent: async () => undefined,
    logEntry: async () => undefined,
    logEntryOnce: async () => true,
    moveTask: async () => undefined,
    workflowDefinitionEpoch: () => 0,
    /*
    FNXC:DormantRetainedRelease 2026-12-12-09:45 (RUFU-753):
    The workspace acquisition path persists per-repo entry fields through the advisory-locked key
    merge, so the acquisition fake carries the same normalizer writer the release fake has. It honors
    the production merge contract the acquisition depends on: function-form patches, the
    validateBeforePersist callback (the acquisition's durable-result assertion rides on it), and
    clearSingularWorktree.
    */
    mergeWorkspaceWorktreeEntry: async (
      id: string,
      key: string,
      patch: Record<string, unknown> | ((freshTask: Task) => Promise<Record<string, unknown>>),
      mergeOptions?: {
        requireExistingEntry?: boolean;
        clearSingularWorktree?: boolean;
        validateBeforePersist?: (freshTask: Task) => Promise<void>;
      },
    ) => {
      const live = tasksById.get(id);
      if (!live) throw new Error(`Task ${id} not found`);
      if (mergeOptions?.requireExistingEntry && !live.workspaceWorktrees?.[key]) return live;
      await mergeOptions?.validateBeforePersist?.(live);
      const resolvedPatch = typeof patch === "function" ? await patch(live) : patch;
      live.workspaceWorktrees = {
        ...live.workspaceWorktrees,
        [key]: { ...live.workspaceWorktrees?.[key], ...resolvedPatch },
      };
      if (mergeOptions?.clearSingularWorktree) {
        live.worktree = undefined;
        live.branch = undefined;
      }
      return live;
    },
  };
  return { store, patches };
}

describe("RUFU-753 verdict matrix — what the emptiness proof can and cannot answer", () => {
  const ROOT = "/main-checkout";

  interface FakeGit {
    status?: string;
    statusFails?: boolean;
    ahead?: string;
    aheadFails?: boolean;
  }

  function fakeProver(table: Record<string, FakeGit>) {
    const prover = new CheckoutEmptinessProver({
      rootDir: ROOT,
      integrationBranch: "main",
      execImpl: async (command, options) => {
        const entry = table[options.cwd] ?? {};
        if (command.startsWith("git status")) {
          if (entry.statusFails) throw new Error("fatal: not a worktree");
          return { stdout: entry.status ?? "" };
        }
        if (entry.aheadFails) throw new Error("fatal: ambiguous argument");
        return { stdout: `${entry.ahead ?? "0"}\n` };
      },
    });
    return prover;
  }

  function holder(worktree: string): { id: string; worktree: string; branch: string } {
    return { id: "RUFU-753-MATRIX", worktree, branch: "fusion/rufu-753-matrix" };
  }

  it("clean and zero commits ahead is empty", async () => {
    const proof = await fakeProver({ "/wt/x": { status: "", ahead: "0" } }).proveTask(holder("/wt/x"));
    expect(proof.get("")).toBe("empty");
  });

  it("clean but commits ahead is occupied — the unmerged review card can never downgrade", async () => {
    const proof = await fakeProver({ "/wt/x": { status: "", ahead: "1" } }).proveTask(holder("/wt/x"));
    expect(proof.get("")).toBe("occupied");
  });

  it("modified or untracked content is occupied", async () => {
    const modified = await fakeProver({ "/wt/x": { status: " M src/a.ts", ahead: "1" } }).proveTask(holder("/wt/x"));
    expect(modified.get("")).toBe("occupied");
    const untracked = await fakeProver({ "/wt/x": { status: "?? new.ts", ahead: "1" } }).proveTask(holder("/wt/x"));
    expect(untracked.get("")).toBe("occupied");
  });

  it("a git failure or an unresolvable base is unknown (fail-closed)", async () => {
    // The ref-only fallback probes run in the prover's rootDir, so the dead-path case keys its
    // ref answer under ROOT (the same table convention the capacity-emptiness suite uses).
    const failed = await fakeProver({ "/wt/x": { statusFails: true, aheadFails: true }, [ROOT]: { aheadFails: true } })
      .proveTask(holder("/wt/x"));
    expect(failed.get("")).toBe("unknown");
    const unresolvable = await fakeProver({ "/wt/x": { status: "", ahead: "0", aheadFails: true } }).proveTask(holder("/wt/x"));
    expect(unresolvable.get("")).toBe("unknown");
  });
});