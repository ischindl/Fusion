/*
FNXC:DormantRetainedRelease 2026-12-12-07:05 (RUFU-753):
Unit regressions for the disposability proof (CheckoutEmptinessProver.proveDisposabilityTasks) with
an injected git runner, plus the shared counting helper the proof and the door use.

The proof is a NEW safety axis beside emptiness: a retained checkout is disposable when the tree
holds nothing but ignored output AND the entry's branch ref resolves in the main repository. Every
refusal code keeps the checkout and the slot; `unknown` has no disposal analogue - refusal IS the
fail-closed answer.

The ignored-only fixtures mirror the operator's real tree shape (a dot-prefixed generated output
directory covered by a committed ignore rule, like packages/core/.gate-bundle/), which is exactly the
shape REGENERABLE_IGNORED_DIR_NAMES does NOT admit - that is why the durable channel exists.
*/
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";
import { CheckoutEmptinessProver } from "../worktree/checkout-emptiness.js";
import { deliverableCountsFromPorcelain } from "../worktree/worktree-backend.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface FakeGitEntry {
  porcelain?: string;
  porcelainFails?: boolean;
  branchOk?: boolean;
}

function buildProver(
  root: string,
  table: Record<string, FakeGitEntry>,
): { prover: CheckoutEmptinessProver; calls: string[] } {
  const calls: string[] = [];
  const prover = new CheckoutEmptinessProver({
    rootDir: root,
    integrationBranch: "main",
    execImpl: async (command, options) => {
      calls.push(`${options.cwd}|${command}`);
      const entry = table[options.cwd];
      if (!entry) throw new Error(`unexpected cwd: ${options.cwd}`);
      if (command.includes("rev-parse")) {
        if (entry.branchOk === false) throw new Error("fatal: needed a single revision");
        return { stdout: "abc123def456\n" };
      }
      if (entry.porcelainFails) throw new Error("fatal: not a git repository");
      return { stdout: entry.porcelain ?? "" };
    },
  });
  return { prover, calls };
}

function realWorktree(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `rufu-753-disposal-${name}-`));
  tempDirs.push(root);
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  return worktree;
}

function task(worktree: string, branch: string | undefined, id = "RUFU-753-D"): Task {
  return { id, worktree, branch } as unknown as Task;
}

describe("disposability proof — content classes", () => {
  it("a clean tree with a resolvable branch is disposable as clean", async () => {
    const worktree = realWorktree("clean");
    const { prover } = buildProver(worktree, { [worktree]: { porcelain: "" } });
    const verdicts = await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-clean"));
    expect(verdicts.get("")).toEqual({ key: "", path: worktree, disposable: true, contentClass: "clean" });
  });

  it("an allowlisted regenerable-ignored tree is disposable as regenerable", async () => {
    const worktree = realWorktree("regen");
    const { prover } = buildProver(worktree, { [worktree]: { porcelain: "!! node_modules/\n" } });
    const verdicts = await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-regen"));
    expect(verdicts.get("")).toEqual({ key: "", path: worktree, disposable: true, contentClass: "regenerable" });
  });

  it("a proven scratch root (.fusion/cache children) classifies regenerable", async () => {
    const worktree = realWorktree("scratch");
    mkdirSync(join(worktree, ".fusion", "cache"), { recursive: true });
    const { prover } = buildProver(worktree, { [worktree]: { porcelain: "!! .fusion/\n" } });
    const verdicts = await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-scratch"));
    expect(verdicts.get("")).toEqual({ key: "", path: worktree, disposable: true, contentClass: "regenerable" });
  });

  it("the operator fixture shape (generated ignored dir, NOT allowlisted) is disposable as durable-ignored", async () => {
    const worktree = realWorktree("gatebundle");
    // Mirrors packages/core/.gate-bundle/: a committed ignore rule over generated output. The
    // allowlist does NOT admit it, so only the durability channel can release it.
    const { prover } = buildProver(worktree, { [worktree]: { porcelain: "!! .gate-bundle/\n" } });
    const verdicts = await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-gatebundle"));
    expect(verdicts.get("")).toEqual({
      key: "",
      path: worktree,
      disposable: true,
      contentClass: "durable-ignored",
    });
  });
});

