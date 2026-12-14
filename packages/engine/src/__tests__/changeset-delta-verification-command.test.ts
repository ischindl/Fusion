import { describe, it, expect, vi, beforeEach } from "vitest";

// FNXC:ChangesetDeltaGate 2026-12-14-05:45:
// Unit coverage for the delta-scoped changeset-format guard the merge lane
// composes into its verification command (RUFU-1260). We mock node:fs and
// node:child_process exactly the way file-scoped-verification.test.ts does, so
// `git diff` output and on-disk layout are driven deterministically without a
// real repo or pnpm spawn (no-slow-tests rule: the seam stays narrow).
vi.mock("node:child_process", () => ({
  execSync: vi.fn(),
  exec: vi.fn(),
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn().mockReturnValue(true),
  readFileSync: vi.fn(),
  readdirSync: vi.fn().mockReturnValue([]),
}));

import {
  deriveChangedChangesetFiles,
  composeChangesetGuardSegment,
  inferDefaultTestCommand,
} from "../merger.js";
import { describeTaskWedge } from "../notification/task-wedge-notification.js";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const mockedExecSync = vi.mocked(execSync);
const mockedExistsSync = vi.mocked(existsSync);
const mockedReadFileSync = vi.mocked(readFileSync);
const mockedReaddirSync = vi.mocked(readdirSync);

/**
 * Wire a single-package workspace whose git diff is `opts.diff`. The guard's
 * tree requirements (`.changeset` dir + the validator script) are controlled by
 * `opts.changesetTree` (default true) so the negative controls can switch them.
 */
function setupWorkspace(opts: { diff: string; changesetTree?: boolean; validatorScript?: boolean }): void {
  const changesetTree = opts.changesetTree ?? true;
  const validatorScript = opts.validatorScript ?? changesetTree;
  mockedExistsSync.mockImplementation((p: any) => {
    const path = String(p);
    if (path.endsWith("pnpm-workspace.yaml")) return true;
    if (path.endsWith("pnpm-lock.yaml")) return true;
    if (path.endsWith("package.json")) return true;
    if (path.endsWith(".changeset")) return changesetTree;
    if (path.endsWith("check-changeset-format.mjs")) return validatorScript;
    return false;
  });
  mockedReaddirSync.mockReturnValue(
    [{ name: "engine", isDirectory: () => true }] as any,
  );
  mockedReadFileSync.mockImplementation((p: any) => {
    const path = String(p);
    if (path.endsWith("pnpm-workspace.yaml")) return `packages:\n  - "packages/*"\n`;
    if (path.endsWith("packages/engine/package.json")) return JSON.stringify({ name: "@fusion/engine" });
    return JSON.stringify({ name: "unknown" });
  });
  mockedExecSync.mockImplementation((cmd: any) => {
    if (String(cmd).includes("git diff --name-only")) return opts.diff;
    return "";
  });
}

describe("deriveChangedChangesetFiles", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(false);
    mockedReaddirSync.mockReturnValue([] as any);
  });

  it("keeps only root-level .changeset/*.md entries from the diff", () => {
    setupWorkspace({
      diff: [
        ".changeset/rufu-1260-guard.md",
        ".changeset/README.md",
        ".changeset/nested/inner.md",
        "packages/engine/src/merger.ts",
        "docs/testing.md",
      ].join("\n"),
    });
    const files = deriveChangedChangesetFiles("/tmp/root", "main", "fusion/rufu-1260");
    expect(files).toEqual([".changeset/rufu-1260-guard.md"]);
  });

  it("reads the diff with --diff-filter=d so a DELETED changeset is never validated", () => {
    setupWorkspace({ diff: ".changeset/gone.md\n" });
    deriveChangedChangesetFiles("/tmp/root", "main", "fusion/x");
    expect(mockedExecSync).toHaveBeenCalledWith(
      "git diff --name-only --diff-filter=d 'main'...'fusion/x'",
      expect.objectContaining({ cwd: "/tmp/root" }),
    );
  });

  it("returns an empty array when the git diff fails (no guard granted)", () => {
    mockedExecSync.mockImplementation(() => {
      throw new Error("git failed");
    });
    expect(deriveChangedChangesetFiles("/tmp/root", "main", "fusion/x")).toEqual([]);
  });
});

