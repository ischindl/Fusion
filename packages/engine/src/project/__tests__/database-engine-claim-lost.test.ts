import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RenewSymbolLocksResult, TaskStore } from "@fusion/core";
import {
  DATABASE_ENGINE_CLAIM_LOSS_OUTCOMES,
  DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD,
  claimDatabaseEngineExecution,
  databaseEngineClaimSymbol,
  evaluateDatabaseEngineClaimRenewal,
  formatDatabaseEngineClaimLostMessage,
  type ClaimDatabaseEngineExecutionInput,
  type DatabaseEngineClaimHost,
  type DatabaseEngineClaimRenewalInput,
} from "@fusion/engine";

const symbol = "fusion:database-engine:test";
const owner = "pid:100:serve";

function input(over: Partial<DatabaseEngineClaimRenewalInput> = {}): DatabaseEngineClaimRenewalInput {
  return {
    symbol,
    owner,
    renewed: [symbol],
    lost: [],
    probeFailed: false,
    foreignHolderOwnerTaskId: null,
    consecutiveUnrenewed: 0,
    ...over,
  };
}

describe("evaluateDatabaseEngineClaimRenewal", () => {
  it("holds and resets the streak when the symbol was renewed", () => {
    expect(evaluateDatabaseEngineClaimRenewal(input({ consecutiveUnrenewed: 2 }))).toEqual({
      verdict: "held",
      consecutiveUnrenewed: 0,
    });
  });

  it("waits below the threshold without claiming a loss", () => {
    expect(evaluateDatabaseEngineClaimRenewal(input({
      renewed: [],
      lost: [symbol],
      consecutiveUnrenewed: 1,
    }))).toEqual({ verdict: "waiting", consecutiveUnrenewed: 2 });
  });

  it("reports an unaskable lease only after the threshold", () => {
    expect(evaluateDatabaseEngineClaimRenewal(input({
      renewed: [],
      lost: [symbol],
      probeFailed: true,
      consecutiveUnrenewed: DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD - 1,
    }))).toEqual({
      verdict: "unaskable",
      consecutiveUnrenewed: DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD,
    });
  });

  it("lets a threshold probe failure beat a foreign-holder leg", () => {
    expect(evaluateDatabaseEngineClaimRenewal(input({
      renewed: [],
      lost: [symbol],
      probeFailed: true,
      foreignHolderOwnerTaskId: "pid:200:dashboard",
      consecutiveUnrenewed: DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD - 1,
    }))).toEqual({
      verdict: "unaskable",
      consecutiveUnrenewed: DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD,
    });
  });

  it("keeps a proven foreign holder decisive before the threshold", () => {
    expect(evaluateDatabaseEngineClaimRenewal(input({
      renewed: [],
      lost: [symbol],
      probeFailed: true,
      foreignHolderOwnerTaskId: "pid:200:dashboard",
      consecutiveUnrenewed: 0,
    }))).toEqual({
      verdict: "lost-to-foreign-owner",
      consecutiveUnrenewed: 1,
      foreignHolderOwnerTaskId: "pid:200:dashboard",
    });
  });

  it("short-circuits the threshold for a foreign live owner", () => {
    expect(evaluateDatabaseEngineClaimRenewal(input({
      renewed: [],
      lost: [symbol],
      foreignHolderOwnerTaskId: "pid:200:dashboard",
    }))).toEqual({
      verdict: "lost-to-foreign-owner",
      consecutiveUnrenewed: 1,
      foreignHolderOwnerTaskId: "pid:200:dashboard",
    });
  });

  it("treats an empty probe result as a lapse, not an unknown", () => {
    expect(evaluateDatabaseEngineClaimRenewal(input({
      renewed: [],
      lost: [symbol],
      foreignHolderOwnerTaskId: null,
      consecutiveUnrenewed: DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD - 1,
    }))).toEqual({
      verdict: "lapsed",
      consecutiveUnrenewed: DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD,
      foreignHolderOwnerTaskId: null,
    });
  });

  it("does not treat our own owner string as a foreign competitor", () => {
    expect(evaluateDatabaseEngineClaimRenewal(input({
      renewed: [],
      lost: [symbol],
      foreignHolderOwnerTaskId: owner,
      consecutiveUnrenewed: DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD - 1,
    }))).toEqual({
      verdict: "lapsed",
      consecutiveUnrenewed: DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD,
      foreignHolderOwnerTaskId: null,
    });
  });

  it("exposes one closed terminal outcome vocabulary", () => {
    expect(DATABASE_ENGINE_CLAIM_LOSS_OUTCOMES).toEqual([
      "lost-to-foreign-owner",
      "lapsed-reacquired",
      "lease-unaskable",
    ]);
  });
});

