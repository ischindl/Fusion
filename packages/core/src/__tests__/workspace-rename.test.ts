/*
FNXC:WorkspaceRename 2026-12-17-13:05:
Step 1 unit coverage for the governed rename service: the exact-prefix rebase boundary, every
validation refusal code, the refusal-changes-nothing contract, and the preview counts against the
spec's fixture card states (empty / one card / many cards / workspace card with several members / a
card whose worktree legitimately lives outside the root). Filesystem checks run under mkdtemp roots
so the marker-identity and destination-geometry legs are measured against real on-disk proof.
*/
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  collectRenameRefusals,
  previewWorkspaceRename,
  rebaseUnderRoot,
  renameWorkspaceRoot,
  WorkspaceRenameRefusedError,
  type RenameWorkspaceInput,
  type WorkspaceRenameStoreHost,
} from "../central/workspace-rename.js";
import type { CentralCore } from "../central/central-core.js";
import type { RegisteredProject, RunAuditEventInput, Task } from "../types.js";

const PROJECT_ID = "proj_0123456789abcdef";
const FOREIGN_PROJECT_ID = "proj_fedcba9876543210";

function makeProject(overrides: Partial<RegisteredProject> = {}): RegisteredProject {
  return {
    id: PROJECT_ID,
    name: "test-project",
    path: "",
    status: "active",
    isolationMode: "in-process",
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    ...overrides,
  };
}

interface FakeCentralOptions {
  projects?: RegisteredProject[];
  mappings?: Array<{ projectId: string; nodeId: string; path: string }>;
}

function makeFakeCentral(options: FakeCentralOptions = {}): CentralCore & { updates: unknown[]; mappingUpserts: unknown[] } {
  const projects = options.projects ?? [];
  const mappings = [...(options.mappings ?? [])];
  const updates: unknown[] = [];
  const mappingUpserts: unknown[] = [];
  const central = {
    updates,
    mappingUpserts,
    async getProject(id: string) {
      return projects.find((project) => project.id === id);
    },
    async getProjectByPath(path: string) {
      return projects.find((project) => project.path === path);
    },
    async listProjectNodePathMappingsForProject(projectId: string) {
      return mappings
        .filter((mapping) => mapping.projectId === projectId)
        .map((mapping, index) => ({
          projectId: mapping.projectId,
          nodeId: mapping.nodeId,
          path: mapping.path,
          createdAt: "2026-12-17T00:00:00.000Z",
          updatedAt: "2026-12-17T00:00:00.000Z",
          _index: index,
        }));
    },
    async updateProject(id: string, patch: Record<string, unknown>) {
      updates.push({ id, patch });
      const project = projects.find((entry) => entry.id === id);
      if (project) Object.assign(project, patch);
      return project;
    },
    async upsertProjectNodePathMapping(input: Record<string, unknown>) {
      mappingUpserts.push(input);
    },
  } as unknown as CentralCore & { updates: unknown[]; mappingUpserts: unknown[] };
  return central;
}

interface FakeTask extends Partial<Task> {
  id: string;
}

function makeFakeStore(tasks: FakeTask[], rootDir: string): WorkspaceRenameStoreHost & {
  writtenMirrors: Array<{ dir: string; task: Task }>;
  auditEvents: Array<RunAuditEventInput>;
} {
  const state = new Map<string, Task>(tasks.map((task) => [task.id, { ...(task as Task) }]));
  const writtenMirrors: Array<{ dir: string; task: Task }> = [];
  const auditEvents: Array<RunAuditEventInput> = [];
  const store = {
    writtenMirrors,
    auditEvents,
    async listTasks() {
      return [...state.values()];
    },
    async updateTaskAtomic(id: string, updater: (current: Task) => Record<string, unknown> | null | undefined) {
      const current = state.get(id);
      if (!current) throw new Error(`Task ${id} not found`);
      const patch = updater(current);
      if (!patch) return current;
      const updated = { ...current, ...patch } as Task;
      state.set(id, updated);
      return updated;
    },
    async mergeWorkspaceWorktreeEntry(id: string, repoRelPath: string, patch: Record<string, unknown> | ((current: Task) => Record<string, unknown>)) {
      const current = state.get(id);
      if (!current) throw new Error(`Task ${id} not found`);
      const patchObject = typeof patch === "function" ? patch(current) : patch;
      const existing = current.workspaceWorktrees?.[repoRelPath] ?? { worktreePath: "", branch: "" };
      const updated = {
        ...current,
        workspaceWorktrees: { ...(current.workspaceWorktrees ?? {}), [repoRelPath]: { ...existing, ...patchObject } },
      } as Task;
      state.set(id, updated);
      return updated;
    },
    taskDir(id: string) {
      return join(rootDir, ".fusion", "tasks", id);
    },
    async writeTaskJsonFile(dir: string, task: Task) {
      writtenMirrors.push({ dir, task });
    },
    recordRunAuditEvent(input: RunAuditEventInput) {
      auditEvents.push(input);
      return { id: "audit-1" };
    },
  };
  return store as WorkspaceRenameStoreHost & {
    writtenMirrors: Array<{ dir: string; task: Task }>;
    auditEvents: Array<RunAuditEventInput>;
  };
}

