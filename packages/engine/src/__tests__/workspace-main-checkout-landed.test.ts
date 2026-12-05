/*
 * FNXC:WorkspaceFinalization 2026-12-04-03:10 (RUFU-653):
 * SANE-400 is the measured shape this file owns: a workspace card whose work is fully contained in
 * BOTH its acquired `fusion/<id>` branch and the member's main checkout, in a repository that was
 * never pushed anywhere. The main-checkout completion guard knew only two answers for an attributed
 * commit — undelivered (refuse) or contained in a remote-tracking ref (warn) — so a LOCAL merge
 * commit in a remote-less repository got the refusal
 * `main_checkout_edit — move it onto the acquired fusion/<id> worktree branch, restore the main
 * checkout`, a remedy already satisfied and partly operator-only: the commit is on both branches and
 * the merge cannot be undone by the agent. AGENTS.md forbids a refusal whose only remedy is an
 * operator action addressed to the agent, which is why the narrowing that removed `uncommitted-only`
 * refusals exists. The fourth delivery proof — containment in the acquired branch tip AND the member
 * main checkout HEAD — is what these tests pin, together with the two rules that keep it honest:
 * a commit on `main` that is NOT on the task branch is a real bypass and still refuses (the
 * anti-weakening guard), and a probe that cannot answer is `unproven`, never landed.
 *
 * Real git throughout: `createWorkspaceFixture` builds genuine repositories under a non-git root and
 * no case mocks a git answer, because every failure mode here IS a git answer.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { commitContainedInRef, detectWorkspaceMainCheckoutWork } from "../executor/workspace-main-checkout-guard.js";
import { verifyWorktreeInvariants } from "../executor/worktree-verify-invariants.js";
import { attachBareOriginAndPush, createWorkspaceFixture, hasGit, type WorkspaceFixture } from "./_workspace-fixture.js";

const describeIfGit = hasGit ? describe : describe.skip;
const settings = {} as Settings;
const TASK_ID = "RUFU-653";

function task(overrides: Partial<Task> = {}): Task {
  // The anchor is `firstExecutionAt` minus a 5 s clock tolerance, so a commit stamped "now" by git's
  // default committer date is post-anchor against a start stamped just after process start.
  const start = new Date(Date.now() + 1_000).toISOString();
  return {
    id: TASK_ID, title: "already landed", description: "", column: "in-progress", dependencies: [], steps: [],
    currentStep: 0, log: [], createdAt: start, updatedAt: start, firstExecutionAt: start, executionStartedAt: start,
    ...overrides,
  } as Task;
}

function guardDeps(fixture: WorkspaceFixture) {
  return { rootDir: fixture.rootDir, settings };
}

function invariantDeps(fixture: WorkspaceFixture, declaredScope: string[] = []) {
  return {
    rootDir: fixture.rootDir,
    store: {
      getSettings: vi.fn().mockResolvedValue(settings),
      parseFileScopeFromPrompt: vi.fn().mockResolvedValue(declaredScope),
    } as unknown as TaskStore,
    workspaceConfig: { repos: fixture.repos },
    getActiveWorktreePaths: () => [],
    getRunContextFor: () => undefined,
    emitWorktreeReanchoredAudit: async () => undefined,
  };
}

/**
 * Builds the SANE-400 state in one repository: the task's content commit lives on the acquired
 * branch, the member's main checkout holds a STRUCTURALLY attributed merge commit for that branch,
 * and the branch tip ends at the very same commit as main's HEAD — which is how the card was found
 * on disk (worktree HEAD 1c35685, member main HEAD 1c35685, the merge commit an ancestor of both).
 *
 * Two fixture rules are load-bearing and each one silences a different half of the symptom:
 * - the merge subject MUST carry the task ID in subject position (`fix(RUFU-653): …`); since RUFU-594
 *   a bare ID mention in a body is not attribution, and an unattributed commit yields no violation
 *   at all — the test would pass for the wrong reason;
 * - NO remote may be attached or pushed. A commit reachable from `refs/remotes/` is downgraded to a
 *   `published-to-remote` warning by RUFU-594's third proof, and the card would never reach the
 *   refusal this fourth proof replaces.
 */
async function landTheWorkInMainCheckout(fixture: WorkspaceFixture, repo: string, branch: string) {
  const acquired = fixture.createLinkedTaskWorktree(repo, branch);
  const baseCommitSha = acquired.baseCommitSha;
  writeFileSync(path.join(acquired.worktreePath, "landed-proof.ts"), `export const landed = true;\n`);
  fixture.git(repo, `git -C '${acquired.worktreePath}' add landed-proof.ts`);
  fixture.git(repo, [
    `git -C '${acquired.worktreePath}' config user.email "test@example.com"`,
    `git -C '${acquired.worktreePath}' config user.name "Test"`,
    `git -C '${acquired.worktreePath}' commit -m 'fix(${TASK_ID}): prove the already-landed guard'`,
  ].join(" && "));

  // The content commit the branch carried before the merge (also attributed, also contained in both).
  const contentSha = fixture.git(repo, `git -C '${acquired.worktreePath}' rev-parse HEAD`);
  // The attributed merge commit lands on the member's main checkout…
  fixture.git(repo, `git merge --no-ff ${branch} -m 'fix(${TASK_ID}): merge the already-landed proof'`);
  const landedSha = fixture.git(repo, "git rev-parse HEAD");
  // …and the acquired branch ends up AT that commit, exactly as SANE-400's did (branch tip == main HEAD).
  fixture.git(repo, `git -C '${acquired.worktreePath}' merge --ff-only ${landedSha}`);
  return { acquired: { ...acquired, baseCommitSha }, landedSha, contentSha };
}

