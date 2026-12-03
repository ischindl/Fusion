import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";

/*
FNXC:ForkedProductLine 2026-11-21-23:58 (RUFU-564):
A CARD IN THE ARCHIVED LANE OWNS ITS REF — the reclaim pass must leave it alone, whatever that lane is named.

`reclaimStaleActiveBranches` force-deletes a stale `fusion/<id>` ref once its card is finished and has no
worktree left, but it SKIPS archived cards entirely, because archive cleanup owns those refs and a deleted
ref is not recoverable. The skip is keyed on the task's RESOLVED archived lane. Keyed on the literal
`"archived"` instead, a board whose archive lane carries any other id answers "not archived" for every one
of its cards, the pass walks past the skip, and refs belonging to cards that were merely put away are gone.
That is the fork's literal-keying defect at the one site where the consequence destroys work rather than
mis-filing a row.

Both cards below are deliberately indistinguishable to the pass apart from their lane: same zero-unique-commit
ref (so the `zero-unique-commits-no-worktree` deletion arm is armed for BOTH), no worktree, no session, no
lease, and an old `updatedAt`. One survives because its lane is the resolved archived lane; the other is
deleted because its lane is the resolved complete lane. If the archived skip were keyed on a literal, the
first assertion would fail on real git state rather than on a mocked call.
*/

/** A board whose archived and complete roles both live under non-legacy ids. */
const RENAMED_LANE_IR = {
  version: "v2",
  id: "custom:archive",
  nodes: [],
  edges: [],
  columns: [
    { id: "inbox", name: "Inbox", traits: [{ trait: "intake" }] },
    { id: "building", name: "Building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "shipped", name: "Shipped", traits: [{ trait: "complete" }] },
    { id: "attic", name: "Attic", traits: [{ trait: "archived" }] },
  ],
};

const cleanup: string[] = [];

function sh(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "rufu-564-reclaim-"));
  cleanup.push(root);
  sh(root, ["init", "-q", "-b", "main", "."]);
  sh(root, ["config", "user.name", "Fusion Test"]);
  sh(root, ["config", "user.email", "fusion-test@example.com"]);
  writeFileSync(join(root, "README.md"), "base\n");
  sh(root, ["add", "README.md"]);
  sh(root, ["commit", "-q", "-m", "base"]);
  return root;
}

/**
 * A `fusion/fn-<n>` ref with ZERO commits of its own, checked out nowhere. Zero unique commits is what arms
 * the pass' unconditional deletion arm, so nothing but the lane skip can save the card below it.
 * (`deriveTaskIdFromFusionBranch` only reads `fusion/fn-<digits>` back to a card, hence the numeric ids.)
 */
function createFusionBranchAtTrunk(repo: string, taskId: string): string {
  const branch = `fusion/${taskId.toLowerCase()}`;
  sh(repo, ["branch", branch, "main"]);
  return branch;
}

function makeTask(id: string, branch: string, column: string): Task {
  return {
    id,
    title: id,
    description: "delivered then put away",
    column,
    branch,
    // No `worktree`: archive cleanup owns both the ref and the directory that held it.
    paused: false,
    userPaused: false,
    dependencies: [],
    steps: [],
    log: [],
    createdAt: new Date(Date.now() - 40 * 24 * 3600_000).toISOString(),
    updatedAt: new Date(Date.now() - 30 * 24 * 3600_000).toISOString(),
  } as unknown as Task;
}

function makeStore(tasks: Task[]): TaskStore & EventEmitter {
  const settings = {
    globalPause: false,
    enginePaused: false,
    baseBranch: "main",
    autoRecovery: { mode: "deterministic-only", maxRetries: 3 },
  } as unknown as Settings;
  return Object.assign(new EventEmitter(), {
    getSettings: vi.fn(async () => settings),
    listTasks: vi.fn(async () => tasks),
    getTask: vi.fn(async (id: string) => tasks.find((task) => task.id === id) ?? null),
    // An absent or throwing liveness read is fail-closed "live", which is not what an idle board claims.
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    // The ONLY store read `resolveProjectColumnsForRoles` makes. Without it, the legacy ids are all anyone knows.
    listWorkflowDefinitions: vi.fn(async () => [{ ir: RENAMED_LANE_IR }]),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
    workflowDefinitionEpoch: vi.fn(() => 0),
    updateTask: vi.fn(async () => undefined),
    logEntry: vi.fn(async () => undefined),
    appendAgentLog: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
  } as unknown as TaskStore & EventEmitter);
}

function listFusionBranches(repo: string): string {
  return sh(repo, ["branch", "--list", "fusion/*"]);
}

afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("stale-active branch reclaim and the resolved archived lane", () => {
  it("spares a renamed archived lane's ref while reclaiming the identical ref one lane over", async () => {
    const repo = makeRepo();
    const archivedBranch = createFusionBranchAtTrunk(repo, "FN-9001");
    const completeBranch = createFusionBranchAtTrunk(repo, "FN-9002");
    const tasks = [
      makeTask("FN-9001", archivedBranch, "attic"),
      makeTask("FN-9002", completeBranch, "shipped"),
    ];

    const manager = new SelfHealingManager(makeStore(tasks) as never, { rootDir: repo });
    await manager.reclaimStaleActiveBranches();

    const branches = listFusionBranches(repo);
    // The archived card's ref survives, on a board where nothing is named "archived".
    expect(branches).toContain(archivedBranch);
    // The byte-identical ref one lane over is gone, so the archived card was spared rather than ignored.
    expect(branches).not.toContain(completeBranch);
  });

  it("spares the legacy archived id too, so a default board keeps its existing posture", async () => {
    const repo = makeRepo();
    const archivedBranch = createFusionBranchAtTrunk(repo, "FN-9003");
    const completeBranch = createFusionBranchAtTrunk(repo, "FN-9004");
    // No workflow definition at all: the legacy ids are the only vocabulary this board has.
    const tasks = [
      makeTask("FN-9003", archivedBranch, "archived"),
      makeTask("FN-9004", completeBranch, "done"),
    ];

    const manager = new SelfHealingManager(makeStore(tasks) as never, { rootDir: repo });
    await manager.reclaimStaleActiveBranches();

    const branches = listFusionBranches(repo);
    expect(branches).toContain(archivedBranch);
    expect(branches).not.toContain(completeBranch);
  });
});
