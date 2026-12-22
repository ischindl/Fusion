/*
FNXC:EngineStartBounds 2026-12-22-02:24:
A settings-only startup probe must be able to report a timeout without changing the promise's
ownership. The caller still owns cleanup attached to that promise, and a non-positive or non-finite
bound deliberately disables the deadline.
*/
export type Settled<A, B> =
  | { status: "value"; value: A }
  | { status: "timeout"; reason: B }
  | { status: "rejected"; error: unknown };

/**
 * Settle `promise` within `timeoutMs`, keeping value, timeout, and rejection distinguishable.
 * The timer is unref'd so a diagnostic bound never keeps the host process alive by itself.
 */
export async function settleWithin<A>(
  promise: Promise<A>,
  timeoutMs: number,
): Promise<Settled<A, "timeout">> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    try {
      return { status: "value", value: await promise };
    } catch (error) {
      return { status: "rejected", error };
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ status: "value", value }) as Settled<A, "timeout">,
        (error: unknown) => ({ status: "rejected", error }) as Settled<A, "timeout">,
      ),
      new Promise<Settled<A, "timeout">>((resolve) => {
        timer = setTimeout(() => resolve({ status: "timeout", reason: "timeout" }), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
