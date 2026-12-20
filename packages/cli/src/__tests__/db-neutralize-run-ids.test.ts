/*
FNXC:RunAuditRunIdOperatorDoor 2026-12-20-06:00 (RUFU-1239):
`fn db neutralize-run-ids` is the operator door for the open-window arm of
`store.neutralizeOverlongRunAuditRunIds({ windowMs: null })`. These cases pin the contract an operator
and a script depend on: the confirmation gate refuses before any store boots, the output is counts-only
(no run_id value ever reaches stdout or the JSON payload), the store is closed on every exit path before
`process.exit`, and the handler never runs SQL or shells out itself — the repair is the store's own
set-based statement.

Idiom: load ACTUAL for logic, fake only I/O seams — `../project-context.js` (store resolution/close),
`../output.js` (the `result()` machine face), and `../lock-retry.js` (only `retryOnLock` is substituted;
the real `LockRetryExhaustedError` class is kept so `instanceof` in the handler is honest).
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const { resultSpy, retryOnLockMock } = vi.hoisted(() => ({
  resultSpy: vi.fn<(text: string) => void>(),
  retryOnLockMock: vi.fn(),
}));

vi.mock("../output.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../output.js")>();
  return { ...actual, result: (text: string) => resultSpy(text) };
});

/** A unique over-cap run_id sentinel: if any output line ever carries it, the counts-only contract broke. */
const RUN_ID_SENTINEL = "sentinel-run-id-9f3e7a-over-cap-value-that-must-never-print";

interface FakeStore {
  asyncLayer: object | null;
  neutralizeOverlongRunAuditRunIds: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

function makeStore(overrides: Partial<FakeStore> = {}): FakeStore {
  return {
    asyncLayer: { tag: "pg-layer" },
    neutralizeOverlongRunAuditRunIds: vi.fn().mockResolvedValue({
      neutralizedCount: 3,
      windowMs: null,
      hitRowBudget: false,
      // Extra result keys must never leak: the handler destructures only the three documented ones.
      runId: RUN_ID_SENTINEL,
      row: { run_id: RUN_ID_SENTINEL },
    }),
    close: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

async function loadHandler(store: FakeStore, opts?: { resolveError?: Error }) {
  const closeProjectStore = vi.fn(async (context: { store: { close?: () => Promise<void> } }) => {
    await context.store.close?.().catch(() => {});
  });
  const context = {
    projectId: "proj_test",
    projectPath: "/proj",
    projectName: "proj",
    isRegistered: true,
    store,
  };
  const resolveProject = opts?.resolveError
    ? vi.fn().mockRejectedValue(opts.resolveError)
    : vi.fn().mockResolvedValue(context);
  vi.doMock("../project-context.js", () => ({
    resolveProject,
    closeProjectStore,
    asLocalProjectContext: vi.fn(() => context),
    createLocalStore: vi.fn(async () => store),
  }));
  vi.doMock("../lock-retry.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../lock-retry.js")>();
    retryOnLockMock.mockImplementation((thunk: () => Promise<unknown>) => thunk());
    return { ...actual, retryOnLock: retryOnLockMock };
  });
  const mod = await import("../commands/db.js");
  const { LockRetryExhaustedError } = await import("../lock-retry.js");
  return { mod, closeProjectStore, resolveProject, LockRetryExhaustedError };
}

function captureExit() {
  return vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as never);
}

function captureOutput() {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const lines = () => [...logSpy.mock.calls, ...errorSpy.mock.calls].map((call) => call.map(String).join(" ")).join("\n");
  return { logSpy, errorSpy, lines };
}

