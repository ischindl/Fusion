/**
 * RUFU-914 — a worktree-boundary refusal must teach, not just forbid.
 *
 * FNXC:BoundaryRefusalTeaching 2026-11-23-05:11:
 * Measured on card RUFU-349 (persisted agent log, tool_error row 2026-11-10T12:12:31Z, merger): a lane that
 * received `Command targets a path outside the worktree boundary. Commands must run inside the worktree.`
 * was told nothing about which token tripped the fence nor what to write instead, so it burned the next tool
 * round on a differently-shaped guess at the same target — 29 times on that one card across the executor,
 * merger, and reviewer lanes, while the safe shape (read committed content by ref from inside the lane)
 * survived only in the private memory of the one agent that happened to rediscover it.
 *
 * The invariant asserted here is therefore about the MESSAGE, never about the fence: the fence must keep
 * refusing exactly the same inputs (see "the fence did not relax"), and the sentence must name the rejected
 * target and carry a supported alternative ahead of the prohibition. The alternative comes first because a
 * tool-error row returns through `AGENT_LOG_READ_DETAIL_PREVIEW_MAX` (600 characters), so a remedy parked
 * after a long path is the first thing a reader loses. Canonical symlink containment — including the
 * realpath-driven skill-root escape — stays covered unmodified by `pi-create-fn-agent.test.ts`, which drives
 * that seam with a `realpathSync.native` stub; this file adds no filesystem mock of its own and keeps every
 * path in-memory.
 */
import { describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_LOG_READ_DETAIL_PREVIEW_MAX } from "../agent-tools.js";

/** The by-ref read alternative every boundary refusal must offer, except a writer's. */
const BY_REF_ALTERNATIVE = "git show <ref>:<path>";
/** The substring every pre-existing assertion on these refusals matches. */
const BOUNDARY_MARKER = "outside the worktree boundary";
/** The prohibition half that names the rejected target, shell shapes. */
const PROHIBITION_VERB = "Commands must run inside the worktree.";
/** The prohibition half that names the rejected target, file-path shape. */
const PATH_PROHIBITION_VERB = "is outside the worktree boundary.";
const EXCEPTION_LIST_MARKER = "Existing exceptions include .fusion/memory/";

/** In-memory fake roots: nothing below these paths exists, so containment is decided lexically. */
const REPO = "/probe/rufu-914/repo";
const LANE = `${REPO}/.wt/rufu-914`;
const SKILL_ROOT = "/probe/rufu-914/host-skills";

function makeTool(name: string) {
  return {
    name,
    label: name,
    description: `${name} probe tool`,
    parameters: {},
    execute: vi.fn().mockResolvedValue({ ok: true, content: [] }),
  };
}

async function wrapTools(tools: ReturnType<typeof makeTool>[], readOnlyExtraRoots: string[] = []) {
  const { wrapToolsWithBoundary } = await import("../pi.js");
  return wrapToolsWithBoundary(tools as any, LANE, REPO, readOnlyExtraRoots) as any[];
}

/** The quoted span of a refusal is the rejected target, echoed after sanitization. */
function quotedSpan(message: string): string {
  return message.slice(message.indexOf('"') + 1, message.lastIndexOf('"'));
}

/** Assert the shared teaching contract of one refusal payload. */
function expectTeachingRefusal(
  result: any,
  refusedTool: ReturnType<typeof makeTool>,
  prohibition: string = PROHIBITION_VERB,
) {
  expect(result).toMatchObject({ isError: true, ok: false });
  expect(refusedTool.execute, "the refusal is a hard refusal: the inner tool never runs").not.toHaveBeenCalled();
  const message = String(result.error);
  expect(message).toContain(BOUNDARY_MARKER);
  expect(message).toContain(BY_REF_ALTERNATIVE);
  expect(message.indexOf(BOUNDARY_MARKER), "the alternative must precede the prohibition").toBeGreaterThan(
    message.indexOf(BY_REF_ALTERNATIVE),
  );
  expect(message).toContain(prohibition);
  expect(result.content[0].text, "the model reads content text, so it carries the whole sentence").toBe(message);
}

