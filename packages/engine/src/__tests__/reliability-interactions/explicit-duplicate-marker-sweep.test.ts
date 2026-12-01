import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

// FNXC:SqliteRemoval 2026-07-14: hasPg guard added — makeReliabilityFixture requires PG after SQLite removal (VAL-REMOVAL-005).
import { hasGit, hasPg, git, type ReliabilityFixture } from "./_helpers.js";
import { DEFAULT_SETTINGS, type Settings } from "@fusion/core";
import { createSharedPgTaskStoreTestHarness } from "../../../../core/src/__test-utils__/pg-test-harness.js";
import { SelfHealingManager } from "../../self-healing.js";

type MarkerFixture = Pick<ReliabilityFixture, "rootDir" | "store" | "task" | "manager">;

const FULL_SPEC = `# Task: FN-7000 - Example\n\n## Mission\nThis spec mentions duplicate handling, but it is not a redirect marker.\n`;

function duplicateStub(canonicalId: string): string {
  return `DUPLICATE: ${canonicalId}\n`;
}

async function createPromptTask(
  fx: MarkerFixture,
  input: { id: string; column: "triage" | "todo" | "in-review"; title?: string; prompt: string; sourceType?: "api" | "dashboard_ui" },
) {
  /*
  FNXC:ExplicitDuplicateMarkerSweep 2026-07-16-11:25:
  The production marker parser intentionally accepts only canonical FN-#### ids.
  Each test configures the PG fixture's taskPrefix to FN so allocated ids produce
  a valid marker instead of DUPLICATE: KB-### and genuinely exercise deletion.
  */
  const task = await fx.store.createTask({
    title: input.title ?? input.id,
    description: `${input.id} description`,
    source: input.sourceType ? { sourceType: input.sourceType } : undefined,
  });
  if (input.column !== "triage") {
    await fx.store.moveTask(task.id, input.column);
  }
  const taskDir = join(fx.rootDir, ".fusion", "tasks", task.id);
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, "PROMPT.md"), input.prompt, "utf-8");
  return task;
}