describe("rebaseUnderRoot", () => {
  const oldRoot = "/a/ws";
  const newRoot = "/a/ws-new";

  it("rebases a path strictly under the old root", () => {
    expect(rebaseUnderRoot(join(oldRoot, ".fusion/worktrees/rufu-1/repos/x"), oldRoot, newRoot))
      .toBe(join(newRoot, ".fusion/worktrees/rufu-1/repos/x"));
  });

  it("rebases a path equal to the old root itself (root-member reuse shape)", () => {
    expect(rebaseUnderRoot(oldRoot, oldRoot, newRoot)).toBe(newRoot);
  });

  it("never matches a sibling whose name merely shares the prefix", () => {
    expect(rebaseUnderRoot("/a/ws-other/thing", oldRoot, newRoot)).toBeNull();
    expect(rebaseUnderRoot("/a/ws-old/thing", oldRoot, newRoot)).toBeNull();
  });

  it("leaves paths outside the old root untouched", () => {
    expect(rebaseUnderRoot("/b/elsewhere/thing", oldRoot, newRoot)).toBeNull();
    expect(rebaseUnderRoot(join(oldRoot, "..", "other"), oldRoot, newRoot)).toBeNull();
  });

  it("returns null for absent or empty values", () => {
    expect(rebaseUnderRoot(undefined, oldRoot, newRoot)).toBeNull();
    expect(rebaseUnderRoot("", oldRoot, newRoot)).toBeNull();
    expect(rebaseUnderRoot("   ", oldRoot, newRoot)).toBeNull();
  });
});

