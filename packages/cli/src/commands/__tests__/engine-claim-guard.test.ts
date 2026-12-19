/*
FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166, code-review P1):
The disposition table is the whole product of `engine-claim-guard.ts`, and until now nothing in the repo
asserted it: the only claim tests drove the engine-side claim function directly, so the CLI's own decisions
— which dispositions let lanes start, which one exits and with what code, which launches are exempt at all —
could be broken by a one-line edit with a green suite. These fixtures stub the claim itself, so the guard
is tested as the decision-maker it is rather than as a wrapper around a real lease.
*/
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { FUSION_NON_RETRYABLE_EXIT_CODE } from "@fusion/core";
import {
  DATABASE_ENGINE_CLAIM_LEASE_MS,
  formatDatabaseEngineClaimRefusalMessage,
  type ClaimDatabaseEngineExecutionInput,
  type DatabaseEngineClaimOutcome,
  type DatabaseEngineClaimRuntimeLoss,
} from "@fusion/engine";
import {
  allowMultipleEnginesFromEnv,
  engineClaimRequired,
  engineClaimRetryWindowMs,
  guardEngineDatabaseClaim,
  releaseEngineClaimForExit,
  FUSION_ALLOW_MULTIPLE_ENGINES_ENV,
} from "../engine-claim-guard.js";

const claimMock = vi.hoisted(() => vi.fn());

vi.mock("@fusion/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fusion/engine")>();
  return { ...actual, claimDatabaseEngineExecution: claimMock };
});

const emitMock = vi.hoisted(() => vi.fn());

vi.mock("@fusion/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fusion/core")>();
  return { ...actual, emitBoundedRunAudit: emitMock };
});

const store = { id: "store-under-test" } as never;

function outcome(over: Partial<DatabaseEngineClaimOutcome>): DatabaseEngineClaimOutcome {
  return {
    symbol: "fusion:database-engine:test",
    holder: null,
    release: vi.fn().mockResolvedValue(undefined),
    ...over,
  } as DatabaseEngineClaimOutcome;
}

function call(over: Record<string, unknown> = {}) {
  const exit = vi.fn((code: number) => {
    throw new Error(`exit(${code})`);
  });
  const log = { error: vi.fn(), warn: vi.fn() };
  const promise = guardEngineDatabaseClaim({
    store,
    role: "serve",
    env: {},
    log,
    exit,
    ...over,
  });
  return { promise, exit, log };
}

beforeEach(() => {
  claimMock.mockReset();
  emitMock.mockReset();
  emitMock.mockReturnValue(Promise.resolve());
});

describe("engineClaimRequired", () => {
  it("exempts an engine-less companion and requires the claim for every lane-starting launch", () => {
    expect(engineClaimRequired({ noEngine: true })).toBe(false);
    expect(engineClaimRequired({ noEngine: false })).toBe(true);
    expect(engineClaimRequired({})).toBe(true);
    expect(engineClaimRequired()).toBe(true);
  });
});

describe("allowMultipleEnginesFromEnv", () => {
  it("waives only on an explicit opt-in value", () => {
    for (const value of ["1", "true", "TRUE", " yes "]) {
      expect(allowMultipleEnginesFromEnv({ [FUSION_ALLOW_MULTIPLE_ENGINES_ENV]: value })).toBe(true);
    }
    for (const env of [{}, { [FUSION_ALLOW_MULTIPLE_ENGINES_ENV]: "" }, { [FUSION_ALLOW_MULTIPLE_ENGINES_ENV]: "0" }, { [FUSION_ALLOW_MULTIPLE_ENGINES_ENV]: "maybe" }]) {
      expect(allowMultipleEnginesFromEnv(env)).toBe(false);
    }
  });
});