describe("buildWorktreeBoundaryRefusal — pure message contract", () => {
  it("puts the supported alternative strictly ahead of the prohibition for every shape", async () => {
    const { buildWorktreeBoundaryRefusal } = await import("../pi.js");

    for (const shape of ["command", "cwd", "path"] as const) {
      const message = buildWorktreeBoundaryRefusal({ shape, toolName: "read", target: "/outside/target" });

      expect(message, `${shape}: carries the by-ref alternative`).toContain(BY_REF_ALTERNATIVE);
      expect(message.indexOf(BOUNDARY_MARKER), `${shape}: prohibition is present`).toBeGreaterThan(
        message.indexOf(BY_REF_ALTERNATIVE),
      );
    }
  });

  it("names the rejected target inside the prohibition", async () => {
    const { buildWorktreeBoundaryRefusal } = await import("../pi.js");

    for (const shape of ["command", "cwd", "path"] as const) {
      const message = buildWorktreeBoundaryRefusal({ shape, toolName: "bash", target: "/outside/target" });

      expect(message).toContain('"/outside/target"');
      expect(quotedSpan(message), `${shape}: the quoted span is exactly the rejected target`).toBe("/outside/target");
    }
  });

  it("withholds the read alternative from a writer, whose remedy is the exception list it already carries", async () => {
    const { buildWorktreeBoundaryRefusal } = await import("../pi.js");

    for (const writer of ["write", "edit"]) {
      const message = buildWorktreeBoundaryRefusal({ shape: "path", toolName: writer, target: "../outside/x.ts" });

      expect(message).not.toContain(BY_REF_ALTERNATIVE);
      expect(message).toContain(EXCEPTION_LIST_MARKER);
      expect(message).toContain(BOUNDARY_MARKER);
    }
  });

  it("bounds the echoed target so the alternative stays inside the log read preview", async () => {
    const { buildWorktreeBoundaryRefusal } = await import("../pi.js");

    const message = buildWorktreeBoundaryRefusal({
      shape: "command",
      toolName: "bash",
      target: "/outside/" + "d".repeat(400),
    });

    expect(quotedSpan(message).length).toBeLessThanOrEqual(160);
    expect(message).not.toContain("d".repeat(161));
    expect(message).toContain(BY_REF_ALTERNATIVE);
    expect(message.length).toBeLessThan(AGENT_LOG_READ_DETAIL_PREVIEW_MAX);
  });

  it("renders a control-character-bearing target as a single line", async () => {
    const { buildWorktreeBoundaryRefusal } = await import("../pi.js");

    const message = buildWorktreeBoundaryRefusal({
      shape: "cwd",
      toolName: "bash",
      target: "/outside/a\r\nb\tc   d",
    });

    expect(message).not.toMatch(/[\r\n]/);
    expect(message).toContain("/outside/a b c d");
    expect(quotedSpan(message)).not.toMatch(/[\t\r\n]/);
  });

  it("keeps the echo non-throwing for a caller that supplied no string", async () => {
    const { buildWorktreeBoundaryRefusal } = await import("../pi.js");

    expect(() => buildWorktreeBoundaryRefusal({
      shape: "cwd",
      toolName: "bash",
      target: undefined as unknown as string,
    })).not.toThrow();
  });
});