describe("rename workspace validation refusals", () => {
  let baseDir: string;
  let oldRoot: string;
  let newRoot: string;

  beforeAll(() => {
    // mkdtemp keeps literal predictable temp paths out of the security scanners (project convention).
    baseDir = mkdtempSync(join(tmpdir(), "workspace-rename-"));
    oldRoot = join(baseDir, "ws");
    newRoot = join(baseDir, "ws-new");
    mkdirSync(join(oldRoot, ".fusion"), { recursive: true });
    writeFileSync(
      join(oldRoot, ".fusion", "project.json"),
      JSON.stringify({ id: PROJECT_ID, createdAt: "2026-12-17T00:00:00.000Z" }),
    );
  });

  afterAll(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  function baseInput(overrides: Partial<RenameWorkspaceInput> = {}): RenameWorkspaceInput {
    return {
      projectId: PROJECT_ID,
      newPath: newRoot,
      store: makeFakeStore([], oldRoot),
      ...overrides,
    };
  }

  function projectAt(path: string, id = PROJECT_ID): RegisteredProject {
    return makeProject({ id, path });
  }

  it("refuses project-not-found when no locator resolves", async () => {
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const refusals = await collectRenameRefusals(central, {
      newPath: newRoot,
      store: makeFakeStore([], oldRoot),
    });
    expect(refusals.map((refusal) => refusal.code)).toContain("project-not-found");
  });

  it("refuses project-not-found for an unknown id", async () => {
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const refusals = await collectRenameRefusals(central, baseInput({ projectId: "proj_missing0000000" }));
    expect(refusals.map((refusal) => refusal.code)).toContain("project-not-found");
  });

  it("refuses path-mismatch when the locator disagrees with the registry", async () => {
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const refusals = await collectRenameRefusals(
      central,
      baseInput({ projectId: PROJECT_ID, oldPath: join(baseDir, "somewhere-else") }),
    );
    expect(refusals.map((refusal) => refusal.code)).toContain("path-mismatch");
  });

  it("refuses new-path-not-absolute for relative and empty destinations", async () => {
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const relativeRefusals = await collectRenameRefusals(
      central,
      baseInput({ newPath: "relative/destination" }),
    );
    expect(relativeRefusals.map((refusal) => refusal.code)).toContain("new-path-not-absolute");
    const emptyRefusals = await collectRenameRefusals(central, baseInput({ newPath: "" }));
    expect(emptyRefusals.map((refusal) => refusal.code)).toContain("new-path-not-absolute");
  });

  it("refuses same-path and new-path-inside-old-path", async () => {
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const samePath = await collectRenameRefusals(central, baseInput({ newPath: oldRoot }));
    expect(samePath.map((refusal) => refusal.code)).toContain("same-path");
    const inside = await collectRenameRefusals(
      central,
      baseInput({ newPath: join(oldRoot, "moved-inside") }),
    );
    expect(inside.map((refusal) => refusal.code)).toContain("new-path-inside-old-path");
    // A destination that is an ANCESTOR of the source is the same unsafe geometry, inverted.
    const ancestor = await collectRenameRefusals(central, baseInput({ newPath: baseDir }));
    expect(ancestor.map((refusal) => refusal.code)).toContain("new-path-inside-old-path");
  });

  it("refuses old-root-missing in move mode but tolerates it in reconcile mode", async () => {
    const goneRoot = join(baseDir, "gone");
    const central = makeFakeCentral({ projects: [projectAt(goneRoot)] });
    const moveMode = await collectRenameRefusals(central, baseInput({ newPath: join(baseDir, "dest-1") }));
    expect(moveMode.map((refusal) => refusal.code)).toContain("old-root-missing");
    const reconcileMode = await collectRenameRefusals(
      central,
      baseInput({ newPath: join(baseDir, "dest-reconcile"), reconcileExistingRoot: true }),
    );
    // Reconcile mode with the source gone: the destination (== goneRoot) must exist; it does not.
    expect(reconcileMode.map((refusal) => refusal.code)).toContain("new-path-missing");
    expect(reconcileMode.map((refusal) => refusal.code)).not.toContain("old-root-missing");
  });

  it("refuses identity-marker-missing in move mode; reconcile mode tolerates a lost marker", async () => {
    const bareRoot = join(baseDir, "bare");
    mkdirSync(bareRoot, { recursive: true });
    const central = makeFakeCentral({ projects: [projectAt(bareRoot)] });
    const moveMode = await collectRenameRefusals(central, baseInput({ newPath: join(baseDir, "dest-2") }));
    expect(moveMode.map((refusal) => refusal.code)).toContain("identity-marker-missing");

    const movedRoot = join(baseDir, "moved");
    mkdirSync(movedRoot, { recursive: true });
    const reconcileCentral = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const reconcileRefusals = await collectRenameRefusals(
      reconcileCentral,
      baseInput({ oldPath: oldRoot, newPath: movedRoot, reconcileExistingRoot: true }),
    );
    expect(reconcileRefusals.map((refusal) => refusal.code)).not.toContain("identity-marker-missing");
  });

  it("refuses identity-marker-mismatch when the marker names a different project", async () => {
    const foreignRoot = join(baseDir, "foreign");
    mkdirSync(join(foreignRoot, ".fusion"), { recursive: true });
    writeFileSync(
      join(foreignRoot, ".fusion", "project.json"),
      JSON.stringify({ id: FOREIGN_PROJECT_ID, createdAt: "2026-12-17T00:00:00.000Z" }),
    );
    const central = makeFakeCentral({ projects: [projectAt(foreignRoot)] });
    const refusals = await collectRenameRefusals(central, baseInput({ newPath: join(baseDir, "dest-3") }));
    expect(refusals.map((refusal) => refusal.code)).toContain("identity-marker-mismatch");
  });

  it("refuses destination-occupied-foreign in move mode for any occupied destination", async () => {
    mkdirSync(newRoot, { recursive: true });
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const refusals = await collectRenameRefusals(central, baseInput());
    expect(refusals.map((refusal) => refusal.code)).toContain("destination-occupied-foreign");
    rmSync(newRoot, { recursive: true, force: true });
  });

  it("refuses new-path-missing in reconcile mode when the destination is absent", async () => {
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const refusals = await collectRenameRefusals(
      central,
      baseInput({ newPath: join(baseDir, "never-created"), reconcileExistingRoot: true }),
    );
    expect(refusals.map((refusal) => refusal.code)).toContain("new-path-missing");
  });

  it("accepts reconcile mode when the destination carries the same identity marker", async () => {
    mkdirSync(join(newRoot, ".fusion"), { recursive: true });
    writeFileSync(
      join(newRoot, ".fusion", "project.json"),
      JSON.stringify({ id: PROJECT_ID, createdAt: "2026-12-17T00:00:00.000Z" }),
    );
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const refusals = await collectRenameRefusals(
      central,
      baseInput({ newPath: newRoot, reconcileExistingRoot: true }),
    );
    expect(refusals).toEqual([]);
    rmSync(newRoot, { recursive: true, force: true });
  });

  it("refuses engine-running via the caller-injected probe", async () => {
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const refusals = await collectRenameRefusals(
      central,
      baseInput({ probeEngine: async () => true }),
    );
    expect(refusals.map((refusal) => refusal.code)).toContain("engine-running");
  });

  it("refuses running-agent-tasks when the injected count is positive", async () => {
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)] });
    const refusals = await collectRenameRefusals(
      central,
      baseInput({ probeRunningAgentTasks: async () => 2 }),
    );
    expect(refusals.map((refusal) => refusal.code)).toContain("running-agent-tasks");
    const idle = await collectRenameRefusals(
      central,
      baseInput({ probeRunningAgentTasks: async () => 0 }),
    );
    expect(idle.map((refusal) => refusal.code)).not.toContain("running-agent-tasks");
  });

  it("refuses registry-conflict when another project owns the destination", async () => {
    mkdirSync(newRoot, { recursive: true });
    const central = makeFakeCentral({
      projects: [projectAt(oldRoot), makeProject({ id: FOREIGN_PROJECT_ID, path: newRoot })],
      mappings: [],
    });
    const refusals = await collectRenameRefusals(central, baseInput());
    expect(refusals.map((refusal) => refusal.code)).toContain("registry-conflict");
    rmSync(newRoot, { recursive: true, force: true });
  });

  it("renameWorkspaceRoot throws the typed refusal and changes nothing", async () => {
    const central = makeFakeCentral({ projects: [projectAt(oldRoot)], mappings: [] });
    const store = makeFakeStore([], oldRoot);
    await expect(
      renameWorkspaceRoot(central, baseInput({ store, probeEngine: async () => true })),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceRenameRefusedError);
      expect((error as WorkspaceRenameRefusedError).refusal.code).toBe("engine-running");
      return true;
    });
    // Nothing mutated: no registry write, no store write, no mirror, no audit row.
    expect(central.updates).toEqual([]);
    expect(store.writtenMirrors).toEqual([]);
    expect(store.auditEvents).toEqual([]);
  });
});

