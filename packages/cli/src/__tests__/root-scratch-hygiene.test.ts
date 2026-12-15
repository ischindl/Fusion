import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const workspaceRoot = resolve(import.meta.dirname, "../../../..");

/*
FNXC:RepoScratchHygiene 2026-12-14-03:15 (RUFU-1159):
Trunk junk in the repo root is misattributed scratch: a code review on RUFU-715 cited the committed
.up.patch as that card's own untracked leftover, and 107 evidence captures under root artifacts/ were
committed by merge/squash landings via the bare `git add -A` staging sites (merger.ts, merger-integration-
worktree.ts, pr-conflict-resolver.ts, worktree-change-preservation.ts --intent-to-add). These assertions
pin the three invariants that keep a card's working tree free of pre-existing junk:
  (a) the dead sync patch is no longer tracked,
  (b) every scratch path named by the Step 0 enumeration matches an ignore rule (including the
      pre-existing .tmp-* class, so a future edit cannot weaken it),
  (c) no TRACKED path is matched by an ignore rule beyond the recorded baseline.
(c) is the counter-hazard: filterStagedGitignoredPaths uses `check-ignore --no-index`, which reports a
path even when it is tracked, so a rule matching a tracked file silently unstages its legitimate changes
from every squash (measured: the .snap class, RUFU-1179). The Step 0 baseline measured on the live tree
before this card's edits was EMPTY - `git ls-files --cached --ignored --exclude-standard` returned zero
entries (the .snap class is shielded by the landed RUFU-1179 negation). This rule set may neither add to
nor shrink that set.
Budget per FN-5048: one `git ls-files` plus batched `check-ignore` calls, real git on the workspace root,
no repo construction, no timers.
*/

interface GitResult {
  status: number | null;
  stdout: string;
}

function git(args: string[], input?: string): GitResult {
  try {
    const stdout = execFileSync("git", args, {
      cwd: workspaceRoot,
      encoding: "utf8",
      input,
      stdio: input === undefined ? "pipe" : ["pipe", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
    return { status: 0, stdout };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: Buffer | string };
    return { status: e.status ?? null, stdout: (e.stdout ?? "").toString() };
  }
}

/** The scratch class enumerated at Step 0 of RUFU-1159. Every entry must match an ignore rule. */
const ENUMERATED_SCRATCH_PATHS = [
  ".up.patch",
  ".i18n-stage-files.txt",
  "artifacts/FN-324/alpha-desktop.png",
  "artifacts/RUFU-648/closure-park-desktop-1440.png",
  ".pytest_cache/junit.xml",
  "Heap.20261214.030600.12345.0.001.heapsnapshot",
  // Pre-existing root scratch class (RUFU-1174): probed synthetically so a future edit cannot weaken it.
  ".tmp-rufu1159-probe",
] as const;

describe("root scratch hygiene (RUFU-1159)", () => {
  it("no longer tracks the dead upstream-sync patch", () => {
    const result = git(["ls-files", "--", ".up.patch"]);
    expect(result.stdout.trim()).toBe("");
  });

  it("matches every enumerated root scratch path with an ignore rule", () => {
    for (const scratchPath of ENUMERATED_SCRATCH_PATHS) {
      // -q: exit 0 means ignored, 1 means not. --no-index is required so tracked-and-ignored paths
      // are still reported; without it a run is not evidence.
      const result = git(["check-ignore", "-q", "--no-index", "--", scratchPath]);
      expect(result.status, `expected ${scratchPath} to be ignored (check-ignore exit ${result.status})`).toBe(0);
    }
  });

  it("matches no tracked path beyond the recorded empty Step 0 baseline", () => {
    // Batched: one ls-files over the whole index, one check-ignore --no-index --stdin over that list.
    const tracked = git(["ls-files", "-z"]).stdout;
    const trackedPaths = tracked.split("\0").filter((p) => p.length > 0);
    expect(trackedPaths.length).toBeGreaterThan(0);

    const ignored = git(["check-ignore", "--no-index", "--stdin", "-z"], tracked).stdout;
    const ignoredTracked = ignored.split("\0").filter((p) => p.length > 0);

    // Step 0 baseline (measured 2026-12-14 on the live tree before this card's edits):
    // `git ls-files --cached --ignored --exclude-standard` returned ZERO entries. The card may neither
    // add to nor shrink that set.
    expect(ignoredTracked).toEqual([]);
  });

  it("keeps product code with an artifacts segment fully trackable", () => {
    // The /artifacts/ rule is root-anchored on purpose: deeper `artifacts` segments are product code.
    for (const productPath of [
      "packages/engine/src/review-artifacts/index.ts",
      "plugins/fusion-plugin-compound-engineering/src/artifacts/discovery.ts",
    ]) {
      const result = git(["check-ignore", "-q", "--no-index", "--", productPath]);
      expect(result.status, `expected ${productPath} NOT to be ignored`).toBe(1);
      expect(git(["ls-files", "--error-unmatch", "--", productPath]).status).toBe(0);
    }
  });
});