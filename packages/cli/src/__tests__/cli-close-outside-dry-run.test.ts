// @vitest-environment node

/*
FNXC:OutsideWorkflowClosure 2026-11-30-19:39 (RUFU-1278):
The seam tests prove the ladder; this file proves the two things only the CLI owns.

1. The verdict reaches the operator. A refused batch was undiagnosable because the refusal sentence died
   in a pipe — so the CLI's job is to put the deterministic sentence on stderr and exit nonzero, and the
   would-close verdict on stdout with the leg proof that justifies it.
2. `--dry-run` opens the verb to a transport the live close must refuse. The agent-transport refusal
   protects a WRITE (the marker carries no durable agent id, so the CLI cannot name a principal in a
   durable record); a dry run writes nothing, so the refusal must not fire — otherwise the one transport
   that can diagnose a 43-card batch at scale is exactly the one locked out. Both directions are pinned:
   live + agent transport still refuses, dry run + agent transport still answers.

Only the store seam and the project context are stubbed; the caller classification reads real env, so
the transport cases are driven the way a real shell drives them.
*/

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTaskCloseOutside } from "../commands/task.js";
import { describeOutsideWorkflowClosureRefusal } from "@fusion/core";

/*
Order is the whole assertion here. A mocked `process.exit` that THROWS unwinds through `withBoardWrite`'s
`finally`, so "was the store closed at all?" stays green even for the bare-exit shape that skips the drain in a
real process; only "did the drain happen BEFORE the exit?" separates the sanctioned exit from the losing one.
*/
const exitSequence = vi.hoisted(() => [] as string[]);
const closeTaskOutsideWorkflow = vi.hoisted(() => vi.fn());
const resolveProjectMock = vi.hoisted(() => vi.fn());
const closeProjectStoreMock = vi.hoisted(() => vi.fn(async () => { exitSequence.push("drain"); }));

vi.mock("../project-context.js", () => ({
  resolveProject: resolveProjectMock,
  getBoardCommandContext: vi.fn(async () => ({
    projectId: "project-1",
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    store: { closeTaskOutsideWorkflow },
  })),
  closeProjectStore: closeProjectStoreMock,
  createLocalStore: vi.fn(async () => ({})),
  asLocalProjectContext: vi.fn(() => ({
    projectId: "project-1",
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    store: { closeTaskOutsideWorkflow },
  })),
}));

const EXIT_SENTINEL = "process-exit";

let logLines: string[];
let errorLines: string[];
/*
FNXC:CommentOrigin 2026-12-20-19:50 (RUFU-1269 remediation):
Every classification marker is pinned for EVERY case (the runner itself lives inside an agent shell),
and the stdio TTY is stubbed per case: the transport refusal now fails closed, so "no markers" no
longer means operator-cli by itself.
*/
const MARKER_KEYS = ["PI_SESSION_ID", "PI_SESSION_FILE", "FUSION_AGENT_SESSION"] as const;
const savedStdioTTY = { in: process.stdin.isTTY, out: process.stdout.isTTY };
let savedMarkers: Record<string, string | undefined>;

beforeEach(() => {
  logLines = [];
  errorLines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logLines.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errorLines.push(args.map(String).join(" "));
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitSequence.push("exit");
    throw Object.assign(new Error(EXIT_SENTINEL), { code });
  }) as never);
  exitSequence.length = 0;
  savedMarkers = Object.fromEntries(MARKER_KEYS.map((key) => [key, process.env[key]]));
  for (const key of MARKER_KEYS) delete process.env[key];
  closeTaskOutsideWorkflow.mockReset();
});

afterEach(() => {
  for (const key of MARKER_KEYS) {
    const prior = savedMarkers[key];
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: savedStdioTTY.in });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: savedStdioTTY.out });
  vi.restoreAllMocks();
});

const WOULD_CLOSE = {
  closed: false as const,
  dryRun: true as const,
  wouldClose: true as const,
  fromColumn: "todo",
  toColumn: "done",
  recordOnly: false,
  proof: [{ surface: "worktree" as const, verdict: "empty" as const }],
  /*
  FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
  The dry-run member carries the delivery verdict the seam enforced — a would-close that reached the
  write site has already passed the delivery gate. The fixture states the tier it proved so the CLI's
  printed-verdict assertion reads a real shape, not an undefined hole.
  */
  delivery: {
    proved: true as const,
    tier: "attributed-trunk-commit" as const,
    evidence: { sha: "abc1234", basis: "refs/heads/main" },
  },
};

