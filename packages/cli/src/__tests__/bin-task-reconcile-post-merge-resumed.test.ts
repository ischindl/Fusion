// @vitest-environment node

/*
FNXC:PostMergeRecovery 2026-12-02-01:50 (RUFU-465 Step 3):
`fn task reconcile <id>` is the surface an operator actually reads, and a post-merge re-seed is the one
success arm it had never printed. The engine already answers `{outcome:"resumed", gateId, attempt}` for a
card whose required post-merge verification gate was re-seeded, and the CLI maps that arm to its own
sentence, but nothing pinned the mapping — so a rename on either side of that single `outcome` switch would
have made the CLI report a recovery that actually happened as a refusal, and `exit 1`, while the engine kept
working. RUFU-306's card is the shape: the reconcile answered "nothing was reconciled" for a pass that had
just installed a fresh gate run.

Two promises, both cheap to regress:
1. `resumed` is a SUCCESS line naming the gate, and the command exits 0 — the operator is told to go look at
   the gate, not to retry the reconcile;
2. the not-idle deferral stays a REFUSAL with its own sentence and a nonzero exit, because a live lease means
   "wait", and a CLI that called it success would send the operator away while the card is still recovering.

Only the fence is stubbed, at its construction, exactly as `bin-task-reconcile.test.ts` does, so the CLI's
own outcome-to-sentence mapping is the whole subject.
*/

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTaskReconcile } from "../commands/task.js";

const reconcileLandedReviewTask = vi.hoisted(() => vi.fn());
const describeLandedTruth = vi.hoisted(() => vi.fn());
const reopenUnprovenLandedTask = vi.hoisted(() => vi.fn());
const reconcileManagerCtor = vi.hoisted(() => vi.fn());
const resolveProjectMock = vi.hoisted(() => vi.fn());

vi.mock("@fusion/engine", async (importActual) => {
  const actual = await importActual<typeof import("@fusion/engine")>();
  return { ...actual, SelfHealingManager: reconcileManagerCtor };
});

vi.mock("../project-context.js", () => ({
  resolveProject: resolveProjectMock,
  closeProjectStore: vi.fn(async () => undefined),
  createLocalStore: vi.fn(async () => ({})),
  asLocalProjectContext: vi.fn(() => ({
    projectId: "project-1",
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    store: {},
  })),
}));

const EXIT_SENTINEL = "process-exit";

let logLines: string[];
let errorLines: string[];

beforeEach(() => {
  logLines = [];
  errorLines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logLines.push(args.join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errorLines.push(args.join(" "));
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw Object.assign(new Error(EXIT_SENTINEL), { exitCode: code });
  }) as typeof process.exit);
  resolveProjectMock.mockResolvedValue({
    projectId: "project-1",
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    store: { close: vi.fn(async () => undefined) },
  });
  reconcileManagerCtor.mockImplementation(function (this: Record<string, unknown>) {
    this.reconcileLandedReviewTask = reconcileLandedReviewTask;
    this.describeLandedTruth = describeLandedTruth;
    this.reopenUnprovenLandedTask = reopenUnprovenLandedTask;
  });
  describeLandedTruth.mockResolvedValue({ state: "not-in-complete-lane", column: "in-review" });
});

afterEach(() => {
  vi.restoreAllMocks();
  reconcileLandedReviewTask.mockReset();
  describeLandedTruth.mockReset();
  reopenUnprovenLandedTask.mockReset();
});

async function run(): Promise<{ exitCode?: number }> {
  try {
    await runTaskReconcile("RUFU-306", "current-project", { reopen: false });
    return {};
  } catch (error) {
    const err = error as Error & { exitCode?: number };
    if (err?.message === EXIT_SENTINEL) return { exitCode: err.exitCode };
    throw error;
  }
}

describe("fn task reconcile reports a post-merge re-seed as the success it is", () => {
  it("prints the resumed sentence naming the gate, and exits 0", async () => {
    reconcileLandedReviewTask.mockResolvedValue({
      outcome: "resumed",
      gateId: "post-merge-verification",
      attempt: 1,
    });

    const { exitCode } = await run();

    expect(exitCode).toBeUndefined();
    const printed = logLines.join("\n");
    expect(printed).toContain("Resumed RUFU-306");
    // The gate is named, so the operator knows which evidence is now pending rather than guessing.
    expect(printed).toContain("post-merge-verification");
    // A success arm must never leak an ERROR onto the error stream. The routing and backend
    // diagnostics (RUFU-795's stderr lines, RUFU-997's unified `Board:` line) are named channels,
    // not errors, and are filtered out here.
    expect(errorLines.filter((line) => !line.startsWith("  Project:") && !line.startsWith("Board:"))).toEqual([]);
  });

  it("keeps the not-idle deferral a refusal with its own sentence and a nonzero exit", async () => {
    // The guard rail: the success arm joins the reported arms, it does not swallow the deferral a live lease
    // still earns. `attempt` is absent here, and a sentence claiming a re-seed would be a false report.
    reconcileLandedReviewTask.mockResolvedValue({
      outcome: "raced",
      reason: "post-merge-continuation-not-idle",
    });

    const { exitCode } = await run();

    expect(exitCode).toBe(1);
    const printed = [...logLines, ...errorLines].join("\n");
    expect(printed).not.toContain("Resumed RUFU-306");
    expect(printed).toContain("post-merge-continuation-not-idle");
  });
});
