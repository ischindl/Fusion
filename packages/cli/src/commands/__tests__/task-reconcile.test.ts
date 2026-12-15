/*
FNXC:MergeRebuild0919 2026-09-19-21:45:
Both lines added this file with the same three cases; only the mock surface differs, so the merge is a union keyed to
what the MERGED `../task.js` actually imports. Ours owns the `@fusion/engine` list, and canonical's
extra module stubs (`createLocalStore` on project-context, `../../output.js`, `../node.js`) stay so module load can
never reach real output formatting or node-lookup code.

FNXC:ForkedProductLine 2026-12-02-13:25 (RUFU-564):
Correction to the note above — `installBaselineArchiveWorktreeDisposer` is named again because RUFU-564 re-adopted
upstream's task archiving (commit d3204c1eeb had removed the call site on this line after misreading upstream's
FN-9187 archive HARDENING as an upstream removal). The list stays a union over what `../task.js` imports.
*/
import { afterEach, describe, expect, it, vi } from "vitest";

const reconcile = vi.hoisted(() => vi.fn());
const close = vi.hoisted(() => vi.fn(async () => undefined));
/*
FNXC:HostDotenvBackendGuard 2026-12-07-23:20 (RUFU-795):
`resolveProject` and `createLocalStore` become per-test controllable so the silent-nil-effect cases can
make the primary resolution fail (a `startup-factory:` failure, the exact shape RUFU-795 measured) and
either let the cwd fallback succeed or fail with it. The default resolution carries a `projectName` so
the target line the command now prints before every store read is assertable.
*/
const resolveProject = vi.hoisted(() => vi.fn(async () => ({ store: {}, projectPath: "/project", projectName: "test-project" })));
const createLocalStore = vi.hoisted(() => vi.fn());

