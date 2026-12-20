// @vitest-environment node

/*
FNXC:StoredTextCharset 2026-12-15-15:10 (RUFU-1098):
CLI refusal contract for `fn task comment` and `fn task steer`. Both commands carry the U+2713 success
glyph line, so a refusal that printed success would be a false delivery claim. The pinned promises:
the rejection sentence (code point, index, script - never the raw character) goes to stderr, the exit
is non-zero, NEITHER success line prints, and the refusal names no author (RUFU-920: the operator's own
text is refused, not blamed). The positive control proves a clean comment still reports success.

The board seam is stubbed at its construction (project-context + the delivery seam), so the CLI's own
outcome-to-sentence mapping is the subject; the store-seam refusal itself is pinned against real code
in `packages/core/src/__tests__/postgres/stored-text-comment-charset.pg.test.ts`.
*/

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveProject = vi.hoisted(() => vi.fn());
const closeProjectStore = vi.hoisted(() => vi.fn(async () => undefined));
const createLocalStore = vi.hoisted(() => vi.fn());
const asLocalProjectContext = vi.hoisted(() => vi.fn());

vi.mock("../project-context.js", () => ({
  resolveProject,
  createLocalStore,
  closeProjectStore,
  asLocalProjectContext,
}));

vi.mock("@fusion/core", async (importActual) => {
  const actual = await importActual<typeof import("@fusion/core")>();
  return {
    ...actual,
    // The delivery seam needs a live store; the refusal contract never reaches it.
    deliverTaskCommentFromStore: vi.fn(async () => null),
  };
});

const { StoredTextCharsetError } = await import("@fusion/core");
const { runTaskComment, runTaskSteer } = await import("../commands/task.js");

/*
FNXC:CommentOrigin 2026-12-20-19:50 (RUFU-1269 remediation):
This file pins the OPERATOR terminal class for every case, and the CLI origin now fails closed without a
positive interactive-terminal proof - stub both standard streams as a TTY per case and restore after.
*/
const savedStdioTTY = { in: process.stdin.isTTY, out: process.stdout.isTTY };

const OFFENDER_TEXT = "cursor repaired reading cit + \u4F9D + or";

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

function refusalError(): StoredTextCharsetError {
  return new StoredTextCharsetError("task-comment-text", "comment", [
    { index: 30, codePoint: "U+4F9D", script: "Han" },
  ]);
}

let fakeStore: Record<string, unknown>;
let consoleError: ReturnType<typeof vi.spyOn>;
let consoleLog: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  /*
  FNXC:CommentAuthor 2026-12-16-01:47 (RUFU-920):
  Pin the shell class to the OPERATOR terminal: this file exercises the stored-text refusal, which only
  fires once the write is admitted, and these cases pass an explicit "user" author - the operator arm's
  contract. The runner itself may be an agent shell (pi markers, and FUSION_AGENT_SESSION=1 from RUFU-920
  Step 4 onward), so an unpinned read of process.env would refuse these writes with COMMENT_AUTHOR_UNPROVEN
  before the charset seam is ever reached. Since RUFU-1269 the origin also fails closed without a
  positive interactive-terminal proof, so both standard streams are stubbed as a TTY for every case.
  */
  vi.stubEnv("PI_SESSION_ID", "");
  vi.stubEnv("PI_SESSION_FILE", "");
  vi.stubEnv("FUSION_AGENT_SESSION", "");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  fakeStore = {
    getSettings: vi.fn(async () => ({})),
    addTaskComment: vi.fn(async () => {
      throw refusalError();
    }),
    addSteeringComment: vi.fn(async () => {
      throw refusalError();
    }),
  };
  resolveProject.mockResolvedValue({
    store: fakeStore,
    projectId: "proj-1",
    projectPath: process.cwd(),
    projectName: "test-project",
    resolvedFrom: "flag",
  });
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
  exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation(((code?: number) => {
      throw new ExitSignal(code ?? 0);
    }) as never);
});

afterEach(() => {
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: savedStdioTTY.in });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: savedStdioTTY.out });
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

function stderrText(): string {
  return consoleError.mock.calls.map((call) => String(call[0])).join("\n");
}

function stdoutText(): string {
  return consoleLog.mock.calls.map((call) => String(call[0])).join("\n");
}

describe("fn task comment / fn task steer stored-text refusal (RUFU-1098)", () => {
  it("comment refusal: stderr sentence, exit 1, no success line, no author blame", async () => {
    await expect(
      runTaskComment("RUFU-1098", OFFENDER_TEXT, "user", "test-project"),
    ).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrText()).toContain("Error: Stored text rejected");
    expect(stderrText()).toContain("U+4F9D");
    expect(stderrText()).toContain("Han");
    // The raw offending character never reaches the terminal either.
    expect(stderrText()).not.toContain("\u4F9D");
    // Neither success line prints (both carry the U+2713 glyph).
    expect(stdoutText()).not.toContain("Comment added");
    expect(stdoutText()).not.toContain("\u2713");
    // RUFU-920: the refusal names no author.
    expect(stderrText()).not.toContain("user");
  });

  it("steering refusal: same contract", async () => {
    await expect(
      runTaskSteer("RUFU-1098", OFFENDER_TEXT, "test-project"),
    ).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrText()).toContain("Error: Stored text rejected");
    expect(stderrText()).toContain("U+4F9D");
    expect(stdoutText()).not.toContain("Steering comment added");
    expect(stdoutText()).not.toContain("\u2713");
  });

  it("positive control: a clean comment still reports success", async () => {
    fakeStore.addTaskComment = vi.fn(async (id: string, text: string) => ({
      id,
      comments: [{ id: "c-1", text, author: "user", createdAt: new Date().toISOString() }],
    }));

    await runTaskComment("RUFU-1098", "A clean comment with Slovak diacritics: abc\u010dej\u0160\u010d\u017e\u00fd.", "user", "test-project");

    expect(exitSpy).not.toHaveBeenCalled();
    expect(stdoutText()).toContain("Comment added to RUFU-1098");
    expect(stderrText()).not.toContain("Stored text rejected");
    expect(fakeStore.addTaskComment).toHaveBeenCalledWith(
      "RUFU-1098",
      expect.stringContaining("Slovak diacritics"),
      "user",
      undefined,
      "operator-terminal",
    );
  });

  it("stamps an agent-shell comment as agent-shell without changing its author", async () => {
    vi.stubEnv("FUSION_AGENT_SESSION", "1");
    fakeStore.addTaskComment = vi.fn(async (id: string, text: string) => ({
      id,
      comments: [{ id: "c-agent", text, author: "agent", createdAt: new Date().toISOString() }],
    }));

    await runTaskComment("RUFU-1098", "agent note", "agent", "test-project");

    expect(fakeStore.addTaskComment).toHaveBeenCalledWith(
      "RUFU-1098",
      "agent note",
      "agent",
      undefined,
      "agent-shell",
    );
  });
});