describe("fn task close-outside --dry-run", () => {
  it("passes dryRun to the seam and prints the would-close verdict with its leg proof", async () => {
    delete process.env.PI_SESSION_FILE;
    closeTaskOutsideWorkflow.mockResolvedValue(WOULD_CLOSE);

    await runTaskCloseOutside("RUFU-1278", {
      reason: "shipped by hand",
      comment: "cmt-1",
      dryRun: true,
    });

    expect(closeTaskOutsideWorkflow.mock.calls[0][0]).toMatchObject({ dryRun: true, taskId: "RUFU-1278" });
    expect(logLines.join("\n")).toContain("would close");
    expect(logLines.join("\n")).toContain("leg worktree: empty");
    expect(logLines.join("\n")).toContain("delivery proof: attributed-trunk-commit abc1234 on refs/heads/main");
    // The CLI may still print its own routing notice on stderr; what a would-close verdict may not do is
    // print a refusal. Assert the refusal marker, not emptiness.
    expect(errorLines.join("\n")).not.toContain("\u2717");
  });

  it("forwards a named deliveryProbe to the seam verbatim", async () => {
    /*
    FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
    The content-probe tier is reachable from the CLI only through an explicit `--delivery-probe`;
    `runTaskCloseOutside` forwards the named object verbatim and the seam owns the measurement.
    */
    delete process.env.PI_SESSION_FILE;
    closeTaskOutsideWorkflow.mockResolvedValue(WOULD_CLOSE);

    await runTaskCloseOutside("RUFU-1278", {
      reason: "shipped by hand",
      comment: "cmt-1",
      dryRun: true,
      deliveryProbe: { trunkLiteral: "expected deliverable text" },
    });

    expect(closeTaskOutsideWorkflow.mock.calls[0][0]).toMatchObject({
      dryRun: true,
      taskId: "RUFU-1278",
      deliveryProbe: { trunkLiteral: "expected deliverable text" },
    });
  });

  it("prints the deterministic refusal and exits nonzero for a card the ladder refuses", async () => {
    delete process.env.PI_SESSION_FILE;
    closeTaskOutsideWorkflow.mockResolvedValue({
      closed: false as const,
      code: "checkout-dirty" as const,
      sentence: describeOutsideWorkflowClosureRefusal("checkout-dirty", { taskId: "RUFU-1278" }),
    });

    let caught: unknown;
    try {
      await runTaskCloseOutside("RUFU-1278", { reason: "shipped by hand", comment: "cmt-1", dryRun: true });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(EXIT_SENTINEL);
    expect(errorLines.join("\n")).toContain(describeOutsideWorkflowClosureRefusal("checkout-dirty", { taskId: "RUFU-1278" }));
    /*
    FNXC:OutsideWorkflowClosure 2026-12-01-16:35 (RUFU-1270):
    The refusal must reach the store's audit drain BEFORE the process leaves. Measured on a real refused dry
    run, the CLI printed `sink accepted=1 written=0 queued=1`: the refusal row was accepted by the buffered
    sink and then discarded, because the exit was a bare `process.exit` inside `withBoardWrite`, whose
    `finally` is what flushes it. The pin is the ORDER, not the call: a mocked exit unwinds through that
    `finally` anyway, so only "drain, then exit" distinguishes the sanctioned exit from the losing one.
    */
    // `withBoardWrite`'s `finally` closes once more as the mocked exit unwinds; only the first two entries
    // describe what the command did at its own refusal site.
    expect(exitSequence.slice(0, 2)).toEqual(["drain", "exit"]);
  });

  it("answers a dry run from an agent transport, and still refuses the live close", async () => {
    process.env.PI_SESSION_FILE = "/tmp/pi-session-2026-11-30.jsonl";
    closeTaskOutsideWorkflow.mockResolvedValue(WOULD_CLOSE);

    await runTaskCloseOutside("RUFU-1278", { reason: "diagnosing a batch", comment: "cmt-1", dryRun: true });
    expect(logLines.join("\n")).toContain("would close");
    expect(closeTaskOutsideWorkflow).toHaveBeenCalledTimes(1);

    errorLines = [];
    await expect(runTaskCloseOutside("RUFU-1278", { reason: "closing for real", comment: "cmt-1" })).rejects.toThrow(EXIT_SENTINEL);
    expect(errorLines.join("\n")).toContain("agent transport");
    // The live attempt never reached the seam: the transport refusal is the CLI's own door.
    expect(closeTaskOutsideWorkflow).toHaveBeenCalledTimes(1);
  });

  it("refuses a live close from a shell that stripped every marker and has no terminal", async () => {
    /*
    FNXC:CommentOrigin 2026-12-20-19:50 (RUFU-1269 remediation):
    Regression for the code-review P0: `env -u PI_SESSION_ID -u PI_SESSION_FILE -u FUSION_AGENT_SESSION
    fn task close-outside` used to read as operator-cli and reach the seam, so an agent shell could pair
    a minted comment with the verb. The refusal now fails closed: no agent marker AND no interactive
    terminal means the principal is unproven, the live close is refused before the seam, and the stored
    comment origin is "unknown" - which the store's gate refuses on its own (authorization-origin-unauthenticated).
    */
    for (const key of MARKER_KEYS) delete process.env[key];
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });

    await expect(runTaskCloseOutside("RUFU-1278", { reason: "closing for real", comment: "cmt-1" })).rejects.toThrow(EXIT_SENTINEL);

    expect(errorLines.join("\n")).toContain("cannot prove a human principal");
    // The live attempt never reached the seam: the fail-closed transport refusal is the CLI's own door.
    expect(closeTaskOutsideWorkflow).not.toHaveBeenCalled();
  });

  it("lets a live close through from an interactive unmarked terminal", async () => {
    for (const key of MARKER_KEYS) delete process.env[key];
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    closeTaskOutsideWorkflow.mockResolvedValue({
      closed: false as const,
      code: "checkout-dirty" as const,
      sentence: describeOutsideWorkflowClosureRefusal("checkout-dirty", { taskId: "RUFU-1278" }),
    });

    await expect(runTaskCloseOutside("RUFU-1278", { reason: "closing for real", comment: "cmt-1" })).rejects.toThrow(EXIT_SENTINEL);

    // The positively-human transport let the verb through: the seam answered with its own refusal.
    expect(closeTaskOutsideWorkflow).toHaveBeenCalledTimes(1);
    expect(errorLines.join("\n")).toContain(describeOutsideWorkflowClosureRefusal("checkout-dirty", { taskId: "RUFU-1278" }));
  });
});
