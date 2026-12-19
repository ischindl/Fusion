import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  VERIFICATION_LEG_DIRNAME,
  canonicalizeVerificationLegPath,
  createVerificationLegRecord,
  lookupVerificationLegForPath,
  writeVerificationLegRecord,
} from "@fusion/core";
import {
  ActiveSessionWorktreeRemovalError,
  VerificationLegWorktreeRemovalError,
  classifyWorktreeRemovalContent,
  isRegenerableScratchDirectory,
  InvalidPostLandingProofUsageError,
  InvalidDurableIgnoredProofUsageError,
  NativeWorktreeBackend,
  probeWorktreeRemovalContent,
  WorktrunkOperationError,
  WorktrunkWorktreeBackend,
  removeWorktree,
  resolveWorktreeBackend,
  RemovalReason,
} from "../worktree/worktree-backend.js";
import { activeSessionRegistry } from "../agents/active-session-registry.js";

const {
  execMock,
  execFileMock,
  accessMock,
  readdirMock,
  rmMock,
  chmodMock,
  existsSyncMock,
  parseIndexLockPathMock,
  classifyStaleLockMock,
  tryRemoveStaleLockMock,
  parseStaleRegistrationPathMock,
  recoverStaleRegistrationMock,
  installGuardMock,
  pruneWorktreeAdminEntriesMock,
} = vi.hoisted(() => {
  const mock = vi.fn();
  (mock as any)[Symbol.for("nodejs.util.promisify.custom")] = mock;
  const execFileMock = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
  (execFileMock as any)[Symbol.for("nodejs.util.promisify.custom")] = execFileMock;
  return {
    execMock: mock,
    execFileMock,
    accessMock: vi.fn(),
    readdirMock: vi.fn(),
    rmMock: vi.fn(),
    chmodMock: vi.fn(),
    existsSyncMock: vi.fn(),
    parseIndexLockPathMock: vi.fn(),
    classifyStaleLockMock: vi.fn(),
    tryRemoveStaleLockMock: vi.fn(),
    parseStaleRegistrationPathMock: vi.fn(),
    recoverStaleRegistrationMock: vi.fn(),
    installGuardMock: vi.fn(),
    pruneWorktreeAdminEntriesMock: vi.fn(),
  };
});

vi.mock("node:child_process", () => ({ exec: execMock, execFile: execFileMock }));
vi.mock("node:fs", () => ({ existsSync: existsSyncMock }));
vi.mock("node:fs/promises", async (importOriginal) => {
  /*
  FNXC:VerificationLeg 2026-12-18-21:30 (RUFU-1048):
  Spread the REAL module: the removeWorktree live-leg fence reads the durable leg record through
  core's readFile/rename/unlink, and a wholesale stub without those functions would turn every
  absent record into a bogus "unreadable" refusal. Only the four probes below stay mocked.
  */
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, access: accessMock, chmod: chmodMock, readdir: readdirMock, rm: rmMock };
});
vi.mock("../execution/branch-conflicts.js", () => ({
  inspectBranchConflict: vi.fn().mockResolvedValue({ kind: "stale" }),
}));
vi.mock("../worktree/worktree-hooks.js", () => ({
  installTaskWorktreeIdentityGuard: installGuardMock,
  IDENTITY_GUARD_BYPASS_ENV: "FUSION_MERGER_BYPASS_IDENTITY_GUARD",
}));
vi.mock("../worktree/worktree-stale-lock.js", () => ({
  StaleWorktreeIndexLockError: class StaleWorktreeIndexLockError extends Error {
    lockPath: string;
    classification: string;
    reason: string;
    constructor(input: { message: string; lockPath: string; classification: string; reason: string }) {
      super(input.message);
      this.name = "StaleWorktreeIndexLockError";
      this.lockPath = input.lockPath;
      this.classification = input.classification;
      this.reason = input.reason;
    }
  },
  parseIndexLockPath: parseIndexLockPathMock,
  classifyStaleLock: classifyStaleLockMock,
  tryRemoveStaleLock: tryRemoveStaleLockMock,
}));
vi.mock("../worktree/worktree-stale-registration.js", () => ({
  parseStaleRegistrationPath: parseStaleRegistrationPathMock,
  recoverStaleRegistration: recoverStaleRegistrationMock,
  /*
  FNXC:WorktreePathRebase 2026-12-16-06:31 (RUFU-538):
  The mock factory must enumerate every export of the mocked module. The two RUFU-538 additions
  default to "no superseded registration" (null / not-pruned) so these ladder tests exercise the
  pre-existing paths unchanged; the RUFU-538 recovery arms have their own dedicated suite.
  */
  parseBranchAlreadyCheckedOut: () => null,
  recoverSupersededRegistrationPruneOnly: async () => ({ pruned: false, stillRegistered: true }),
}));
vi.mock("../worktree/worktree-prune.js", () => ({
  pruneWorktreeAdminEntries: pruneWorktreeAdminEntriesMock,
}));

describe("classifyWorktreeRemovalContent", () => {
  it.each([
    { name: "classifies empty output as clean", porcelain: "", expected: "clean" },
    { name: "classifies whitespace-only output as clean", porcelain: "  \n\t\n", expected: "clean" },
    { name: "classifies a regenerable dependency directory", porcelain: "!! node_modules/\n", expected: "regenerable-ignored" },
    { name: "classifies ignored Python virtual environments and caches as regenerable", porcelain: "!! .venv/\n!! venv/\n!! .pytest_cache/\n", expected: "regenerable-ignored" },
    { name: "classifies nested and root regenerable directories", porcelain: "!! packages/core/dist/\n!! node_modules/\n", expected: "regenerable-ignored" },
    { name: "preserves ignored entries when one is non-regenerable", porcelain: "!! dist/\n!! .env\n", expected: "ignored-only" },
    { name: "preserves a non-regenerable ignored file", porcelain: "!! .env\n", expected: "ignored-only" },
    { name: "fails closed for a quoted ignored path", porcelain: '!! "generated output/"\n', expected: "ignored-only" },
    { name: "classifies an untracked file as deliverable", porcelain: "?? untracked.txt\n", expected: "deliverable" },
    { name: "classifies a modified tracked file as deliverable", porcelain: " M tracked.ts\n", expected: "deliverable" },
    { name: "does not let ignored entries mask an untracked file", porcelain: "!! node_modules/\n?? untracked.txt\n", expected: "deliverable" },
    { name: "classifies an unmerged file as deliverable", porcelain: "!! dist/\nUU conflicted.ts\n", expected: "deliverable" },
    { name: "classifies proven top-level Fusion scratch as regenerable", porcelain: "!! .fusion/\n", options: { provenScratchRootEntries: new Set([".fusion"]) }, expected: "regenerable-ignored" },
    { name: "preserves Fusion scratch without proof", porcelain: "!! .fusion/\n", expected: "ignored-only" },
    { name: "preserves nested Fusion scratch even when root is proven", porcelain: "!! packages/core/.fusion/\n", options: { provenScratchRootEntries: new Set([".fusion"]) }, expected: "ignored-only" },
    { name: "preserves quoted Fusion scratch", porcelain: '!! ".fusion/"\n', options: { provenScratchRootEntries: new Set([".fusion"]) }, expected: "ignored-only" },
    { name: "preserves mixed proven scratch and env file", porcelain: "!! .fusion/\n!! .env\n", options: { provenScratchRootEntries: new Set([".fusion"]) }, expected: "ignored-only" },
    { name: "does not let proven scratch mask an untracked file", porcelain: "!! .fusion/\n?? wip.txt\n", options: { provenScratchRootEntries: new Set([".fusion"]) }, expected: "deliverable" },
    /*
    FNXC:WorktreeCleanup 2026-12-14-07:55 (RUFU-1276):
    The Python families that pinned whole merged checkouts on the reporting board: `<pkg>.egg-info`
    (setuptools writes it for `pip install -e .`) and `.ruff_cache` (ruff's own cache). Matching is
    last-segment-only, the suffix is anchored at the END of the name, quoted paths still fail closed,
    and `.engine/` (a linked worktree of this repository, never regenerable) is a permanent guard row.
    */
    { name: "classifies an editable-install metadata directory as regenerable", porcelain: "!! stashai.egg-info/\n", expected: "regenerable-ignored" },
    { name: "classifies the ruff cache directory as regenerable", porcelain: "!! .ruff_cache/\n", expected: "regenerable-ignored" },
    { name: "classifies any egg-info package name, not one hardcoded basename", porcelain: "!! somepkg.egg-info/\n", expected: "regenerable-ignored" },
    { name: "classifies the reporting board's real shape of regenerable rows plus the unknown one", porcelain: "!! .ruff_cache/\n!! node_modules/\n!! stashai.egg-info/\n!! .pytest_cache/\n", expected: "regenerable-ignored" },
    { name: "classifies nested egg-info metadata as regenerable", porcelain: "!! packages/core/stashai.egg-info/\n", expected: "regenerable-ignored" },
    { name: "preserves an env file alongside regenerable ignored output", porcelain: "!! .ruff_cache/\n!! .env\n", expected: "ignored-only" },
    { name: "preserves a card's own nested engine checkout (linked worktree, never regenerable)", porcelain: "!! .engine/\n", expected: "ignored-only" },
    { name: "does not let a name that merely contains the egg-info token clear", porcelain: "!! egg-info-notes/\n", expected: "ignored-only" },
    { name: "does not let a name that merely contains the ruff-cache token clear", porcelain: "!! .ruff_cache.bak/\n", expected: "ignored-only" },
    { name: "fails closed for a quoted egg-info path even though the suffix family exists", porcelain: '!! "stashai.egg-info/"\n', expected: "ignored-only" },
    { name: "does not let regenerable ignored output mask an untracked file (AC3)", porcelain: "!! .ruff_cache/\n?? wip.txt\n", expected: "deliverable" },
    { name: "does not let regenerable ignored output mask a modified tracked file (AC3)", porcelain: "!! .ruff_cache/\n M tracked.ts\n", expected: "deliverable" },
  ])("$name", ({ porcelain, options, expected }) => {
    expect(classifyWorktreeRemovalContent(porcelain, options)).toBe(expected);
  });
});