describe("rename workspace default git repair runner", () => {
  let baseDir: string;

  beforeAll(() => {
    baseDir = mkdtempSync(join(tmpdir(), "workspace-rename-git-"));
  });

  afterAll(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  /*
  FNXC:WorkspaceRename 2026-12-17-13:25:
  The pg suite fakes the repair runner where real git adds no signal; this test is the opposite
  leg — a REAL git repository with a REAL linked worktree moved by the action's own fs.rename,
  repaired by the default runner. It proves the prune+repair sequence fixes both directions of the
  link (the worktree's `.git` file and the main repo's `.git/worktrees/<name>/gitdir`), which is
  the whole reason the spec settled on `git worktree repair` over per-worktree `git worktree move`.
  */
  it("repairs real git worktree links across the move", async () => {
    const oldRoot = join(baseDir, `git-old-${Date.now()}`);
    const newRoot = join(baseDir, `git-new-${Date.now()}`);
    mkdirSync(oldRoot, { recursive: true });
    mkdirSync(join(oldRoot, ".fusion"), { recursive: true });
    writeFileSync(
      join(oldRoot, ".fusion", "project.json"),
      JSON.stringify({ id: PROJECT_ID, createdAt: "2026-12-17T00:00:00.000Z" }),
    );

    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: oldRoot });
    execFileSync("git", ["config", "user.email", "fusion-test@example.invalid"], { cwd: oldRoot });
    execFileSync("git", ["config", "user.name", "Fusion Test"], { cwd: oldRoot });
    execFileSync("git", ["commit", "--allow-empty", "-qm", "initial"], { cwd: oldRoot });
    const worktreePath = join(oldRoot, ".fusion", "worktrees", "task-x");
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-task-x", worktreePath], { cwd: oldRoot });

    const central = makeFakeCentral({ projects: [makeProject({ path: oldRoot })], mappings: [] });
    const result = await renameWorkspaceRoot(central, {
      projectId: PROJECT_ID,
      newPath: newRoot,
      store: makeFakeStore([], oldRoot),
    });
    expect(result.mode).toBe("moved");

    // The worktree's .git file now names the NEW main repo, and the registration's gitdir
    // points back at the moved worktree — both directions of the link repaired.
    const worktreeGitFile = readFileSync(join(newRoot, ".fusion", "worktrees", "task-x", ".git"), "utf8");
    expect(worktreeGitFile).toContain(join(newRoot, ".git", "worktrees", "task-x"));
    expect(worktreeGitFile).not.toContain(oldRoot);
    const registrationGitdir = readFileSync(join(newRoot, ".git", "worktrees", "task-x", "gitdir"), "utf8");
    expect(registrationGitdir.trim()).toBe(join(newRoot, ".fusion", "worktrees", "task-x", ".git"));
    // The repaired worktree is usable from git's point of view.
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: join(newRoot, ".fusion", "worktrees", "task-x"), encoding: "utf8" });
    expect(status).toBe("");
  });
});