describe("runtime database engine claim loss", () => {
  const identity = "127.0.0.1:5432/fusion";
  const claimSymbol = databaseEngineClaimSymbol(identity);
  const durableStore = { getAsyncLayer: () => ({}) } as unknown as TaskStore;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeHost(over: Partial<DatabaseEngineClaimHost> = {}): DatabaseEngineClaimHost {
    return {
      acquire: async () => ({ acquired: true, conflicts: [] }),
      renew: async (_store, symbol) => ({ renewed: [symbol], lost: [] }),
      release: async () => ({ released: [] }),
      ...over,
    };
  }

  function start(
    host: DatabaseEngineClaimHost,
    over: Partial<ClaimDatabaseEngineExecutionInput> = {},
  ) {
    return claimDatabaseEngineExecution({
      store: durableStore,
      identity,
      role: "serve",
      host,
      leaseMs: 90_000,
      renewMs: 30_000,
      ...over,
    });
  }

  it("reports a proven foreign owner once and stops further renewal ticks", async () => {
    const onRuntimeLoss = vi.fn();
    const logError = vi.fn();
    const warn = vi.fn();
    const host = makeHost({
      renew: vi.fn(async (_store, symbol) => ({ renewed: [], lost: [symbol] })),
    });
    const outcome = await start(host, {
      probeRuntimeOwner: async () => ({ ownerTaskId: "pid:200:dashboard" }),
      onRuntimeLoss,
      logError,
      log: warn,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    expect(onRuntimeLoss).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "lost-to-foreign-owner",
      consecutiveUnrenewed: 1,
      holderOwnerTaskId: "pid:200:dashboard",
      symbol: claimSymbol,
      leaseMs: 90_000,
      renewMs: 30_000,
    }));
    expect(logError).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledTimes(1);
    await outcome.release();
  });

  it("re-acquires a lapsed lease and keeps the renewal timer alive", async () => {
    const onRuntimeLoss = vi.fn();
    const logError = vi.fn();
    const acquire = vi.fn()
      .mockResolvedValueOnce({ acquired: true, conflicts: [] })
      .mockResolvedValue({ acquired: true, conflicts: [] });
    const renew = vi.fn(async (_store: TaskStore, symbol: string) => ({ renewed: [], lost: [symbol] }));
    const host = makeHost({ acquire, renew });
    const outcome = await start(host, {
      probeRuntimeOwner: async () => ({ ownerTaskId: null }),
      onRuntimeLoss,
      logError,
    });

    await vi.advanceTimersByTimeAsync(90_000);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    expect(onRuntimeLoss).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "lapsed-reacquired",
      consecutiveUnrenewed: 3,
      holderOwnerTaskId: null,
    }));
    expect(logError).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(renew).toHaveBeenCalledTimes(4);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    await outcome.release();
  });

  it("reports a later foreign owner after a lapsed re-acquire", async () => {
    let foreignOwner = false;
    const onRuntimeLoss = vi.fn();
    const logError = vi.fn();
    const host = makeHost({
      acquire: vi.fn(async () => ({ acquired: true, conflicts: [] })),
      renew: vi.fn(async (_store, symbol) => ({ renewed: [], lost: [symbol] })),
    });
    const outcome = await start(host, {
      probeRuntimeOwner: async () => ({
        ownerTaskId: foreignOwner ? "pid:200:dashboard" : null,
      }),
      onRuntimeLoss,
      logError,
    });

    await vi.advanceTimersByTimeAsync(90_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    expect(onRuntimeLoss).toHaveBeenLastCalledWith(expect.objectContaining({
      outcome: "lapsed-reacquired",
    }));

    foreignOwner = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(2);
    expect(onRuntimeLoss).toHaveBeenLastCalledWith(expect.objectContaining({
      outcome: "lost-to-foreign-owner",
      holderOwnerTaskId: "pid:200:dashboard",
    }));
    expect(logError).toHaveBeenCalledTimes(2);
    await outcome.release();
  });

  it("keeps renewal monitoring after an unaskable report and catches a later foreign owner", async () => {
    let backendAvailable = false;
    let foreignOwner = false;
    const onRuntimeLoss = vi.fn();
    const logError = vi.fn();
    const renew = vi.fn(async (_store: TaskStore, symbol: string) => {
      if (!backendAvailable) throw new Error("postgres is unreachable");
      return { renewed: [], lost: [symbol] };
    });
    const host = makeHost({ renew });
    const outcome = await start(host, {
      probeRuntimeOwner: async () => {
        if (!backendAvailable) throw new Error("probe is unreachable");
        return { ownerTaskId: foreignOwner ? "pid:200:dashboard" : null };
      },
      onRuntimeLoss,
      logError,
    });

    await vi.advanceTimersByTimeAsync(90_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    expect(onRuntimeLoss).toHaveBeenLastCalledWith(expect.objectContaining({
      outcome: "lease-unaskable",
    }));
    const renewCallsAfterReport = renew.mock.calls.length;

    await vi.advanceTimersByTimeAsync(30_000);
    expect(renew).toHaveBeenCalledTimes(renewCallsAfterReport + 1);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);

    backendAvailable = true;
    foreignOwner = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(2);
    expect(onRuntimeLoss).toHaveBeenLastCalledWith(expect.objectContaining({
      outcome: "lost-to-foreign-owner",
      holderOwnerTaskId: "pid:200:dashboard",
    }));
    expect(logError).toHaveBeenCalledTimes(2);
    await outcome.release();
  });

  it("reports an unaskable lease after the threshold without inventing a competitor", async () => {
    const onRuntimeLoss = vi.fn();
    const logError = vi.fn();
    const acquire = vi.fn(async () => ({ acquired: true, conflicts: [] }));
    const host = makeHost({
      acquire,
      renew: vi.fn(async () => {
        throw new Error("postgres is unreachable");
      }),
    });
    const outcome = await start(host, {
      probeRuntimeOwner: async () => {
        throw new Error("probe is unreachable");
      },
      onRuntimeLoss,
      logError,
    });

    await vi.advanceTimersByTimeAsync(90_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    expect(onRuntimeLoss).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "lease-unaskable",
      consecutiveUnrenewed: 3,
      holderOwnerTaskId: null,
    }));
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0]![0]).not.toContain("postgres is unreachable");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    await outcome.release();
  });

  it("emits no runtime report for waived or unavailable claims", async () => {
    const onRuntimeLoss = vi.fn();
    const logError = vi.fn();
    const host = makeHost();
    const waived = await start(host, { allowMultipleEngines: true, onRuntimeLoss, logError });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onRuntimeLoss).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
    await waived.release();

    const unavailable = await claimDatabaseEngineExecution({
      store: {} as TaskStore,
      identity,
      role: "serve",
      host,
      onRuntimeLoss,
      logError,
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onRuntimeLoss).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
    await unavailable.release();
  });

  it("discards a verdict whose renewal settles after release", async () => {
    let resolveRenew!: (value: RenewSymbolLocksResult) => void;
    const onRuntimeLoss = vi.fn();
    const logError = vi.fn();
    const host = makeHost({
      renew: vi.fn(() => new Promise<RenewSymbolLocksResult>((resolve) => {
        resolveRenew = resolve;
      })),
    });
    const outcome = await start(host, {
      probeRuntimeOwner: async () => ({ ownerTaskId: "pid:200:dashboard" }),
      onRuntimeLoss,
      logError,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(host.renew).toHaveBeenCalledTimes(1);
    await outcome.release();
    resolveRenew({ renewed: [], lost: [claimSymbol] });
    await Promise.resolve();
    await Promise.resolve();
    expect(onRuntimeLoss).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it("lets a successful foreign probe decide the verdict even when renew rejects", async () => {
    const onRuntimeLoss = vi.fn();
    const logError = vi.fn();
    const host = makeHost({
      renew: vi.fn(async () => {
        throw new Error("renew transport failed");
      }),
    });
    const outcome = await start(host, {
      probeRuntimeOwner: async () => ({ ownerTaskId: "pid:200:dashboard" }),
      onRuntimeLoss,
      logError,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    expect(onRuntimeLoss).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "lost-to-foreign-owner",
      holderOwnerTaskId: "pid:200:dashboard",
    }));
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0]![0]).not.toContain("renew transport failed");
    await outcome.release();
  });

  it("lets a successful empty probe after a renew rejection take the lapse leg", async () => {
    const onRuntimeLoss = vi.fn();
    const logError = vi.fn();
    const acquire = vi.fn(async () => ({ acquired: true, conflicts: [] }));
    const host = makeHost({
      acquire,
      renew: vi.fn(async () => {
        throw new Error("renew transport failed");
      }),
    });
    const outcome = await start(host, {
      probeRuntimeOwner: async () => ({ ownerTaskId: null }),
      onRuntimeLoss,
      logError,
    });

    await vi.advanceTimersByTimeAsync(90_000);
    expect(onRuntimeLoss).toHaveBeenCalledTimes(1);
    expect(onRuntimeLoss).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "lapsed-reacquired",
      holderOwnerTaskId: null,
    }));
    expect(acquire).toHaveBeenCalled();
    await outcome.release();
  });

  it("formats a holder without leaking a connection URL", () => {
    const message = formatDatabaseEngineClaimLostMessage({
      outcome: "lost-to-foreign-owner",
      holderOwnerTaskId: "pid:4242:serve",
      identityLabel: "postgres://user:secret@db:5432/fusion",
    });
    expect(message).toContain("pid 4242");
    expect(message).toContain("fn serve");
    expect(message).not.toContain("postgres://");
    expect(message).not.toContain("secret");
    expect(message).not.toContain("db:5432");
  });
});