/*
FNXC:WorktreeCleanup 2026-10-02-15:56 (RUFU-298 — the acquisition side decides from the class, not a boolean):
`probeWorktreeRemovalContent` is RUFU-274's shipped content probe: the FN-9233 classification lifted out of
`assertCleanForDefensiveRemoval` so a caller that can vacate a checkout (pinned worktree reclaim) picks a
modality — remove / preserve aside / fail closed — from the concrete class. Its contract differs from the
assertion in exactly one way: a `deliverable` tree is RETURNED, not thrown. Unreadable state is likewise
RETURNED as `status: "probe-failed"` with an `ignored-only` classification, because a probe that guesses is
worse than one that reports; every consumer that DECIDES must read `status`, and only
`assertCleanForDefensiveRemoval` (reachable only through `removeWorktree`'s defensive reasons) turns a failed
probe back into a throw. The paired expectations below pin that division so the two can never drift.

FNXC:WorktreeCleanup 2026-10-09-13:16 (RUFU-329 — the boolean wrapper is gone, the probe is the only seam):
This file used to also assert the boolean wrapper RUFU-278 had added over the assertion for a caller that could
vacate a checkout. RUFU-298 moved that caller onto the classification and RUFU-329 deleted the wrapper: zero
production callers, zero plugin consumers, and never part of the engine's public exports. Nothing behavioral was
lost — the removal-side refusals it reproduced are asserted through public `removeWorktree` below and across
`worktree-defensive-removal-preservation.real-git.test.ts`.
*/
describe("probeWorktreeRemovalContent", () => {
  beforeEach(() => {
    // The probe only shells out when the directory exists, so the classified rows need a present checkout.
    execFileMock.mockResolvedValue({ stdout: "", stderr: "" });
    existsSyncMock.mockReset();
    existsSyncMock.mockReturnValue(true);
  });

  it.each([
    { name: "reports a clean checkout", stdout: "", expected: "clean", entryCount: 0, uncommittedPaths: [] as string[] },
    { name: "reports allowlisted ignored output as regenerable", stdout: "!! dist/\n", expected: "regenerable-ignored", entryCount: 1, uncommittedPaths: [] as string[] },
    { name: "reports non-allowlisted ignored output as ignored-only", stdout: "!! .env\n", expected: "ignored-only", entryCount: 1, uncommittedPaths: [] as string[] },
    { name: "reports an untracked file as deliverable without throwing", stdout: "?? wip.txt\n", expected: "deliverable", entryCount: 1, uncommittedPaths: ["wip.txt"] },
    /*
    FNXC:WorktreeCleanup 2026-12-14-07:55 (RUFU-1276): the probe - not just the pure classifier - must
    return the widened class for the two Python families, because every deciding consumer reads the probe.
    */
    { name: "reports the Python family ignored output as regenerable", stdout: "!! stashai.egg-info/\n!! .ruff_cache/\n", expected: "regenerable-ignored", entryCount: 2, uncommittedPaths: [] as string[] },
  ])("$name", async ({ stdout, expected, entryCount, uncommittedPaths }) => {
    execFileMock.mockResolvedValueOnce({ stdout, stderr: "" });

    await expect(probeWorktreeRemovalContent("/repo/.worktrees/fn-298")).resolves.toEqual({
      classification: expected,
      entryCount,
      uncommittedPaths,
      modifiedCount: 0,
      untrackedCount: uncommittedPaths.length,
      status: "classified",
    });
    expect(execFileMock).toHaveBeenCalledWith(
      "git",
      ["status", "--porcelain=v1", "--ignored=matching", "--untracked-files=normal"],
      expect.objectContaining({ cwd: "/repo/.worktrees/fn-298" }),
    );
  });

  it("reports proven Fusion scratch as regenerable from the child probe", async () => {
    execFileMock.mockResolvedValueOnce({ stdout: "!! .fusion/\n", stderr: "" });
    readdirMock.mockResolvedValueOnce(["cache"]);

    await expect(probeWorktreeRemovalContent("/repo/.worktrees/fn-298")).resolves.toMatchObject({
      classification: "regenerable-ignored",
      status: "classified",
    });
  });

  it("reports an unreadable tree as probe-failed rather than guessing a class", async () => {
    execFileMock.mockRejectedValueOnce(new Error("not a git repository"));

    await expect(probeWorktreeRemovalContent("/repo/.worktrees/fn-298")).resolves.toMatchObject({
      // The classification is the conservative label only; `status` is what a deciding caller must read.
      classification: "ignored-only",
      entryCount: 0,
      status: "probe-failed",
      probeError: expect.stringContaining("not a git repository"),
    });
  });

  it("treats a missing directory as clean so stale registrations prune normally", async () => {
    existsSyncMock.mockReturnValue(false);

    await expect(probeWorktreeRemovalContent("/repo/.worktrees/fn-298")).resolves.toEqual({
      classification: "clean",
      entryCount: 0,
      uncommittedPaths: [],
      modifiedCount: 0,
      untrackedCount: 0,
      status: "path-absent",
    });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  /*
  FNXC:WorktreeCleanup 2026-10-02-15:56 (RUFU-298): the root-checkout and unreadable-tree refusals live on the
  ASSERTION side of the seam, so they are asserted where the assertion is reachable — through public
  `removeWorktree` — never by poking the probe, which cannot see the root at all.

  FNXC:WorktreeCleanup 2026-10-09-13:16 (RUFU-329): these two refusals were previously asserted through the
  boolean predicate. They are now driven through `removeWorktree` with a defensive reason (`PoolPrune` is in
  `DEFENSIVE_REMOVAL_REASONS`, which is what makes `requiresCleanWorktree` true), so the assertion under test is
  reached by the same route production takes. The root-checkout row matters most: a plain probe of the root would
  classify cleanly, so only the guard's own identity check refuses it.
  */
  it("keeps the removal-side refusals that the probe deliberately does not make", async () => {
    const defensiveRemoval = (worktreePath: string, rootDir = "/repo") => removeWorktree({
      worktreePath,
      rootDir,
      settings: {},
      reason: RemovalReason.PoolPrune,
    });

    // Root checkout: refused even though a plain probe of it would classify cleanly.
    execFileMock.mockResolvedValue({ stdout: "", stderr: "" });
    await expect(defensiveRemoval("/repo")).rejects.toThrow(/refusing to remove the project root checkout/);

    // Unreadable tree: the probe never guesses, so only the throwing guard can fail closed.
    execFileMock.mockRejectedValueOnce(new Error("not a git repository"));
    await expect(defensiveRemoval("/repo/.worktrees/fn-298")).rejects.toThrow(/status probe failed/);
  });
});

describe("isRegenerableScratchDirectory", () => {
  it.each([
    ["allows the build cache child", ".fusion", ["cache"], true],
    ["refuses an unexpected child", ".fusion", ["tasks"], false],
    ["refuses mixed children", ".fusion", ["cache", "tasks"], false],
    ["allows an empty scratch directory", ".fusion", [], true],
    ["refuses an unknown root", ".other", ["cache"], false],
  ])("%s", (_name, entryName, childNames, expected) => {
    expect(isRegenerableScratchDirectory(entryName, childNames)).toBe(expected);
  });
});

beforeEach(() => {
  execMock.mockReset();
  execFileMock.mockReset();
  execFileMock.mockResolvedValue({ stdout: "", stderr: "" });
  accessMock.mockReset();
  readdirMock.mockReset();
  readdirMock.mockResolvedValue([]);
  rmMock.mockReset();
  rmMock.mockResolvedValue(undefined as never);
  chmodMock.mockReset();
  chmodMock.mockResolvedValue(undefined);
  existsSyncMock.mockReset();
  accessMock.mockResolvedValue(undefined);
  existsSyncMock.mockReturnValue(true);
  parseIndexLockPathMock.mockReset();
  classifyStaleLockMock.mockReset();
  tryRemoveStaleLockMock.mockReset();
  installGuardMock.mockReset();
  installGuardMock.mockResolvedValue(undefined);
  pruneWorktreeAdminEntriesMock.mockReset();
  pruneWorktreeAdminEntriesMock.mockResolvedValue(undefined);
  parseIndexLockPathMock.mockReturnValue(null);
  parseStaleRegistrationPathMock.mockReset();
  parseStaleRegistrationPathMock.mockReturnValue(null);
  recoverStaleRegistrationMock.mockReset();
  recoverStaleRegistrationMock.mockResolvedValue({ recovered: true, actions: ["prune"] });
  classifyStaleLockMock.mockResolvedValue({ kind: "fresh", reason: "fresh" });
  tryRemoveStaleLockMock.mockResolvedValue({ removed: true });
  activeSessionRegistry.clear();
});

describe("NativeWorktreeBackend", () => {
  it("creates worktree with expected command", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const backend = new NativeWorktreeBackend();

    const result = await backend.create({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
      startPoint: "main",
      taskId: "FN-1",
    });

    expect(result).toEqual({ path: "/repo/.worktrees/fn-1", branch: "fusion/fn-1" });
    expect(execMock).toHaveBeenCalledWith(
      'git worktree add -b "fusion/fn-1" "/repo/.worktrees/fn-1" "main"',
      expect.objectContaining({ cwd: "/repo", timeout: 120000, maxBuffer: 10485760 }),
    );
    /*
    FNXC:WorktreeIdentityGuard 2026-08-23-18:45:
    The identity guard is installed with the branch Git actually checked out (sibling-collision
    recovery can rename it) plus the commit-msg/author settings it stamps. With no settings on the
    backend those resolve to undefined; the assertion records the full argument so a dropped field
    fails rather than passing under a partial match.

    FNXC:DormantRetainedRelease 2026-12-12-08:25 (RUFU-753):
    Pre-existing staleness fix found by this card's verification run: RUFU-394 (784db8371e) added the
    `projectId` dependency to NativeWorktreeBackend and passes `projectId: deps.projectId ?? null` to
    the guard, but this full-argument assertion was never widened, so it has been red since that commit
    in suites outside the merge gate. The backend constructs without deps here, so the honest expected
    value is `null`; the assertion's teeth (full-argument match) are unchanged.
    */
    expect(installGuardMock).toHaveBeenCalledWith({
      worktreePath: "/repo/.worktrees/fn-1",
      taskId: "FN-1",
      expectedBranch: "fusion/fn-1",
      projectId: null,
      commitMsgHookEnabled: undefined,
      taskPrefix: undefined,
      taskAttributionTrailerName: undefined,
      commitAuthorEnabled: undefined,
      commitAuthorName: undefined,
      commitAuthorEmail: undefined,
    });
  });

  it("propagates installer failure after cleanup", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    installGuardMock.mockRejectedValueOnce(new Error("guard failed"));

    await expect(
      new NativeWorktreeBackend().create({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        branch: "fusion/fn-1",
        taskId: "FN-1",
      }),
    ).rejects.toThrow("guard failed");

    expect(rmMock).toHaveBeenCalledWith("/repo/.worktrees/fn-1", { recursive: true, force: true });
  });

  it("retries with suffix and resolves", async () => {
    execMock.mockRejectedValueOnce(new Error("exists")).mockResolvedValueOnce({ stdout: "", stderr: "" });

    const result = await new NativeWorktreeBackend().create({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
      taskId: "FN-1",
      allowSiblingBranchRename: true,
    });

    expect(result.branch).toBe("fusion/fn-1-2");
    expect(execMock).toHaveBeenNthCalledWith(
      2,
      'git worktree add -b "fusion/fn-1-2" "/repo/.worktrees/fn-1"',
      expect.any(Object),
    );
  });

  it("removes worktree with expected command", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });

    await new NativeWorktreeBackend().remove({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
    });

    expect(execMock).toHaveBeenCalledWith(
      'git worktree remove --force "/repo/.worktrees/fn-1"',
      expect.objectContaining({ cwd: "/repo", timeout: 60000, maxBuffer: 10485760 }),
    );
    expect(rmMock).not.toHaveBeenCalled();
    expect(pruneWorktreeAdminEntriesMock).not.toHaveBeenCalled();
  });

  it("falls back to filesystem removal and prunes admin entries when native remove leaves a non-empty directory", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    execMock.mockRejectedValueOnce({
      message: "Command failed: git worktree remove --force /repo/.worktrees/fn-1",
      stderr: "error: failed to delete '/repo/.worktrees/fn-1': Directory not empty",
    });

    await new NativeWorktreeBackend({ audit }).remove({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
    });

    expect(rmMock).toHaveBeenCalledWith("/repo/.worktrees/fn-1", { recursive: true, force: true });
    expect(pruneWorktreeAdminEntriesMock).toHaveBeenCalledWith({
      rootDir: "/repo",
      auditor: audit,
      reason: "remove-non-empty-fallback",
      target: "/repo/.worktrees/fn-1",
      logger: undefined,
    });
    expect(audit.git).toHaveBeenCalledWith({
      type: "worktree:remove-fallback",
      target: "/repo/.worktrees/fn-1",
      metadata: expect.objectContaining({ fallback: "filesystem-non-empty", error: expect.stringContaining("Directory not empty") }),
    });
  });

  it("falls back for modified or untracked file native remove failures", async () => {
    execMock.mockRejectedValueOnce({
      message: "fatal: '/repo/.worktrees/fn-1' contains modified or untracked files, use --force to delete it",
      stderr: "",
    });

    await new NativeWorktreeBackend().remove({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
    });

    expect(rmMock).toHaveBeenCalledWith("/repo/.worktrees/fn-1", { recursive: true, force: true });
    expect(pruneWorktreeAdminEntriesMock).toHaveBeenCalledWith(
      expect.objectContaining({ rootDir: "/repo", reason: "remove-non-empty-fallback", target: "/repo/.worktrees/fn-1" }),
    );
  });

  it("falls back for failed-to-delete native remove failures without a directory-not-empty suffix", async () => {
    execMock.mockRejectedValueOnce({
      message: "Command failed: git worktree remove --force /repo/.worktrees/fn-1",
      stderr: "error: failed to delete '/repo/.worktrees/fn-1'",
    });

    await new NativeWorktreeBackend().remove({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
    });

    expect(rmMock).toHaveBeenCalledWith("/repo/.worktrees/fn-1", { recursive: true, force: true });
    expect(pruneWorktreeAdminEntriesMock).toHaveBeenCalledWith(
      expect.objectContaining({ rootDir: "/repo", reason: "remove-non-empty-fallback", target: "/repo/.worktrees/fn-1" }),
    );
  });

  it("rethrows non-recoverable native remove failures without filesystem fallback", async () => {
    const error = { message: "fatal: not a git repository", stderr: "fatal: not a git repository" };
    execMock.mockRejectedValueOnce(error);

    await expect(
      new NativeWorktreeBackend().remove({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
      }),
    ).rejects.toBe(error);

    expect(rmMock).not.toHaveBeenCalled();
    expect(pruneWorktreeAdminEntriesMock).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "the default forceful removal"],
    [true, "an explicit forceful removal"],
    [false, "a defensive removal"],
  ] as const)("prunes a missing unregistered worktree for %s", async (force) => {
    execMock.mockRejectedValueOnce({ stderr: "fatal: '/repo/.worktrees/fn-1' is not a working tree" });
    existsSyncMock.mockReturnValue(false);

    await new NativeWorktreeBackend().remove({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      force,
    });

    expect(rmMock).not.toHaveBeenCalled();
    expect(pruneWorktreeAdminEntriesMock).toHaveBeenCalledWith(expect.objectContaining({
      rootDir: "/repo",
      reason: "remove-missing-fallback",
      target: "/repo/.worktrees/fn-1",
    }));
  });

  it("retries errno-only recoverable cleanup failures before pruning once", async () => {
    const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
    execMock.mockRejectedValueOnce(busy);
    rmMock.mockRejectedValueOnce(busy).mockResolvedValueOnce(undefined);

    await new NativeWorktreeBackend().remove({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1" });
    expect(rmMock).toHaveBeenCalledTimes(2);
    expect(pruneWorktreeAdminEntriesMock).toHaveBeenCalledTimes(1);
  });

  it("audits residual filesystem removal while preserving the fallback throw and prune contract", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    const rmError = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    execMock.mockRejectedValueOnce({ stderr: "error: failed to delete '/repo/.worktrees/fn-1': Directory not empty" });
    rmMock.mockRejectedValue(rmError as never);

    await expect(
      new NativeWorktreeBackend({ audit }).remove({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
      }),
    ).rejects.toBe(rmError);

    expect(rmMock).toHaveBeenCalledTimes(5);
    expect(audit.git).toHaveBeenCalledWith(expect.objectContaining({
      type: "worktree:remove-fallback",
      metadata: expect.objectContaining({ attempts: 5, residual: true, registrationRetained: true }),
    }));
    expect(pruneWorktreeAdminEntriesMock).not.toHaveBeenCalled();
  });

  it("syncs by fetching then rebasing", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });

    const result = await new NativeWorktreeBackend().sync({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "main",
    });

    expect(result).toEqual({ skipped: false });
    expect(execMock).toHaveBeenNthCalledWith(
      1,
      "git fetch --all --prune",
      expect.objectContaining({ cwd: "/repo/.worktrees/fn-1", timeout: 120000, maxBuffer: 10485760 }),
    );
    expect(execMock).toHaveBeenNthCalledWith(
      2,
      'git rebase "origin/main"',
      expect.objectContaining({ cwd: "/repo/.worktrees/fn-1", timeout: 120000, maxBuffer: 10485760 }),
    );
  });

  it("prunes worktrees with expected command", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });

    await new NativeWorktreeBackend().prune({ rootDir: "/repo" });

    expect(execMock).toHaveBeenCalledWith(
      "git worktree prune",
      expect.objectContaining({ cwd: "/repo", timeout: 120000, maxBuffer: 10485760 }),
    );
  });

  it("resolves stale index.lock and retries create once", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    parseIndexLockPathMock.mockReturnValue("/repo/.git/worktrees/fn-1/index.lock");
    classifyStaleLockMock.mockResolvedValue({ kind: "stale", reason: "old-lock", ageMs: 60000 });
    tryRemoveStaleLockMock.mockResolvedValue({ removed: true });
    execMock
      .mockRejectedValueOnce({ message: "fatal", stderr: "fatal: unable to create '/repo/.git/worktrees/fn-1/index.lock': File exists" })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const result = await new NativeWorktreeBackend({ audit }).create({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
      taskId: "FN-1",
    });

    expect(result).toEqual({ path: "/repo/.worktrees/fn-1", branch: "fusion/fn-1" });
    expect(tryRemoveStaleLockMock).toHaveBeenCalledWith({ lockPath: "/repo/.git/worktrees/fn-1/index.lock" });
    expect(audit.git).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: "worktree:stale-lock-detected" }),
    );
    expect(audit.git).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: "worktree:stale-lock-recovered" }),
    );
  });

  it("throws StaleWorktreeIndexLockError when lock is non-stale", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    parseIndexLockPathMock.mockReturnValue("/repo/.git/worktrees/fn-1/index.lock");
    classifyStaleLockMock.mockResolvedValue({ kind: "fresh", reason: "lock-younger-than-threshold", ageMs: 1000 });
    execMock.mockRejectedValueOnce({
      message: "fatal",
      stderr: "fatal: unable to create '/repo/.git/worktrees/fn-1/index.lock': File exists",
    });

    await expect(
      new NativeWorktreeBackend({ audit }).create({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        branch: "fusion/fn-1",
        taskId: "FN-1",
      }),
    ).rejects.toMatchObject({ name: "StaleWorktreeIndexLockError" });

    expect(tryRemoveStaleLockMock).not.toHaveBeenCalled();
    expect(audit.git).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: "worktree:stale-lock-detected" }),
    );
    expect(audit.git).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: "worktree:stale-lock-refused" }),
    );
  });

  it("recovers stale registration and retries add", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    const stalePath = "/repo/.worktrees/fn-1";
    parseStaleRegistrationPathMock
      .mockReturnValueOnce(stalePath)
      .mockReturnValueOnce(null);
    recoverStaleRegistrationMock.mockResolvedValue({ recovered: true, actions: ["prune", "remove-force"] });
    execMock
      .mockRejectedValueOnce({ message: "fatal", stderr: `fatal: '${stalePath}' is a missing but already registered worktree` })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const result = await new NativeWorktreeBackend({ audit }).create({
      rootDir: "/repo",
      worktreePath: stalePath,
      branch: "fusion/fn-1",
      taskId: "FN-1",
    });

    expect(result).toEqual({ path: stalePath, branch: "fusion/fn-1" });
    expect(recoverStaleRegistrationMock).toHaveBeenCalledWith({
      rootDir: "/repo",
      worktreePath: stalePath,
      logger: undefined,
    });
    expect(audit.git).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: "worktree:stale-registration-detected" }),
    );
    expect(audit.git).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: "worktree:stale-registration-recovered", metadata: { actions: ["prune", "remove-force"] } }),
    );
    expect(installGuardMock).toHaveBeenCalledTimes(1);
  });

  it("uses add -f retry when stale registration persists", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    const stalePath = "/repo/.worktrees/fn-1";
    parseStaleRegistrationPathMock.mockReturnValue(stalePath);
    recoverStaleRegistrationMock.mockResolvedValue({ recovered: true, actions: ["prune"] });
    execMock
      .mockRejectedValueOnce({ message: "fatal", stderr: `fatal: '${stalePath}' is a missing but already registered worktree` })
      .mockRejectedValueOnce({ message: "fatal", stderr: `fatal: '${stalePath}' is a missing but already registered worktree` })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const result = await new NativeWorktreeBackend({ audit }).create({
      rootDir: "/repo",
      worktreePath: stalePath,
      branch: "fusion/fn-1",
      taskId: "FN-1",
    });

    expect(result).toEqual({ path: stalePath, branch: "fusion/fn-1" });
    expect(execMock).toHaveBeenNthCalledWith(
      3,
      'git worktree add -f "/repo/.worktrees/fn-1" "fusion/fn-1"',
      expect.any(Object),
    );
    expect(audit.git).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: "worktree:stale-registration-recovered",
        metadata: { actions: ["prune", "add-force-retry"] },
      }),
    );
  });

  it("emits recovery failed and throws when add -f also fails", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    const stalePath = "/repo/.worktrees/fn-1";
    parseStaleRegistrationPathMock.mockReturnValue(stalePath);
    recoverStaleRegistrationMock.mockResolvedValue({ recovered: true, actions: ["prune"] });
    const staleError = { message: "fatal", stderr: `fatal: '${stalePath}' is a missing but already registered worktree` };
    execMock.mockRejectedValueOnce(staleError).mockRejectedValueOnce(staleError).mockRejectedValueOnce(staleError);

    await expect(
      new NativeWorktreeBackend({ audit }).create({
        rootDir: "/repo",
        worktreePath: stalePath,
        branch: "fusion/fn-1",
        taskId: "FN-1",
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("missing but already registered worktree") });

    expect(audit.git).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "worktree:stale-registration-recovery-failed" }),
    );
  });

  it("does not emit stale-registration events on healthy create", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    execMock.mockResolvedValue({ stdout: "", stderr: "" });

    await new NativeWorktreeBackend({ audit }).create({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
      taskId: "FN-1",
    });

    expect(recoverStaleRegistrationMock).not.toHaveBeenCalled();
    expect(audit.git).not.toHaveBeenCalledWith(expect.objectContaining({ type: expect.stringMatching(/^worktree:stale-registration-/) }));
  });

  it("prefers stale-lock recovery when both stale-lock and stale-registration signatures appear", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    parseIndexLockPathMock.mockReturnValue("/repo/.git/worktrees/fn-1/index.lock");
    classifyStaleLockMock.mockResolvedValue({ kind: "stale", reason: "old-lock", ageMs: 60000 });
    tryRemoveStaleLockMock.mockResolvedValue({ removed: true });
    parseStaleRegistrationPathMock.mockReturnValue("/repo/.worktrees/fn-1");
    execMock
      .mockRejectedValueOnce({
        message: "fatal",
        stderr:
          "fatal: unable to create '/repo/.git/worktrees/fn-1/index.lock': File exists\nfatal: '/repo/.worktrees/fn-1' is a missing but already registered worktree",
      })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    await new NativeWorktreeBackend({ audit }).create({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
      taskId: "FN-1",
    });

    expect(tryRemoveStaleLockMock).toHaveBeenCalledTimes(1);
    expect(recoverStaleRegistrationMock).not.toHaveBeenCalled();
    expect(audit.git).toHaveBeenNthCalledWith(1, expect.objectContaining({ type: "worktree:stale-lock-detected" }));
  });

  it("resolves native worktree path via configured worktreesDir", async () => {
    const backend = new NativeWorktreeBackend({ settings: { worktreesDir: "../{repo}.worktrees" } as any });
    await expect(
      backend.resolveWorktreePath({ rootDir: "/repo/project", worktreeName: "fn-1", branch: "fusion/fn-1" }),
    ).resolves.toBe("/repo/project.worktrees/fn-1");
  });
});