describe("wrapToolsWithBoundary — every refusal shape teaches", () => {
  it("refuses the reported reproduction and names both the rejected target and the by-ref alternative", async () => {
    const bash = makeTool("bash");
    const [wrappedBash] = await wrapTools([bash]);

    const result = await wrappedBash.execute("repro", { command: `git -C ${REPO} log` });

    expectTeachingRefusal(result, bash);
    expect(result.error, "the primary-checkout token is what the agent has to learn to stop writing")
      .toContain(`"${REPO}"`);
    expect(result.error).toContain("fn_task_document_read");
    expect(result.details).toBeUndefined();
  });

  it("names the rejected working directory for bash and bounded verification alike", async () => {
    const bash = makeTool("bash");
    const verification = makeTool("fn_run_verification");
    const [wrappedBash, wrappedVerification] = await wrapTools([bash, verification]);

    for (const [tool, wrapped] of [[bash, wrappedBash], [verification, wrappedVerification]] as const) {
      const result = await wrapped.execute("cwd-call", { command: "pnpm test", cwd: "/probe/rufu-914/elsewhere" });

      expectTeachingRefusal(result, tool);
      expect(result.error).toContain('"/probe/rufu-914/elsewhere"');
      expect(result.error).toContain("omit cwd");
      expect(result.details).toBeUndefined();
    }
  });

  it("prefixes the read alternative on a read-only path refusal while keeping its exception list", async () => {
    const read = makeTool("read");
    const [wrappedRead] = await wrapTools([read]);

    const result = await wrappedRead.execute("path-call", { path: "/probe/rufu-914/other-repo/x.ts" });

    expectTeachingRefusal(result, read, PATH_PROHIBITION_VERB);
    expect(result.error).toContain('"../other-repo/x.ts"');
    expect(result.error).toContain(EXCEPTION_LIST_MARKER);
    expect(result.details).toBeUndefined();
  });

  it("keeps the whole refusal inside the log read preview for a pathologically long target", async () => {
    const bash = makeTool("bash");
    const [wrappedBash] = await wrapTools([bash]);

    const result = await wrappedBash.execute("long", { command: `git -C ${REPO}/${"d".repeat(400)}` });

    expectTeachingRefusal(result, bash);
    expect(String(result.error).length).toBeLessThan(AGENT_LOG_READ_DETAIL_PREVIEW_MAX);
    expect(String(result.error)).toContain(BY_REF_ALTERNATIVE);
  });

  it("never lets a control character in the rejected cwd forge a second line", async () => {
    const bash = makeTool("bash");
    const [wrappedBash] = await wrapTools([bash]);

    const result = await wrappedBash.execute("crlf", { command: "ls", cwd: "/probe/rufu-914/a\r\nb" });

    expect(result).toMatchObject({ isError: true, ok: false });
    expect(String(result.error)).not.toMatch(/[\r\n]/);
    expect(String(result.error)).toContain("/probe/rufu-914/a b");
  });

  it("reports only the first offending token, which is the predicate's existing first-match semantics", async () => {
    const bash = makeTool("bash");
    const [wrappedBash] = await wrapTools([bash]);

    const result = await wrappedBash.execute("dupe", { command: `cd ${REPO}/first && cat ${REPO}/second` });

    expect(String(result.error)).toContain(`"${REPO}/first"`);
    expect(String(result.error)).not.toContain("second");
  });

  it("offers no details payload, which is how the boundary wrapper is told apart from the action gate", async () => {
    const tools = [makeTool("bash"), makeTool("read")];
    const [wrappedBash, wrappedRead] = await wrapTools(tools);

    const commandResult = await wrappedBash.execute("d1", { command: `git -C ${REPO} log` });
    const cwdResult = await wrappedBash.execute("d2", { command: "ls", cwd: "/probe/rufu-914/out" });
    const pathResult = await wrappedRead.execute("d3", { path: "/probe/rufu-914/out/x.ts" });

    for (const result of [commandResult, cwdResult, pathResult]) {
      expect(result.details).toBeUndefined();
      expect(result).toMatchObject({ isError: true, ok: false });
    }
  });
});

describe("wrapToolsWithBoundary — the alternative offered is executable inside the lane", () => {
  it("does not refuse the by-ref commands the refusal itself recommends", async () => {
    const bash = makeTool("bash");
    const [wrappedBash] = await wrapTools([bash]);

    const recommended = [
      "git show main:packages/engine/src/pi.ts",
      "git log main -- packages/engine/src/pi.ts",
      "git cat-file -e main:packages/engine/src/pi.ts",
    ];
    for (const [index, command] of recommended.entries()) {
      const result = await wrappedBash.execute(`by-ref-${index}`, { command });

      expect(result, `${command} must stay runnable from inside the lane`).toEqual({ ok: true, content: [] });
    }
    expect(bash.execute, "the fence answers, the tool runs").toHaveBeenCalledTimes(recommended.length);
  });
});

