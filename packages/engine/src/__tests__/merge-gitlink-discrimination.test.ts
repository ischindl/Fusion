/*
FNXC:MergeLaneGitlink 2026-12-15-10:48:
Pure classifier cases for RUFU-1365 (operator decision A): the range-raw parse, the
`.gitmodules` path parse, and the declaration lookup over real git fixtures. The live-lane
landing assertions live in merger-ai-gitlink-live-lane.test.ts; this file proves the
classifier's own contract without driving a merge.
*/
import { afterEach, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyGitlinkEntries,
  parseGitlinkEntries,
  parseGitmodulesPaths,
  probeMemberReachability,
  readGitmodulesFromCommit,
} from "../merge/merge-gitlink-discrimination.js";

const dirs: string[] = [];
afterEach(() => {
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

describe("parseGitlinkEntries (range raw form)", () => {
  it("parses a modified gitlink with its destination sha", () => {
    const entries = parseGitlinkEntries(":160000 160000 94b1170 59d0a0cdeadbeefdeadbeefdeadbeefdeadbeef M\tmember");
    expect(entries).toEqual([{ path: "member", sha: "59d0a0cdeadbeefdeadbeefdeadbeefdeadbeef" }]);
  });

  it("ignores a gitlink deletion (all-zero destination sha)", () => {
    const entries = parseGitlinkEntries(":160000 000000 59d0a0c 0000000000000000000000000000000000000000 D\tmember");
    expect(entries).toEqual([]);
  });

  it("ignores non-gitlink modes and keeps the destination path of a rename", () => {
    expect(parseGitlinkEntries(":100644 100644 aaa bbb M\tfile.txt")).toEqual([]);
    expect(parseGitlinkEntries(":000000 160000 0000000 ccc A\tnested")).toEqual([{ path: "nested", sha: "ccc" }]);
    const renamed = parseGitlinkEntries(":160000 160000 aaa ccc R100\told-member\tnew-member");
    expect(renamed).toEqual([{ path: "new-member", sha: "ccc" }]);
  });
});

describe("parseGitmodulesPaths", () => {
  it("collects declared submodule paths and resets context outside submodule sections", () => {
    const paths = parseGitmodulesPaths([
      '[submodule "member"]',
      "\tpath = member",
      "\turl = ../upstream",
      "",
      '[submodule "deep"]',
      "\tpath = libs/deep",
      "\turl = ../deep",
      "",
      '[other]',
      "\tpath = ignored",
    ].join("\n"));
    expect(paths.has("member")).toBe(true);
    expect(paths.has("libs/deep")).toBe(true);
    expect(paths.has("ignored")).toBe(false);
  });
});

describe("readGitmodulesFromCommit", () => {
  it("reads the file from a tree and answers undefined when absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fusion-gitmodules-read-"));
    dirs.push(dir);
    initRepo(dir);
    const sha = git(dir, "rev-parse HEAD");
    expect(await readGitmodulesFromCommit(dir, sha)).toBeUndefined();
    writeFileSync(join(dir, ".gitmodules"), '[submodule "m"]\n\tpath = m\n');
    git(dir, "add -A && git commit -q -m gm");
    const sha2 = git(dir, "rev-parse HEAD");
    expect(await readGitmodulesFromCommit(dir, sha2)).toContain("path = m");
  });
});