describe("disposability proof — refusals (every one keeps the checkout AND the slot)", () => {
  it("an unresolvable branch ref refuses branch-unresolvable", async () => {
    const worktree = realWorktree("nounresolvable");
    const { prover } = buildProver(worktree, { [worktree]: { porcelain: "!! .gate-bundle/\n", branchOk: false } });
    const verdicts = await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-gone-ref"));
    expect(verdicts.get("")).toEqual({ key: "", path: worktree, disposable: false, refusal: "branch-unresolvable" });
  });

  it("a missing branch on the entry refuses branch-unresolvable before any rev-parse", async () => {
    const worktree = realWorktree("nobranch");
    const { prover, calls } = buildProver(worktree, { [worktree]: { porcelain: "!! .gate-bundle/\n" } });
    const verdicts = await prover.proveDisposabilityTask(task(worktree, undefined));
    expect(verdicts.get("")).toEqual({ key: "", path: worktree, disposable: false, refusal: "branch-unresolvable" });
    expect(calls.filter((call) => call.includes("rev-parse"))).toHaveLength(0);
  });

  it("operator-content ignored entries refuse ignored-operator-content", async () => {
    const worktree = realWorktree("operator");
    const { prover } = buildProver(worktree, {
      [worktree]: { porcelain: "!! .gate-bundle/\n!! .env\n" },
    });
    const verdicts = await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-operator"));
    expect(verdicts.get("")).toEqual({ key: "", path: worktree, disposable: false, refusal: "ignored-operator-content" });
  });

  it("a denied key suffix inside an ignored tree refuses ignored-operator-content", async () => {
    const worktree = realWorktree("keyfile");
    const { prover } = buildProver(worktree, {
      [worktree]: { porcelain: "!! .gate-bundle/\n!! secrets/server.key\n" },
    });
    const verdicts = await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-keyfile"));
    expect(verdicts.get("")).toEqual({ key: "", path: worktree, disposable: false, refusal: "ignored-operator-content" });
  });

  it("modified or untracked deliverable content refuses deliverable-content", async () => {
    const modified = realWorktree("modified");
    const modifiedProver = buildProver(modified, { [modified]: { porcelain: " M src/a.ts\n!! .gate-bundle/\n" } });
    const modifiedVerdicts = await modifiedProver.prover.proveDisposabilityTask(task(modified, "fusion/rufu-753-mod"));
    expect(modifiedVerdicts.get("")).toEqual({ key: "", path: modified, disposable: false, refusal: "deliverable-content" });

    const untracked = realWorktree("untracked");
    const untrackedProver = buildProver(untracked, { [untracked]: { porcelain: "?? notes.txt\n" } });
    const untrackedVerdicts = await untrackedProver.prover.proveDisposabilityTask(task(untracked, "fusion/rufu-753-untracked"));
    expect(untrackedVerdicts.get("")).toEqual({ key: "", path: untracked, disposable: false, refusal: "deliverable-content" });
  });

  it("a vanished directory refuses path-absent without a single git call", async () => {
    const root = mkdtempSync(join(tmpdir(), "rufu-753-absent-"));
    tempDirs.push(root);
    const { prover, calls } = buildProver(root, {});
    const verdicts = await prover.proveDisposabilityTask(task(join(root, "never-created"), "fusion/rufu-753-absent"));
    expect(verdicts.get("")).toEqual({
      key: "",
      path: join(root, "never-created"),
      disposable: false,
      refusal: "path-absent",
    });
    expect(calls).toHaveLength(0);
  });

  it("a failed porcelain read refuses probe-failed (absence of proof is never proof of discard)", async () => {
    const worktree = realWorktree("probefail");
    const { prover } = buildProver(worktree, { [worktree]: { porcelainFails: true } });
    const verdicts = await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-probefail"));
    expect(verdicts.get("")).toEqual({ key: "", path: worktree, disposable: false, refusal: "probe-failed" });
  });
});

describe("disposability proof — caching and counting contract", () => {
  it("never serves disposability from the emptiness cache: every call re-proves", async () => {
    const worktree = realWorktree("nocache");
    const { prover, calls } = buildProver(worktree, { [worktree]: { porcelain: "" } });
    await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-nocache"));
    await prover.proveDisposabilityTask(task(worktree, "fusion/rufu-753-nocache"));
    // A removal authorization must be a real proof: two calls mean two porcelain reads.
    expect(calls.filter((call) => call.includes("status"))).toHaveLength(2);
  });

  it("the shared counter reads zero/zero on the ignored-only fixture and non-zero on deliverable trees", () => {
    const ignoredOnly = deliverableCountsFromPorcelain("!! .gate-bundle/\n!! dist/\n");
    expect(ignoredOnly.modifiedCount).toBe(0);
    expect(ignoredOnly.untrackedCount).toBe(0);

    const modified = deliverableCountsFromPorcelain(" M src/a.ts\n?? notes.txt\n");
    expect(modified.modifiedCount).toBeGreaterThan(0);
    expect(modified.untrackedCount).toBeGreaterThan(0);

    const mixed = deliverableCountsFromPorcelain(" M src/a.ts\n!! node_modules/\n");
    expect(mixed.modifiedCount).toBe(1);
    expect(mixed.untrackedCount).toBe(0);
  });
});