describe("wrapToolsWithBoundary — the fence did not relax", () => {
  it("still refuses every escape shape with the inner tool left uncalled", async () => {
    const read = makeTool("read");
    const write = makeTool("write");
    const bash = makeTool("bash");
    const [wrappedRead, wrappedWrite, wrappedBash] = await wrapTools([read, write, bash], [SKILL_ROOT]);

    const refusals: Array<[any, Record<string, unknown>, string]> = [
      [wrappedRead, { path: "/etc/passwd" }, "absolute escape for a reader"],
      [wrappedRead, { path: "../../outside/x.ts" }, "relative escape for a reader"],
      [wrappedWrite, { path: `${REPO}/.fusion/tasks/RUFU-001/PROMPT.md` }, "sibling spec is read-only, not writable"],
      [wrappedWrite, { path: join(homedir(), ".agents", "skills", "axi", "SKILL.md") }, "skill body is not writable"],
      [wrappedRead, { path: `${SKILL_ROOT}/../../etc/shadow` }, "escape out of an advertised skill root"],
    ];
    for (const [wrapped, params, label] of refusals) {
      const result = await wrapped.execute(label, params);

      expect(result.ok, `${label} must stay refused`).toBe(false);
    }
    expect(read.execute).not.toHaveBeenCalled();
    expect(write.execute).not.toHaveBeenCalled();

    const bashRefusal = await wrappedBash.execute("cd-escape", { command: "cd ../../other-repo && touch x" });
    expect(bashRefusal).toMatchObject({ isError: true, ok: false });
    expect(bash.execute).not.toHaveBeenCalled();
  });

  it("still passes every documented exception for a read-only tool", async () => {
    const read = makeTool("read");
    const [wrappedRead] = await wrapTools([read], [SKILL_ROOT]);

    const passes = [
      { path: `${LANE}/src/index.ts` },
      { path: `${REPO}/.fusion/memory/MEMORY.md` },
      { path: `${REPO}/.fusion/tasks/RUFU-001/attachments/shot.png` },
      { path: `${REPO}/.fusion/tasks/RUFU-001/PROMPT.md` },
      { path: `${SKILL_ROOT}/axi/SKILL.md` },
    ];
    for (const [index, params] of passes.entries()) {
      const result = await wrappedRead.execute(`pass-${index}`, params);

      expect(result, `${String(params.path)} stays readable`).toEqual({ ok: true, content: [] });
    }
    expect(read.execute).toHaveBeenCalledTimes(passes.length);
  });

  it("keeps a writer's refusal on the exception list and off a read alternative it cannot use", async () => {
    for (const name of ["write", "edit"]) {
      const tool = makeTool(name);
      const [wrapped] = await wrapTools([tool]);

      const result = await wrapped.execute(`${name}-refusal`, { path: "/etc/passwd" });

      expect(result).toMatchObject({ isError: true, ok: false });
      expect(tool.execute).not.toHaveBeenCalled();
      expect(String(result.error)).toContain(EXCEPTION_LIST_MARKER);
      expect(String(result.error)).not.toContain(BY_REF_ALTERNATIVE);
      expect(result.details).toBeUndefined();
    }
  });

  it("refuses nothing for a command with no offending token or an absent working directory", async () => {
    const bash = makeTool("bash");
    const [wrappedBash] = await wrapTools([bash]);

    expect(await wrappedBash.execute("plain", { command: "echo hello" })).toEqual({ ok: true, content: [] });
    expect(await wrappedBash.execute("empty-cwd", { command: "ls", cwd: "" })).toEqual({ ok: true, content: [] });
    expect(bash.execute).toHaveBeenCalledTimes(2);
  });
});
