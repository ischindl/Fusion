import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { inspect } from "node:util";
import { createLogger } from "../process/logger.js";
import { setLogLevelMarkerCapture } from "../process/log-severity-markers.js";

/*
FNXC:BearerTokenSink 2026-11-23-09:44 (RUFU-687):
The operator's watchdog started the served dashboard with stdout appended to `/tmp/fusion-prod-20261006.log`,
which accumulated 175 occurrences of the dashboard bearer credential; one extracted value authenticated
`POST /api/tasks/:id/bypass-review` with HTTP 200. These cases pin the logger boundary as the runtime last
line of defence for every lane that writes through `createLogger`.

The assertions read the SERIALIZED ARGUMENT, not just the message, because that is the transport the leak
actually used: `packages/dashboard/src/runtime-logger.ts`'s default sink calls `log.error(message, context)`,
so the `{ method, path, statusCode, stack, cause }` record — including the path that carried the query token
— reaches this logger as `args[0]` and never inside `message`. A message-only scrub passes these cases'
weakest sibling while leaving the reported leak untouched, so the counter-example shapes (git SHA,
`tokenCount=`, prompt-token metrics, unrelated base64) are asserted in the same breath: the scrub that
erased those would destroy the log line's diagnostic value without protecting anything.
*/

const TOKEN = "fn_0123456789abcdef0123456789abcdef";

describe("core createLogger bearer-token boundary", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const originalDebug = process.env.FUSION_DEBUG;
  const originalMarkers = process.env.FUSION_LOG_SEVERITY_MARKERS;

  beforeEach(() => {
    delete process.env.FUSION_DEBUG;
    delete process.env.FUSION_LOG_SEVERITY_MARKERS;
    setLogLevelMarkerCapture(false);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    if (originalDebug === undefined) delete process.env.FUSION_DEBUG;
    else process.env.FUSION_DEBUG = originalDebug;
    if (originalMarkers === undefined) delete process.env.FUSION_LOG_SEVERITY_MARKERS;
    else process.env.FUSION_LOG_SEVERITY_MARKERS = originalMarkers;
    setLogLevelMarkerCapture(false);
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  /** Everything the spy received, rendered the way a stream would receive it. */
  function rendered(spy: ReturnType<typeof vi.spyOn>): string {
    return spy.mock.calls.map((call) => call.map((entry) => inspect(entry)).join(" ")).join("\n");
  }

  it.each([
    ["log", (l: ReturnType<typeof createLogger>, m: string, ...a: unknown[]) => l.log(m, ...a)],
    ["warn", (l: ReturnType<typeof createLogger>, m: string, ...a: unknown[]) => l.warn(m, ...a)],
    ["error", (l: ReturnType<typeof createLogger>, m: string, ...a: unknown[]) => l.error(m, ...a)],
  ])("scrubs the token format out of the message on %s()", (_name, emit) => {
    const logger = createLogger("core-bearer");
    emit(logger, `dashboard token is ${TOKEN}`);

    expect(rendered(errorSpy) + rendered(warnSpy)).not.toContain(TOKEN);
  });

  it("keeps debug() output scrubbed when FUSION_DEBUG opts the lane in", () => {
    process.env.FUSION_DEBUG = "core-bearer";
    const logger = createLogger("core-bearer");
    logger.debug(`launch with ${TOKEN}`);

    expect(errorSpy).toHaveBeenCalled();
    expect(rendered(errorSpy)).not.toContain(TOKEN);
  });

  it("scrubs the credential out of the variadic CONTEXT argument, not just the message", () => {
    const logger = createLogger("core-bearer");
    logger.error("Request failed", {
      method: "GET",
      path: `/api/tasks/FN-1/attachments?fn_token=${TOKEN}`,
      statusCode: 500,
    });

    const sink = rendered(errorSpy);
    expect(sink).not.toContain(TOKEN);
    // The route itself stays visible: this is a scrub, not a silencer.
    expect(sink).toContain("/api/tasks/FN-1/attachments");
    expect(sink).toContain("statusCode: 500");
  });

  it("scrubs a credential carried in a nested context object and in an array entry", () => {
    const logger = createLogger("core-bearer");
    logger.warn("retrying", { cause: { headers: [`Authorization: Bearer ${TOKEN}`] } });

    const sink = rendered(warnSpy);
    expect(sink).not.toContain(TOKEN);
    expect(sink).toContain("Authorization: Bearer ****cdef");
  });

  it("scrubs a credential carried in a message about an operator-set (non-format) token", () => {
    const logger = createLogger("core-bearer");
    logger.error("refused: fn_token=operatorChosenValueNotHex");

    expect(rendered(errorSpy)).not.toContain("operatorChosenValueNotHex");
  });

  it("keeps the severity marker and the [prefix] tag intact while scrubbing", () => {
    process.env.FUSION_LOG_SEVERITY_MARKERS = "1";
    const logger = createLogger("core-bearer");
    logger.error(`failed with ${TOKEN}`);

    const payload = String(errorSpy.mock.calls[0]?.[0]);
    expect(payload.startsWith("\u0000fnlvl=error\u0000[core-bearer] ")).toBe(true);
    expect(payload).not.toContain(TOKEN);
  });

  it("leaves the diagnostic payload untouched when no credential is present", () => {
    const logger = createLogger("core-bearer");
    const context = {
      commit: "0123456789abcdef0123456789abcdef01234567",
      tokenCount: 1234,
      usage: "prompt tokens=900 completion tokens=210",
      signature: "SGVsbG9Xb3JsZEhlbGxvV29ybGRIZWxsb1dvcmxkSGVsbG9Xb3JsZA==",
    };
    logger.error("metrics", context);

    const sink = rendered(errorSpy);
    for (const [key, value] of Object.entries(context)) {
      expect(sink, key).toContain(String(value));
    }
  });

  it("forwards an Error argument unchanged (message scrubbing cannot reach into a stack)", () => {
    const logger = createLogger("core-bearer");
    const err = new Error("boom");
    logger.error("wrapped", err);

    expect(errorSpy.mock.calls[0]?.[1]).toBe(err);
  });

  it("never throws from the scrub, whatever the argument shape", () => {
    const logger = createLogger("core-bearer");
    const cyclic: Record<string, unknown> = { path: `/x?fn_token=${TOKEN}` };
    cyclic.self = cyclic;

    expect(() => logger.error("cyclic", cyclic, undefined, null, 0, Symbol("s"), () => "x")).not.toThrow();
    expect(rendered(errorSpy)).not.toContain(TOKEN);
  });
});
