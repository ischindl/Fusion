import { afterEach, describe, expect, it, vi } from "vitest";
import { settleWithin } from "../settle-within.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("settleWithin", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps value and rejection distinguishable", async () => {
    await expect(settleWithin(Promise.resolve("ready"), 10)).resolves.toEqual({
      status: "value",
      value: "ready",
    });
    await expect(settleWithin(Promise.reject(new Error("refused")), 10)).resolves.toEqual({
      status: "rejected",
      error: expect.objectContaining({ message: "refused" }),
    });
  });

  it("reports a timeout without consuming the caller's promise", async () => {
    vi.useFakeTimers();
    const pending = deferred<string>();
    const settled = settleWithin(pending.promise, 25);
    const assertion = expect(settled).resolves.toEqual({ status: "timeout", reason: "timeout" });
    await vi.advanceTimersByTimeAsync(25);
    await assertion;

    pending.resolve("late");
    await expect(pending.promise).resolves.toBe("late");
  });

  it("disables the deadline for a non-positive or non-finite bound", async () => {
    await expect(settleWithin(Promise.resolve("ok"), 0)).resolves.toEqual({
      status: "value",
      value: "ok",
    });
    await expect(settleWithin(Promise.resolve("ok"), Number.POSITIVE_INFINITY)).resolves.toEqual({
      status: "value",
      value: "ok",
    });
  });
});