describe("WorktrunkWorktreeBackend", () => {
  it("throws missing binary error", async () => {
    const backend = new WorktrunkWorktreeBackend({ binaryPath: null });

    await expect(
      backend.create({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        branch: "fusion/fn-1",
        taskId: "FN-1",
      }),
    ).rejects.toMatchObject({
      name: "WorktrunkOperationError",
      code: "worktrunk_binary_missing",
      operation: "create",
      stderr: "worktrunk binary not configured",
      exitCode: null,
    });
  });

  it("memoizes successful binary path resolver results", async () => {
    const binaryPathResolver = vi.fn().mockResolvedValue("/p");
    execMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "worktree /repo/.worktrees/fn-1\nbranch refs/heads/fusion/fn-1\n", stderr: "" })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: binaryPathResolver });

    await backend.create({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
      taskId: "FN-1",
    });
    await backend.remove({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1", branch: "fusion/fn-1" });

    expect(binaryPathResolver).toHaveBeenCalledTimes(1);
    expect(execMock).toHaveBeenNthCalledWith(
      1,
      '"/p" "switch" "--create" "fusion/fn-1" "--no-hooks" "--no-cd"',
      expect.objectContaining({ cwd: "/repo" }),
    );
    expect(execMock).toHaveBeenNthCalledWith(
      3,
      '"/p" "remove" "--foreground" "fusion/fn-1"',
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  it("does not negative-cache null resolver results", async () => {
    const binaryPathResolver = vi.fn().mockResolvedValue(null);
    const backend = new WorktrunkWorktreeBackend({ binaryPath: binaryPathResolver });

    await expect(
      backend.create({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        branch: "fusion/fn-1",
        taskId: "FN-1",
      }),
    ).rejects.toMatchObject({ code: "worktrunk_binary_missing", operation: "create" });

    await expect(
      backend.remove({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1", branch: "fusion/fn-1" }),
    ).rejects.toMatchObject({ code: "worktrunk_binary_missing", operation: "remove" });

    expect(binaryPathResolver).toHaveBeenCalledTimes(2);
  });

  it("propagates WorktrunkOperationError thrown by resolver", async () => {
    const resolverError = new WorktrunkOperationError({
      operation: "remove",
      code: "worktrunk_timeout",
      stderr: "timed out",
      exitCode: null,
    });
    const binaryPathResolver = vi.fn().mockRejectedValue(resolverError);
    const backend = new WorktrunkWorktreeBackend({ binaryPath: binaryPathResolver });

    await expect(
      backend.remove({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1", branch: "fusion/fn-1" }),
    ).rejects.toBe(resolverError);
  });

  it("throws operation failed with stderr/exitCode", async () => {
    execMock.mockRejectedValue({ stderr: "bad news", status: 7 });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await expect(
      backend.create({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        branch: "fusion/fn-1",
        taskId: "FN-1",
      }),
    ).rejects.toMatchObject({ code: "worktrunk_operation_failed", stderr: "bad news", exitCode: 7 });
  });

  it("invokes create mapping with timeout/maxBuffer and cwd", async () => {
    execMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({
        stdout: "worktree /repo/.worktrees/fusion/fn-1\nbranch refs/heads/fusion/fn-1\n",
        stderr: "",
      });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await backend.create({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
      startPoint: "main",
      taskId: "FN-1",
    });

    expect(execMock).toHaveBeenNthCalledWith(
      1,
      '"worktrunk" "switch" "--create" "fusion/fn-1" "--no-hooks" "--no-cd" "--base" "main"',
      expect.objectContaining({ cwd: "/repo", timeout: 120000, maxBuffer: 10485760 }),
    );
  });

  describe("create() — path resolution", () => {
    it("returns porcelain-resolved path and warns on drift", async () => {
      const logger = { log: vi.fn(), warn: vi.fn() };
      execMock
        .mockResolvedValueOnce({ stdout: "", stderr: "" })
        .mockResolvedValueOnce({
          stdout:
            "worktree /repo/.worktrees/custom/fusion-fn-1\nbranch refs/heads/fusion/fn-1\n\nworktree /repo\nbranch refs/heads/main\n",
          stderr: "",
        });
      existsSyncMock.mockImplementation((path: string) => path === "/repo/.worktrees/custom/fusion-fn-1");

      const result = await new WorktrunkWorktreeBackend({ binaryPath: "worktrunk", logger }).create({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        branch: "fusion/fn-1",
        taskId: "FN-1",
      });

      expect(result).toEqual({ path: "/repo/.worktrees/custom/fusion-fn-1", branch: "fusion/fn-1" });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "[worktree-backend] worktrunk created branch fusion/fn-1 at /repo/.worktrees/custom/fusion-fn-1 (fusion assumed /repo/.worktrees/fn-1); using worktrunk-assigned path",
      );
    });

    it("fails when no branch match exists", async () => {
      execMock
        .mockResolvedValueOnce({ stdout: "", stderr: "" })
        .mockResolvedValueOnce({ stdout: "worktree /repo/.worktrees/other\nbranch refs/heads/other\n", stderr: "" });

      await expect(
        new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" }).create({
          rootDir: "/repo",
          worktreePath: "/repo/.worktrees/fn-1",
          branch: "fusion/fn-1",
          taskId: "FN-1",
        }),
      ).rejects.toMatchObject({
        name: "WorktrunkOperationError",
        code: "worktrunk_operation_failed",
        stderr: expect.stringContaining("fusion/fn-1"),
      });
    });

    it("fails when multiple branch matches exist", async () => {
      execMock
        .mockResolvedValueOnce({ stdout: "", stderr: "" })
        .mockResolvedValueOnce({
          stdout:
            "worktree /repo/.worktrees/a\nbranch refs/heads/fusion/fn-1\n\nworktree /repo/.worktrees/b\nbranch refs/heads/fusion/fn-1\n",
          stderr: "",
        });

      await expect(
        new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" }).create({
          rootDir: "/repo",
          worktreePath: "/repo/.worktrees/fn-1",
          branch: "fusion/fn-1",
          taskId: "FN-1",
        }),
      ).rejects.toMatchObject({
        name: "WorktrunkOperationError",
        code: "worktrunk_operation_failed",
        stderr: expect.stringContaining("/repo/.worktrees/a, /repo/.worktrees/b"),
      });
    });

    it("fails when resolved path does not exist on disk", async () => {
      existsSyncMock.mockReturnValue(false);
      execMock
        .mockResolvedValueOnce({ stdout: "", stderr: "" })
        .mockResolvedValueOnce({
          stdout: "worktree /repo/.worktrees/missing\nbranch refs/heads/fusion/fn-1\n",
          stderr: "",
        });

      await expect(
        new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" }).create({
          rootDir: "/repo",
          worktreePath: "/repo/.worktrees/fn-1",
          branch: "fusion/fn-1",
          taskId: "FN-1",
        }),
      ).rejects.toMatchObject({
        name: "WorktrunkOperationError",
        code: "worktrunk_operation_failed",
        stderr: "worktrunk reported worktree at /repo/.worktrees/missing but the path does not exist",
      });
    });

    it("wraps porcelain command failures as worktrunk operation errors", async () => {
      execMock
        .mockResolvedValueOnce({ stdout: "", stderr: "" })
        .mockRejectedValueOnce({ stderr: "porcelain failed", status: 2 });

      await expect(
        new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" }).create({
          rootDir: "/repo",
          worktreePath: "/repo/.worktrees/fn-1",
          branch: "fusion/fn-1",
          taskId: "FN-1",
        }),
      ).rejects.toMatchObject({
        name: "WorktrunkOperationError",
        code: "worktrunk_operation_failed",
        stderr: "porcelain failed",
        exitCode: 2,
      });
    });
  });

  it("invokes remove mapping", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await backend.remove({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
    });

    expect(execMock).toHaveBeenCalledWith(
      '"worktrunk" "remove" "--foreground" "fusion/fn-1"',
      expect.objectContaining({ cwd: "/repo", timeout: 60000, maxBuffer: 10485760 }),
    );
  });

  it("treats remove not-found style failures as idempotent success", async () => {
    execMock.mockRejectedValue({ stderr: "branch not found", status: 1 });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await expect(
      backend.remove({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1", branch: "fusion/fn-1" }),
    ).resolves.toBeUndefined();
  });

  it("maps ENOENT to worktrunk_binary_missing", async () => {
    execMock.mockRejectedValue({ code: "ENOENT", stderr: "not found" });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await expect(
      backend.create({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        branch: "fusion/fn-1",
        taskId: "FN-1",
      }),
    ).rejects.toMatchObject({ code: "worktrunk_binary_missing" });
  });

  it("maps SIGTERM timeout to worktrunk_timeout", async () => {
    execMock.mockRejectedValue({ signal: "SIGTERM", stderr: "timed out" });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await expect(
      backend.create({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        branch: "fusion/fn-1",
        taskId: "FN-1",
      }),
    ).rejects.toMatchObject({ code: "worktrunk_timeout" });
  });

  it("syncs by fetching then rebasing resolved integration branch", async () => {
    execMock.mockResolvedValue({ stdout: "origin/main\n", stderr: "" });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await expect(
      backend.sync({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1", branch: "main" }),
    ).resolves.toEqual({ skipped: false });

    expect(execMock).toHaveBeenNthCalledWith(
      1,
      "git symbolic-ref --short refs/remotes/origin/HEAD",
      expect.objectContaining({ cwd: "/repo", timeout: 5000, maxBuffer: 1048576 }),
    );
    expect(execMock).toHaveBeenNthCalledWith(
      2,
      'git fetch origin "main"',
      expect.objectContaining({ cwd: "/repo/.worktrees/fn-1", timeout: 180000, maxBuffer: 10485760 }),
    );
    expect(execMock).toHaveBeenNthCalledWith(
      3,
      'git rebase "main"',
      expect.objectContaining({ cwd: "/repo/.worktrees/fn-1", timeout: 180000, maxBuffer: 10485760 }),
    );
  });

  it("sync supports explicit trunk target", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await backend.sync({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1", branch: "fusion/fn-1", trunk: "release" });
    expect(execMock).toHaveBeenNthCalledWith(
      1,
      'git fetch origin "release"',
      expect.objectContaining({ cwd: "/repo/.worktrees/fn-1" }),
    );
    expect(execMock).toHaveBeenNthCalledWith(
      2,
      'git rebase "release"',
      expect.objectContaining({ cwd: "/repo/.worktrees/fn-1" }),
    );
  });

  it("maps rebase conflicts to worktrunk_sync_conflict", async () => {
    // FN-7438 (aa8f1f32e): resolveIntegrationBranch now does symbolic-ref + `git remote`
    // before fetch+rebase when no trunk is given, which would consume this mock queue.
    // Pass an explicit trunk to isolate the rebase-conflict mapping path under test.
    execMock.mockResolvedValueOnce({ stdout: "", stderr: "" }).mockRejectedValueOnce({ stderr: "CONFLICT" });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await expect(
      backend.sync({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1", branch: "main", trunk: "main" }),
    ).rejects.toMatchObject({ code: "worktrunk_sync_conflict", operation: "sync" });
  });

  it("resolves worktrunk path from wt config show template", async () => {
    execMock.mockResolvedValue({ stdout: '{"config":{"worktree-path":"{{ repo_path }}/../{{ repo }}.{{ branch | sanitize }}"}}', stderr: "" });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await expect(
      backend.resolveWorktreePath({ rootDir: "/repo/project", worktreeName: "ignored", branch: "fusion/fn-1" }),
    ).resolves.toBe("/repo/project.fusion-fn-1");
    expect(execMock).toHaveBeenCalledWith(
      '"worktrunk" "config" "show" "--format" "json"',
      expect.objectContaining({ cwd: "/repo/project", timeout: 5000, maxBuffer: 10485760 }),
    );
  });

  it("falls back to default layout template when config cannot be read", async () => {
    execMock.mockRejectedValue(new Error("missing config"));
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await expect(
      backend.resolveWorktreePath({ rootDir: "/repo/project", worktreeName: "ignored", branch: "fusion/fn-1" }),
    ).resolves.toBe("/repo/project/.worktrees/fusion-fn-1");
  });

  it("prunes by listing worktrees and removing worktrunk managed entries", async () => {
    execMock
      .mockResolvedValueOnce({
        stdout:
          "worktree /repo\nbranch refs/heads/main\n\nworktree /repo/.worktrees/fusion-fn-1\nbranch refs/heads/fusion/fn-1\n\n",
        stderr: "",
      })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });
    const backend = new WorktrunkWorktreeBackend({ binaryPath: "worktrunk" });

    await expect(backend.prune({ rootDir: "/repo" })).resolves.toBeUndefined();
    expect(execMock).toHaveBeenNthCalledWith(
      1,
      "git worktree list --porcelain",
      expect.objectContaining({ cwd: "/repo", timeout: 60000, maxBuffer: 10485760 }),
    );
    expect(execMock).toHaveBeenNthCalledWith(
      2,
      '"worktrunk" "remove" "--foreground" "fusion/fn-1"',
      expect.objectContaining({ cwd: "/repo", timeout: 60000, maxBuffer: 10485760 }),
    );
  });
});

describe("WorktrunkOperationError", () => {
  it("preserves shape", () => {
    const error = new WorktrunkOperationError({
      operation: "create",
      code: "worktrunk_operation_failed",
      stderr: "stderr",
      exitCode: 2,
    });
    expect(error.name).toBe("WorktrunkOperationError");
    expect(error.operation).toBe("create");
    expect(error.code).toBe("worktrunk_operation_failed");
    expect(error.stderr).toBe("stderr");
    expect(error.exitCode).toBe(2);
  });
});

describe("removeWorktree", () => {
  it("uses native remove and emits worktree:remove audit", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      settings: {},
      audit,
      reason: RemovalReason.SelfHealingReclaim,
    });

    expect(execMock).toHaveBeenCalledWith(
      'git worktree remove "/repo/.worktrees/fn-1"',
      expect.objectContaining({ cwd: "/repo", timeout: 60000 }),
    );
    expect(audit.git).toHaveBeenCalledWith({ type: "worktree:remove", target: "/repo/.worktrees/fn-1" });
  });

  it("permits non-regenerable ignored content after a proven landing without force", async () => {
    execFileMock.mockResolvedValueOnce({ stdout: "!! .env\n", stderr: "" });
    execMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-251",
      settings: {},
      audit,
      taskId: "FN-251",
      reason: RemovalReason.CompletionLandedCleanup,
      postLandingProof: { landedSha: "abc123", source: "ai-merge-finalize" },
    });

    expect(execFileMock).toHaveBeenCalledWith(
      "git",
      ["status", "--porcelain=v1", "--ignored=matching", "--untracked-files=normal"],
      expect.objectContaining({ cwd: "/repo/.worktrees/fn-251" }),
    );
    expect(execMock).toHaveBeenCalledWith(
      'git worktree remove "/repo/.worktrees/fn-251"',
      expect.objectContaining({ cwd: "/repo", timeout: 60000 }),
    );
    expect(audit.git).toHaveBeenCalledWith({
      type: "worktree:post-landing-ignored-content-discarded",
      target: "/repo/.worktrees/fn-251",
      metadata: {
        taskId: "FN-251",
        reason: RemovalReason.CompletionLandedCleanup,
        source: "ai-merge-finalize",
        landedSha: "abc123",
      },
    });
  });

  it("rejects landing proof for every pre-existing removal reason", async () => {
    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-251",
      settings: {},
      taskId: "FN-251",
      reason: RemovalReason.PoolPrune,
      postLandingProof: { source: "test" },
    })).rejects.toBeInstanceOf(InvalidPostLandingProofUsageError);

    expect(execFileMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
  });

  /*
  FNXC:DormantRetainedRelease 2026-12-12-07:30 (RUFU-753):
  The durability channel's own guard tests. The ignored-only arm is admitted for the ONE reason in
  DURABLE_IGNORED_PROOF_REASONS, through its own flag and typed refusal; the landing-proof discard
  row (worktree:post-landing-ignored-content-discarded) must NEVER be written by this channel, because
  that event asserts a durable landing an unmerged review card does not have.
  */
  it("permits non-regenerable ignored content with a durable proof and never writes the landing discard row", async () => {
    execFileMock.mockResolvedValueOnce({ stdout: "!! .gate-bundle/\n", stderr: "" });
    execMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/rufu-753",
      settings: {},
      audit,
      taskId: "RUFU-753",
      reason: RemovalReason.DormantRetainedRelease,
      durableIgnoredProof: { source: "retained-worktree-release" },
    });

    expect(execMock).toHaveBeenCalledWith(
      'git worktree remove "/repo/.worktrees/rufu-753"',
      expect.objectContaining({ cwd: "/repo", timeout: 60000 }),
    );
    const auditedTypes = (audit.git.mock.calls as Array<[any]>).map(([input]) => input?.type);
    expect(auditedTypes).not.toContain("worktree:post-landing-ignored-content-discarded");
    expect(audit.git).toHaveBeenCalledWith({ type: "worktree:remove", target: "/repo/.worktrees/rufu-753" });
  });

  it("rejects durable ignored proof for every pre-existing removal reason", async () => {
    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/rufu-753",
      settings: {},
      taskId: "RUFU-753",
      reason: RemovalReason.PoolPrune,
      durableIgnoredProof: { source: "test" },
    })).rejects.toBeInstanceOf(InvalidDurableIgnoredProofUsageError);

    expect(execFileMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
  });

  it("rejects durable ignored proof combined with a landing proof", async () => {
    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/rufu-753",
      settings: {},
      taskId: "RUFU-753",
      reason: RemovalReason.DormantRetainedRelease,
      postLandingProof: { source: "test" },
      durableIgnoredProof: { source: "test" },
    })).rejects.toBeInstanceOf(InvalidDurableIgnoredProofUsageError);

    expect(execFileMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
  });

  it("rejects landing proof for the durability reason (POST_LANDING_PROOF_REASONS unchanged)", async () => {
    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/rufu-753",
      settings: {},
      taskId: "RUFU-753",
      reason: RemovalReason.DormantRetainedRelease,
      postLandingProof: { source: "test" },
    })).rejects.toBeInstanceOf(InvalidPostLandingProofUsageError);

    expect(execFileMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
  });

  it("removes regenerable ignored content during defensive cleanup and audits the discard", async () => {
    execFileMock.mockResolvedValueOnce({ stdout: "!! node_modules/\n", stderr: "" });
    execMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-9233",
      settings: {},
      audit,
      taskId: "FN-9233",
      reason: RemovalReason.PoolPrune,
    })).resolves.toMatchObject({ removed: true });

    expect(audit.git).toHaveBeenCalledWith({
      type: "worktree:removal-discarded-regenerable-content",
      target: "/repo/.worktrees/fn-9233",
      metadata: { taskId: "FN-9233", reason: RemovalReason.PoolPrune, entryCount: 1 },
    });
  });

  it("removes proven Fusion scratch and audits it as regenerable", async () => {
    execFileMock.mockResolvedValueOnce({ stdout: "!! .fusion/\n", stderr: "" });
    readdirMock.mockResolvedValueOnce(["cache"]);
    execMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-9276",
      settings: {},
      audit,
      taskId: "FN-9276",
      reason: RemovalReason.PoolPrune,
    })).resolves.toMatchObject({ removed: true });

    expect(audit.git).toHaveBeenCalledWith({
      type: "worktree:removal-discarded-regenerable-content",
      target: "/repo/.worktrees/fn-9276",
      metadata: { taskId: "FN-9276", reason: RemovalReason.PoolPrune, entryCount: 1 },
    });
    expect(audit.git).not.toHaveBeenCalledWith(expect.objectContaining({ type: "worktree:removal-preserved" }));
  });

  it("preserves non-regenerable ignored content without landing proof and audits it", async () => {
    execFileMock.mockResolvedValueOnce({ stdout: "!! .env\n", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-9233",
      settings: {},
      audit,
      taskId: "FN-9233",
      reason: RemovalReason.PoolPrune,
    })).rejects.toThrow(/preserving/);

    expect(audit.git).toHaveBeenCalledWith({
      type: "worktree:removal-preserved",
      target: "/repo/.worktrees/fn-9233",
      metadata: {
        taskId: "FN-9233",
        reason: RemovalReason.PoolPrune,
        source: undefined,
        classification: "ignored-only",
        hasPostLandingProof: false,
      },
    });
  });

  it("records deliverable and unverifiable defensive refusals", async () => {
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;
    execFileMock.mockResolvedValueOnce({ stdout: "?? wip.txt\n", stderr: "" });

    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-251",
      settings: {},
      audit,
      taskId: "FN-251",
      reason: RemovalReason.PoolPrune,
    })).rejects.toThrow(/preserving/);

    expect(audit.git).toHaveBeenCalledWith({
      type: "worktree:removal-preserved",
      target: "/repo/.worktrees/fn-251",
      metadata: {
        taskId: "FN-251",
        reason: RemovalReason.PoolPrune,
        source: undefined,
        classification: "deliverable",
        hasPostLandingProof: false,
      },
    });
  });

  it("routes regenerable defensive removal through worktrunk without force", async () => {
    execFileMock.mockResolvedValueOnce({ stdout: "!! dist/\n", stderr: "" });
    execMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-9233",
      settings: { worktrunk: { enabled: true, binaryPath: "worktrunk", onFailure: "fail" } as any },
      audit,
      taskId: "FN-9233",
      reason: RemovalReason.PoolPrune,
    });

    expect(execMock).toHaveBeenCalledWith(
      '"worktrunk" "remove" "--foreground" "/repo/.worktrees/fn-9233"',
      expect.objectContaining({ cwd: "/repo" }),
    );
    expect(audit.git).toHaveBeenCalledWith(expect.objectContaining({
      type: "worktree:removal-discarded-regenerable-content",
    }));
  });

  it("classifies FN-343 nonstandard temp merge worktree remove failures as harmless when porcelain is absent after prune", async () => {
    const tempPath = "/var/folders/demo/T/fusion-ai-merge-fn-327-A5uY3j";
    const validationError = {
      message: `Command failed: git worktree remove --force ${tempPath}`,
      stderr: `fatal: validation failed, cannot remove working tree: '${tempPath}/.git' is not a .git file, error code 2`,
      status: 2,
    };
    execMock
      .mockRejectedValueOnce(validationError)
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "worktree /repo\nbranch refs/heads/main\n", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    // A real-git fixture for this exact macOS temp shape is git-version sensitive:
    // some versions prune the malformed admin entry before emitting the validation
    // string. Keep the classifier deterministic by simulating the exact FN-327
    // command stderr, then assert the porcelain proof that no registered worktree
    // remains for the temp path.
    await expect(
      removeWorktree({
        rootDir: "/repo",
        worktreePath: tempPath,
        settings: {},
        audit,
        taskId: "FN-327",
        reason: RemovalReason.MergerCleanup,
      }),
    ).resolves.toMatchObject({
      removed: false,
      harmless: true,
      classification: "not-registered-after-prune",
      message: expect.stringContaining("no registered worktree remains after prune"),
    });

    expect(execMock).toHaveBeenNthCalledWith(
      2,
      "git worktree prune",
      expect.objectContaining({ cwd: "/repo" }),
    );
    expect(execMock).toHaveBeenNthCalledWith(
      3,
      "git worktree list --porcelain",
      expect.objectContaining({ cwd: "/repo" }),
    );
    expect(audit.git).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "worktree:remove-classified-harmless",
        target: tempPath,
        metadata: expect.objectContaining({
          reason: RemovalReason.MergerCleanup,
          classification: "not-registered-after-prune",
          registeredAfterPrune: false,
          stderrPreview: expect.stringContaining("is not a .git file"),
        }),
      }),
    );
  });

  it("does not downgrade non-temp merger cleanup failures even when porcelain would be absent", async () => {
    const worktreePath = "/repo/.worktrees/fn-327";
    const validationError = {
      message: `Command failed: git worktree remove --force ${worktreePath}`,
      stderr: `fatal: validation failed, cannot remove working tree: '${worktreePath}/.git' is not a .git file, error code 2`,
      status: 2,
    };
    execMock.mockRejectedValueOnce(validationError);

    await expect(
      removeWorktree({
        rootDir: "/repo",
        worktreePath,
        settings: {},
        taskId: "FN-327",
        reason: RemovalReason.MergerCleanup,
      }),
    ).rejects.toBe(validationError);

    expect(execMock).toHaveBeenCalledTimes(1);
  });

  it("keeps FN-343 remove failures visible when the temp path remains registered after prune", async () => {
    const tempPath = "/var/folders/demo/T/fusion-ai-merge-fn-327-A5uY3j";
    const validationError = {
      message: `Command failed: git worktree remove --force ${tempPath}`,
      stderr: `fatal: validation failed, cannot remove working tree: '${tempPath}/.git' is not a .git file, error code 2`,
      status: 2,
    };
    execMock
      .mockRejectedValueOnce(validationError)
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({
        stdout: `worktree /repo\nbranch refs/heads/main\n\nworktree ${tempPath}\nbranch refs/heads/fusion/fn-327\n`,
        stderr: "",
      });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await expect(
      removeWorktree({
        rootDir: "/repo",
        worktreePath: tempPath,
        settings: {},
        audit,
        taskId: "FN-327",
        reason: RemovalReason.MergerCleanup,
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("is not a .git file") });

    expect(execMock).toHaveBeenNthCalledWith(2, "git worktree prune", expect.objectContaining({ cwd: "/repo" }));
    expect(execMock).toHaveBeenNthCalledWith(3, "git worktree list --porcelain", expect.objectContaining({ cwd: "/repo" }));
    expect(audit.git).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "worktree:remove-leaked-registered-worktree",
        target: tempPath,
        metadata: expect.objectContaining({
          reason: RemovalReason.MergerCleanup,
          registeredAfterPrune: true,
        }),
      }),
    );
  });


  it("preserves the original remove failure when classification probes fail", async () => {
    const tempPath = "/var/folders/demo/T/fusion-ai-merge-fn-327-A5uY3j";
    const validationError = {
      message: `Command failed: git worktree remove --force ${tempPath}`,
      stderr: `fatal: validation failed, cannot remove working tree: '${tempPath}/.git' is not a .git file, error code 2`,
      status: 2,
    };
    const probeError = new Error("git worktree prune failed");
    execMock
      .mockRejectedValueOnce(validationError)
      .mockRejectedValueOnce(probeError);
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await expect(
      removeWorktree({
        rootDir: "/repo",
        worktreePath: tempPath,
        settings: {},
        audit,
        taskId: "FN-327",
        reason: RemovalReason.MergerCleanup,
      }),
    ).rejects.toBe(validationError);

    expect(execMock).toHaveBeenNthCalledWith(2, "git worktree prune", expect.objectContaining({ cwd: "/repo" }));
    expect(audit.git).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "worktree:remove-classification-probe-failed",
        target: tempPath,
        metadata: expect.objectContaining({
          reason: RemovalReason.MergerCleanup,
          stderrPreview: expect.stringContaining("is not a .git file"),
          probeError: expect.stringContaining("git worktree prune failed"),
        }),
      }),
    );
  });

  it("uses worktrunk remove and emits worktree:worktrunk-remove", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      settings: { worktrunk: { enabled: true, binaryPath: "worktrunk", onFailure: "fail" } as any },
      audit,
      taskId: "FN-1",
      reason: RemovalReason.SelfHealingReclaim,
    });

    expect(audit.git).toHaveBeenCalledWith({ type: "worktree:worktrunk-remove", target: "/repo/.worktrees/fn-1" });
  });

  it("falls back to native when worktrunk remove fails and onFailure=fallback-native", async () => {
    execMock
      .mockRejectedValueOnce(new WorktrunkOperationError({ operation: "remove", code: "worktrunk_operation_failed", stderr: "boom", exitCode: 1 }))
      .mockResolvedValueOnce({ stdout: "", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      settings: { worktrunk: { enabled: true, binaryPath: "worktrunk", onFailure: "fallback-native" } as any },
      audit,
      reason: RemovalReason.SelfHealingReclaim,
    });

    expect(audit.git).toHaveBeenCalledWith(
      expect.objectContaining({ type: "worktree:worktrunk-fallback", target: "/repo/.worktrees/fn-1" }),
    );
    expect(audit.git).toHaveBeenCalledWith({ type: "worktree:remove", target: "/repo/.worktrees/fn-1" });
  });

  it("rethrows worktrunk remove failure when onFailure=fail", async () => {
    execMock.mockRejectedValue(
      new WorktrunkOperationError({ operation: "remove", code: "worktrunk_operation_failed", stderr: "boom", exitCode: 1 }),
    );

    await expect(
      removeWorktree({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        settings: { worktrunk: { enabled: true, binaryPath: "worktrunk", onFailure: "fail" } as any },
        reason: RemovalReason.SelfHealingReclaim,
      }),
    ).rejects.toMatchObject({ code: "worktrunk_operation_failed", operation: "remove" });
  });

  it("surfaces missing worktrunk binary errors", async () => {
    await expect(
      removeWorktree({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        settings: { worktrunk: { enabled: true, onFailure: "fail" } as any },
        reason: RemovalReason.SelfHealingReclaim,
      }),
    ).rejects.toMatchObject({ code: "worktrunk_binary_missing", operation: "remove" });
  });

  it("reconciles same-task stale active session when defensive owner probe says not live", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;
    activeSessionRegistry.registerPath("/repo/.worktrees/fn-1", {
      taskId: "FN-1",
      kind: "executor",
      ownerKey: "FN-1/executor",
    });

    await removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      settings: {},
      audit,
      reason: RemovalReason.ExecutorDispose,
      expectedOwnerTaskId: "FN-1",
      liveOwnerProbe: () => false,
      // FN-5256: opt out of the min-idle window so this defensive-reconcile test
      // is unaffected by the new warm-up gate.
      reconcileMinIdleMs: 0,
    });

    expect(activeSessionRegistry.lookupByPath("/repo/.worktrees/fn-1")).toBeNull();
    expect(audit.git).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "worktree:active-session-reconciled",
        target: "/repo/.worktrees/fn-1",
        metadata: { taskId: "FN-1", source: "removeWorktree-defensive" },
      }),
    );
  });

  it("preserves refusal when same-task owner is still live", async () => {
    activeSessionRegistry.registerPath("/repo/.worktrees/fn-1", {
      taskId: "FN-1",
      kind: "executor",
      ownerKey: "FN-1/executor",
    });

    await expect(
      removeWorktree({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        settings: {},
        reason: RemovalReason.ExecutorDispose,
        expectedOwnerTaskId: "FN-1",
        liveOwnerProbe: () => true,
      }),
    ).rejects.toBeInstanceOf(ActiveSessionWorktreeRemovalError);
  });

  it("preserves foreign-owner refusal with defensive owner hints", async () => {
    activeSessionRegistry.registerPath("/repo/.worktrees/fn-1", {
      taskId: "FN-2",
      kind: "executor",
      ownerKey: "FN-2/executor",
    });

    await expect(
      removeWorktree({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        settings: {},
        reason: RemovalReason.ExecutorDispose,
        expectedOwnerTaskId: "FN-1",
        liveOwnerProbe: () => false,
      }),
    ).rejects.toMatchObject({
      name: "ActiveSessionWorktreeRemovalError",
      details: expect.objectContaining({ taskId: "FN-2" }),
    });
  });

  it("does not let task-deletion force bypass an executor session", async () => {
    activeSessionRegistry.registerPath("/repo/.worktrees/fn-1", {
      taskId: "FN-1",
      kind: "executor",
      ownerKey: "FN-1/executor",
    });

    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      settings: {},
      reason: RemovalReason.TaskDeletion,
      taskId: "FN-1",
      force: true,
    })).rejects.toBeInstanceOf(ActiveSessionWorktreeRemovalError);
  });

  it("accepts only the matching task-deletion cleanup reservation", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    activeSessionRegistry.registerPath("/repo/.worktrees/fn-1", {
      taskId: "FN-1",
      kind: "task-deletion-cleanup",
      ownerKey: "deleted-task-cleanup:FN-1",
    });

    await expect(removeWorktree({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      settings: {},
      reason: RemovalReason.TaskDeletion,
      taskId: "FN-1",
      force: true,
    })).resolves.toMatchObject({ removed: true });
  });

  it("keeps pre-FN-5346 behavior when defensive owner hints are omitted", async () => {
    activeSessionRegistry.registerPath("/repo/.worktrees/fn-1", {
      taskId: "FN-1",
      kind: "executor",
      ownerKey: "FN-1/executor",
    });

    await expect(
      removeWorktree({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        settings: {},
        reason: RemovalReason.ExecutorDispose,
      }),
    ).rejects.toBeInstanceOf(ActiveSessionWorktreeRemovalError);
  });
});

