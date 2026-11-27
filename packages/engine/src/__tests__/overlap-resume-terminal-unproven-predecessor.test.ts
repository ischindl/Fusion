import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminalBlockersWithoutEvidence, unsettledDeliveries } from "../execution/overlap-resume-analysis.js";
import { OverlapResumeSynchronizationError, __resetOverlapReconciliationDiagnosticDedup, synchronizeOverlapWaitBeforeExecution } from "../executor/overlap-resume-gate.js";

/*
FNXC:OverlapWaitSynchronization 2026-11-27-16:04 (RUFU-1079):
The four states a predecessor can be in, exercised against REAL git ancestry rather than a "blocker delivered"
fake. The state that regressed for 27 cards is the fourth: a blocker in a terminal lane that left no
`mergeDetails` behind (manual squash-land, or a lane with no publish step), which the resume gate used to read
as an unknown delivery and refuse forever. Measured on this board 2026-11-27: RUFU-486 at attempt 54 behind
RUFU-524 (`column: done`, `merge_details` NULL) whose landed commit was already an ancestor of RUFU-486's own
HEAD, so the wait was waiting on an artifact, not on work.
*/

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * A repository whose `main` is the integration trunk, plus a waiter worktree on `fusion/waiter`.
 * `trunkMoves` decides the ONLY difference between the released case and the refused one: whether the checkout
 * already contains the local trunk ref.
 */
async function fixture(options: { trunkMoves: boolean }): Promise<{ waitingPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "fusion-overlap-terminal-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  await writeFile(join(root, "shared.ts"), "export function sharedApi(a: string) {}\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "c0");
  git(root, "checkout", "-qb", "fusion/waiter");
  git(root, "checkout", "-q", "main");
  if (options.trunkMoves) {
    await writeFile(join(root, "trunk-only.ts"), "export const trunkOnly = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "trunk moved after the waiter branch was cut");
  }
  const waitingPath = `${root}-waiting`;
  roots.push(waitingPath);
  git(root, "worktree", "add", "-q", waitingPath, "fusion/waiter");
  return { waitingPath };
}

function store(options: { blockerColumn: string | undefined }) {
  let revision = 1;
  const waiter = {
    id: "FN-B",
    prompt: "## Mission\nUse `sharedApi`.\n\n## File Scope\n- `shared.ts`\n\n## Steps\n",
    modifiedFiles: [],
    declaredSymbols: ["sharedApi"],
    lineageId: "lineage-b",
  } as any;
  return {
    // No durable delivery snapshot: the episode's only evidence is the blocker row, exactly like RUFU-486's.
    listTaskOverlapWaits: vi.fn(async () => [{ taskId: "FN-B", episodeId: "episode-1", blockerTaskId: "FN-A", phase: "observed", revision, attempt: 54 }]),
    getTask: vi.fn(async (id: string) => id === "FN-B"
      ? waiter
      : { id: "FN-A", column: options.blockerColumn, summary: "Landed by hand, recorded nothing", mergeDetails: null }),
    claimTaskOverlapWait: vi.fn(async (claim: any) => ({ taskId: "FN-B", episodeId: "episode-1", blockerTaskId: "FN-A", phase: "analyzing", revision: ++revision, attempt: 55, owner: claim.owner })),
    completeTaskOverlapWait: vi.fn(async (input: any) => ({ taskId: "FN-B", episodeId: "episode-1", blockerTaskId: "FN-A", phase: input.phase, revision: ++revision, attempt: 55, owner: input.owner, receipt: input.receipt })),
    logEntry: vi.fn(async () => undefined),
    waiter,
  } as any;
}