vi.mock("@fusion/core", () => ({
  COLUMNS: [], COLUMN_LABELS: {}, MAX_TASK_MESSAGE_LENGTH: 10_000,
  TaskStore: vi.fn(), CentralCore: vi.fn(),
  /*
  FNXC:MockSurfaceCompleteness 2026-12-02-13:25 (RUFU-564):
  `../task.js` evaluates `const liveOperatorChatCarryProbe = { ..., readCarry: readOperatorChatCarry }` at module scope
  (added by RUFU-1270), so importing the module READS that barrel export and a mock that does not name it throws
  `No "readOperatorChatCarry" export is defined on the "@fusion/core" mock` — a collection error that leaves the file
  with zero executed cases (measured red at base b8b1552a6c, before this card's diff). The probe never runs on the
  reconcile path, so the stub only has to exist.
  */
  readOperatorChatCarry: vi.fn(async () => null),
  /*
  FNXC:HostDotenvBackendGuard 2026-12-07-23:20 (RUFU-795):
  `runTaskReconcile` announces the resolved backend on stderr before any store read; both helpers it
  calls from the core barrel must be named by the mock or the announce throws the mock's own export
  error and every case fails before reconciliation is reached.
  */
  resolveBackend: vi.fn(() => ({ mode: "embedded", runtimeUrl: null, migrationUrl: null, migrationUrlOverridden: false, directSessionUrl: null, directSessionProvenance: null })),
  describeBackendForLog: vi.fn(() => "embedded backend resolved (DATABASE_URL unset) — embedded lifecycle will provide the connection"),
}));
vi.mock("@fusion/engine", () => ({
  // FNXC:ForkedProductLine 2026-11-22-05:10 (RUFU-564): `commands/task.ts` imports the archive worktree-disposer
  // installer again, and check-mock-completeness requires every engine import of a mocked module to be named. It
  // is not called on this path; the stub keeps the barrel mock complete.
  installBaselineArchiveWorktreeDisposer: vi.fn(),
  SelfHealingManager: class {
    reconcileLandedReviewTask = reconcile;
    /*
    FNXC:MockSurfaceCompleteness 2026-12-02-13:30 (RUFU-564):
    `runTaskReconcile` asks the landed-truth question BEFORE reconciling (RUFU-702, `task.ts`: `describeLandedTruth(id)`),
    and the call site is NOT inside the flag branch, so a mocked manager that only names
    `reconcileLandedReviewTask` throws `TypeError: manager.describeLandedTruth is not a function` on every case
    (measured: 11 failed cases at base b8b1552a6c once the barrel mock above is complete). The fake context holds no
    task row, so the faithful answer is the engine's own "no such card" verdict, `{ state: "not-found" }`, which the
    command treats as "nothing to disprove" and proceeds to reconcile.
    */
    describeLandedTruth = vi.fn(async () => ({ state: "not-found" as const }));
  },
  admitTaskToWip: vi.fn(),
  isFirstPlanningToWipAdmission: vi.fn(),
  isInReviewMissingWorktreeSessionStartFailure: vi.fn(),
  planTaskWorktreePath: vi.fn(),
  isFailedNoVerdictPreMergeReviewResult: vi.fn(() => false),
  runAiMerge: vi.fn(),
  landWorkspaceTask: vi.fn(),
  withWorkspaceMergeDispatchLease: vi.fn(),
  clearOwnedMergeStamp: vi.fn(),
  reconcileUnownedStaleMergeStamp: vi.fn(),
  // FNXC:MergeLandedRefVerdict 2026-11-28-07:45 (RUFU-1112): `commands/task.ts` imports the landed-ref verdict and the branch resolvers it measures with; the engine barrel mock must name every import.
  resolveIntegrationBranch: vi.fn(async () => "main"),
  resolveProjectNamespace: vi.fn(() => null),
  readLandedRefVanishedVerdict: vi.fn(),
}));
vi.mock("../../project-context.js", () => ({
  resolveProject,
  createLocalStore,
  closeProjectStore: close,
  // FNXC:HostDotenvBackendGuard 2026-12-07-23:20 (RUFU-795): the fallback path calls this; a named stub keeps the barrel mock complete.
  asLocalProjectContext: vi.fn((store: unknown) => ({ store, projectPath: "/local-fallback", projectName: "local-fallback" })),
}));
vi.mock("../../lock-retry.js", () => ({ retryOnLock: async (body: () => unknown) => body(), LockRetryExhaustedError: class extends Error {} }));
vi.mock("../../output.js", () => ({ promptOutputStream: vi.fn(), result: vi.fn() }));
vi.mock("../node.js", () => ({ findNodeByNameOrId: vi.fn() }));
vi.mock("@fusion/dashboard", () => ({}));
vi.mock("@fusion/dashboard/planning", () => ({}));
vi.mock("@fusion/core/gh-cli", () => ({}));
vi.mock("node:readline/promises", () => ({ createInterface: vi.fn() }));
vi.mock("node:fs", () => ({ watchFile: vi.fn(), unwatchFile: vi.fn(), statSync: vi.fn(), existsSync: vi.fn(), readFileSync: vi.fn() }));

import { runTaskReconcile } from "../task.js";