const canRun = hasGit && hasPg;
(canRun ? describe : describe.skip)("reliability interactions: explicit duplicate marker sweep", () => {
  /*
  FNXC:DuplicateMarkerTestSpeed 2026-10-17-00:09:
  Marker sweeps need real persisted rows and prompt files, not a fresh database and git
  repository for every case. Reuse the canonical shared PG harness: its per-case reset
  clears tables, identities, caches, and task directories. Keep full maintenance dispatch
  and real git in the two integration cases; only fixture provisioning is shared.
  */
  const h = createSharedPgTaskStoreTestHarness({ prefix: "fusion_duplicate_marker", projectId: "marker-sweep" });
  const fixtures: MarkerFixture[] = [];

  beforeAll(async () => {
    await h.beforeAll();
    git(h.rootDir(), "git init -b main");
    git(h.rootDir(), 'git config user.email "test@example.com"');
    git(h.rootDir(), 'git config user.name "Test User"');
    await writeFile(join(h.rootDir(), "README.md"), "# fixture\n", "utf-8");
    git(h.rootDir(), 'git add README.md && git commit -m "chore: init"');
  });
  beforeEach(h.beforeEach);
  afterAll(h.afterAll);

  async function makeMarkerFixture(input: { settings?: Partial<Settings> } = {}): Promise<MarkerFixture> {
    const store = h.store();
    await store.updateSettings({
      ...DEFAULT_SETTINGS,
      mergeStrategy: "direct",
      autoMerge: true,
      includeTaskIdInCommit: false,
      commitAuthorEnabled: false,
      useAiMergeCommitSummary: false,
      ...input.settings,
    });
    const task = await store.createTask({
      id: "FN-4361-T",
      title: "FN-4361-T",
      description: "reliability fixture task",
      column: "in-review",
      branch: "fusion/fn-4361-t",
      branchWriteOrigin: "engine",
      baseBranch: "main",
      prompt: "## File Scope\n- packages/engine/src/__tests__/reliability-interactions/**/*.ts\n",
      steps: [],
    });
    return { rootDir: h.rootDir(), store, task, manager: new SelfHealingManager(store, { rootDir: h.rootDir(), getExecutingTaskIds: () => new Set() }) };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (fixtures.length) {
      fixtures.pop()!.manager.stop();
    }
    await h.afterEach();
  });

  /*
  FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070): superseded expectation.
  This case pinned the disposition that left FN-5217 stuck: a marker naming a LIVE canonical parked the
  card on `duplicate-decision-required` and the planning poll re-decided it every pass. The marker is a
  decision already made, so the sweep now closes the card; the `liveTasks` assertion below is the part of
  this case that always mattered (nothing is deleted), and it still holds.
  */
  it("closes an FN-5217-style stuck marker task during maintenance", async () => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "prompt" } });
    fixtures.push(fx);

    const canonical = await fx.store.createTask({ title: "Canonical", description: "canonical", column: "todo" });
    const duplicate = await createPromptTask(fx, { id: "FN-5217", column: "triage", prompt: duplicateStub(canonical.id) });

    await (fx.manager as any).runMaintenance();

    const closedDuplicate = await fx.store.getTask(duplicate.id);
    expect(closedDuplicate).toMatchObject({
      status: "failed",
      error: expect.stringContaining(`DUPLICATE_CLOSED: ${canonical.id}`),
      sourceMetadata: expect.objectContaining({ duplicateOfTaskIds: [canonical.id] }),
    });
    // This suite's own convention: the row projects a non-paused card as `paused: undefined`, never `false`.
    expect(closedDuplicate.paused).not.toBe(true);
    const liveTasks = await fx.store.listTasks({ includeArchived: false });
    expect(liveTasks.map((task) => task.id)).toContain(duplicate.id);
    expect((await fx.store.getTask(canonical.id)).column).toBe("todo");
    /*
    A closure is not a decision someone owes, so it announces nothing on the activity feed. The one flag
    entry this assertion used to require is what made a closed-looking card keep rendering as awaiting a
    verdict, which is the report this card answers.
    */
    const activity = await fx.store.getActivityLog({ type: "task:near-duplicate-flagged", limit: 20 });
    expect(activity.find((entry) => entry.taskId === duplicate.id)).toBeUndefined();
  });

  it("does not disturb unrelated in-review tasks when autoMerge is false", async () => {
    const fx = await makeMarkerFixture({ settings: { autoMerge: false, taskPrefix: "FN" } });
    fixtures.push(fx);

    await fx.store.updateTask(fx.task.id, {
      status: "failed",
      branch: undefined,
      worktree: undefined,
    });
    const canonical = await fx.store.createTask({ title: "Canonical", description: "canonical", column: "todo" });
    await createPromptTask(fx, { id: "FN-5217", column: "triage", prompt: duplicateStub(canonical.id) });

    await (fx.manager as any).runMaintenance();

    const untouched = await fx.store.getTask(fx.task.id);
    expect(untouched.column).toBe("in-review");
    expect(untouched.status).toBe("failed");
  });

  it.each(["missing", "done", "archived", "soft-deleted"] as const)("cleans an inactive %s canonical marker instead of parking a hidden decision", async (state) => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "prompt" } });
    fixtures.push(fx);

    let canonicalId = "FN-9999";
    if (state !== "missing") {
      const canonical = await fx.store.createTask({ title: "Inactive canonical", description: "canonical", column: state === "soft-deleted" ? "triage" : state });
      canonicalId = canonical.id;
      if (state === "soft-deleted") {
        await fx.store.deleteTask(canonical.id, { removeLineageReferences: true });
      }
    }
    const duplicate = await createPromptTask(fx, { id: "FN-5301", column: "triage", prompt: duplicateStub(canonicalId) });
    const promptPath = join(fx.rootDir, ".fusion", "tasks", duplicate.id, "PROMPT.md");

    await (fx.manager as any).resolveExplicitDuplicateMarkerTasks();

    const updated = await fx.store.getTask(duplicate.id);
    expect(updated.paused).not.toBe(true);
    expect(updated.pausedReason ?? null).toBeNull();
    // needs-replan (not null) so the card cannot look planning-finished without PROMPT
    expect(updated.status).toBe("needs-replan");
    expect(updated.sourceMetadata).toEqual(expect.objectContaining({
      nearDuplicateOf: canonicalId,
      nearDuplicateDismissed: true,
      duplicateSource: "triage-marker",
    }));
    expect(existsSync(promptPath)).toBe(false);
    expect(updated.log?.some((entry) =>
      entry.action === "Duplicate marker cleared for re-specification"
      && String(entry.outcome ?? "").includes(canonicalId),
    )).toBe(true);
  });

  it.each([
    ["dashboard user", "dashboard_ui", "needs-replan"],
    ["programmatic source", "api", "needs-replan"],
  ] as const)("handles a repeated inactive marker from a %s according to provenance", async (_label, sourceType, expectedStatus) => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "prompt" } });
    fixtures.push(fx);

    const canonical = await fx.store.createTask({ title: "Completed canonical", description: "canonical", column: "done" });
    const duplicate = await createPromptTask(fx, { id: "FN-5302", column: "triage", prompt: duplicateStub(canonical.id), sourceType });
    await fx.store.updateTask(duplicate.id, {
      sourceMetadataPatch: {
        nearDuplicateOf: canonical.id,
        duplicateSource: "triage-marker",
        nearDuplicateDismissed: true,
        duplicateMarkerClearCount: 1,
      },
    });

    await (fx.manager as any).resolveExplicitDuplicateMarkerTasks();

    const updated = await fx.store.getTask(duplicate.id);
    expect(updated.status).toBe(expectedStatus);
    expect(updated.error ?? null).toBeNull();
    expect(updated.sourceMetadata).toEqual(expect.objectContaining({ duplicateMarkerClearCount: 2 }));
  });

  it.each([
    ["user pause", { userPaused: true, paused: true, pausedReason: "manual" }],
    ["implicit user pause", { paused: true, pausedReason: null }],
    ["unrelated pause", { paused: true, pausedReason: "awaiting-approval" }],
  ])("preserves a %s while an inactive marker is encountered", async (_label, pause) => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "prompt" } });
    fixtures.push(fx);
    const duplicate = await createPromptTask(fx, { id: "FN-5301", column: "triage", prompt: duplicateStub("FN-9999") });
    await fx.store.updateTask(duplicate.id, pause);
    const promptPath = join(fx.rootDir, ".fusion", "tasks", duplicate.id, "PROMPT.md");

    await (fx.manager as any).resolveExplicitDuplicateMarkerTasks();

    const updated = await fx.store.getTask(duplicate.id);
    expect(updated.paused).toBe(true);
    expect(updated.pausedReason ?? null).toBe(pause.pausedReason ?? null);
    expect(existsSync(promptPath)).toBe(true);
  });

  it("does not re-pause a same-canonical Keep acknowledgement during maintenance", async () => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "prompt" } });
    fixtures.push(fx);

    const canonical = await fx.store.createTask({ title: "Canonical", description: "canonical", column: "todo" });
    const duplicate = await createPromptTask(fx, { id: "FN-5302", column: "triage", prompt: duplicateStub(canonical.id) });
    const promptPath = join(fx.rootDir, ".fusion", "tasks", duplicate.id, "PROMPT.md");
    await fx.store.updateTask(duplicate.id, {
      sourceMetadataPatch: { nearDuplicateOf: canonical.id.toLowerCase(), duplicateSource: "triage-marker", nearDuplicateDismissed: true },
    });

    await (fx.manager as any).resolveExplicitDuplicateMarkerTasks();

    const updated = await fx.store.getTask(duplicate.id);
    expect(updated.paused).not.toBe(true);
    expect(updated.pausedReason ?? null).toBeNull();
    expect(updated.status).toBe("needs-replan");
    expect(updated.sourceMetadata).toEqual(expect.objectContaining({
      nearDuplicateOf: canonical.id,
      nearDuplicateDismissed: true,
    }));
    expect(existsSync(promptPath)).toBe(false);
  });

  it("still closes when a marker names a different active canonical", async () => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "prompt" } });
    fixtures.push(fx);

    const originalCanonical = await fx.store.createTask({ title: "Original canonical", description: "original", column: "todo" });
    const canonical = await fx.store.createTask({ title: "New canonical", description: "new", column: "todo" });
    const duplicate = await createPromptTask(fx, { id: "FN-5303", column: "triage", prompt: duplicateStub(canonical.id) });
    await fx.store.updateTask(duplicate.id, {
      sourceMetadataPatch: { nearDuplicateOf: originalCanonical.id, duplicateSource: "triage-marker", nearDuplicateDismissed: true },
    });

    await (fx.manager as any).resolveExplicitDuplicateMarkerTasks();

    /*
    FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070): superseded expectation - a dismissal of some OTHER
    id does not earn a second prompt. A marker naming a different active canonical is still a marker naming
    a live canonical, and it closes; the prior pointer is kept in the structured union rather than rewritten.
    */
    expect(await fx.store.getTask(duplicate.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining(`DUPLICATE_CLOSED: ${canonical.id}`),
      sourceMetadata: expect.objectContaining({ duplicateOfTaskIds: [canonical.id] }),
    });
    expect((await fx.store.getTask(duplicate.id)).paused).not.toBe(true);
  });

  it("honours a standing pause instead of closing over it", async () => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "prompt" } });
    fixtures.push(fx);

    const canonical = await fx.store.createTask({ title: "Canonical", description: "canonical", column: "todo" });
    const duplicate = await createPromptTask(fx, { id: "FN-5310", column: "triage", prompt: duplicateStub(canonical.id) });
    // The shape a card carries after an earlier pass flagged it: paused, awaiting a decision.
    await fx.store.updateTask(duplicate.id, { paused: true, pausedReason: "duplicate-decision-required" });

    await (fx.manager as any).resolveExplicitDuplicateMarkerTasks();

    /*
    The closure refuses a paused row rather than writing over a hold it does not own, and the refusal is
    the honest answer here: this pause still has a decision attached to it (the banner's Keep/Delete), so
    closing the card would delete an operator's pending choice. The pause screens the card out of planning
    discovery, so the refusal is not the loop this card removes - it is a decision waiting where it is
    visible. Asserted so the two dispositions cannot silently trade places.
    */
    expect(await fx.store.getTask(duplicate.id)).toMatchObject({
      paused: true,
      pausedReason: "duplicate-decision-required",
    });
    expect((await fx.store.getTask(duplicate.id))?.error ?? null).toBeNull();
  });

  it("preserves a user pause while cleaning an acknowledged marker", async () => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "prompt" } });
    fixtures.push(fx);

    const canonical = await fx.store.createTask({ title: "Canonical", description: "canonical", column: "todo" });
    const duplicate = await createPromptTask(fx, { id: "FN-5304", column: "triage", prompt: duplicateStub(canonical.id) });
    const promptPath = join(fx.rootDir, ".fusion", "tasks", duplicate.id, "PROMPT.md");
    await fx.store.updateTask(duplicate.id, {
      paused: true,
      pausedReason: "manual",
      sourceMetadataPatch: { nearDuplicateOf: canonical.id, duplicateSource: "triage-marker", nearDuplicateDismissed: true },
    });

    await (fx.manager as any).resolveExplicitDuplicateMarkerTasks();

    expect(await fx.store.getTask(duplicate.id)).toMatchObject({ paused: true, pausedReason: "manual" });
    expect(existsSync(promptPath)).toBe(true);
  });

  it("leaves full specs untouched", async () => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "delete" } });
    fixtures.push(fx);

    const duplicate = await createPromptTask(fx, { id: "FN-5302", column: "todo", prompt: FULL_SPEC });

    await (fx.manager as any).resolveExplicitDuplicateMarkerTasks();

    expect((await fx.store.getTask(duplicate.id)).column).toBe("todo");
  });

  it("honors the disable flag", async () => {
    /*
    FNXC:WorkflowResolvedColumns 2026-07-30-21:45 (this guard could not fire):
    `triageDuplicateResolution: "delete"` is REQUIRED for this case to mean anything. Without it the
    sweep has no resolution action to take, so the duplicate survives whether the disable flag is
    honoured or ignored — the assertion held for a reason unrelated to the flag. Proven by mutation:
    forcing `enabled = true` in resolveExplicitDuplicateMarkerTasks left all 16 cases green. With the
    resolution mode set, that same mutation deletes the duplicate and this case fails.
    */
    const fx = await makeMarkerFixture({ settings: { resolveExplicitDuplicateMarkerEnabled: false, taskPrefix: "FN", triageDuplicateResolution: "delete" } as never });
    fixtures.push(fx);

    const canonical = await fx.store.createTask({ title: "Canonical", description: "canonical", column: "todo" });
    const duplicate = await createPromptTask(fx, { id: "FN-5303", column: "todo", prompt: duplicateStub(canonical.id) });

    /*
    FNXC:WorkflowResolvedColumns 2026-07-30-21:30:
    Assert the card DID NOT MOVE, rather than that it sits in a named column. The invariant this
    case owns is "the disable flag stops the sweep"; the column id was incidental, and pinning
    `triage` broke it post-U11 (that column is no longer declared, so the seed lands in the merged
    Planning column `todo`). Reading the column back BEFORE the sweep also means this cannot pass
    because the seed happened to land where the assertion looked.
    */
    const columnBefore = (await fx.store.getTask(duplicate.id)).column;

    await (fx.manager as any).resolveExplicitDuplicateMarkerTasks();

    // Survives at all (the flag blocked the delete) AND did not move.
    expect((await fx.store.getTask(duplicate.id)).column).toBe(columnBefore);
  });

  it("caps work at 50 tasks per sweep", async () => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "delete" } });
    fixtures.push(fx);

    const canonical = await fx.store.createTask({ title: "Canonical", description: "canonical", column: "todo" });
    const ids: string[] = [];
    for (let index = 0; index < 60; index += 1) {
      const task = await createPromptTask(fx, {
        id: `FN-${6000 + index}`,
        column: index % 2 === 0 ? "triage" : "todo",
        prompt: duplicateStub(canonical.id),
      });
      ids.push(task.id);
    }

    expect(await (fx.manager as any).resolveExplicitDuplicateMarkerTasks()).toBe(50);
    const remainingAfterFirst = await fx.store.listTasks({ includeArchived: false });
    expect(remainingAfterFirst.filter((task) => ids.includes(task.id))).toHaveLength(10);

    expect(await (fx.manager as any).resolveExplicitDuplicateMarkerTasks()).toBe(10);
    const remainingAfterSecond = await fx.store.listTasks({ includeArchived: false });
    expect(remainingAfterSecond.filter((task) => ids.includes(task.id))).toHaveLength(0);
  }, 20_000);

  it("fails open when one delete throws and continues processing later tasks", async () => {
    const fx = await makeMarkerFixture({ settings: { taskPrefix: "FN", triageDuplicateResolution: "delete" } });
    fixtures.push(fx);

    const canonical = await fx.store.createTask({ title: "Canonical", description: "canonical", column: "todo" });
    const first = await createPromptTask(fx, { id: "FN-5304", column: "todo", prompt: duplicateStub(canonical.id) });
    const second = await createPromptTask(fx, { id: "FN-5305", column: "todo", prompt: duplicateStub(canonical.id) });
    // Same reason as the disable-flag case: what matters is that `first` SURVIVES the thrown
    // delete, not which column it sits in.
    const firstColumnBefore = (await fx.store.getTask(first.id)).column;

    const originalDeleteTask = fx.store.deleteTask.bind(fx.store);
    const deleteSpy = vi.spyOn(fx.store, "deleteTask").mockImplementation(async (taskId, options) => {
      if (taskId === first.id) {
        throw new Error("boom");
      }
      return await originalDeleteTask(taskId, options as never);
    });

    expect(await (fx.manager as any).resolveExplicitDuplicateMarkerTasks()).toBe(1);
    expect(deleteSpy).toHaveBeenCalled();
    expect((await fx.store.getTask(first.id)).column).toBe(firstColumnBefore);
    await expect(fx.store.getTask(second.id)).rejects.toThrow(`Task ${second.id} not found`);
  });
});