describe("classifyGitlinkEntries over real fixtures", () => {
  /*
  FNXC:MergeLaneGitlink 2026-12-15-11:20:
  A fixture branch commits its own change: an index-only gitlink made with
  `update-index --cacheinfo` is DROPPED by a later `git add -A` (the `nested` directory does
  not exist in the working tree, so `add -A` stages its deletion). Measured in a throwaway
  fixture before this restructure. Each `change` therefore commits directly.
  */
  function buildRootWithBranch(change: (dir: string) => void): string {
    const dir = mkdtempSync(join(tmpdir(), "fusion-gitlink-classify-"));
    dirs.push(dir);
    initRepo(dir);
    git(dir, "checkout -q -b feat");
    change(dir);
    const tip = git(dir, "rev-parse main");
    const squash = git(dir, "rev-parse feat");
    git(dir, "checkout -q main");
    return `${dir}\u0000${tip}\u0000${squash}`;
  }

  it("classifies an undeclared 160000 entry (no .gitmodules at all)", async () => {
    const encoded = buildRootWithBranch((dir) => {
      const base = mkdtempSync(join(tmpdir(), "fusion-gitlink-up-"));
      dirs.push(base);
      const upstream = join(base, "up");
      mkdirSync(upstream);
      initRepo(upstream, "u.txt");
      const sha = git(upstream, "rev-parse HEAD");
      git(dir, `update-index --add --cacheinfo 160000,${sha},nested`);
      git(dir, "commit -q -m feature");
    });
    const [dir, tip, squash] = encoded.split("\u0000");
    const entries = await classifyGitlinkEntries({ mergeRoot: dir, tipSha: tip, squashSha: squash, taskId: "T-1" });
    expect(entries).toHaveLength(1);
    expect(entries[0].path).toBe("nested");
    expect(entries[0].declared).toBe(false);
    expect(entries[0].reachability).toBeUndefined();
  });

  it("classifies a .gitmodules-present-but-not-naming-path entry as undeclared", async () => {
    const encoded = buildRootWithBranch((dir) => {
      writeFileSync(join(dir, ".gitmodules"), '[submodule "other"]\n\tpath = elsewhere\n\turl = ../x\n');
      const base = mkdtempSync(join(tmpdir(), "fusion-gitlink-up2-"));
      dirs.push(base);
      const upstream = join(base, "up");
      mkdirSync(upstream);
      initRepo(upstream, "u.txt");
      const sha = git(upstream, "rev-parse HEAD");
      git(dir, `update-index --add --cacheinfo 160000,${sha},nested`);
      git(dir, "commit -q -m feature");
    });
    const [dir, tip, squash] = encoded.split("\u0000");
    const entries = await classifyGitlinkEntries({ mergeRoot: dir, tipSha: tip, squashSha: squash, taskId: "T-1" });
    expect(entries).toHaveLength(1);
    expect(entries[0].declared).toBe(false);
  });

  it("classifies a declared submodule bump and measures reachability as unknown in an uninitialized checkout", async () => {
    const base = mkdtempSync(join(tmpdir(), "fusion-gitlink-sub-"));
    dirs.push(base);
    const upstream = join(base, "up");
    mkdirSync(upstream);
    initRepo(upstream, "u.txt");
    const dir = join(base, "root");
    mkdirSync(dir);
    initRepo(dir);
    git(dir, "-c protocol.file.allow=always -c submodule.recurse=false submodule add -q " + upstream + " member");
    git(dir, "commit -q -m declare");
    git(join(dir, "member"), "config user.email test@example.com");
    git(join(dir, "member"), "config user.name Test");
    writeFileSync(join(dir, "member", "bump.txt"), "bump\n");
    git(join(dir, "member"), "add -A");
    git(join(dir, "member"), "commit -q -m bump");
    git(dir, "add member");
    git(dir, "commit -q -m 'bump member'");
    const tip = git(dir, "rev-parse HEAD~1");
    const squash = git(dir, "rev-parse HEAD");

    const entries = await classifyGitlinkEntries({ mergeRoot: dir, tipSha: tip, squashSha: squash, taskId: "T-1" });
    expect(entries).toHaveLength(1);
    expect(entries[0].path).toBe("member");
    expect(entries[0].declared).toBe(true);
    // The submodule IS initialized in this checkout and carries the recorded commit.
    expect(entries[0].reachability).toBe("reachable");

    // An uninitialized member gitdir reads `unknown`, never `proven-absent`.
    const unknown = await probeMemberReachability(dir, "never-initialized", squash);
    expect(unknown).toBe("unknown");
  });

  it("returns no entries for a plain-file squash (single-repo boundary)", async () => {
    const encoded = buildRootWithBranch((dir) => {
      writeFileSync(join(dir, "feature.txt"), "x\n");
      git(dir, "add -A");
      git(dir, "commit -q -m feature");
    });
    const [dir, tip, squash] = encoded.split("\u0000");
    const entries = await classifyGitlinkEntries({ mergeRoot: dir, tipSha: tip, squashSha: squash, taskId: "T-1" });
    expect(entries).toEqual([]);
  });
});