describe("rename workspace preview counts", () => {
  let baseDir: string;
  let oldRoot: string;
  let newRoot: string;

  beforeAll(() => {
    baseDir = mkdtempSync(join(tmpdir(), "workspace-rename-preview-"));
    oldRoot = join(baseDir, "ws");
    newRoot = join(baseDir, "ws-new");
    mkdirSync(join(oldRoot, ".fusion"), { recursive: true });
    writeFileSync(
      join(oldRoot, ".fusion", "project.json"),
      JSON.stringify({ id: PROJECT_ID, createdAt: "2026-12-17T00:00:00.000Z" }),
    );
  });

  afterAll(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  function previewInput(tasks: FakeTask[], mappings: FakeCentralOptions["mappings"]): {
    input: RenameWorkspaceInput;
    central: CentralCore;
  } {
    const central = makeFakeCentral({
      projects: [makeProject({ path: oldRoot })],
      mappings: mappings ?? [],
    });
    const input: RenameWorkspaceInput = {
      projectId: PROJECT_ID,
      newPath: newRoot,
      store: makeFakeStore(tasks, oldRoot),
    };
    return { input, central };
  }

  it("empty board: zero counts, admissible", async () => {
    const { input, central } = previewInput([], []);
    const preview = await previewWorkspaceRename(central, input);
    expect(preview.admissible).toBe(true);
    expect(preview.taskCount).toBe(0);
    expect(preview.pointerCounts).toEqual({ worktree: 0, workspaceWorktreePath: 0, sessionFile: 0 });
    expect(preview.nodePathMappingCount).toBe(0);
    expect(preview.worktreeAddresses).toEqual({ insideOldRoot: 0, outsideOldRoot: 0 });
  });

  it("one card with worktree + sessionFile under the root", async () => {
    const tasks: FakeTask[] = [
      {
        id: "RUFU-1",
        worktree: join(oldRoot, ".fusion/worktrees/rufu-1"),
        sessionFile: join(oldRoot, ".fusion/sessions/rufu-1.jsonl"),
      },
    ];
    const { input, central } = previewInput(tasks, []);
    const preview = await previewWorkspaceRename(central, input);
    expect(preview.taskCount).toBe(1);
    expect(preview.pointerCounts.worktree).toBe(1);
    expect(preview.pointerCounts.sessionFile).toBe(1);
    expect(preview.worktreeAddresses.insideOldRoot).toBe(1);
    expect(preview.worktreeAddresses.outsideOldRoot).toBe(0);
  });

  it("many cards: counts every pointer and dedupes worktree addresses", async () => {
    const shared = join(oldRoot, ".fusion/worktrees/shared");
    const tasks: FakeTask[] = [
      { id: "RUFU-1", worktree: shared },
      { id: "RUFU-2", worktree: join(oldRoot, ".fusion/worktrees/rufu-2") },
      { id: "RUFU-3", sessionFile: join(oldRoot, ".fusion/sessions/rufu-3.jsonl") },
    ];
    const { input, central } = previewInput(tasks, []);
    const preview = await previewWorkspaceRename(central, input);
    expect(preview.taskCount).toBe(3);
    expect(preview.pointerCounts.worktree).toBe(2);
    expect(preview.pointerCounts.sessionFile).toBe(1);
    // Two distinct addresses even though two cards share one.
    expect(preview.worktreeAddresses.insideOldRoot).toBe(2);
  });

  it("workspace card with several members counts each entry", async () => {
    const tasks: FakeTask[] = [
      {
        id: "RUFU-9",
        workspaceWorktrees: {
          "repos/alpha": { worktreePath: join(oldRoot, ".fusion/worktrees/rufu-9/repos/alpha"), branch: "fusion/rufu-9" },
          "repos/beta": { worktreePath: join(oldRoot, ".fusion/worktrees/rufu-9/repos/beta"), branch: "fusion/rufu-9" },
          "repos/gamma": { worktreePath: join(oldRoot, ".fusion/worktrees/rufu-9/repos/gamma"), branch: "fusion/rufu-9" },
        },
      },
    ];
    const { input, central } = previewInput(tasks, []);
    const preview = await previewWorkspaceRename(central, input);
    expect(preview.pointerCounts.workspaceWorktreePath).toBe(3);
    expect(preview.worktreeAddresses.insideOldRoot).toBe(3);
  });

  it("a card whose worktree legitimately lives outside the root is counted but never rebased", async () => {
    const tasks: FakeTask[] = [
      { id: "RUFU-1", worktree: "/somewhere/else/checkout" },
      { id: "RUFU-2", worktree: join(oldRoot, ".fusion/worktrees/rufu-2") },
    ];
    const { input, central } = previewInput(tasks, []);
    const preview = await previewWorkspaceRename(central, input);
    expect(preview.pointerCounts.worktree).toBe(1);
    expect(preview.worktreeAddresses.insideOldRoot).toBe(1);
    expect(preview.worktreeAddresses.outsideOldRoot).toBe(1);
  });

  it("counts per-node mappings under the old root only", async () => {
    const { input, central } = previewInput([], [
      { projectId: PROJECT_ID, nodeId: "node-local", path: oldRoot },
      { projectId: PROJECT_ID, nodeId: "node-other", path: join(oldRoot, "sub") },
      { projectId: PROJECT_ID, nodeId: "node-foreign", path: "/elsewhere" },
    ]);
    const preview = await previewWorkspaceRename(central, input);
    expect(preview.nodePathMappingCount).toBe(2);
  });

  it("preview never mutates: admissible preview leaves registry and store untouched", async () => {
    const central = makeFakeCentral({ projects: [makeProject({ path: oldRoot })], mappings: [] });
    const store = makeFakeStore([], oldRoot);
    const preview = await previewWorkspaceRename(central, {
      projectId: PROJECT_ID,
      newPath: newRoot,
      store,
    });
    expect(preview.admissible).toBe(true);
    expect((central as unknown as { updates: unknown[] }).updates).toEqual([]);
    expect(store.writtenMirrors).toEqual([]);
    expect(store.auditEvents).toEqual([]);
  });
});