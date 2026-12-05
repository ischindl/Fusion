/*
 * FNXC:Workspace 2026-08-15-07:05:
 * Real git fixtures prove the guard sees configured main checkouts, including repos with no
 * acquired worktree; mocking status would not exercise the bypass completion previously missed.
 *
 * FNXC:WorkspaceFinalization 2026-08-27-08:42:
 * The guard's blocking subject is now COMMITS only. These cases pin both halves: uncommitted main
 * checkout entries surface as `uncommitted-only` warnings and complete, while task-attributed
 * commits and undelivered work still refuse (`main_checkout_edit` / `no_commits`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Settings, Task, TaskStore } from "@fusion/core";
import {
  commitMessageAttributesTask,
  commitPublishedToRemote,
  detectWorkspaceMainCheckoutWork,
  workspaceExecutionAnchor,
} from "../executor/workspace-main-checkout-guard.js";
import { verifyWorktreeInvariants } from "../executor/worktree-verify-invariants.js";
import { attachBareOriginAndPush, createWorkspaceFixture, hasGit, type WorkspaceFixture } from "./_workspace-fixture.js";

const describeIfGit = hasGit ? describe : describe.skip;
const settings = {} as Settings;
/** Correlation keys `createRunAuditor` injects into every row's metadata jsonb, not this emitter's. */
const AUDIT_ENVELOPE_KEYS = new Set(["phase", "source", "taskLineageId"]);

/*
FNXC:WorkspaceFinalization 2026-11-18-13:57:
RUFU-594 unit matrix for the guard's attribution predicate: the positive column is every shape the
repo already treats as authorship, the negative column is every shape that used to be enough.
The bare-ID-mention rows are the SANE-453 regression — they must stay false forever.
*/
describe("commitMessageAttributesTask", () => {
  const id = "FN-1001";

  it.each([
    ["attribution trailer", { subject: "docs: unrelated subject", body: "Free prose.\n\nFusion-Task-Id: FN-1001\n" }],
    ["indented trailer", { subject: "docs: unrelated subject", body: "  Fusion-Task-Id: FN-1001  " }],
    ["conventional scope", { subject: "fix(FN-1001): direct main edit", body: "" }],
    ["breaking-change marker", { subject: "feat(FN-1001)!: reworked CLI", body: "" }],
    ["multi-term scope", { subject: "chore(engine, FN-1001): touch guard", body: "" }],
    ["bare subject prefix", { subject: "FN-1001: direct main edit", body: "" }],
    ["case-insensitive id", { subject: "fix(fn-1001): lowercase scope", body: "" }],
  ] as const)("attributes the %s form", (_label, message) => {
    expect(commitMessageAttributesTask(message, id)).toBe(true);
  });

  it.each([
    ["cross-reference in body, other card in subject", { subject: "fix(FN-9999): cross-cutting note", body: "Supersedes the analysis in FN-1001." }],
    ["prose mention only", { subject: "docs: notes", body: "See FN-1001 for context." }],
    ["url mention", { subject: "docs: notes", body: "https://example.com/FN-1001" }],
    ["prose mentions FN-1001 in prose", { subject: "feat: unrelated change", body: "mentions FN-1001 in prose" }],
    ["foreign trailer owns the commit", { subject: "docs: notes", body: "Fusion-Task-Id: FN-9999" }],
    ["trailer name without a value", { subject: "docs: notes", body: "Fusion-Task-Id:" }],
    ["longer id in scope", { subject: "fix(FN-10011): longer id", body: "" }],
    ["suffixed id in scope", { subject: "fix(FN-1001A): suffixed id", body: "" }],
    ["longer id as subject prefix", { subject: "FN-10011: longer prefix", body: "" }],
    ["id mid-subject", { subject: "task FN-1001: mid-subject mention", body: "" }],
    ["bare type with no scope", { subject: "feat: unrelated change", body: "" }],
  ] as const)("does not attribute the %s form", (_label, message) => {
    expect(commitMessageAttributesTask(message, id)).toBe(false);
  });

  it("honours configured trailer names and escapes them as literals", () => {
    expect(commitMessageAttributesTask({ subject: "docs: x", body: "Fixes: FN-1001" }, id, ["Fixes"])).toBe(true);
    expect(commitMessageAttributesTask({ subject: "docs: x", body: "Fixes: FN-1001" }, id)).toBe(false);
    // An unescaped configured name would let `Fusion.Task-Id` match `FusionXTask-Id`.
    expect(commitMessageAttributesTask({ subject: "docs: x", body: "Fusion.Task-Id: FN-1001" }, id, ["Fusion.Task-Id"])).toBe(true);
    expect(commitMessageAttributesTask({ subject: "docs: x", body: "FusionXTask-Id: FN-1001" }, id, ["Fusion.Task-Id"])).toBe(false);
    // Blank configured entries fall back to the canonical trailer rather than matching everything.
    expect(commitMessageAttributesTask({ subject: "docs: x", body: "Fusion-Task-Id: FN-1001" }, id, ["   "])).toBe(true);
  });
});