describe("engineClaimRetryWindowMs", () => {
  /*
  FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166, code-review P1):
  The bounded wait is the restart-respawn child's only; a zero window everywhere else is what keeps a
  `Restart=always` daemon from sitting on a 90-second lease. An unbounded wait is unrepresentable by the
  signature (a number), so what is pinned here is that nothing outside the respawn child grows one.
  */
  it("waits only for the restart-respawn child and never elsewhere", () => {
    expect(engineClaimRetryWindowMs({ FUSION_RESTART_RESPAWN_CHILD: "1" })).toBe(10_000);
    expect(engineClaimRetryWindowMs({})).toBe(0);
    expect(engineClaimRetryWindowMs({ FUSION_RESTART_RESPAWN_CHILD: "0" })).toBe(0);
    expect(engineClaimRetryWindowMs({ FUSION_RESTART_RESPAWN_CHILD: "true" })).toBe(0);
    expect(engineClaimRetryWindowMs({ FUSION_ALLOW_MULTIPLE_ENGINES: "1" })).toBe(0);
  });
});

describe("guardEngineDatabaseClaim disposition table", () => {
  it("claims, lets lanes start, and asks for no retry window on a plain launch", async () => {
    claimMock.mockResolvedValue(outcome({ disposition: "claimed" }));
    const { promise, exit, log } = call();

    const guard = await promise;
    expect(guard.disposition).toBe("claimed");
    expect(guard.lanesAllowed).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
    expect(claimMock).toHaveBeenCalledTimes(1);
    expect(claimMock.mock.calls[0]![0]).toMatchObject({ role: "serve", allowMultipleEngines: false, retryWindowMs: 0 });
  });

  it("never claims anything for an engine-less companion, so --no-engine cannot be refused", async () => {
    claimMock.mockResolvedValue(outcome({
      disposition: "refused",
      holder: { ownerTaskId: "pid:1:serve", expiresAt: new Date().toISOString() },
    }));
    const { promise, exit, log } = call({ claimRequired: false });

    const guard = await promise;
    expect(guard.disposition).toBe("not-required");
    expect(guard.lanesAllowed).toBe(true);
    // The exemption is decided BEFORE the claim: a companion that contends for nothing must not even
    // reach a lease it could be refused for.
    expect(claimMock).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("refuses a taken claim with the non-retryable code, an operator-facing reason, and one audit row", async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    claimMock.mockResolvedValue(outcome({
      disposition: "refused",
      holder: { ownerTaskId: "pid:4242:serve", expiresAt: new Date(Date.now() + 90_000).toISOString() },
      release,
    }));
    const { promise, exit, log } = call({ role: "dashboard", env: { DATABASE_URL: "postgres://user:secret@db:5432/fusion" } });

    await expect(promise).rejects.toThrow("exit(87)");
    expect(exit).toHaveBeenCalledWith(FUSION_NON_RETRYABLE_EXIT_CODE);
    expect(FUSION_NON_RETRYABLE_EXIT_CODE).toBe(87);
    expect(release).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledTimes(1);
    expect(emitMock.mock.calls[0]![1]).toMatchObject({
      agentId: "dashboard-boot",
      domain: "database",
      mutationType: "engine:database-claim-refused",
      target: "dashboard",
      metadata: { role: "dashboard", outcome: "refused", holderOwnerTaskId: "pid:4242:serve" },
    });
    /*
    FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166, code-review P1):
    The refusal the operator reads comes from the shared engine-side formatter, so the guard asserts its two
    load-bearing properties rather than restating its wording: the holder is named as a process the operator
    can stop, and the connection string - which here carries a literal password - never reaches the terminal.
    */
    const refusal = log.error.mock.calls[0]![0] as string;
    expect(refusal).toContain("pid 4242");
    expect(refusal).toContain("--allow-multiple-engines");
    expect(refusal).not.toContain("secret");
    expect(refusal).not.toContain("postgres://");
  });

  /*
  FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166, code-review P1):
  The wait the operator is told about is a countdown read off the lease, not an invented number: a fresh
  lease is the declared TTL, and the guard must not be the layer that re-derives it. Asserted as a band
  around the constant so the assertion tracks the TTL itself instead of a hand-copied "90".
  */
  it("phrases the lease wait as a countdown off the declared TTL, not an invented number", () => {
    const message = formatDatabaseEngineClaimRefusalMessage({
      identityLabel: "db:5432/fusion",
      holder: { ownerTaskId: "pid:7:daemon", expiresAt: new Date(Date.now() + DATABASE_ENGINE_CLAIM_LEASE_MS).toISOString() },
    });
    expect(DATABASE_ENGINE_CLAIM_LEASE_MS).toBe(90_000);
    const seconds = /lease expires in ~(\d+)s/.exec(message)?.[1];
    expect(Number(seconds)).toBeGreaterThan(DATABASE_ENGINE_CLAIM_LEASE_MS / 1000 - 3);
    expect(Number(seconds)).toBeLessThanOrEqual(DATABASE_ENGINE_CLAIM_LEASE_MS / 1000);
  });

  it("lets the overlap proceed under the flag and records the waiver with its source", async () => {
    claimMock.mockResolvedValue(outcome({ disposition: "waived" }));
    const { promise, exit } = call({ allowMultipleEnginesFlag: true });

    const guard = await promise;
    expect(guard.disposition).toBe("waived");
    expect(guard.lanesAllowed).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(claimMock.mock.calls[0]![0]).toMatchObject({ allowMultipleEngines: true });
    expect(emitMock.mock.calls[0]![1]).toMatchObject({
      mutationType: "engine:database-claim-waived",
      metadata: { source: "flag", outcome: "waived" },
    });
  });

  it("attributes an env waiver to env rather than the flag", async () => {
    claimMock.mockResolvedValue(outcome({ disposition: "waived" }));
    await call({ env: { [FUSION_ALLOW_MULTIPLE_ENGINES_ENV]: "1" } }).promise;
    expect(emitMock.mock.calls[0]![1]).toMatchObject({ metadata: { source: "env" } });
  });

  it("lets an unobservable claim proceed, because refusing every launch on a store fault is an outage", async () => {
    claimMock.mockResolvedValue(outcome({ disposition: "unavailable" }));
    const { promise, exit, log } = call();

    const guard = await promise;
    expect(guard.disposition).toBe("unavailable");
    expect(guard.lanesAllowed).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    // No refusal row: nothing was refused, and the store fault is the claim function's own log line.
    expect(emitMock).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    // The lease handle is still handed back, so an unavailable verdict never strands a shutdown on a
    // release that has no owner.
    await expect(guard.release()).resolves.toBeUndefined();
  });
});

describe("runtime database engine claim loss audit", () => {
  it("keeps every production guard call site on the runtime teardown hook", () => {
    const commandsDir = fileURLToPath(new URL("..", import.meta.url));
    const callSites = readdirSync(commandsDir)
      .filter((file) => file.endsWith(".ts"))
      .flatMap((file) => {
        const source = readFileSync(join(commandsDir, file), "utf8");
        const count = source.split("guardEngineDatabaseClaim({").length - 1;
        return Array.from({ length: count }, () => ({
          file,
          hasTeardown: source.includes("claimLostTeardown:"),
        }));
      });

    expect(callSites).toHaveLength(3);
    for (const site of callSites) {
      expect(site.hasTeardown, site.file).toBe(true);
    }
  });

  const report: DatabaseEngineClaimRuntimeLoss = {
    outcome: "lost-to-foreign-owner",
    consecutiveUnrenewed: 1,
    holderOwnerTaskId: "pid:4242:dashboard",
    leaseMs: 90_000,
    renewMs: 30_000,
    symbol: "fusion:database-engine:test",
  };

  function claimInput(): ClaimDatabaseEngineExecutionInput {
    return claimMock.mock.calls[0]![0] as ClaimDatabaseEngineExecutionInput;
  }

  it("emits one closed row before the default non-retryable teardown", async () => {
    claimMock.mockResolvedValue(outcome({ disposition: "claimed" }));
    const { promise, exit, log } = call();
    await promise;
    const input = claimInput();

    input.logError?.("runtime loss");
    expect(log.error).toHaveBeenCalledWith("runtime loss");
    expect(() => input.onRuntimeLoss?.(report)).toThrow("exit(87)");
    expect(exit).toHaveBeenCalledWith(FUSION_NON_RETRYABLE_EXIT_CODE);
    expect(emitMock).toHaveBeenCalledTimes(1);
    expect(emitMock.mock.calls[0]![1]).toMatchObject({
      agentId: "database-engine-claim",
      domain: "database",
      mutationType: "engine:database-claim-lost",
      target: "serve",
      metadata: {
        symbol: report.symbol,
        role: "serve",
        outcome: "lost-to-foreign-owner",
        consecutiveUnrenewedRenewals: 1,
        holderOwnerTaskId: "pid:4242:dashboard",
        leaseMs: 90_000,
        renewMs: 30_000,
        lanesStopped: true,
      },
    });
    expect(emitMock.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0]);
  });

  it.each(["lapsed-reacquired", "lease-unaskable"] as const)(
    "keeps lanes running for %s while still emitting its row",
    async (outcomeName) => {
      claimMock.mockResolvedValue(outcome({ disposition: "claimed" }));
      const { promise, exit } = call();
      await promise;
      const input = claimInput();

      await input.onRuntimeLoss?.({ ...report, outcome: outcomeName, holderOwnerTaskId: null });
      expect(exit).not.toHaveBeenCalled();
      expect(emitMock).toHaveBeenCalledTimes(1);
      expect(emitMock.mock.calls[0]![1]).toMatchObject({
        mutationType: "engine:database-claim-lost",
        metadata: { outcome: outcomeName, lanesStopped: false, holderOwnerTaskId: null },
      });
    },
  );

  it.each([
    ["absent", () => undefined],
    ["throwing", () => { throw new Error("audit unavailable"); }],
    ["rejecting", () => Promise.reject(new Error("audit unavailable"))],
    ["hanging", () => new Promise<void>(() => undefined)],
    ["late-settling", () => new Promise<void>((resolve) => setTimeout(resolve, 0))],
  ])("keeps the verdict and teardown identical with an %s sink", async (_name, emit) => {
    claimMock.mockResolvedValue(outcome({ disposition: "claimed" }));
    const { promise, exit, log } = call({ emit: emit as never });
    await promise;
    const input = claimInput();

    input.logError?.("runtime loss");
    expect(() => input.onRuntimeLoss?.(report)).toThrow("exit(87)");
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(FUSION_NON_RETRYABLE_EXIT_CODE);
    expect(log.error).toHaveBeenCalledWith("runtime loss");
  });
});

describe("releaseEngineClaimForExit", () => {
  it("hands the lease back through the guard's own release", async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    claimMock.mockResolvedValue(outcome({ disposition: "claimed", release }));
    const guard = await call().promise;

    await releaseEngineClaimForExit(guard);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when there is nothing to release", async () => {
    await expect(releaseEngineClaimForExit(null)).resolves.toBeUndefined();
    await expect(releaseEngineClaimForExit(undefined)).resolves.toBeUndefined();
  });

  /*
  FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166, code-review P1):
  The P0 fix's promise is that a release failure is a warning and nothing more: a lease this process could
  not hand back still expires on its own, and bookkeeping must never abort the shutdown the operator asked
  for nor mask a fatal error already being reported.
  */
  it("turns a failing release into one warning instead of an aborted shutdown", async () => {
    claimMock.mockResolvedValue(outcome({
      disposition: "claimed",
      release: vi.fn().mockRejectedValue(new Error("store closed")),
    }));
    const guard = await call().promise;
    const warn = vi.fn();

    await expect(releaseEngineClaimForExit(guard, { warn, note: "[daemon] release failed" })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[daemon] release failed: store closed");
  });
});