describe("composeChangesetGuardSegment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(false);
    mockedReaddirSync.mockReturnValue([] as any);
  });

  it("composes the delta guard with the wedge token for a changeset-bearing diff", () => {
    setupWorkspace({ diff: ".changeset/rufu-1260-guard.md\npackages/engine/src/merger.ts\n" });
    const segment = composeChangesetGuardSegment("/tmp/root", "main", "fusion/rufu-1260");
    expect(segment).not.toBeNull();
    expect(segment).toContain("node scripts/check-changeset-format.mjs --files '.changeset/rufu-1260-guard.md'");
    // The failure path must carry the literal wedge token so describeTaskWedge
    // maps it to merge-blocked:changeset-format (the token existed only in
    // test fixtures before this guard).
    expect(segment).toContain("check:changeset-format");
  });

  it("returns null when the diff touches no .changeset/*.md (later-card negative control)", () => {
    setupWorkspace({ diff: "packages/engine/src/merger.ts\ndocs/testing.md\n" });
    expect(composeChangesetGuardSegment("/tmp/root", "main", "fusion/x")).toBeNull();
  });

  it("returns null when the tree has no .changeset directory", () => {
    setupWorkspace({ diff: ".changeset/guard.md\n", changesetTree: false });
    expect(composeChangesetGuardSegment("/tmp/root", "main", "fusion/x")).toBeNull();
  });

  it("returns null when the tree lacks the validator script", () => {
    setupWorkspace({ diff: ".changeset/guard.md\n", validatorScript: false });
    expect(composeChangesetGuardSegment("/tmp/root", "main", "fusion/x")).toBeNull();
  });

  it("shell-quotes a changeset path containing a single quote", () => {
    setupWorkspace({ diff: ".changeset/we'ird.md\n" });
    const segment = composeChangesetGuardSegment("/tmp/root", "main", "fusion/x");
    expect(segment).toContain(`'.changeset/we'\\''ird.md'`);
  });
});

describe("inferDefaultTestCommand — changeset guard composition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(false);
    mockedReaddirSync.mockReturnValue([] as any);
  });

  it("prefixes the guard on the file-scoped branch (the introducing-card shape)", () => {
    setupWorkspace({
      diff: [
        ".changeset/rufu-1260-guard.md",
        "packages/engine/src/merge/merger-workspace-test-commands.ts",
        "packages/engine/src/__tests__/changeset-delta-verification-command.test.ts",
      ].join("\n"),
    });
    const result = inferDefaultTestCommand("/tmp/root", undefined, undefined, "main", "fusion/rufu-1260", true);
    expect(result?.command).toContain("node scripts/check-changeset-format.mjs --files '.changeset/rufu-1260-guard.md'");
    expect(result?.command).toContain("exec vitest run");
    expect(result?.command?.indexOf("check-changeset-format")).toBeLessThan(result?.command?.indexOf("exec vitest run") ?? -1);
  });

  it("prefixes the guard on the explicit-command branch", () => {
    setupWorkspace({ diff: ".changeset/guard.md\n" });
    const result = inferDefaultTestCommand("/tmp/root", "vitest run --reporter=verbose", undefined, "main", "fusion/x", false);
    expect(result?.command).toBe(
      `node scripts/check-changeset-format.mjs --files '.changeset/guard.md' || { echo 'check:changeset-format' >&2; false; } && vitest run --reporter=verbose`,
    );
    expect(result?.testSource).toBe("explicit");
  });

  it("prefixes the guard on the package-scoped branch", () => {
    setupWorkspace({
      diff: ".changeset/guard.md\npackages/engine/src/merger.ts\n",
    });
    const result = inferDefaultTestCommand("/tmp/root", undefined, undefined, "main", "fusion/x", false);
    // scopeToChangedFiles=false skips file-scoping; the package diff has no
    // test file, so package scoping applies here.
    expect(result?.command).toContain("node scripts/check-changeset-format.mjs --files '.changeset/guard.md'");
    expect(result?.command).toContain("--filter '...@fusion/engine' test");
  });

  it("prefixes the guard on the unscoped fallback (changeset-only diff — the later-card-halt shape)", () => {
    // A pure changeset diff resolves zero test files and zero packages, so
    // scoping returns null and the unscoped `pnpm test` fallback is the ONLY
    // composition left — it must carry the guard too.
    setupWorkspace({ diff: ".changeset/guard.md\n" });
    const result = inferDefaultTestCommand("/tmp/root", undefined, undefined, "main", "fusion/x", true);
    expect(result?.command).toBe(
      `node scripts/check-changeset-format.mjs --files '.changeset/guard.md' || { echo 'check:changeset-format' >&2; false; } && pnpm test`,
    );
    expect(result?.testSource).toBe("inferred");
  });

  it("leaves the command untouched when the diff touches no changeset", () => {
    setupWorkspace({ diff: "packages/engine/src/__tests__/foo.test.ts\n" });
    const result = inferDefaultTestCommand("/tmp/root", undefined, undefined, "main", "fusion/x", true);
    expect(result?.command).not.toContain("check-changeset-format");
  });

  it("leaves the command untouched when no git context is provided", () => {
    setupWorkspace({ diff: ".changeset/guard.md\n" });
    const result = inferDefaultTestCommand("/tmp/root");
    expect(result?.command).toBe("pnpm test");
  });
});

describe("changeset-format wedge mapping", () => {
  it("a failed task carrying the refusal token maps to merge-blocked:changeset-format", () => {
    // The guard's failure output carries `check:changeset-format`; once that
    // text reaches the task error, the existing wedge mapping must answer with
    // the changeset-format remedy, not the generic gate sentence.
    const descriptor = describeTaskWedge({
      id: "RUFU-1260-T",
      status: "failed",
      error: "merge verification failed: check:changeset-format",
    } as any);
    expect(descriptor?.reasonKey).toBe("merge-blocked:changeset-format");
    expect(descriptor?.action).toContain("Fix the changeset format");
  });
});