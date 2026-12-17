import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runArgvCommandAsync, runCommandAsync } from "../process/run-command.js";

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("runCommandAsync", () => {
  it("terminates background children left in the command process group", async () => {
    if (process.platform === "win32") {
      return;
    }

    const childScript = "setInterval(() => {}, 1000)";
    const parentScript = [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
      "console.log(child.pid);",
      "child.unref();",
    ].join(" ");

    const result = await runCommandAsync(
      `${process.execPath} -e ${JSON.stringify(parentScript)}`,
      { timeoutMs: 5_000 },
    );

    expect(result.exitCode).toBe(0);
    const leakedPid = Number.parseInt(result.stdout.trim(), 10);
    expect(Number.isFinite(leakedPid)).toBe(true);

    for (let i = 0; i < 10 && isProcessAlive(leakedPid); i++) {
      await sleep(100);
    }

    expect(isProcessAlive(leakedPid)).toBe(false);
  });
});

/*
FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077):
`runArgvCommandAsync` is the injection boundary for git calls: a value carrying
`$(touch <marker>)` or backticks must reach the child as EXACTLY ONE argv element
and must never be expanded into a side effect, on any platform. The contrast test
below pins the defect class on the shell path so the two runners cannot silently
swap roles. Style mirrors default-branch-landing-proof-runner.real-git.test.ts:
real child, absence-of-side-effect assertion, revert-check note.
*/
describe("runArgvCommandAsync", () => {
  function makeEchoHarness(): { cwd: string; script: string; cleanup: () => void } {
    const cwd = mkdtempSync(join(tmpdir(), "rufu-1077-argv-"));
    const script = join(cwd, "echo-argv.cjs");
    // Prints every user argument (argv[1..]) as a JSON array — one element per arg.
    writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)));", "utf-8");
    return { cwd, script, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
  }

  it("delivers a $(...) substitution value as one inert argv element and creates no file", async () => {
    const { cwd, script, cleanup } = makeEchoHarness();
    try {
      const value = "$(touch PWNED)";
      const result = await runArgvCommandAsync(process.execPath, [script, value], { cwd, timeoutMs: 5_000 });
      expect(result.exitCode).toBe(0);
      const echoed = JSON.parse(result.stdout) as string[];
      expect(echoed).toEqual([value]);
      // The defect class: the shell path would have expanded this and created PWNED.
      expect(existsSync(join(cwd, "PWNED"))).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("delivers a backtick value as one inert argv element", async () => {
    const { cwd, script, cleanup } = makeEchoHarness();
    try {
      const value = "`touch PWNED`";
      const result = await runArgvCommandAsync(process.execPath, [script, value], { cwd, timeoutMs: 5_000 });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([value]);
      expect(existsSync(join(cwd, "PWNED"))).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("preserves multi-line argument values intact", async () => {
    const { cwd, script, cleanup } = makeEchoHarness();
    try {
      const value = "line1\nline2 $(not-expanded) `also-not`";
      const result = await runArgvCommandAsync(process.execPath, [script, value], { cwd, timeoutMs: 5_000 });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([value]);
    } finally {
      cleanup();
    }
  });

  it("still reports exit code and stderr for a failing child", async () => {
    const { cwd, cleanup } = makeEchoHarness();
    try {
      const result = await runArgvCommandAsync(
        process.execPath,
        ["-e", "console.error('boom'); process.exit(3);"],
        { cwd, timeoutMs: 5_000 },
      );
      expect(result.exitCode).toBe(3);
      expect(result.stderr).toContain("boom");
      expect(result.timedOut).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("still sets timedOut when the child exceeds the timeout", async () => {
    const { cwd, cleanup } = makeEchoHarness();
    try {
      const result = await runArgvCommandAsync(
        process.execPath,
        ["-e", "setTimeout(() => {}, 30_000);"],
        { cwd, timeoutMs: 500 },
      );
      expect(result.timedOut).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("contrast: the shell path DOES expand $(...) from the same value (the defect class this boundary closes)", async () => {
    if (process.platform === "win32") return; // cmd.exe does not expand $(...); the class is POSIX-specific here.
    const { cwd, cleanup } = makeEchoHarness();
    try {
      // Revert-check note: if a future change routes git through this runner, this
      // test proves the marker appears — i.e. the shell path is the injection vector.
      await runCommandAsync(`echo "$(touch PWNED)"`, { cwd, timeoutMs: 5_000 });
      expect(existsSync(join(cwd, "PWNED"))).toBe(true);
    } finally {
      cleanup();
    }
  });
});