/*
FNXC:VerificationLeg 2026-12-18-21:30 (RUFU-1048 Step 3):
The live-leg fence in the central removeWorktree gate. A recorded leg whose pid is alive (or an
unreadable record — fail closed) refuses the removal with the typed error and one audit row; only an
allowlisted force proceeds, terminating the leg's process tree first. A stale (dead-pid) record
releases and proceeds. Every case runs against a REAL temp worktree directory so the record's path
identity (canonicalized parent = worktrees root) is the production derivation, not a fixture lie.
*/
describe("removeWorktree — live verification-leg fence", async () => {
  /*
  FNXC:VerificationLeg 2026-12-18-21:30 (RUFU-1048 Step 3):
  This file stubs node:fs down to existsSync and node:fs/promises to four probes, so the fixture
  takes its REAL filesystem helpers through importActual instead of the module-level imports.
  */
  const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const tempRoots: string[] = [];

  function makeWorktree(): {worktreesDir: string; worktreePath: string; rootDir: string} {
    const rootDir = realFs.mkdtempSync(join(tmpdir(), "rufu-1048-backend-fence-"));
    tempRoots.push(rootDir);
    const worktreesDir = join(rootDir, ".worktrees");
    const worktreePath = join(worktreesDir, "fn-1");
    realFs.mkdirSync(worktreePath, {recursive: true});
    return {rootDir, worktreesDir, worktreePath};
  }

  async function seedLiveRecord(worktreesDir: string, worktreePath: string, overrides: Record<string, unknown> = {}) {
    const record = createVerificationLegRecord({
      taskId: "FN-1",
      cwd: worktreePath,
      lane: "tool",
      enginePid: process.pid,
      ...overrides,
    });
    const result = await writeVerificationLegRecord({worktreesDir, path: worktreePath, record});
    expect(result.ok).toBe(true);
    return record;
  }

  afterEach(() => {
    while (tempRoots.length > 0) {
      const root = tempRoots.pop()!;
      try { realFs.rmSync(root, {recursive: true, force: true}); } catch { /* best effort */ }
    }
  });

  it("refuses every defensive maintenance reason while a leg is live", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    for (const reason of [
      RemovalReason.SelfHealingIdleSweep,
      RemovalReason.PoolPrune,
      RemovalReason.CompletionLandedCleanup,
      RemovalReason.SelfHealingReclaim,
      RemovalReason.MergerCleanup,
    ] as const) {
      const {rootDir, worktreesDir, worktreePath} = makeWorktree();
      const record = await seedLiveRecord(worktreesDir, worktreePath);
      const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

      await expect(
        removeWorktree({
          rootDir,
          worktreePath,
          settings: {},
          audit,
          taskId: "FN-1",
          reason,
        }),
      ).rejects.toBeInstanceOf(VerificationLegWorktreeRemovalError);

      expect(audit.git).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "worktree:removal-refused-verification-leg",
          target: worktreePath,
          metadata: expect.objectContaining({ legId: record.legId, reason }),
        }),
      );
      // The record survives the refusal: nothing was reclaimed.
      expect((await lookupVerificationLegForPath({worktreesDir, path: worktreePath})).status).toBe("record");
    }
  });

  it("refuses an unreadable record even for a force-allowed reason (fail closed without force)", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const {rootDir, worktreesDir, worktreePath} = makeWorktree();
    const canonical = canonicalizeVerificationLegPath(worktreePath);
    const key = createHash("sha256").update(canonical).digest("hex");
    const container = join(worktreesDir, VERIFICATION_LEG_DIRNAME);
    realFs.mkdirSync(container, {recursive: true});
    realFs.writeFileSync(join(container, `${key}.json`), "{ truncated,,,");
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    await expect(
      removeWorktree({
        rootDir,
        worktreePath,
        settings: {},
        audit,
        taskId: "FN-1",
        reason: RemovalReason.ExecutorDispose,
      }),
    ).rejects.toBeInstanceOf(VerificationLegWorktreeRemovalError);

    expect(audit.git).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "worktree:removal-refused-verification-leg",
        metadata: expect.objectContaining({ recordUnreadable: true }),
      }),
    );
  });

  it("proceeds plus forced-over row when an allowlisted force reason bypasses a live leg", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const {rootDir, worktreesDir, worktreePath} = makeWorktree();
    // A REAL short-lived child so the forced-over termination has something genuine to signal.
    const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const child = realSpawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"]);
    const record = await seedLiveRecord(worktreesDir, worktreePath, { childPid: child.pid });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    try {
      const outcome = await removeWorktree({
        rootDir,
        worktreePath,
        settings: {},
        audit,
        taskId: "FN-1",
        reason: RemovalReason.ExecutorDispose,
        force: true,
      });
      expect(outcome).toMatchObject({ removed: true });

      expect(audit.git).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "worktree:removal-forced-over-verification-leg",
          target: worktreePath,
          metadata: expect.objectContaining({ legId: record.legId, termination: "signalled" }),
        }),
      );
      // The record is released so the reclaimed checkout does not preserve itself.
      expect(await lookupVerificationLegForPath({worktreesDir, path: worktreePath})).toEqual({status: "absent"});
      // The leg's process tree is gone.
      let alive = true;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try { process.kill(child.pid!, 0); } catch { alive = false; break; }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(alive).toBe(false);
    } finally {
      try { child.kill("SIGKILL"); } catch { /* already dead */ }
    }
  });

  it("keeps a successor leg record written during the forced-over termination window (review B1 token gate)", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const {rootDir, worktreesDir, worktreePath} = makeWorktree();
    const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    // A child that IGNORES SIGTERM keeps the termination grace loop open — exactly the window in
    // which a successor leg could write a FRESH record for this path after the gate read the old one.
    // It announces readiness first: SIGTERM sent during node startup would hit the DEFAULT handler
    // before process.on(SIGTERM) is registered and kill the child outright.
    const marker = join(rootDir, "sigterm-received");
    const ready = join(rootDir, "child-ready");
    const child = realSpawn(process.execPath, ["-e",
      "require('fs').writeFileSync(process.env.LEG_READY,'r');process.on('SIGTERM',()=>require('fs').writeFileSync(process.env.LEG_MARKER,'t'));setInterval(()=>{},1000);",
    ], {env: {...process.env, LEG_READY: ready, LEG_MARKER: marker}});
    // Bounded wait for the handler to be registered before anything can signal the child.
    const readyDeadline = Date.now() + 5_000;
    while (!realFs.existsSync(ready) && Date.now() < readyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(realFs.existsSync(ready)).toBe(true);
    await seedLiveRecord(worktreesDir, worktreePath, { childPid: child.pid });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    try {
      const removal = removeWorktree({
        rootDir,
        worktreePath,
        settings: {},
        audit,
        taskId: "FN-1",
        reason: RemovalReason.ExecutorDispose,
        force: true,
      });
      // Bounded wait for the termination loop to actually signal the child. The marker can only
      // appear AFTER the gate has read the original record, so everything after it is inside the
      // forced-over window.
      const deadline = Date.now() + 5_000;
      while (!realFs.existsSync(marker) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(realFs.existsSync(marker)).toBe(true);
      // A successor leg takes over the path DURING the window and writes its own fresh record.
      const successor = createVerificationLegRecord({taskId: "FN-1", cwd: worktreePath, lane: "tool", enginePid: process.pid});
      const written = await writeVerificationLegRecord({worktreesDir, path: worktreePath, record: successor});
      expect(written.ok).toBe(true);

      const outcome = await removal;
      expect(outcome).toMatchObject({ removed: true });

      // The gate releases only the record it read (token gate): the successor's record survives,
      // so a later reclaim pass still sees a live leg instead of reading "absent" and deleting
      // under the successor's process.
      const after = await lookupVerificationLegForPath({worktreesDir, path: worktreePath});
      expect(after.status).toBe("record");
      if (after.status === "record") expect(after.record.token).toBe(successor.token);
    } finally {
      try { child.kill("SIGKILL"); } catch { /* already dead */ }
    }
  });

  it("keeps a successor written over an unreadable record during forced-over cleanup (review B1)", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const {rootDir, worktreesDir, worktreePath} = makeWorktree();
    const canonical = canonicalizeVerificationLegPath(worktreePath);
    const key = createHash("sha256").update(canonical).digest("hex");
    const container = join(worktreesDir, VERIFICATION_LEG_DIRNAME);
    realFs.mkdirSync(container, {recursive: true});
    realFs.writeFileSync(join(container, `${key}.json`), "{ truncated,,,");
    const successor = createVerificationLegRecord({
      taskId: "FN-1",
      cwd: worktreePath,
      lane: "tool",
      enginePid: process.pid,
    });
    const audit = {
      git: vi.fn().mockImplementation(async (event: {type?: string}) => {
        if (event.type === "worktree:removal-forced-over-verification-leg") {
          // The successor arrives after the gate read the unreadable record but before cleanup.
          await writeVerificationLegRecord({worktreesDir, path: worktreePath, record: successor});
        }
      }),
    } as any;

    const outcome = await removeWorktree({
      rootDir,
      worktreePath,
      settings: {},
      audit,
      taskId: "FN-1",
      reason: RemovalReason.ExecutorDispose,
      force: true,
    });
    expect(outcome).toMatchObject({ removed: true });
    const after = await lookupVerificationLegForPath({worktreesDir, path: worktreePath});
    expect(after.status).toBe("record");
    if (after.status === "record") expect(after.record.token).toBe(successor.token);
  });

  it("proceeds and releases the record when the recorded pid is dead", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const {rootDir, worktreesDir, worktreePath} = makeWorktree();
    await seedLiveRecord(worktreesDir, worktreePath, { childPid: 2 ** 30 - 1, enginePid: 2 ** 30 - 1 });
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    const outcome = await removeWorktree({
      rootDir,
      worktreePath,
      settings: {},
      audit,
      taskId: "FN-1",
      reason: RemovalReason.SelfHealingIdleSweep,
    });
    expect(outcome).toMatchObject({ removed: true });
    expect(audit.git).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "worktree:removal-refused-verification-leg" }),
    );
    expect(await lookupVerificationLegForPath({worktreesDir, path: worktreePath})).toEqual({status: "absent"});
  });

  it("proceeds and cleans up when the record is absent", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const {rootDir, worktreesDir, worktreePath} = makeWorktree();
    const audit = { git: vi.fn().mockResolvedValue(undefined) } as any;

    const outcome = await removeWorktree({
      rootDir,
      worktreePath,
      settings: {},
      audit,
      taskId: "FN-1",
      reason: RemovalReason.SelfHealingIdleSweep,
    });
    expect(outcome).toMatchObject({ removed: true });
    expect(audit.git).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "worktree:removal-refused-verification-leg" }),
    );
  });
});