describeIfGit("workspace main-checkout guard: already-landed containment (RUFU-653)", () => {
  let fixture: WorkspaceFixture;

  afterEach(() => {
    fixture?.cleanup();
  });

  it("classifies an attributed commit contained in both branch tip and main HEAD as landed, not as an edit", async () => {
    fixture = await createWorkspaceFixture(["lager-2026", "lager-manager"]);
    const branch = `fusion/${TASK_ID}`;
    const { acquired, landedSha, contentSha } = await landTheWorkInMainCheckout(fixture, "lager-2026", branch);
    const activeTask = task({ workspaceWorktrees: { "lager-2026": { ...acquired, branch } } });

    // The two containment facts the refusal claims are unsatisfiable, measured before the verdict:
    // the commit IS an ancestor of the acquired branch, the branch tip IS main's HEAD, and nothing was
    // ever pushed. A red below therefore means the guard lacks the fourth proof — a red from missing
    // attribution or from an attached remote would present differently (no violation at all, or a
    // `published-to-remote` warning), which is why the guard's own evidence token is asserted too.
    expect(fixture.git("lager-2026", `git merge-base --is-ancestor ${landedSha} ${branch}`)).toBe("");
    expect(fixture.git("lager-2026", "git rev-parse HEAD")).toBe(fixture.git("lager-2026", `git rev-parse ${branch}`));
    expect(existsSync(path.join(fixture.rootDir, ".remotes"))).toBe(false);

    const guard = await detectWorkspaceMainCheckoutWork(guardDeps(fixture), activeTask, fixture.repos, []);
    // `toEqual([])` rather than a length check so a red prints the guard's own `evidence` token — the
    // difference between "the guard lacks the fourth proof" and a fixture that never attributed.
    expect(guard.violations).toEqual([]);
    expect(guard.landed.map((finding) => finding.commits).flat().sort()).toEqual([landedSha, contentSha].sort());
    expect(guard.landed.map((finding) => finding.evidence)).toEqual(["task-attributed-commit", "task-attributed-commit"]);

    const result = await verifyWorktreeInvariants(invariantDeps(fixture), activeTask);
    expect(result).toMatchObject({ ok: true, mainCheckoutLanded: { repos: ["lager-2026"], repoCount: 1, commitCount: 2 } });
  });

  it("still refuses an attributed commit that is on main but NOT on the task branch (no collapse)", async () => {
    fixture = await createWorkspaceFixture(["lager-2026", "lager-manager"]);
    const branch = `fusion/${TASK_ID}`;
    const acquired = fixture.createLinkedTaskWorktree("lager-2026", branch);
    const activeTask = task({ workspaceWorktrees: { "lager-2026": { ...acquired, branch } } });

    // A genuine bypass: authored straight into the shared checkout, never reaching fusion/<id>.
    writeFileSync(path.join(fixture.repoPath("lager-2026"), "bypass.ts"), "export const bypass = true;\n");
    fixture.git("lager-2026", "git add bypass.ts");
    fixture.git("lager-2026", `git commit -m 'fix(${TASK_ID}): bypass that never reached the branch'`);
    const bypassSha = fixture.git("lager-2026", "git rev-parse HEAD");

    const guard = await detectWorkspaceMainCheckoutWork(guardDeps(fixture), activeTask, fixture.repos, []);
    expect(guard.violations.map((finding) => finding.commits[0])).toContain(bypassSha);
    expect(guard.violations.map((finding) => finding.evidence)).toContain("task-attributed-commit");
    expect(guard.landed).toHaveLength(0);
    await expect(verifyWorktreeInvariants(invariantDeps(fixture), activeTask)).resolves.toMatchObject({
      ok: false, reason: "main_checkout_edit", repo: "lager-2026",
    });
  });

  it("fails closed when the task branch tip cannot be read — unproven is never landed", async () => {
    fixture = await createWorkspaceFixture(["lager-2026", "lager-manager"]);
    const branch = `fusion/${TASK_ID}`;
    const { acquired, landedSha } = await landTheWorkInMainCheckout(fixture, "lager-2026", branch);
    const activeTask = task({ workspaceWorktrees: { "lager-2026": { ...acquired, branch } } });

    // Remove the worktree and its ref: the containment probe can no longer be asked at all.
    fixture.git("lager-2026", `git worktree remove --force '${acquired.worktreePath}'`);
    fixture.git("lager-2026", `git branch -D ${branch}`);

    const guard = await detectWorkspaceMainCheckoutWork(guardDeps(fixture), activeTask, fixture.repos, []);
    expect(guard.violations.map((finding) => finding.commits[0])).toContain(landedSha);
    expect(guard.violations.map((finding) => finding.evidence)).toContain("task-attributed-commit");
    expect(guard.landed).toHaveLength(0);
    await expect(verifyWorktreeInvariants(invariantDeps(fixture), activeTask)).resolves.toMatchObject({
      ok: false, reason: "main_checkout_edit",
    });
  });

  it("keeps the cheaper published-to-remote warning as the answer when the commit is also pushed", async () => {
    fixture = await createWorkspaceFixture(["lager-2026", "lager-manager"]);
    const branch = `fusion/${TASK_ID}`;
    const { acquired } = await landTheWorkInMainCheckout(fixture, "lager-2026", branch);
    const activeTask = task({ workspaceWorktrees: { "lager-2026": { ...acquired, branch } } });
    attachBareOriginAndPush(fixture, "lager-2026");

    const guard = await detectWorkspaceMainCheckoutWork(guardDeps(fixture), activeTask, fixture.repos, []);
    expect(guard.warnings.map((warning) => warning.reason)).toContain("published-to-remote");
    expect(guard.violations).toHaveLength(0);
    // The cheaper proof wins: no second finding for the same commit from the landed arm.
    expect(guard.landed).toHaveLength(0);
    await expect(verifyWorktreeInvariants(invariantDeps(fixture), activeTask)).resolves.toEqual({ ok: true });
  });

  it("discharges a card whose every member is landed (lager-2026 + lager-manager)", async () => {
    fixture = await createWorkspaceFixture(["lager-2026", "lager-manager"]);
    const branch = `fusion/${TASK_ID}`;
    const first = await landTheWorkInMainCheckout(fixture, "lager-2026", branch);
    const second = await landTheWorkInMainCheckout(fixture, "lager-manager", branch);
    const activeTask = task({
      workspaceWorktrees: {
        "lager-2026": { ...first.acquired, branch },
        "lager-manager": { ...second.acquired, branch },
      },
    });

    const guard = await detectWorkspaceMainCheckoutWork(guardDeps(fixture), activeTask, fixture.repos, []);
    expect(guard.violations).toHaveLength(0);
    expect([...new Set(guard.landed.map((finding) => finding.repo))].sort()).toEqual(["lager-2026", "lager-manager"]);
    await expect(verifyWorktreeInvariants(invariantDeps(fixture), activeTask)).resolves.toMatchObject({
      ok: true,
      mainCheckoutLanded: { repos: ["lager-2026", "lager-manager"], repoCount: 2, commitCount: 4 },
    });
  });
  /*
  FNXC:WorkspaceFinalization 2026-12-05-02:45 (RUFU-653 review F5):
  Both containment probes interpolate the ref into a SINGLE-QUOTED argument string handed to
  `promisify(exec)`, and git accepts a quote, a semicolon and a redirect sign inside a refname. So a
  ref name is a shell-syntax carrier, not only a git argument: `isProbeableRef` refuses the shell
  metacharacters on top of git's own set. A RED run here means the probe handed shell syntax to sh -
  the redirect target appears on disk and the answer comes back "ancestor", a landing fabricated from
  a branch name.
  */
  it("refuses a ref name that would escape the probe shell quoting - fail closed, never execute", async () => {
    fixture = await createWorkspaceFixture(["lager-2026", "lager-manager"]);
    const branch = `fusion/${TASK_ID}`;
    const { acquired, landedSha } = await landTheWorkInMainCheckout(fixture, "lager-2026", branch);
    const marker = path.join(fixture.rootDir, "shell-escape-marker");
    // No spaces anywhere: a space is refused by git's own ref rules, so a payload that used one
    // would prove nothing about the shell. A redirect needs no command word and no separator.
    const hostileRef = `fusion/x';>${marker};#`;

    expect(await commitContainedInRef(fixture.repoPath("lager-2026"), landedSha, hostileRef)).toBe("unproven");
    expect(existsSync(marker)).toBe(false);

    // Guard level: a ref refused for safety is an UNREADABLE ref, so the card keeps its refusal and
    // the other probe path (`gitRevParse`, reached first inside the landed arm) executes nothing either.
    const activeTask = task({ workspaceWorktrees: { "lager-2026": { ...acquired, branch: hostileRef } } });
    const guard = await detectWorkspaceMainCheckoutWork(guardDeps(fixture), activeTask, fixture.repos, []);
    expect(guard.landed).toHaveLength(0);
    expect(guard.violations.map((finding) => finding.evidence)).toContain("task-attributed-commit");
    expect(existsSync(marker)).toBe(false);
  });
});