afterEach(async () => {
  __resetOverlapReconciliationDiagnosticDedup();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

describe("overlap resume gate: a terminal predecessor that can never deliver", () => {
  it("releases the wait when the checkout already contains the local trunk the branch was cut from", async () => {
    const fx = await fixture({ trunkMoves: false });
    const mock = store({ blockerColumn: "done" });

    const result = await synchronizeOverlapWaitBeforeExecution({
      task: mock.waiter, store: mock, worktreePath: fx.waitingPath, owner: "owner-1",
    });

    expect(result.analysis?.decision).toBe("resume");
    expect(result.analysis?.reason).toBe("checkout-current-terminal-blocker");
    expect(mock.completeTaskOverlapWait).toHaveBeenCalledWith(expect.objectContaining({ phase: "ready" }));
    const written = mock.logEntry.mock.calls.map((call: unknown[]) => String(call[1])).join("\n");
    expect(written).toContain("are terminal with no landing artifact");
    expect(written).toContain("already contains main");
  });

  it("still refuses when the trunk has moved past the checkout, because then the wait could still be real", async () => {
    const fx = await fixture({ trunkMoves: true });
    const mock = store({ blockerColumn: "done" });

    await expect(synchronizeOverlapWaitBeforeExecution({
      task: mock.waiter, store: mock, worktreePath: fx.waitingPath, owner: "owner-1",
    })).rejects.toMatchObject({ reason: "delivery-unavailable" });
    expect(mock.completeTaskOverlapWait).toHaveBeenCalledWith(expect.objectContaining({ phase: "freshness-pending" }));
  });

  it("refuses a blocker that still lives, however current the checkout is", async () => {
    const fx = await fixture({ trunkMoves: false });
    const mock = store({ blockerColumn: "in-progress" });

    await expect(synchronizeOverlapWaitBeforeExecution({
      task: mock.waiter, store: mock, worktreePath: fx.waitingPath, owner: "owner-1",
    })).rejects.toBeInstanceOf(OverlapResumeSynchronizationError);
    expect(mock.completeTaskOverlapWait).toHaveBeenCalledWith(expect.objectContaining({ phase: "freshness-pending" }));
  });

  it("falls back to a resolvable trunk name when the recorded base branch is not a local ref", async () => {
    const fx = await fixture({ trunkMoves: false });
    const mock = store({ blockerColumn: "archived" });
    mock.waiter.baseBranch = "release/never-fetched";

    const result = await synchronizeOverlapWaitBeforeExecution({
      task: mock.waiter, store: mock, worktreePath: fx.waitingPath, owner: "owner-1",
    });

    expect(result.analysis?.reason).toBe("checkout-current-terminal-blocker");
  });

  it("classifies the four predecessor states apart, and never on branch presence", () => {
    const unsettled = [
      { blockerTaskId: "DONE-NOTHING", repository: ".", evidence: "unavailable" as const },
      { blockerTaskId: "LIVE-NOTHING", repository: ".", evidence: "unavailable" as const },
      { blockerTaskId: "DONE-SHA-OUT-OF-CHECKOUT", repository: ".", evidence: "merge-details" as const, landedSha: "deadbeef" },
      { blockerTaskId: "DONE-DELIVERED", repository: ".", evidence: "merge-details" as const, landedSha: "cafebeef", paths: [{ path: "shared.ts", status: "modified" as const }], noOp: false },
    ];
    const columns = new Map<string, string | undefined>([
      ["DONE-NOTHING", "done"], ["LIVE-NOTHING", "in-progress"],
      ["DONE-SHA-OUT-OF-CHECKOUT", "done"], ["DONE-DELIVERED", "done"],
    ]);

    // A delivery that NAMES a SHA is settled evidence: its freshness is proven by the gate's ancestry probe,
    // not by this classifier. Only a sha-less unknown can be an unsatisfiable edge.
    expect(unsettledDeliveries(unsettled as any).map((row: any) => row.blockerTaskId))
      .toEqual(["DONE-NOTHING", "LIVE-NOTHING"]);
    // A terminal lane alone is not enough: an unsettled delivery that names a SHA is a real missing commit,
    // and a live blocker is a normal wait, not an unsatisfiable edge.
    expect(terminalBlockersWithoutEvidence(unsettled as any, columns).map((row: any) => row.blockerTaskId))
      .toEqual(["DONE-NOTHING"]);
  });
});
