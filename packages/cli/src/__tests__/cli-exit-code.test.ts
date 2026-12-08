import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workspaceRoot = join(import.meta.dirname, "..", "..", "..", "..");
const cliBin = join(workspaceRoot, "packages", "cli", "bin.mjs");
const builtEntry = join(workspaceRoot, "packages", "cli", "dist", "bin.js");
const tempDirs: string[] = [];
const isolatedHome = mkdtempSync(join(tmpdir(), "fn-cli-exit-home-"));
tempDirs.push(isolatedHome);

function runCli(args: string[], options: { cwd?: string; extraEnv?: Record<string, string | undefined> } = {}) {
  const {
    DATABASE_URL: _databaseUrl,
    FUSION_NO_EMBEDDED_PG: _noEmbeddedPg,
    NODE_ENV: _nodeEnv,
    VITEST: _vitest,
    ...env
  } = process.env;
  const result = spawnSync(process.execPath, [cliBin, ...args], {
    cwd: options.cwd ?? workspaceRoot,
    env: {
      ...env,
      HOME: isolatedHome,
      /*
       * FNXC:CliAwaitLiveness 2026-08-11-09:30:
       * The subprocess must be production-shaped: inherited Vitest markers reject
       * implicit global config directories before CentralCore can initialize.
       */
      NODE_ENV: "production",
      VITEST: undefined,
      ...options.extraEnv,
    },
    encoding: "utf8",
    timeout: 180_000,
  });
  expect(result.error, `CLI timed out or could not start: ${result.stderr}`).toBeUndefined();
  expect(result.stderr).not.toMatch(/Detected unsettled top-level await/);
  return result;
}

function expectSuccessfulExit(result: ReturnType<typeof runCli>): void {
  expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
}

afterAll(() => {
  for (const path of tempDirs) rmSync(path, { recursive: true, force: true });
});

/*
 * FNXC:CliAwaitLiveness 2026-08-11-09:17:
 * This uses the built launcher in a real isolated process because Node's exit-13
 * unsettled-top-level-await path cannot be reproduced by mocked in-process init.
 * One HOME shares the cold embedded-PostgreSQL initialization across every surface.
 */
describe.skipIf(!existsSync(builtEntry))("built CLI completion", () => {
  const projectDir = mkdtempSync(join(tmpdir(), "fn-cli-exit-project-"));
  tempDirs.push(projectDir);

  it("keeps the help fast path successful", () => {
    expectSuccessfulExit(runCli(["--help"]));
  }, 180_000);

  it("completes init, persists the project marker, and does not exit 13", () => {
    const result = runCli(["init", "--name", "exit-code-repro", "--path", projectDir]);
    expectSuccessfulExit(result);
    expect(result.status).not.toBe(13);

    const identityPath = join(projectDir, ".fusion", "project.json");
    expect(existsSync(identityPath)).toBe(true);
    expect(JSON.parse(readFileSync(identityPath, "utf8"))).toMatchObject({ id: expect.any(String) });
  }, 180_000);

  it("lets project list and idempotent re-init complete with the marker preserved", () => {
    expectSuccessfulExit(runCli(["project", "list"]));
    expectSuccessfulExit(runCli(["init", "--name", "exit-code-repro", "--path", projectDir]));
    expect(JSON.parse(readFileSync(join(projectDir, ".fusion", "project.json"), "utf8"))).toMatchObject({
      id: expect.any(String),
    });
  }, 180_000);

  /*
   FNXC:HostDotenvBackendGuard 2026-12-07-21:03 (RUFU-795):
   The measured RUFU-795 hijack ran the BUILT binary in a host directory whose `.env` carried a
   rejected DATABASE_URL: the loader adopted it, the external backend failed on authentication,
   and the card read as a silent nil-effect. This proves the fix at process level: the host key
   is quarantined (loud notice, value never printed), the backend cause is no longer the host's,
   and the process still ends visibly rather than silently. FUSION_NO_EMBEDDED_PG=1 is part of
   the assertion, not a workaround: after the embedded default flip it makes the no-backend path
   refuse loudly ("The SQLite opt-out has been removed...", exit 1), which is the deterministic
   non-zero exit the AC1 process claim needs - pre-fix, the same spawn exited 1 for the WRONG
   reason (host authentication), and the discriminating assertion is that the host identifier
   and the connection string appear nowhere.
   */
  it("does not adopt a host .env DATABASE_URL as the backend; quarantines it with a loud value-free notice", () => {
    const dir = mkdtempSync(join(tmpdir(), "fn-cli-exit-dotenv-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, ".env"),
      "DATABASE_URL=postgresql://rufu795host:bad-password@127.0.0.1:1/rufu795-host\n",
    );
    const result = runCli(["task", "list"], {
      cwd: dir,
      extraEnv: { FUSION_NO_EMBEDDED_PG: "1" },
    });
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).not.toBe(0);
    expect(result.stderr).toContain("[env] Ignored DATABASE_URL from");
    expect(result.stderr).toContain(join(dir, ".env"));
    expect(result.stderr).toContain("FUSION_DOTENV_BACKEND=1");
    // The host identifier and the raw connection string must appear nowhere.
    expect(result.stderr).not.toContain("rufu795host");
    expect(result.stderr).not.toContain("bad-password");
    expect(result.stdout).not.toContain("rufu795host");
    expect(result.stdout).not.toContain("bad-password");
    // And the failure is the honest no-backend refusal, never the host's authentication.
    expect(result.stderr).not.toContain("password authentication failed");
  }, 180_000);
});
