import { mkdtemp, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { wrapToolsWithBoundary } from "../pi.js";
import { AGENT_LOG_READ_DETAIL_PREVIEW_MAX } from "../agent-tools.js";
/*
FNXC:BoundaryRefusalTeaching 2026-11-24-23:30 (RUFU-792):
These three literals are deliberate PINS on published text, not a re-declaration of the source of truth.
`UNVERIFIED_BASELINE_MARKER` is the sanctioned honesty line that `@fusion/core` owns as
`UNVERIFIED_VERIFICATION_BASELINE_MARKER`; duplicating it here is the point — a change to the published
marker must break this suite rather than silently split the planning lane from Plan Review. The tool list
is pinned for the same reason: `readOnlyTools` in `pi.ts` is module-private, so the only way to prove the
refusal names tools that actually work under the boundary is to call them.
*/
/** The five readers the boundary keeps available; each is also exercised below. */
const USABLE_TOOLS = ["read", "grep", "find", "ls", "glob"] as const;
/** The sanctioned marker a spec must carry when its baseline could not be measured in the planning lane. */
const UNVERIFIED_BASELINE_MARKER = "Verification baseline: unverified (planning lane, read-only boundary)";
/** The pre-RUFU-792 refusal: one flat sentence returned identically by both arms. */
const OLD_FLAT_REFUSAL = "This session has a read-only workspace boundary and cannot run shell or verification commands.";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tool(name: string) {
  return {
    name,
    label: name,
    description: name,
    parameters: {},
    execute: vi.fn().mockResolvedValue({ ok: true, content: [{ type: "text", text: name }] }),
  };
}

async function createBoundaryTools() {
  const projectRoot = await mkdtemp(join(tmpdir(), "fusion-fn-282-boundary-"));
  const outsideRoot = await mkdtemp(join(tmpdir(), "fusion-fn-282-outside-"));
  roots.push(projectRoot, outsideRoot);
  const fusionRoot = join(projectRoot, ".fusion");
  await mkdir(fusionRoot, { recursive: true });
  await symlink(outsideRoot, join(fusionRoot, "escape"));
  const originals = ["write", "edit", "bash", "fn_run_verification", "read", "grep", "find", "ls", "glob"].map(tool);
  const wrapped = wrapToolsWithBoundary(
    originals as never,
    projectRoot,
    projectRoot,
    [],
    true,
    [fusionRoot],
  );
  return {
    projectRoot,
    fusionRoot,
    outsideRoot,
    originals: Object.fromEntries(originals.map((entry) => [entry.name, entry])),
    wrapped: Object.fromEntries(wrapped.map((entry) => [entry.name, entry])),
  };
}

describe("planning read-only-root writable allowlist", () => {
  it.each(["write", "edit"])("allows %s only inside the declared .fusion root", async (name) => {
    const { fusionRoot, originals, wrapped } = await createBoundaryTools();
    const target = join(fusionRoot, "tasks", "FN-282", "PROMPT.md");

    await (wrapped[name] as never as { execute: (...args: unknown[]) => Promise<unknown> }).execute("call", { path: target });

    expect(originals[name].execute).toHaveBeenCalledOnce();
  });

  it.each(["write", "edit"])("refuses %s to source files and canonical symlink escapes", async (name) => {
    const { projectRoot, fusionRoot, originals, wrapped } = await createBoundaryTools();
    const execute = (wrapped[name] as never as { execute: (...args: unknown[]) => Promise<Record<string, unknown>> }).execute;

    const sourceResult = await execute("source", { path: join(projectRoot, "packages", "core", "src", "index.ts") });
    const escapedResult = await execute("escape", { path: join(fusionRoot, "escape", "outside.ts") });

    expect(sourceResult).toMatchObject({ ok: false, error: expect.stringContaining("fn_task_prompt_write") });
    expect(escapedResult).toMatchObject({ ok: false, error: expect.stringContaining("fn_task_prompt_write") });
    expect(originals[name].execute).not.toHaveBeenCalled();
  });

  it("refuses an allowlist root that is itself a symlink outside the project", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "fusion-fn-282-root-link-"));
    const outsideRoot = await mkdtemp(join(tmpdir(), "fusion-fn-282-root-link-outside-"));
    roots.push(projectRoot, outsideRoot);
    const fusionRoot = join(projectRoot, ".fusion");
    await symlink(outsideRoot, fusionRoot);
    const write = tool("write");
    const [wrapped] = wrapToolsWithBoundary([write] as never, projectRoot, projectRoot, [], true, [fusionRoot]);

    const result = await (wrapped as never as { execute: (...args: unknown[]) => Promise<Record<string, unknown>> })
      .execute("write", { path: join(fusionRoot, "tasks", "FN-282", "PROMPT.md") });

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("fn_task_prompt_write") });
    expect(write.execute).not.toHaveBeenCalled();
  });

  it("refuses bash and verification while preserving project-root read tools", async () => {
    const { projectRoot, originals, wrapped } = await createBoundaryTools();
    const execute = async (name: string, params: Record<string, unknown>) =>
      await (wrapped[name] as never as { execute: (...args: unknown[]) => Promise<Record<string, unknown>> }).execute(name, params);

    expect(await execute("bash", { command: "pwd", cwd: projectRoot })).toMatchObject({ ok: false, error: expect.stringContaining("read-only") });
    expect(await execute("fn_run_verification", { command: "pnpm typecheck", cwd: projectRoot })).toMatchObject({ ok: false, error: expect.stringContaining("read-only") });
    for (const name of ["read", "grep", "find", "ls", "glob"]) {
      expect(await execute(name, { path: join(projectRoot, "packages") })).toMatchObject({ ok: true });
      expect(originals[name].execute).toHaveBeenCalledOnce();
    }
    expect(originals.bash.execute).not.toHaveBeenCalled();
    expect(originals.fn_run_verification.execute).not.toHaveBeenCalled();
  });
});