function task(overrides: Partial<Task> = {}): Task {
  const start = new Date(Date.now() + 1_000).toISOString();
  return { id: "FN-1001", title: "guard", description: "", column: "in-progress", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: start, updatedAt: start, firstExecutionAt: start, executionStartedAt: start, ...overrides } as Task;
}

function invariantDeps(
  fixture: WorkspaceFixture,
  declaredScope: string[] = [],
  options: { recordRunAuditEvent?: ReturnType<typeof vi.fn>; runContext?: { runId: string; agentId: string; taskId: string } } = {},
) {
  return {
    rootDir: fixture.rootDir,
    store: {
      getSettings: vi.fn().mockResolvedValue(settings),
      parseFileScopeFromPrompt: vi.fn().mockResolvedValue(declaredScope),
      ...(options.recordRunAuditEvent ? { recordRunAuditEvent: options.recordRunAuditEvent } : {}),
    } as unknown as TaskStore,
    workspaceConfig: { repos: fixture.repos },
    getActiveWorktreePaths: () => [],
    getRunContextFor: () => options.runContext,
    emitWorktreeReanchoredAudit: async () => undefined,
  };
}

function addEmptyWorktree(fixture: WorkspaceFixture, repo = "repo-a"): { worktreePath: string; baseCommitSha: string } {
  const baseCommitSha = fixture.git(repo, "git rev-parse HEAD");
  const worktreePath = path.join(fixture.repoPath(repo), ".worktrees", "fn-1001");
  fixture.git(repo, `git worktree add -b fusion/fn-1001 ${worktreePath} HEAD`);
  return { worktreePath, baseCommitSha };
}

/**
 * Commit in a sub-repo's MAIN checkout with an explicit commit date (so a case can be made
 * post-anchor on demand), returning the new sha. Each `-m` becomes one paragraph, so a trailer can
 * be passed as a separate message and still land in the body where `%b` reads it.
 */
function commitInMainCheckout(fixture: WorkspaceFixture, repo: string, file: string, messages: string[], committedAt: string): string {
  writeFileSync(path.join(fixture.repoPath(repo), file), "export const marker = true;\n");
  fixture.git(repo, `git add '${file}'`);
  fixture.git(repo, `GIT_AUTHOR_DATE='${committedAt}' GIT_COMMITTER_DATE='${committedAt}' git commit ${messages.map((message) => `-m '${message}'`).join(" ")}`);
  return fixture.git(repo, "git rev-parse HEAD");
}