describe("resolveWorktreeBackend", () => {
  it("uses native for undefined worktrunk", () => {
    expect(resolveWorktreeBackend({}).kind).toBe("native");
  });

  it("uses native when disabled", () => {
    expect(resolveWorktreeBackend({ worktrunk: { enabled: false } as any }).kind).toBe("native");
  });

  it("uses worktrunk when enabled with binaryPath", () => {
    expect(resolveWorktreeBackend({ worktrunk: { enabled: true, binaryPath: "worktrunk" } as any }).kind).toBe("worktrunk");
  });

  it("uses literal binaryPath over resolver when both are provided", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const resolver = vi.fn().mockResolvedValue("/resolved");
    const backend = resolveWorktreeBackend(
      { worktrunk: { enabled: true, binaryPath: " /literal " } as any },
      { binaryPathResolver: resolver },
    );

    await (backend as WorktrunkWorktreeBackend).remove({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
    });

    expect(resolver).not.toHaveBeenCalled();
    expect(execMock).toHaveBeenCalledWith(
      '"/literal" "remove" "--foreground" "fusion/fn-1"',
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  it("wires binaryPathResolver when literal is absent", async () => {
    execMock.mockResolvedValue({ stdout: "", stderr: "" });
    const resolver = vi.fn().mockResolvedValue("/resolved");
    const backend = resolveWorktreeBackend({ worktrunk: { enabled: true } as any }, { binaryPathResolver: resolver });

    await (backend as WorktrunkWorktreeBackend).remove({
      rootDir: "/repo",
      worktreePath: "/repo/.worktrees/fn-1",
      branch: "fusion/fn-1",
    });

    expect(resolver).toHaveBeenCalledTimes(1);
    expect(execMock).toHaveBeenCalledWith(
      '"/resolved" "remove" "--foreground" "fusion/fn-1"',
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  it("preserves null behavior when literal and resolver are absent", async () => {
    const backend = resolveWorktreeBackend({ worktrunk: { enabled: true } as any });

    await expect(
      (backend as WorktrunkWorktreeBackend).remove({
        rootDir: "/repo",
        worktreePath: "/repo/.worktrees/fn-1",
        branch: "fusion/fn-1",
      }),
    ).rejects.toMatchObject({ code: "worktrunk_binary_missing", operation: "remove" });
  });

  it("uses worktrunk when enabled without binaryPath", () => {
    expect(resolveWorktreeBackend({ worktrunk: { enabled: true } as any }).kind).toBe("worktrunk");
  });
});