describe("fn db neutralize-run-ids — confirmation gate, counts-only output, store teardown (RUFU-1239)", () => {
  beforeEach(() => {
    vi.resetModules();
    resultSpy.mockClear();
    retryOnLockMock.mockReset();
  });

  afterEach(() => {
    vi.doUnmock("../project-context.js");
    vi.doUnmock("../lock-retry.js");
    vi.restoreAllMocks();
    delete process.env.FUSION_CLI_LOCK_RETRY_MS;
  });

  it("refuses without --yes: exit 2, zero resolveProject calls, zero seam calls, names the re-invocation", async () => {
    const store = makeStore();
    const { mod, resolveProject } = await loadHandler(store);
    const exitSpy = captureExit();
    const out = captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, {})).rejects.toThrow("process.exit:2");

    expect(resolveProject).not.toHaveBeenCalled();
    expect(store.neutralizeOverlongRunAuditRunIds).not.toHaveBeenCalled();
    expect(out.lines()).toContain("Re-run with --yes to confirm.");
    expect(out.lines()).toContain("VACUUM");
    expect(out.lines()).not.toContain(RUN_ID_SENTINEL);
    exitSpy.mockRestore();
  });

  it("exits 1 without calling the seam when the project has no PostgreSQL layer bound, and still closes the store", async () => {
    const store = makeStore({ asyncLayer: null });
    const { mod, closeProjectStore } = await loadHandler(store);
    const exitSpy = captureExit();
    const out = captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true })).rejects.toThrow("process.exit:1");

    expect(store.neutralizeOverlongRunAuditRunIds).not.toHaveBeenCalled();
    expect(closeProjectStore).toHaveBeenCalledTimes(1);
    expect(out.lines()).toContain("no PostgreSQL layer bound");
    exitSpy.mockRestore();
  });

  it.each([
    ["a bare --max-rows", true],
    ["--max-rows=0", "0"],
    ["--max-rows=abc", "abc"],
  ])("rejects %s: exit 2 with zero seam calls and zero resolveProject calls", async (_label, maxRows) => {
    const store = makeStore();
    const { mod, resolveProject } = await loadHandler(store);
    const exitSpy = captureExit();
    const out = captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true, maxRows })).rejects.toThrow("process.exit:2");

    expect(resolveProject).not.toHaveBeenCalled();
    expect(store.neutralizeOverlongRunAuditRunIds).not.toHaveBeenCalled();
    expect(out.lines()).toContain("--max-rows expects a positive integer");
    exitSpy.mockRestore();
  });

  it("passes --max-rows=500 through as { windowMs: null, maxRows: 500 } with no mode key", async () => {
    const store = makeStore();
    const { mod } = await loadHandler(store);
    const exitSpy = captureExit();
    captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true, maxRows: "500" })).rejects.toThrow("process.exit:0");

    expect(store.neutralizeOverlongRunAuditRunIds).toHaveBeenCalledTimes(1);
    const options = store.neutralizeOverlongRunAuditRunIds.mock.calls[0][0];
    expect(options).toEqual({ windowMs: null, maxRows: 500 });
    expect("mode" in options).toBe(false);
    exitSpy.mockRestore();
  });

  it("omits maxRows entirely when the operator did not ask, passing { windowMs: null } only", async () => {
    const store = makeStore();
    const { mod } = await loadHandler(store);
    const exitSpy = captureExit();
    captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true })).rejects.toThrow("process.exit:0");

    const options = store.neutralizeOverlongRunAuditRunIds.mock.calls[0][0];
    expect(options).toEqual({ windowMs: null });
    expect(Object.keys(options)).toEqual(["windowMs"]);
    exitSpy.mockRestore();
  });

  it("reports hitRowBudget by naming the owed re-invocation", async () => {
    const store = makeStore({
      neutralizeOverlongRunAuditRunIds: vi.fn().mockResolvedValue({
        neutralizedCount: 5000,
        windowMs: null,
        hitRowBudget: true,
      }),
    });
    const { mod, closeProjectStore } = await loadHandler(store);
    const exitSpy = captureExit();
    const out = captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true })).rejects.toThrow("process.exit:0");

    expect(out.lines()).toContain("another pass is owed");
    expect(out.lines()).toContain("fn db neutralize-run-ids --yes");
    expect(closeProjectStore).toHaveBeenCalledTimes(1);
    exitSpy.mockRestore();
  });

  it("reports a drained population with no re-invocation suggestion", async () => {
    const store = makeStore({
      neutralizeOverlongRunAuditRunIds: vi.fn().mockResolvedValue({
        neutralizedCount: 0,
        windowMs: null,
        hitRowBudget: false,
      }),
    });
    const { mod } = await loadHandler(store);
    const exitSpy = captureExit();
    const out = captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true })).rejects.toThrow("process.exit:0");

    expect(out.lines()).toContain("drained");
    expect(out.lines()).not.toContain("owed");
    expect(out.lines()).not.toContain("again");
    exitSpy.mockRestore();
  });

  it("--json emits exactly one result() payload with the three documented keys and no run_id value", async () => {
    const store = makeStore();
    const { mod } = await loadHandler(store);
    const exitSpy = captureExit();
    const out = captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true, json: true })).rejects.toThrow("process.exit:0");

    expect(resultSpy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(resultSpy.mock.calls[0][0]);
    expect(Object.keys(payload).sort()).toEqual(["hitRowBudget", "neutralizedCount", "windowMs"]);
    expect(payload).toEqual({ neutralizedCount: 3, windowMs: null, hitRowBudget: false });
    expect(resultSpy.mock.calls[0][0]).not.toContain(RUN_ID_SENTINEL);
    expect(out.lines()).not.toContain(RUN_ID_SENTINEL);
    exitSpy.mockRestore();
  });

  it("exits 1 with the failed: prefix and closes the store when project resolution itself throws", async () => {
    const store = makeStore();
    const { mod, closeProjectStore } = await loadHandler(store, { resolveError: new Error("no registered project") });
    const exitSpy = captureExit();
    const out = captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true })).rejects.toThrow("process.exit:1");

    expect(out.lines()).toContain("failed: no registered project");
    expect(closeProjectStore).not.toHaveBeenCalled();
    expect(store.neutralizeOverlongRunAuditRunIds).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it("LockRetryExhaustedError exits 1, names the write lock, and still closes the store", async () => {
    const store = makeStore();
    const { mod, closeProjectStore, LockRetryExhaustedError } = await loadHandler(store);
    retryOnLockMock.mockRejectedValue(new LockRetryExhaustedError("lock deadline exhausted", new Error("55P03")));
    const exitSpy = captureExit();
    const out = captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true })).rejects.toThrow("process.exit:1");

    expect(out.lines()).toContain("write lock");
    expect(closeProjectStore).toHaveBeenCalledTimes(1);
    exitSpy.mockRestore();
  });

  it("a generic seam throw exits 1 with the failed: prefix and closes the store", async () => {
    const store = makeStore();
    const { mod, closeProjectStore } = await loadHandler(store);
    retryOnLockMock.mockRejectedValue(new Error("boom"));
    const exitSpy = captureExit();
    const out = captureOutput();

    await expect(mod.runDbNeutralizeRunIds(undefined, { yes: true })).rejects.toThrow("process.exit:1");

    expect(out.lines()).toContain("failed: boom");
    expect(closeProjectStore).toHaveBeenCalledTimes(1);
    exitSpy.mockRestore();
  });

  it("the handler source never runs SQL or shells out (same exec-shape audit as db-schema.test.ts)", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const dbSource = readFileSync(join(here, "../commands/db.ts"), "utf8");
    const handlerIndex = dbSource.indexOf("export async function runDbNeutralizeRunIds");
    expect(handlerIndex).toBeGreaterThan(-1);
    const handlerSource = dbSource.slice(handlerIndex);

    expect(handlerSource).not.toMatch(/child_process|execSync|spawnSync|\bbun\(|require\(/);
    expect(handlerSource).not.toMatch(/\bexec[A-Za-z]*\(/);
  });
});