describeIfGit("workspace main-checkout guard", () => {
  let fixture: WorkspaceFixture;
  afterEach(() => fixture?.cleanup());

  it("reports staged, untracked, out-of-scope, and zero-acquire main-checkout edits without blocking", async () => {
    fixture = await createWorkspaceFixture();
    mkdirSync(path.join(fixture.repoPath("repo-a"), "src"), { recursive: true });
    writeFileSync(path.join(fixture.repoPath("repo-a"), "src", "outside.ts"), "export {};\n");
    fixture.git("repo-a", "git add src/outside.ts");
    mkdirSync(path.join(fixture.repoPath("repo-b"), "src"), { recursive: true });
    writeFileSync(path.join(fixture.repoPath("repo-b"), "src", "new.ts"), "export {};\n");
    const activeTask = task();
    const changed = new Date(Date.parse(activeTask.firstExecutionAt!) + 10_000);
    await import("node:fs/promises").then(({ utimes }) => Promise.all([
      utimes(path.join(fixture.repoPath("repo-a"), "src", "outside.ts"), changed, changed),
      utimes(path.join(fixture.repoPath("repo-b"), "src", "new.ts"), changed, changed),
    ]));
    const result = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, ["repo-a/docs/**"]);
    expect(result.violations).toEqual([]);
    expect(result.warnings.find((finding) => finding.repo === "repo-a" && finding.reason === "uncommitted-only")?.files).toContain("src/outside.ts");
    expect(result.warnings.find((finding) => finding.repo === "repo-b" && finding.reason === "uncommitted-only")?.files).toContain("src/new.ts");
  });

  it("treats repo-local File Scope as declared scope for a single workspace repository", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const activeTask = task();
    const file = path.join(fixture.repoPath("repo-a"), "src", "local.ts");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "export {};\n");
    const changed = new Date(Date.parse(activeTask.firstExecutionAt!) + 10_000);
    await import("node:fs/promises").then(({ utimes }) => utimes(file, changed, changed));

    const result = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, ["src/**"]);
    expect(result.violations).toEqual([]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ repo: "repo-a", files: ["src/local.ts"], reason: "uncommitted-only", evidence: "declared-scope-change" }));
  });

  it("uses firstExecutionAt instead of the later retry attempt anchor", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const first = new Date(Date.now() + 1_000).toISOString();
    mkdirSync(path.join(fixture.repoPath("repo-a"), "src"), { recursive: true });
    const retryFile = path.join(fixture.repoPath("repo-a"), "src", "retry.ts");
    writeFileSync(retryFile, "export {};\n");
    await import("node:fs/promises").then(({ utimes }) => utimes(retryFile, new Date(Date.parse(first) + 10_000), new Date(Date.parse(first) + 10_000)));
    const retry = new Date(Date.now() + 60_000).toISOString();
    const result = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, task({ firstExecutionAt: first, executionStartedAt: retry }), fixture.repos, []);
    expect(workspaceExecutionAnchor(task({ firstExecutionAt: first, executionStartedAt: retry }))).toBeLessThan(Date.parse(retry));
    expect(result.warnings[0]).toMatchObject({ repo: "repo-a", reason: "uncommitted-only", evidence: "task-era-change" });
  });

  it("completes through uncommitted main-checkout dirt but still refuses undelivered work", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const acquired = addEmptyWorktree(fixture);
    const activeTask = task({
      workspaceWorktrees: { "repo-a": { ...acquired, branch: "fusion/fn-1001" } },
    });
    const mainFile = path.join(fixture.repoPath("repo-a"), "main-checkout.ts");
    writeFileSync(mainFile, "export const bypass = true;\n");
    const changed = new Date(Date.parse(activeTask.firstExecutionAt!) + 10_000);
    await import("node:fs/promises").then(({ utimes }) => utimes(mainFile, changed, changed));

    // Work exists ONLY in the main checkout: completion is still refused, by the invariant that
    // actually proves delivery (an acquired worktree with commits) rather than by the dirt itself.
    const undelivered = await verifyWorktreeInvariants(invariantDeps(fixture), activeTask);
    expect(undelivered).toMatchObject({ ok: false, reason: "no_commits" });

    writeFileSync(path.join(acquired.worktreePath, "proper-worktree.ts"), "export const proper = true;\n");
    execSync('git config user.email "test@example.com" && git config user.name "Test" && git add proper-worktree.ts && git commit -m "feat: proper worktree edit"', { cwd: acquired.worktreePath });

    // Same dirt, delivery committed in the acquired worktree: the land path stashes and restores
    // that checkout, so completion must not stop for a state the merger is built to absorb.
    expect(await verifyWorktreeInvariants(invariantDeps(fixture), activeTask)).toEqual({ ok: true });

    unlinkSync(mainFile);
    expect(await verifyWorktreeInvariants(invariantDeps(fixture), activeTask)).toEqual({ ok: true });
  });

  it("reproduces the MRG-055 declared-scope main-checkout wedge without blocking completion", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const acquired = addEmptyWorktree(fixture);
    const activeTask = task({
      workspaceWorktrees: { "repo-a": { ...acquired, branch: "fusion/fn-1001" } },
    });
    const auditEvents = vi.fn().mockResolvedValue(undefined);
    const deps = invariantDeps(fixture, ["src/**"], {
      recordRunAuditEvent: auditEvents,
      runContext: { runId: "run-fn-1001", agentId: "agent-fn-1001", taskId: activeTask.id },
    });
    const engineFile = path.join(fixture.repoPath("repo-a"), "src", "lib", "server", "engine", "engine.ts");
    const localeFile = path.join(fixture.repoPath("repo-a"), "src", "lib", "i18n", "locales", "en.json");
    mkdirSync(path.dirname(engineFile), { recursive: true });
    mkdirSync(path.dirname(localeFile), { recursive: true });
    writeFileSync(engineFile, "export const mainCheckoutEngine = true;\n");
    writeFileSync(localeFile, '{"mainCheckout":true}\n');
    const changed = new Date(Date.parse(activeTask.firstExecutionAt!) + 10_000);
    await import("node:fs/promises").then(({ utimes }) => Promise.all([
      utimes(engineFile, changed, changed),
      utimes(localeFile, changed, changed),
    ]));

    // FNXC:WorkspaceFinalization 2026-08-27-15:50:
    // MRG-055 had delivery in its acquired worktree but status-only files matching File Scope in
    // the shared main checkout. Delivery remains independently required; status-only dirt warns.
    expect(await verifyWorktreeInvariants(deps, activeTask)).toMatchObject({ ok: false, reason: "no_commits" });

    writeFileSync(path.join(acquired.worktreePath, "delivery.ts"), "export const delivered = true;\n");
    execSync('git add delivery.ts && git commit -m "feat(FN-1001): deliver workspace change"', { cwd: acquired.worktreePath });
    auditEvents.mockClear();

    expect(await verifyWorktreeInvariants(deps, activeTask)).toEqual({ ok: true });
    expect(auditEvents).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "worktree:workspace-main-checkout-edit",
      metadata: expect.objectContaining({ outcome: "warned", reason: "uncommitted-only", evidence: "declared-scope-change" }),
    }));
    expect(auditEvents).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "worktree:workspace-main-checkout-edit",
      metadata: expect.objectContaining({ outcome: "blocked" }),
    }));

    const directCommit = path.join(fixture.repoPath("repo-a"), "direct-main.ts");
    writeFileSync(directCommit, "export const bypass = true;\n");
    fixture.git("repo-a", "git add direct-main.ts");
    fixture.git("repo-a", `GIT_AUTHOR_DATE='${changed.toISOString()}' GIT_COMMITTER_DATE='${changed.toISOString()}' git commit -m 'fix(FN-1001): direct main edit'`);

    expect(await verifyWorktreeInvariants(deps, activeTask)).toMatchObject({
      ok: false,
      reason: "main_checkout_edit",
      repo: "repo-a",
      observed: expect.stringContaining("task-attributed-commit"),
    });
  });

  it("detects clean-tree direct main commits without a base range", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const activeTask = task({ workspaceWorktrees: {} });
    const file = path.join(fixture.repoPath("repo-a"), "committed.ts");
    writeFileSync(file, "export const direct = true;\n");
    const commitDate = new Date(Date.parse(activeTask.firstExecutionAt!) + 10_000).toISOString();
    fixture.git("repo-a", "git add committed.ts");
    fixture.git("repo-a", `GIT_AUTHOR_DATE='${commitDate}' GIT_COMMITTER_DATE='${commitDate}' git commit -m 'fix(FN-1001): direct main edit'`);
    const sha = fixture.git("repo-a", "git rev-parse HEAD");
    expect(fixture.git("repo-a", "git merge-base HEAD main")).toBe(sha);

    const result = await verifyWorktreeInvariants(invariantDeps(fixture), activeTask);
    expect(result).toMatchObject({ ok: false, reason: "main_checkout_edit", repo: "repo-a" });
    expect(result.ok ? "" : result.observed).toContain(sha.slice(0, 12));
    expect(result.ok ? "" : result.observed).toContain("task-attributed-commit");
  });

  it("ignores pre-execution task-attributed commits and skips configured non-repositories", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const activeTask = task({ workspaceWorktrees: {} });
    const file = path.join(fixture.repoPath("repo-a"), "backdated.ts");
    writeFileSync(file, "export const direct = true;\n");
    fixture.git("repo-a", "git add backdated.ts");
    fixture.git("repo-a", "GIT_AUTHOR_DATE='2000-01-01T00:00:00Z' GIT_COMMITTER_DATE='2000-01-01T00:00:00Z' git commit -m 'fix(FN-1001): skewed' ");
    // This task-ID commit predates execution and is already at the recorded base. Historical
    // attribution alone must not permanently block workspace completion.
    const acquired = addEmptyWorktree(fixture);
    activeTask.workspaceWorktrees = { "repo-a": { ...acquired, branch: "fusion/fn-1001" } };
    const direct = await detectWorkspaceMainCheckoutWork(
      { rootDir: fixture.rootDir, settings }, activeTask, ["repo-a", "repo-a/not-a-repo"], [],
    );
    expect(direct.violations).not.toContainEqual(expect.objectContaining({ repo: "repo-a", evidence: "task-attributed-commit" }));
    expect(direct.skipped).toContain("repo-a/not-a-repo");
  });

  /*
  FNXC:WorkspaceFinalization 2026-08-27-16:07:
  FN-202 retains the commit-only refusal while locking every degraded main-checkout evidence path.
  Uncertain attribution must warn or skip, not revive the status-only completion wedge.
  */
  it("warns on an unresolved execution anchor without reintroducing a completion refusal", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const acquired = addEmptyWorktree(fixture);
    writeFileSync(path.join(acquired.worktreePath, "delivered.ts"), "export const delivered = true;\n");
    execSync('git add delivered.ts && git commit -m "feat(FN-1001): deliver workspace change"', { cwd: acquired.worktreePath });
    const activeTask = task({
      createdAt: "not-a-date",
      firstExecutionAt: "not-a-date",
      executionStartedAt: "not-a-date",
      workspaceWorktrees: { "repo-a": { ...acquired, branch: "fusion/fn-1001" } },
    });
    const operatorFile = path.join(fixture.repoPath("repo-a"), "operator-draft.ts");
    writeFileSync(operatorFile, "export const operatorDraft = true;\n");

    expect(workspaceExecutionAnchor(activeTask)).toBeNull();
    const evidence = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(evidence.violations).toEqual([]);
    expect(evidence.warnings).toContainEqual(expect.objectContaining({
      repo: "repo-a",
      files: ["operator-draft.ts"],
      reason: "anchor-unresolved",
    }));
    expect(await verifyWorktreeInvariants(invariantDeps(fixture), activeTask)).toEqual({ ok: true });
  });

  it("warns rather than blocks a foreign post-anchor main-checkout commit", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const acquired = addEmptyWorktree(fixture);
    writeFileSync(path.join(acquired.worktreePath, "delivered.ts"), "export const delivered = true;\n");
    execSync('git add delivered.ts && git commit -m "feat(FN-1001): deliver workspace change"', { cwd: acquired.worktreePath });
    const activeTask = task({ workspaceWorktrees: { "repo-a": { ...acquired, branch: "fusion/fn-1001" } } });
    const foreignFile = path.join(fixture.repoPath("repo-a"), "operator-commit.ts");
    writeFileSync(foreignFile, "export const operatorCommit = true;\n");
    const committedAt = new Date(Date.parse(activeTask.firstExecutionAt!) + 10_000).toISOString();
    fixture.git("repo-a", "git add operator-commit.ts");
    fixture.git("repo-a", `GIT_AUTHOR_DATE='${committedAt}' GIT_COMMITTER_DATE='${committedAt}' git commit -m 'operator: direct main edit'`);
    const sha = fixture.git("repo-a", "git rev-parse HEAD");

    const evidence = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(evidence.violations).toEqual([]);
    expect(evidence.warnings).toContainEqual(expect.objectContaining({
      repo: "repo-a",
      commits: [sha],
      reason: "pre-existing-dirt",
    }));
    expect(await verifyWorktreeInvariants(invariantDeps(fixture), activeTask)).toEqual({ ok: true });
  });

  it("warns on commit-scan failure without turning unreadable history into a refusal", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const activeTask = task();
    writeFileSync(path.join(fixture.repoPath("repo-a"), "operator-draft.ts"), "export const operatorDraft = true;\n");
    // An unborn main ref leaves status readable while `git log HEAD` fails, exercising the guard's
    // read-error fallback without mocking the production subprocess boundary.
    fixture.git("repo-a", "git update-ref -d refs/heads/main");

    const evidence = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(evidence.violations).toEqual([]);
    expect(evidence.warnings).toContainEqual(expect.objectContaining({ repo: "repo-a", reason: "commit-scan-unavailable" }));
  });

  it("skips a recorded workspace worktree that is the configured main checkout", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const activeTask = task({
      workspaceWorktrees: {
        "repo-a": {
          worktreePath: fixture.repoPath("repo-a"),
          branch: "fusion/fn-1001",
          baseCommitSha: fixture.git("repo-a", "git rev-parse HEAD"),
        },
      },
    });
    writeFileSync(path.join(fixture.repoPath("repo-a"), "operator-draft.ts"), "export const operatorDraft = true;\n");

    const evidence = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    // FNXC:WorkspaceFinalization 2026-12-04-04:45 (RUFU-653): the result gained a fourth channel
    // (`landed`, the already-landed proof) alongside the three original ones. `skipped` is unchanged:
    // a member whose configured path IS one of the card's recorded worktrees is never inspected.
    expect(evidence).toEqual({ violations: [], warnings: [], skipped: ["repo-a"], landed: [] });
  });

  it("classifies task-era deletions from their parent directory mtime", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const activeTask = task();
    const deleted = path.join(fixture.repoPath("repo-a"), "deleted.ts");
    writeFileSync(deleted, "export {};\n");
    fixture.git("repo-a", "git add deleted.ts && GIT_AUTHOR_DATE='2000-01-01T00:00:00Z' GIT_COMMITTER_DATE='2000-01-01T00:00:00Z' git commit -m baseline-deleted");
    unlinkSync(deleted);
    const parent = path.dirname(deleted);
    const changed = new Date(Date.parse(activeTask.firstExecutionAt!) + 10_000);
    await import("node:fs/promises").then(({ utimes }) => utimes(parent, changed, changed));
    const result = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(result.violations).toEqual([]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ repo: "repo-a", files: ["deleted.ts"], reason: "uncommitted-only", evidence: "task-era-change" }));
  });

  it("warns rather than blocks provably old operator dirt and ignores nested worktrees", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const file = path.join(fixture.repoPath("repo-a"), "old.txt");
    writeFileSync(file, "operator dirt\n");
    const old = new Date(Date.now() - 120_000);
    await import("node:fs/promises").then(({ utimes }) => utimes(file, old, old));
    const nested = path.join(fixture.repoPath("repo-a"), ".fusion", "worktrees", "task", "nested.ts");
    mkdirSync(path.dirname(nested), { recursive: true });
    writeFileSync(nested, "ignored\n");
    const activeTask = task({ firstExecutionAt: new Date(Date.now() + 600_000).toISOString(), executionStartedAt: new Date(Date.now() + 600_000).toISOString() });
    const result = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(result.violations).toEqual([]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ repo: "repo-a", reason: "pre-existing-dirt", files: ["old.txt"] }));
    rmSync(path.dirname(path.dirname(nested)), { recursive: true, force: true });
  });

  /*
  FNXC:WorkspaceFinalization 2026-11-18-13:57:
  RUFU-594 symptom acceptance, on the exact production shape (SANE-453): the task has NO
  `workspaceWorktrees` entry, so neither recorded landing nor recorded base ancestry can prove
  anything, and a commit whose subject belongs to ANOTHER card cross-references this card's ID in
  prose. Before the change that cross-reference alone was the whole "evidence" and `fn_task_done`
  refused with an un-actionable remedy. Both directions are asserted on ONE tree, because proving
  only the negative half would let a relaxation of the predicate pass unnoticed.
  */
  it("refuses a structurally attributed commit but never a cross-reference in another card's message", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const activeTask = task({ workspaceWorktrees: {} });
    const at = (offsetMs: number) => new Date(Date.parse(activeTask.firstExecutionAt!) + offsetMs).toISOString();
    const deps = () => invariantDeps(fixture);

    const crossReference = commitInMainCheckout(
      fixture, "repo-a", "cross-reference.ts", ["fix(FN-9999): cross-cutting note", "Supersedes the analysis in FN-1001."], at(10_000),
    );

    const crossReferencedOnly = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(crossReferencedOnly.violations).toEqual([]);
    expect(crossReferencedOnly.warnings).toContainEqual(expect.objectContaining({
      repo: "repo-a", commits: [crossReference], reason: "pre-existing-dirt",
    }));
    expect(await verifyWorktreeInvariants(deps(), activeTask)).not.toMatchObject({ reason: "main_checkout_edit" });

    // Same tree, now a commit that CARRIES the card's fingerprint in its trailer.
    const trailerCommit = commitInMainCheckout(
      fixture, "repo-a", "trailer.ts", ["docs: note for another card", "Fusion-Task-Id: FN-1001"], at(20_000),
    );
    const withTrailer = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(withTrailer.violations).toContainEqual(expect.objectContaining({
      repo: "repo-a", commits: [trailerCommit], evidence: "task-attributed-commit",
    }));
    const trailerRefusal = await verifyWorktreeInvariants(deps(), activeTask);
    expect(trailerRefusal).toMatchObject({ ok: false, reason: "main_checkout_edit", repo: "repo-a" });
    expect(trailerRefusal.ok ? "" : trailerRefusal.observed).toContain(trailerCommit.slice(0, 12));

    // And again with the bare subject-prefix shape the SANE-452 commit uses for its OWN id.
    const subjectCommit = commitInMainCheckout(fixture, "repo-a", "subject.ts", ["FN-1001: direct main edit"], at(30_000));
    const withSubjectPrefix = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(withSubjectPrefix.violations.flatMap((violation) => violation.commits)).toEqual(
      expect.arrayContaining([trailerCommit, subjectCommit]),
    );
    expect(await verifyWorktreeInvariants(deps(), activeTask)).toMatchObject({ ok: false, reason: "main_checkout_edit" });
  });

  /*
  FNXC:WorkspaceFinalization 2026-11-18-13:57:
  RUFU-594 delivery half, asserted end-to-end on a REAL remote: an attributed post-anchor commit that
  `origin/main` already contains is a `published-to-remote` WARNING, so the verdict and the
  `worktree:workspace-main-checkout-edit` row agree (no `outcome:"blocked"` row for a published-only
  card). Refusing here would demand rewriting pushed history, which is why the proof exists.
  */
  it("warns published-to-remote instead of refusing a commit the remote already has", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const activeTask = task({ workspaceWorktrees: {} });
    const published = commitInMainCheckout(fixture, "repo-a", "published.ts", ["fix(FN-1001): direct main edit"], new Date(Date.parse(activeTask.firstExecutionAt!) + 10_000).toISOString());
    attachBareOriginAndPush(fixture);

    const evidence = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(evidence.violations).toEqual([]);
    expect(evidence.warnings).toContainEqual(expect.objectContaining({
      repo: "repo-a", commits: [published], reason: "published-to-remote", evidence: "task-attributed-commit",
    }));

    const auditEvents = vi.fn().mockResolvedValue(undefined);
    const deps = invariantDeps(fixture, [], {
      recordRunAuditEvent: auditEvents,
      runContext: { runId: "run-fn-1001", agentId: "agent-fn-1001", taskId: activeTask.id },
    });
    expect(await verifyWorktreeInvariants(deps, activeTask)).not.toMatchObject({ reason: "main_checkout_edit" });
    expect(auditEvents).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "worktree:workspace-main-checkout-edit",
      metadata: expect.objectContaining({
        outcome: "warned", reason: "published-to-remote", commitCount: 1, evidence: "task-attributed-commit",
      }),
    }));
    expect(auditEvents).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "worktree:workspace-main-checkout-edit",
      metadata: expect.objectContaining({ outcome: "blocked" }),
    }));
  });

  it("proves remote containment only from a real remote-tracking ref, never from a failed probe", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const sha = fixture.git("repo-a", "git rev-parse HEAD");
    const unknownSha = "0123456789abcdef0123456789abcdef01234567";

    // No remote at all — the shape of this whole suite: nothing is proven, so refusals stay intact
    // (the "detects clean-tree direct main commits" and MRG-055 cases are the guard against widening).
    expect(await commitPublishedToRemote(sha, fixture.repoPath("repo-a"))).toBe(false);
    // A well-formed but unknown object, an unreadable directory, and a non-sha argument are each
    // NOT proven: an unknown probe never accepts delivery, so it falls through to the violation.
    expect(await commitPublishedToRemote(unknownSha, fixture.repoPath("repo-a"))).toBe(false);
    expect(await commitPublishedToRemote(sha, path.join(fixture.rootDir, "not-a-repo"))).toBe(false);
    expect(await commitPublishedToRemote("not-a-sha; rm -rf /", fixture.repoPath("repo-a"))).toBe(false);

    attachBareOriginAndPush(fixture);
    expect(await commitPublishedToRemote(sha, fixture.repoPath("repo-a"))).toBe(true);
  });

  it("keeps the recorded-base proof working for a post-anchor attributed commit the base already contains", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const activeTask = task({ workspaceWorktrees: {} });
    const committed = commitInMainCheckout(fixture, "repo-a", "predates-acquisition.ts", ["fix(FN-1001): landed before acquisition"], new Date(Date.parse(activeTask.firstExecutionAt!) + 10_000).toISOString());
    // Acquisition AFTER the commit makes its own tip a container of that commit, so base ancestry —
    // the pre-existing escape hatch — must still release it even though it is post-anchor.
    const acquired = addEmptyWorktree(fixture);
    activeTask.workspaceWorktrees = { "repo-a": { ...acquired, branch: "fusion/fn-1001" } };

    const evidence = await detectWorkspaceMainCheckoutWork({ rootDir: fixture.rootDir, settings }, activeTask, fixture.repos, []);
    expect(evidence.violations).toEqual([]);
    expect(evidence.warnings.filter((warning) => warning.commits.includes(committed))).toEqual([]);
  });

  /*
  FNXC:WorkspaceFinalization 2026-12-04-05:20 (RUFU-653):
  The fourth outcome of `worktree:workspace-main-checkout-edit` gets the same row/behaviour agreement
  RUFU-594 demanded of the third: an already-landed card must produce exactly one `already-landed` row
  and no `blocked` row, and the row's metadata must stay inside the family's closed set — ids, counts,
  fixed enums. The tips the containment was measured against and the checkout path belong to the card's
  History line, never to this row (AGENTS.md § FN-9058: "never paths, file content, or commit prose"),
  so the assertion is on the KEY SET, not just on the values that happen to be present.
  */
  it("emits the closed-value-set already-landed row and no blocked row for a landed member", async () => {
    fixture = await createWorkspaceFixture(["repo-a"]);
    const baseCommitSha = fixture.git("repo-a", "git rev-parse HEAD");
    const worktreePath = path.join(fixture.repoPath("repo-a"), ".worktrees", "fn-1001");
    fixture.git("repo-a", `git worktree add -b fusion/fn-1001 '${worktreePath}' HEAD`);
    writeFileSync(path.join(worktreePath, "delivery.ts"), "export const delivered = true;\n");
    execSync('git add delivery.ts && git commit -m "fix(FN-1001): deliver in the acquired worktree"', { cwd: worktreePath });
    // The member's main checkout merges the branch, attributed in subject position, and the branch
    // catches up to the merge commit — SANE-400's on-disk shape, with no remote attached.
    fixture.git("repo-a", "git merge --no-ff fusion/fn-1001 -m 'fix(FN-1001): merge the delivery'");
    const mergedSha = fixture.git("repo-a", "git rev-parse HEAD");
    fixture.git("repo-a", `git -C '${worktreePath}' merge --ff-only ${mergedSha}`);

    const activeTask = task({ workspaceWorktrees: { "repo-a": { worktreePath, baseCommitSha, branch: "fusion/fn-1001" } } });
    const auditEvents = vi.fn().mockResolvedValue(undefined);
    const deps = invariantDeps(fixture, [], {
      recordRunAuditEvent: auditEvents,
      runContext: { runId: "run-fn-1001", agentId: "agent-fn-1001", taskId: activeTask.id },
    });

    const landedRows = () => auditEvents.mock.calls
      .map(([event]) => event as { mutationType: string; metadata: Record<string, unknown> })
      .filter((event) => event.mutationType === "worktree:workspace-main-checkout-edit" && event.metadata.outcome === "already-landed");

    // Each attributed commit is one landed finding, so the row is per-commit: the merge commit and the
    // content commit it brought in are both contained in the branch tip and in this checkout's HEAD.
    expect(await verifyWorktreeInvariants(deps, activeTask)).toMatchObject({
      ok: true,
      mainCheckoutLanded: { repos: ["repo-a"], repoCount: 1, commitCount: 2, checkoutSource: "workspace-root-join" },
    });
    const rows = landedRows();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.metadata).toEqual(expect.objectContaining({
        taskId: "FN-1001", repo: "repo-a", commitCount: 1, outcome: "already-landed", checkoutSource: "workspace-root-join",
      }));
      // `createRunAuditor` stamps its own correlation envelope (phase/source/taskLineageId) onto every
      // row, so the closed-set claim is about the keys THIS emitter authors.
      const authored = Object.keys(row.metadata).filter((key) => !AUDIT_ENVELOPE_KEYS.has(key)).sort();
      expect(authored).toEqual(
        ["checkoutSource", "commitCount", "fileCount", "outcome", "repo", "taskId", "taskDoneRetryCount"].sort(),
      );
    }
    // No commit sha and no checkout path may reach the row; the History line is where those belong.
    const serialized = JSON.stringify(rows.map((row) => row.metadata));
    expect(serialized).not.toContain(fixture.repoPath("repo-a"));
    expect(serialized).not.toContain(fixture.git("repo-a", "git rev-parse HEAD"));
    expect(auditEvents).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "worktree:workspace-main-checkout-edit",
      metadata: expect.objectContaining({ outcome: "blocked" }),
    }));
  });
});