/*
FNXC:BoundaryRefusalTeaching 2026-11-24-23:30 (RUFU-792):
Measured on two planning sessions: RUFU-790 logged 14 refusals of `bash` (15:43:07Z -> 18:00:50Z) and
RUFU-791 logged 8 (17:56:41Z -> 18:18:44Z), every one of them the identical context-free sentence recorded
as OLD_FLAT_REFUSAL. Each repetition cost a full model turn and taught nothing, because the answer named
neither the readers the lane does allow nor the consequence for the verification baseline — so RUFU-790
delivered a 313-line spec whose verification step was never measured and never admitted as unmeasured.

The contract asserted below is about the MESSAGE and its cadence, never about the fence: both arms stay
refused, the wrapped tool is never reached, and the offer has to survive `fn_task_logs_read`, which clips
a tool-error row at AGENT_LOG_READ_DETAIL_PREVIEW_MAX. Guidance is keyed per tool name, so the worst case
a session can pay is one teaching turn per arm.
*/
describe("planning read-only boundary refusal teaches instead of repeating itself", () => {
  it("names the usable readers and requires the honest baseline, ahead of the prohibition, inside the log preview", async () => {
    const { projectRoot, originals, wrapped } = await createBoundaryTools();
    const execute = (name: string, params: Record<string, unknown>) =>
      (wrapped[name] as never as { execute: (...args: unknown[]) => Promise<Record<string, unknown>> }).execute("teach", params);

    const result = await execute("bash", { command: "pwd", cwd: projectRoot });

    expect(result).toMatchObject({ isError: true, ok: false });
    expect(result.details, "a boundary refusal is told from an action-gate refusal by having no details payload").toBeUndefined();
    expect(originals.bash.execute).not.toHaveBeenCalled();

    const message = String(result.error);
    expect(message).toContain(UNVERIFIED_BASELINE_MARKER);
    expect(message.length, "the offer must survive the 600-character agent-log read preview").toBeLessThan(AGENT_LOG_READ_DETAIL_PREVIEW_MAX);
    const prohibitionAt = message.indexOf("read-only");
    for (const name of USABLE_TOOLS) {
      expect(message, `the refusal must name the usable tool ${name}`).toContain(name);
      expect(message.indexOf(name), `${name} is offered before the prohibition is stated`).toBeLessThan(prohibitionAt);
    }
  });

  it("teaches on the first refusal of each arm and shortens on every later refusal of that same arm", async () => {
    const { projectRoot, originals, wrapped } = await createBoundaryTools();
    const execute = (name: string, id: string, params: Record<string, unknown>) =>
      (wrapped[name] as never as { execute: (...args: unknown[]) => Promise<Record<string, unknown>> }).execute(id, params);

    const bashFirst = String((await execute("bash", "b1", { command: "pwd", cwd: projectRoot })).error);
    const bashSecond = String((await execute("bash", "b2", { command: "pwd", cwd: projectRoot })).error);
    const bashThird = String((await execute("bash", "b3", { command: "", cwd: projectRoot })).error);

    expect(bashFirst).not.toBe(OLD_FLAT_REFUSAL, "the flat sentence that cost 14 turns is no longer returned");
    expect(bashSecond).not.toBe(bashFirst, "a repeat is not a verbatim re-send of the teaching turn");
    expect(bashSecond.length, "the repeat is a reminder, not a second lecture").toBeLessThan(bashFirst.length);
    expect(bashThird.length).toBeLessThan(bashFirst.length);
    for (const repeat of [bashSecond, bashThird]) {
      expect(repeat).toContain("read-only");
      expect(repeat).toContain("bash");
    }

    /* Per-tool keying: the second arm's first call is still a teaching turn even though `bash` already had one. */
    const verificationFirst = String((await execute("fn_run_verification", "v1", { command: "pnpm typecheck", cwd: projectRoot })).error);
    const verificationSecond = String((await execute("fn_run_verification", "v2", { command: "", cwd: projectRoot })).error);
    expect(verificationFirst).toContain(UNVERIFIED_BASELINE_MARKER);
    expect(verificationFirst).toContain("fn_run_verification");
    expect(verificationSecond.length, "each arm pays at most one teaching turn per session").toBeLessThan(verificationFirst.length);

    expect(originals.bash.execute).not.toHaveBeenCalled();
    expect(originals.fn_run_verification.execute).not.toHaveBeenCalled();
  });

  it("keeps every reader the refusal offers usable after a refusal", async () => {
    const { projectRoot, originals, wrapped } = await createBoundaryTools();
    const execute = (name: string, params: Record<string, unknown>) =>
      (wrapped[name] as never as { execute: (...args: unknown[]) => Promise<Record<string, unknown>> }).execute(name, params);

    expect(await execute("bash", { command: "pwd", cwd: projectRoot })).toMatchObject({ ok: false });

    for (const name of USABLE_TOOLS) {
      const result = await execute(name, { path: join(projectRoot, "packages") });
      expect(result, `the refusal offered ${name}, so ${name} must actually run`).toMatchObject({ ok: true });
      expect(originals[name].execute).toHaveBeenCalledOnce();
    }
  });

  it("teaches a freshly built session from scratch, which is what proves the state is session-scoped", async () => {
    const first = await createBoundaryTools();
    const exec = (source: Awaited<ReturnType<typeof createBoundaryTools>>, id: string) =>
      (source.wrapped.bash as never as { execute: (...args: unknown[]) => Promise<Record<string, unknown>> }).execute(id, { command: "pwd" });

    const taught = String((await exec(first, "s1-a")).error);
    const reminder = String((await exec(first, "s1-b")).error);
    const otherSession = String((await exec(await createBoundaryTools(), "s2-a")).error);
    const otherSessionAgain = String((await exec(await createBoundaryTools(), "s3-a")).error);

    expect(taught).toContain(UNVERIFIED_BASELINE_MARKER);
    expect(reminder.length).toBeLessThan(taught.length);
    expect(otherSession, "a separate wrapToolsWithBoundary call is a separate session and gets the full teaching")
      .toContain(UNVERIFIED_BASELINE_MARKER);
    expect(otherSessionAgain).toContain(UNVERIFIED_BASELINE_MARKER);
    expect(otherSession.length, "no module-level counter can exhaust the teaching for later sessions")
      .toBeGreaterThan(reminder.length);
  });
});
