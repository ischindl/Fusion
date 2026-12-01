// @vitest-environment node

/*
FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
`--chat-carry` is the operator's answer to his own objection, recorded verbatim at 2026-12-01T15:33Z:
"naco je tam ten moj approve ked uz raz som ta o to cez chat explicitne poziadal". The ladder's acceptance of
a chat carrier is pinned in `closure-chat-carry-seam.test.ts`; what only the CLI owns is pinned here:

1. The command writes NOTHING unless a message was proved. A search that found no qualifying instruction must
   leave the seam un-called — an unproved carry is the laundering this door exists to prevent.
2. A failed search exits AFTER `withBoardWrite` returns, so the store's audit drain (its `finally`) still
   runs. `process.exit` inside that callback is the defect this card's own dry run measured
   (`sink accepted=1 written=0 queued=1`).
3. The search itself: newest-first, human turns only, bounded scan, and a chat read that throws is treated as
   "no instruction" rather than a crash.
*/

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverOperatorChatCarry, runTaskCloseOutside } from "../commands/task.js";

const closeTaskOutsideWorkflow = vi.hoisted(() => vi.fn());
const resolveProjectMock = vi.hoisted(() => vi.fn());
const closeProjectStoreMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../project-context.js", () => ({
  resolveProject: resolveProjectMock,
  getBoardCommandContext: vi.fn(async () => ({
    projectId: "project-1",
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    // A store with no async layer is the honest shape for this harness; the real one carries the chat reads.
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
Both markers classify the transport as `agent-cli` (`move-caller.ts` `SESSION_ID_MARKERS`) and an agent shell
inherits them, so the human-terminal case has to clear BOTH — which the existing dry-run file never needed
because its live case expects the agent refusal.
*/
const MARKER_NAMES = ["PI_SESSION_ID", "PI_SESSION_FILE"] as const;
let savedMarkers: Record<string, string | undefined> = {};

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
    throw Object.assign(new Error(EXIT_SENTINEL), { code });
  }) as never);
  savedMarkers = {};
  for (const name of MARKER_NAMES) {
    savedMarkers[name] = process.env[name];
    delete process.env[name];
  }
  closeTaskOutsideWorkflow.mockReset();
  closeProjectStoreMock.mockClear();
  /* `getBoardCommandContext` is task.ts's OWN helper: an undefined `resolveProject` result is what routes it
     into the cwd fallback, where the mocked `asLocalProjectContext` attaches the store. Stubbing it with a
     bare context hands the command a context with no store. */
  resolveProjectMock.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of MARKER_NAMES) {
    if (savedMarkers[name] === undefined) delete process.env[name];
    else process.env[name] = savedMarkers[name];
  }
});

const CLOSED = { closed: true as const, fromColumn: "todo", toColumn: "done", recordOnly: false, record: { proof: [] } };

describe("fn task close-outside --chat-carry", () => {
  it("writes nothing and exits after the store drains when no instruction could be proved", async () => {
    closeTaskOutsideWorkflow.mockResolvedValue(CLOSED);

    await expect(runTaskCloseOutside("RUFU-1300", { reason: "delivered on main", chatCarry: true }))
      .rejects.toThrow(EXIT_SENTINEL);

    /* Nothing reached the door: a carry that could not be proved never asks the ladder. */
    expect(closeTaskOutsideWorkflow).not.toHaveBeenCalled();
    expect(errorLines.join("\n")).toContain("No qualifying operator chat instruction names RUFU-1300");
    // The drain belongs to `withBoardWrite`'s finally; the failing path must still reach it.
    expect(closeProjectStoreMock).toHaveBeenCalled();
  });

  it("leaves an ordinary comment carry untouched", async () => {
    closeTaskOutsideWorkflow.mockResolvedValue(CLOSED);

    await runTaskCloseOutside("RUFU-1300", { reason: "delivered on main", comment: "cmt-1" });

    const input = closeTaskOutsideWorkflow.mock.calls[0]?.[0] as { authorization: Record<string, unknown> };
    expect(input.authorization).toEqual({ operatorCommentId: "cmt-1" });
  });
});