describe("runTaskReconcile", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);

  afterEach(() => {
    reconcile.mockReset(); close.mockClear(); log.mockClear(); error.mockClear(); exit.mockClear();
    resolveProject.mockClear(); createLocalStore.mockReset();
  });

  it("uses the shared manual reconciliation fence and reports landing", async () => {
    reconcile.mockResolvedValue({ outcome: "reconciled", sha: "abc123", strategy: "trailer", baseBranch: "main" });
    await runTaskReconcile("FN-9304", "project");
    expect(reconcile).toHaveBeenCalledWith("FN-9304", { source: "manual", requireAutoMergeEligible: false });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("abc123"));
  });

  it("reports a resumed post-merge gate as successful recovery", async () => {
    reconcile.mockResolvedValue({ outcome: "resumed", gateId: "post-merge-verification" });
    await expect(runTaskReconcile("FN-9442", "project")).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("post-merge-verification"));
    expect(exit).not.toHaveBeenCalled();
  });

  it("reports an already-complete card as a successful no-op", async () => {
    reconcile.mockResolvedValue({ outcome: "already-complete" });
    await expect(runTaskReconcile("FN-9304", "project")).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("already complete"));
    expect(exit).not.toHaveBeenCalled();
  });

  /*
  FNXC:WorkspaceLandedReconcile 2026-11-01-08:27 (RUFU-357):
  The commit-free discharge must read differently from the singular success: no SHA claim, every
  repository named with its basis and base, and "no commit authored" stated — the operator needs to
  know the card completed without anything ever being merged.
  */
  it("renders the workspace discharge without claiming a commit", async () => {
    reconcile.mockResolvedValue({
      outcome: "workspace-discharged",
      repoCount: 3,
      dischargedCount: 3,
      repos: [
        { repo: "saneca", basis: "zero-ahead", baseBranch: "main", branchTipSha: "aaaa1111aaaa1111" },
        { repo: "lager-manager", basis: "zero-ahead", baseBranch: "main", branchTipSha: "bbbb2222bbbb2222" },
        { repo: "lager-2026", basis: "landed", baseBranch: "main", landedSha: "cccc3333cccc3333" },
      ],
    });
    await expect(runTaskReconcile("SANE-454", "project")).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("3/3 repositories proven commit-free"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("lager-2026 landed at cccc3333 on main"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no commit authored"));
    expect(exit).not.toHaveBeenCalled();
  });

  /*
  FNXC:WorkspaceLandedReconcile 2026-11-01-08:27 (RUFU-357):
  The RUFU-357 defect verbatim: the refusal could only ever say `workspace`. The unconfirmed refusal
  now names every repository with its basis and — where git counted them — its unique commits, while
  the mergeConfirmed class keeps the bare sentence byte-identically.
  */
  /*
  FNXC:ZeroCommitWorkspaceDelivery 2026-11-14-02:10 (RUFU-599):
  The closeout on a RECORDED delivery must read differently from the discharge this run measured: no base
  branch was resolved here, the basis words are the land lane's, and the sentence has to say out loud that
  no gate was waived — the operator's one cue that this is a delivery verdict, not an approval.
  */
  it("renders the recorded-delivery closeout without inventing a base branch or a waiver", async () => {
    reconcile.mockResolvedValue({
      outcome: "workspace-delivery-closed",
      repoCount: 3,
      dischargedCount: 2,
      repos: [
        { repo: "saneca", basis: "zero-ahead" },
        { repo: "lager-manager", basis: "zero-ahead" },
        { repo: "lager-2026", basis: "absent" },
      ],
    });
    await expect(runTaskReconcile("SANE-482", "project")).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("recorded commit-free workspace delivery"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("2/3 repositories proven zero-ahead"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("lager-2026 absent"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no gate waived"));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("on main"));
    expect(exit).not.toHaveBeenCalled();
  });

  it("names every repository in the widened workspace refusal", async () => {
    reconcile.mockResolvedValue({
      outcome: "ineligible",
      reason: "workspace",
      repos: [
        { repo: "lager-2026", basis: "ahead", uniqueCommitCount: 1 },
        { repo: "lager-manager", basis: "zero-ahead", uniqueCommitCount: 0 },
      ],
    });
    await expect(runTaskReconcile("SANE-463", "project")).rejects.toThrow("exit:1");
    expect(error).toHaveBeenCalledWith("Cannot reconcile SANE-463: workspace (lager-2026 ahead 1; lager-manager zero-ahead).");
    expect(close).toHaveBeenCalled();
  });

  it("keeps the merge-confirmed workspace refusal sentence bare", async () => {
    reconcile.mockResolvedValue({ outcome: "ineligible", reason: "workspace" });
    await expect(runTaskReconcile("SANE-452", "project")).rejects.toThrow("exit:1");
    expect(error).toHaveBeenCalledWith("Cannot reconcile SANE-452: workspace.");
  });

  /*
  FNXC:ZeroCommitWorkspaceDelivery 2026-11-02-19:54 (RUFU-451):
  The obligation-free refusal names NO repository — the card declared none — so there is no `repos` detail to
  print, and a bare code would read as a broken tool rather than as the door's answer. The union widened by
  this code, so the surface that has to carry it is this one: the operator's own terminal.
  */
  it("explains the obligation-free refusal instead of printing a bare code", async () => {
    reconcile.mockResolvedValue({ outcome: "ineligible", reason: "workspace-obligation-free-unproven" });
    await expect(runTaskReconcile("SANE-509", "project")).rejects.toThrow("exit:1");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("zero-commit delivery door refused"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("See this task's History"));
    expect(close).toHaveBeenCalled();
  });

  /*
  FNXC:MissingGateStallParkRecovery 2026-12-12-23:56 (RUFU-656):
  The bare never-ran sentence used to fall through to the generic token tail, so the operator saw
  `workflow-approval-blocked` and nothing else for the exact class they have to act on. Since RUFU-656 the
  engine's carrier recovers the never-ran gate through the canonical finder, and this arm prints the
  formatted sentence: the gate id, the canonical `missing` state, and "it has no result row at all" — never
  a fabricated status or verdict.
  */
  it("names the never-ran gate when the door refused with the bare never-ran sentence", async () => {
    reconcile.mockResolvedValue({
      outcome: "ineligible",
      reason: "workflow-approval-blocked",
      approvalDetail: { gateId: "code-review", gateState: "missing" },
    });

    await expect(runTaskReconcile("RUFU-656", "project")).rejects.toThrow("exit:1");

    expect(error).toHaveBeenCalledWith(expect.stringContaining("required pre-merge gate 'code-review' is missing"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("it has no result row at all"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("run 'code-review'"));
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("workflow-approval-blocked"));
    expect(close).toHaveBeenCalled();
  });

  /*
  FNXC:LandedReviewReconcile 2026-12-04-06:55 (RUFU-653):
  `fn task reconcile <id>` on an id no board read resolves used to fall to the generic ineligible tail and
  print the word `not-in-review` — a sentence about a lane, for a row that exists nowhere, and often the
  operator's only answer about a possibly-deleted card. The named arm says which of the two happened (no row)
  and where the surviving question is answered; the guard rails below keep it from becoming a second success
  arm: exit 1, nothing on stdout, and the lane token gone from this class.
  */
  it("names a missing card as missing instead of claiming it sits in a lane", async () => {
    reconcile.mockResolvedValue({ outcome: "ineligible", reason: "task-not-found" });

    await expect(runTaskReconcile("RUFU-653", "project")).rejects.toThrow("exit:1");

    expect(error).toHaveBeenCalledWith(expect.stringContaining("no task row exists for this id"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Nothing was moved or written"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("RUFU-653"));
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("not-in-review"));
    expect(log).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it.each([
    [{ outcome: "not-landed", baseBranch: "main" }, "never fabricates an approval"],
    [{ outcome: "raced", reason: "task-state-changed" }, "changed while reconciling"],
    [{ outcome: "ineligible", reason: "checkout-leased" }, "something is still working"],
  ])("refuses unsafe result %# without mutating", async (result, message) => {
    reconcile.mockResolvedValue(result);
    await expect(runTaskReconcile("FN-9304", "project")).rejects.toThrow("exit:1");
    expect(error).toHaveBeenCalledWith(expect.stringContaining(message as string));
    expect(close).toHaveBeenCalled();
  });

  /*
  FNXC:HostDotenvBackendGuard 2026-12-13-00:00 (RUFU-795, unified by RUFU-997):
  The third operator channel of RUFU-795: the target line (project routing) plus the resolved backend
  go to stderr BEFORE any store read, on every outcome — their absence is itself the evidence that
  the process died before resolution, and a refusal after this point always names which project and
  which backend it worked against. RUFU-997 REPLACED the ad-hoc `Reconcile target backend:` line with
  the unified `Board:` line the write gate prints from the BOOTED context backend, so these cases now
  supply a context carrying an embedded-shaped `backend` (the default mock carries none, and an
  unknown backend prints no line by design) and assert the unified line instead. The embedded probe
  fails open here: the file-level `node:fs` mock makes `existsSync` return undefined, so the foreign-tree
  gate returns null and only the announce is observable.
  */
  const embeddedBackend = () => ({
    mode: "embedded" as const,
    runtimeUrl: null,
    migrationUrl: null,
    migrationUrlOverridden: false,
    directSessionUrl: null,
    directSessionProvenance: null,
  });

  it("announces the project target and board backend on stderr before any outcome", async () => {
    resolveProject.mockResolvedValueOnce({ store: {}, projectPath: "/project", projectName: "test-project", backend: embeddedBackend() });
    reconcile.mockResolvedValue({ outcome: "already-complete" });
    await runTaskReconcile("RUFU-795", "project");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Project: test-project"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Board: embedded backend"));
  });

  it("announces the target and board backend even when the reconciliation refuses", async () => {
    resolveProject.mockResolvedValueOnce({ store: {}, projectPath: "/project", projectName: "test-project", backend: embeddedBackend() });
    reconcile.mockResolvedValue({ outcome: "not-landed", baseBranch: "main" });
    await expect(runTaskReconcile("RUFU-795", "project")).rejects.toThrow("exit:1");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Project: test-project"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Board: embedded backend"));
  });

  /*
  FNXC:HostDotenvBackendGuard 2026-12-07-23:20 (RUFU-795):
  The measured nil-effect: the primary resolution failed on the database connect (`startup-factory:`
  password-auth failure), and the bare `catch {` swallowed that cause while the fallback silently
  carried on — or, when the fallback also failed, the top-level `Error:` named only one of them.
  Now the primary cause is NAMED on stderr before the fallback is attempted, and a double failure
  throws one error naming BOTH causes. No path may end as a silent return.
  */
  it("names the primary resolution cause when the context cannot be resolved", async () => {
    resolveProject.mockRejectedValueOnce(new Error("startup-factory: failed to initialize PostgreSQL schema backend: password authentication failed for user \"host\""));
    createLocalStore.mockRejectedValueOnce(new Error("startup-factory: fallback backend refused too"));
    reconcile.mockResolvedValue({ outcome: "already-complete" });
    const failure = await runTaskReconcile("RUFU-795", undefined).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    // The thrown sentence names BOTH causes, so the top-level `Error:` cannot misattribute the failure.
    expect(message).toMatch(/Board context resolution failed/);
    expect(message).toMatch(/primary project resolution failed[\s\S]*password authentication failed for user/);
    expect(message).toMatch(/unregistered-cwd fallback also failed[\s\S]*fallback backend refused/);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Board command: project resolution failed"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("startup-factory: failed to initialize PostgreSQL schema backend"));
    // No silent return: the process exits with a non-zero code through the failure path.
    expect(exit).not.toHaveBeenCalledWith(0);
  });

  it("still uses the cwd fallback when only the primary resolution fails", async () => {
    resolveProject.mockRejectedValueOnce(new Error("central registry unreachable"));
    createLocalStore.mockResolvedValue({});
    reconcile.mockResolvedValue({ outcome: "already-complete" });
    await expect(runTaskReconcile("RUFU-795", undefined)).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("trying the unregistered-cwd fallback"));
    expect(reconcile).toHaveBeenCalledWith("RUFU-795", { source: "manual", requireAutoMergeEligible: false });
    expect(exit).not.toHaveBeenCalled();
  });
});