describe("discoverOperatorChatCarry", () => {
  const layer = { projectId: "p", db: {} } as never;

  it("returns the newest human instruction the reader accepts", async () => {
    const readCarry = vi.fn(async (_l: unknown, args: { messageId: string }) =>
      args.messageId === "msg-a9c46d5f"
        ? { resolved: true as const, via: "operator-chat-message" as const, sessionId: "chat-1", messageId: args.messageId, namedBy: "unique-numeric-tail" as const }
        : { resolved: false as const, code: "card-not-named" as const });
    const listUserMessages = vi.fn(async () => [
      { id: "msg-a9c46d5f", role: "user" },
      { id: "msg-newer", role: "user" },
    ]);
    const probe = {
      listSessions: vi.fn(async () => [{ id: "chat-1" }]),
      listUserMessages,
      readCarry,
    };

    const found = await discoverOperatorChatCarry({ asyncLayer: layer } as never, "RUFU-1300", probe);

    expect(found).toBe("msg-a9c46d5f");
    // The instruction was proved against the durable row with the human-principal shape (no session binding).
    expect(readCarry).toHaveBeenCalledWith(layer, expect.objectContaining({ taskId: "RUFU-1300", closingAgentId: null }));
  });

  it("returns null when every candidate is refused, and asks no further session", async () => {
    const probe = {
      listSessions: vi.fn(async () => [{ id: "chat-1" }]),
      listUserMessages: vi.fn(async () => [{ id: "msg-q", role: "user" }]),
      readCarry: vi.fn(async () => ({ resolved: false as const, code: "card-not-named" as const })),
    };

    await expect(discoverOperatorChatCarry({ asyncLayer: layer } as never, "RUFU-1300", probe)).resolves.toBeNull();
    expect(probe.listSessions).toHaveBeenCalledTimes(1);
  });

  it("treats a chat store that throws as no instruction rather than a crash", async () => {
    const probe = {
      listSessions: vi.fn(async () => {
        throw new Error("chat store unavailable");
      }),
      listUserMessages: vi.fn(async () => []),
      readCarry: vi.fn(async () => ({ resolved: false as const, code: "message-not-found" as const })),
    };

    await expect(discoverOperatorChatCarry({ asyncLayer: layer } as never, "RUFU-1300", probe)).resolves.toBeNull();
  });

  it("bounds the scan to ten sessions and six human turns each", async () => {
    const readCarry = vi.fn(async () => ({ resolved: false as const, code: "card-not-named" as const }));
    const probe = {
      listSessions: vi.fn(async () => Array.from({ length: 40 }, (_, i) => ({ id: `chat-${i}` }))),
      listUserMessages: vi.fn(async () => Array.from({ length: 20 }, (_, i) => ({ id: `msg-${i}`, role: "user" }))),
      readCarry,
    };

    await discoverOperatorChatCarry({ asyncLayer: layer } as never, "RUFU-1300", probe);

    expect(probe.listUserMessages).toHaveBeenCalledTimes(10);
    // The cap lives in the search loop, not in one probe, so a probe returning a whole history still cannot
    // turn the verb into 200 reader calls.
    expect(readCarry).toHaveBeenCalledTimes(60);
  });

  it("returns null for a store with no async layer", async () => {
    const probe = {
      listSessions: vi.fn(async () => [{ id: "chat-1" }]),
      listUserMessages: vi.fn(async () => []),
      readCarry: vi.fn(async () => ({ resolved: false as const, code: "message-not-found" as const })),
    };

    await expect(discoverOperatorChatCarry({ asyncLayer: null } as never, "RUFU-1300", probe)).resolves.toBeNull();
    expect(probe.listSessions).not.toHaveBeenCalled();
  });
});
